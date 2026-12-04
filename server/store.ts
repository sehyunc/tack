// The ticket store: one JSON file per board. Rules R1-R4, atomic writes.
// The MCP tools and the page API both call this module.

import fs from 'node:fs'
import path from 'node:path'
import { EventEmitter } from 'node:events'
import {
	Board,
	Comment,
	ContextDoc,
	Milestone,
	PRIORITIES,
	Priority,
	STATUSES,
	Status,
	Ticket,
	blockedBy,
	blocksOf,
	childrenOf,
	compareIds,
	idNumber,
	isReady,
	workOrder,
	milestoneProgress,
	statusCounts,
} from '../src/shared/model'
import { BoardEvent, EventLog, activity, diffEvents } from './events'

export class StoreError extends Error {}

const BOARD_ID_RE = /^[a-z0-9-]+$/

function now(): string {
	return new Date().toISOString().replace(/\.\d{3}Z$/, 'Z')
}

function fail(msg: string): never {
	throw new StoreError(msg)
}

export interface TicketInput {
	title?: string
	status?: string
	milestone?: string
	parent?: string | null
	blockers?: string[]
	assignee?: string | null
	labels?: string[]
	priority?: string
	description?: string
}

export class Store {
	readonly events = new EventEmitter()
	/** Append-only event log of each board: `<dir>/<boardId>.events.jsonl`. */
	readonly log: EventLog
	private boards = new Map<string, Board>()
	/** Actor of the writes that have no explicit actor, set by runAs(). */
	private currentActor: string | undefined

	constructor(readonly dir: string) {
		this.events.setMaxListeners(0)
		this.log = new EventLog(dir)
	}

	load(): void {
		fs.mkdirSync(this.dir, { recursive: true })
		for (const f of fs.readdirSync(this.dir).sort()) {
			if (!f.endsWith('.json')) continue
			const id = f.slice(0, -5)
			if (!BOARD_ID_RE.test(id)) continue
			const raw = JSON.parse(fs.readFileSync(path.join(this.dir, f), 'utf8')) as Board
			this.boards.set(id, normalize(raw, id))
			this.log.load(id)
		}
	}

	/** Run fn so that every write in it, without an explicit actor, has this actor. Synchronous only. */
	runAs<T>(actor: string, fn: () => T): T {
		const prev = this.currentActor
		this.currentActor = actor
		try {
			return fn()
		} finally {
			this.currentActor = prev
		}
	}

	// ---------- reads ----------

	listBoards() {
		return [...this.boards.values()]
			.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
			.map((b) => ({ id: b.id, name: b.name, ticket_count: b.tickets.length }))
	}

	board(id: string): Board {
		const b = this.boards.get(id)
		if (!b) fail(`no board "${id}"; boards: ${[...this.boards.keys()].sort().join(', ') || '(none)'}`)
		return b
	}

	boardSummary(id: string) {
		const b = this.board(id)
		return {
			id: b.id,
			name: b.name,
			prefix: b.prefix,
			milestones: b.milestones.map((m) => milestoneProgress(b, m)),
			status_counts: statusCounts(b),
			context: b.context.map((c) => ({ id: c.id, title: c.title })),
		}
	}

	ticket(boardId: string, id: string): Ticket {
		return findTicket(this.board(boardId), id)
	}

	/** Newest first. Synthesized events for the time before the log, then the logged events. */
	activity(boardId: string, limit: number): BoardEvent[] {
		return activity(this.board(boardId), this.log.list(boardId), limit)
	}

	ticketDetail(boardId: string, id: string) {
		const b = this.board(boardId)
		const t = this.ticket(boardId, id)
		return { ...t, blocks: blocksOf(b, id), children: childrenOf(b, id) }
	}

	listTickets(
		boardId: string,
		f: { status?: string; milestone?: string; parent?: string | null; unblocked?: boolean } = {},
	): Ticket[] {
		const b = this.board(boardId)
		const byId = new Map(b.tickets.map((t) => [t.id, t]))
		return b.tickets.filter((t) => {
			if (f.status !== undefined && t.status !== f.status) return false
			if (f.milestone !== undefined && t.milestone !== f.milestone) return false
			if (f.parent !== undefined && t.parent !== f.parent) return false
			if (f.unblocked === true) {
				if (t.status === 'done') return false
				if (!t.blockers.every((x) => byId.get(x)?.status === 'done')) return false
			}
			if (f.unblocked === false) {
				if (!(t.status !== 'done' && !t.blockers.every((x) => byId.get(x)?.status === 'done'))) return false
			}
			return true
		})
	}

	// ---------- writes ----------

	createBoard(id: string, name: string, prefix: string) {
		if (!BOARD_ID_RE.test(id)) fail(`Board id must match [a-z0-9-]+`)
		if (this.boards.has(id)) fail(`Board "${id}" exists`)
		if (!name?.trim()) fail('Board name is empty')
		if (!/^[A-Za-z0-9]+$/.test(prefix ?? '')) fail('Prefix must be letters or digits')
		const b: Board = { id, name, prefix, next_id: 1, milestones: [], tickets: [], context: [] }
		// A log left by an earlier board of this id stays; new events continue its line numbers.
		this.log.load(id)
		this.boards.set(id, b)
		this.commit(b)
		return this.boardSummary(id)
	}

	createTicket(boardId: string, input: TicketInput & { title: string; milestone: string }): Ticket {
		return this.mutate(boardId, (b) => {
			const ts = now()
			const n = Math.max(b.next_id ?? 1, 1 + Math.max(0, ...b.tickets.map((t) => (t.id.startsWith(b.prefix + '-') ? idNumber(t.id) : 0))))
			b.next_id = n + 1
			const t: Ticket = {
				id: `${b.prefix}-${n}`,
				title: '',
				status: 'backlog',
				milestone: '',
				parent: null,
				blockers: [],
				assignee: null,
				labels: [],
				priority: 'none',
				description: '',
				created_at: ts,
				updated_at: ts,
			}
			if (input.title === undefined || input.milestone === undefined) fail('title and milestone are required')
			applyFields(t, input)
			t.blockers = dedupe(input.blockers ?? [])
			b.tickets.push(t)
			return t
		})
	}

	updateTicket(boardId: string, id: string, input: TicketInput): Ticket {
		return this.mutate(boardId, (b) => {
			const t = findTicket(b, id)
			const oldMilestone = t.milestone
			const oldStatus = t.status
			applyFields(t, input)
			// The old paths (update_ticket, the page's status menu) keep closed_at and close_reason true.
			if (t.status === 'done' && oldStatus !== 'done') t.closed_at = now()
			if (t.status !== 'done' && oldStatus === 'done') {
				delete t.closed_at
				delete t.close_reason
			}
			// A ticket that gets a parent takes the milestone of the parent, unless the caller gives one.
			if (input.parent && input.milestone === undefined) {
				const p = b.tickets.find((x) => x.id === input.parent)
				if (p) t.milestone = p.milestone
			}
			// A parent that moves takes its children along (R2).
			if (t.milestone !== oldMilestone) {
				for (const c of b.tickets) if (c.parent === t.id) c.milestone = t.milestone
			}
			t.updated_at = now()
			return t
		})
	}

	deleteTicket(boardId: string, id: string): { deleted: string[] } {
		return this.mutate(boardId, (b) => {
			findTicket(b, id)
			const gone = new Set([id, ...b.tickets.filter((t) => t.parent === id).map((t) => t.id)])
			b.tickets = b.tickets.filter((t) => !gone.has(t.id))
			for (const t of b.tickets) {
				const before = t.blockers.length
				t.blockers = t.blockers.filter((x) => !gone.has(x))
				if (t.blockers.length !== before) t.updated_at = now()
			}
			return { deleted: [...gone] }
		})
	}

	addBlocker(boardId: string, id: string, blocker: string): Ticket {
		return this.mutate(boardId, (b) => {
			const t = findTicket(b, id)
			findTicket(b, blocker)
			if (blocker === id) fail('A ticket cannot block itself')
			if (!t.blockers.includes(blocker)) {
				t.blockers.push(blocker)
				t.updated_at = now()
			}
			return t
		})
	}

	removeBlocker(boardId: string, id: string, blocker: string): Ticket {
		return this.mutate(boardId, (b) => {
			const t = findTicket(b, id)
			if (!t.blockers.includes(blocker)) fail(`${blocker} does not block ${id}`)
			t.blockers = t.blockers.filter((x) => x !== blocker)
			t.updated_at = now()
			return t
		})
	}

	createMilestone(boardId: string, name: string, after?: string): Milestone {
		return this.mutate(boardId, (b) => {
			if (!name?.trim()) fail('Milestone name is empty')
			let n = 0
			while (b.milestones.some((m) => m.id === `m${n}`)) n++
			const m: Milestone = { id: `m${n}`, name }
			if (after !== undefined) {
				const i = b.milestones.findIndex((x) => x.id === after)
				if (i < 0) fail(`Unknown milestone "${after}"`)
				b.milestones.splice(i + 1, 0, m)
			} else b.milestones.push(m)
			return m
		})
	}

	updateMilestone(boardId: string, id: string, name: string): Milestone {
		return this.mutate(boardId, (b) => {
			const m = b.milestones.find((x) => x.id === id) ?? fail(`Unknown milestone "${id}"`)
			if (!name?.trim()) fail('Milestone name is empty')
			m.name = name
			return m
		})
	}

	listContext(boardId: string) {
		return this.board(boardId).context.map((c) => ({ id: c.id, title: c.title, updated_at: c.updated_at }))
	}

	getContext(boardId: string, id: string): ContextDoc {
		return this.board(boardId).context.find((c) => c.id === id) ?? fail(`Unknown context document "${id}"`)
	}

	putContext(boardId: string, title: string, body: string, id?: string): ContextDoc {
		return this.mutate(boardId, (b) => {
			if (typeof title !== 'string' || !title.trim()) fail('Title is empty')
			if (typeof body !== 'string') fail('Body must be a string')
			if (id !== undefined) {
				const c = b.context.find((x) => x.id === id) ?? fail(`Unknown context document "${id}"`)
				c.title = title
				c.body = body
				c.updated_at = now()
				return c
			}
			let n = 1
			while (b.context.some((c) => c.id === `c${n}`)) n++
			const c: ContextDoc = { id: `c${n}`, title, body, updated_at: now() }
			b.context.push(c)
			return c
		})
	}

	deleteContext(boardId: string, id: string): { deleted: string } {
		return this.mutate(boardId, (b) => {
			if (!b.context.some((c) => c.id === id)) fail(`Unknown context document "${id}"`)
			b.context = b.context.filter((c) => c.id !== id)
			return { deleted: id }
		})
	}

	// ---------- agent workflow (beads-style) ----------
	// Each method does its check and its change in one synchronous step: Node runs one call at a time,
	// so a check cannot go stale before the write.

	/** Tickets an agent can start now, best first. */
	ready(boardId: string, f: { limit?: number; milestone?: string; assignee?: string; unassigned?: boolean } = {}) {
		const b = this.board(boardId)
		if (f.milestone !== undefined) findMilestone(b, f.milestone)
		const limit = f.limit ?? 10
		if (!Number.isInteger(limit) || limit < 0) fail('limit must be a whole number, 0 or more (0 = all)')
		const all = b.tickets.filter((t) => isReady(b, t))
		const list = all
			.filter((t) => f.milestone === undefined || t.milestone === f.milestone)
			.filter((t) => f.assignee === undefined || t.assignee === f.assignee)
			.filter((t) => !f.unassigned || !t.assignee)
			.sort(workOrder(b))
		const picked = limit === 0 ? list : list.slice(0, limit)
		const out: { total: number; returned: number; tickets: unknown[]; hint?: string } = {
			total: list.length,
			returned: picked.length,
			tickets: picked.map((t) => ({
				id: t.id,
				title: t.title,
				status: t.status,
				priority: t.priority,
				milestone: t.milestone,
				milestone_name: b.milestones.find((m) => m.id === t.milestone)?.name ?? t.milestone,
				parent: t.parent,
				assignee: t.assignee,
				labels: t.labels,
				blocks: blocksOf(b, t.id),
			})),
		}
		if (list.length === 0) out.hint = readyHint(b, all.length > 0)
		return out
	}

	/** One ticket with everything an agent needs to start on it. */
	show(boardId: string, id: string) {
		const b = this.board(boardId)
		const t = findTicket(b, id)
		const byId = new Map(b.tickets.map((x) => [x.id, x]))
		const ref = (x: Ticket) => ({ id: x.id, title: x.title, status: x.status })
		const refs = (ids: string[]) => ids.map((x) => byId.get(x)).filter((x): x is Ticket => !!x).map(ref)
		const p = t.parent ? byId.get(t.parent) : undefined
		const blocked = blockedBy(b, t)
		return {
			...t,
			parent: p ? ref(p) : null,
			milestone_name: b.milestones.find((m) => m.id === t.milestone)?.name ?? t.milestone,
			depends_on: refs(t.blockers),
			blocks: refs(blocksOf(b, t.id)),
			children: refs(childrenOf(b, t.id)),
			is_blocked: blocked.length > 0,
			blocked_by: blocked,
			comments: t.comments ?? [],
		}
	}

	claim(boardId: string, id: string, actor: string, force = false): Ticket {
		actor = requireActor(actor)
		const b = this.board(boardId)
		const t = findTicket(b, id)
		if (t.status === 'in_progress' && t.assignee === actor) return structuredClone(t)
		if ((t.status === 'in_progress' || t.status === 'in_review') && t.assignee && t.assignee !== actor) fail(`ticket already claimed by ${t.assignee}`)
		if (t.status !== 'backlog' && t.status !== 'ready') fail(`ticket not claimable: status ${t.status}`)
		if (!force && t.assignee && t.assignee !== actor)
			fail(`ticket already assigned to "${t.assignee}"; coordinate with the holder or pass force if the claim is abandoned`)
		if (!force) {
			const bl = blockedBy(b, t)
			if (bl.length) fail(`cannot claim blocked ticket: ${t.id} is blocked by [${bl.join(', ')}] (pass force to override)`)
		}
		return this.mutate(
			boardId,
			(d) => {
				const x = findTicket(d, t.id)
				const ts = now()
				x.assignee = actor
				x.status = 'in_progress'
				if (!x.started_at) x.started_at = ts
				x.updated_at = ts
				return x
			},
			actor,
		)
	}

	unclaim(boardId: string, id: string, actor: string, reason?: string, force = false): Ticket {
		actor = requireActor(actor)
		const t = this.ticket(boardId, id)
		if (t.assignee && t.assignee !== actor && !force)
			fail(`ticket claimed by a different actor: ${t.id} is held by ${t.assignee}; pass force only if their claim is abandoned`)
		if (t.status === 'done') fail(`${t.id} is done; call reopen to work on it again`)
		return this.mutate(
			boardId,
			(d) => {
				const x = findTicket(d, t.id)
				const ts = now()
				x.assignee = null
				x.status = 'ready'
				if (reason?.trim()) addComment(x, actor, `Unclaimed: ${reason.trim()}`, ts)
				x.updated_at = ts
				return x
			},
			actor,
		)
	}

	close(boardId: string, id: string, actor: string, reason?: string, force = false) {
		actor = requireActor(actor)
		const why = reason?.trim() || 'Closed'
		const b = this.board(boardId)
		const t = findTicket(b, id)
		if (t.status === 'done') return { closed: structuredClone(t), unblocked: [] }
		if (!force) {
			const open = b.tickets.filter((c) => c.parent === t.id && c.status !== 'done').length
			if (open) fail(`cannot close ${t.id}: ${open} open child ticket(s); close children first or pass force`)
			const bl = blockedBy(b, t)
			if (bl.length) fail(`cannot close blocked ticket: ${t.id} is blocked by [${bl.join(', ')}] (pass force to override)`)
			if (t.assignee && t.assignee !== actor) fail(`cannot close ${t.id}: assignee is "${t.assignee}", actor is "${actor}"; pass force to override`)
		}
		const before = new Set(b.tickets.filter((x) => isReady(b, x)).map((x) => x.id))
		return this.mutate(
			boardId,
			(d) => {
				const x = findTicket(d, t.id)
				const ts = now()
				x.status = 'done'
				x.closed_at = ts
				x.close_reason = why
				if (!x.assignee) x.assignee = actor
				addComment(x, actor, `Closed: ${why}`, ts)
				x.updated_at = ts
				const unblocked = d.tickets
					.filter((y) => !before.has(y.id) && isReady(d, y))
					.sort(workOrder(d))
					.map((y) => ({ id: y.id, title: y.title, status: y.status, priority: y.priority }))
				return { closed: x, unblocked }
			},
			actor,
		)
	}

	/** Returns the ticket, or a plain message when the ticket is not done. */
	reopen(boardId: string, id: string, actor: string, reason?: string): Ticket | string {
		actor = requireActor(actor)
		const t = this.ticket(boardId, id)
		if (t.status !== 'done') return `${t.id} is not done (status: ${t.status}); nothing to do`
		return this.mutate(
			boardId,
			(d) => {
				const x = findTicket(d, t.id)
				const ts = now()
				x.status = 'ready'
				delete x.closed_at
				delete x.close_reason
				if (reason?.trim()) addComment(x, actor, `Reopened: ${reason.trim()}`, ts)
				x.updated_at = ts
				return x
			},
			actor,
		)
	}

	comment(boardId: string, id: string, actor: string, text: string): Comment {
		actor = requireActor(actor)
		if (typeof text !== 'string' || !text.trim()) fail('comment text is empty')
		this.ticket(boardId, id)
		return this.mutate(
			boardId,
			(d) => {
				const x = findTicket(d, id)
				const ts = now()
				x.updated_at = ts
				return addComment(x, actor, text, ts)
			},
			actor,
		)
	}

	human(boardId: string, id: string, actor: string, question: string): Ticket {
		actor = requireActor(actor)
		if (typeof question !== 'string' || !question.trim()) fail('question is empty: say what the human must decide')
		this.ticket(boardId, id)
		return this.mutate(
			boardId,
			(d) => {
				const x = findTicket(d, id)
				const ts = now()
				x.status = 'needs_human'
				delete x.closed_at
				delete x.close_reason
				addComment(x, actor, `Needs human: ${question.trim()}`, ts)
				x.updated_at = ts
				return x
			},
			actor,
		)
	}

	/** Not-done tickets that are blocked, in milestone order, then id. */
	blocked(boardId: string) {
		const b = this.board(boardId)
		const byId = new Map(b.tickets.map((x) => [x.id, x]))
		const ms = new Map(b.milestones.map((m, i) => [m.id, i]))
		return b.tickets
			.filter((t) => t.status !== 'done' && blockedBy(b, t).length > 0)
			.sort((x, y) => (ms.get(x.milestone) ?? 0) - (ms.get(y.milestone) ?? 0) || compareIds(x.id, y.id))
			.map((t) => ({
				id: t.id,
				title: t.title,
				status: t.status,
				priority: t.priority,
				milestone: t.milestone,
				blocked_by: blockedBy(b, t).map((x) => {
					const y = byId.get(x)!
					return { id: y.id, title: y.title, status: y.status }
				}),
			}))
	}

	// ---------- internals ----------

	/**
	 * Run a change on a copy, check all rules, then swap in the copy and write the file.
	 * Then append the events of the change to the log. A log failure does not fail the write.
	 */
	private mutate<T>(boardId: string, fn: (b: Board) => T, actor?: string): T {
		const current = this.board(boardId)
		const draft = structuredClone(current)
		const result = fn(draft)
		validate(draft)
		this.boards.set(boardId, draft)
		this.commit(draft)
		this.record(current, draft, actor ?? this.currentActor)
		return structuredClone(result)
	}

	private record(before: Board, after: Board, actor: string | undefined) {
		try {
			this.log.append(after.id, diffEvents(before, after, now(), actor))
		} catch (e) {
			console.error(`event log ${after.id}: not written: ${e instanceof Error ? e.message : String(e)}`)
		}
		this.events.emit('activity', after.id)
	}

	private commit(b: Board) {
		const file = path.join(this.dir, `${b.id}.json`)
		const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
		const fd = fs.openSync(tmp, 'w')
		try {
			fs.writeSync(fd, JSON.stringify(b, null, 2) + '\n')
			fs.fsyncSync(fd)
		} finally {
			fs.closeSync(fd)
		}
		fs.renameSync(tmp, file)
		this.events.emit('change', b.id)
	}
}

/** A ticket by id, or an error that names the board and the closest id. */
function findTicket(b: Board, id: string): Ticket {
	const t = b.tickets.find((x) => x.id === id)
	if (t) return t
	let hint: string | undefined
	if (typeof id === 'string') {
		hint = b.tickets.find((x) => x.id.toLowerCase() === id.toLowerCase())?.id
		const num = /(\d+)$/.exec(id)?.[1]
		if (!hint && num) hint = b.tickets.find((x) => x.id === `${b.prefix}-${Number(num)}`)?.id
	}
	fail(`no ticket "${id}" on board ${b.id}${hint ? `; did you mean ${hint}?` : ''}`)
}

function findMilestone(b: Board, id: string): Milestone {
	return (
		b.milestones.find((m) => m.id === id) ??
		fail(`no milestone "${id}" on board ${b.id}; milestones: ${b.milestones.map((m) => m.id).join(', ') || '(none)'}`)
	)
}

function requireActor(actor: string): string {
	if (typeof actor !== 'string' || !actor.trim()) fail('actor is required: pass a short stable name for you or your session')
	return actor.trim()
}

function readyHint(b: Board, filteredOut: boolean): string {
	if (filteredOut) return 'no ready ticket matches the filters; call ready without filters'
	const open = b.tickets.filter((t) => t.status !== 'done')
	if (open.length === 0) return 'no open tickets'
	if (open.some((t) => t.status === 'backlog' || t.status === 'ready')) return 'all open tickets are blocked; call blocked'
	if (open.every((t) => t.status === 'needs_human')) return 'only needs_human tickets remain'
	const counts = (['in_progress', 'in_review', 'needs_human'] as const).map((s) => `${open.filter((t) => t.status === s).length} ${s}`)
	return `no ticket is open for work: ${counts.join(', ')}`
}

function addComment(t: Ticket, author: string, text: string, ts: string): Comment {
	const list = (t.comments ??= [])
	const n = 1 + Math.max(0, ...list.map((c) => Number(/^k(\d+)$/.exec(c.id)?.[1] ?? 0)))
	const c: Comment = { id: `k${n}`, author, text, created_at: ts }
	list.push(c)
	return c
}

function dedupe(xs: string[]): string[] {
	return [...new Set(xs)]
}

function applyFields(t: Ticket, input: TicketInput) {
	if (input.title !== undefined) {
		if (typeof input.title !== 'string' || !input.title.trim()) fail('Title is empty')
		t.title = input.title
	}
	if (input.status !== undefined) {
		if (!STATUSES.includes(input.status as Status)) fail(`Status must be one of ${STATUSES.join(', ')}`)
		t.status = input.status as Status
	}
	if (input.priority !== undefined) {
		if (!PRIORITIES.includes(input.priority as Priority)) fail(`Priority must be one of ${PRIORITIES.join(', ')}`)
		t.priority = input.priority as Priority
	}
	if (input.assignee !== undefined) t.assignee = input.assignee || null
	if (input.labels !== undefined) t.labels = dedupe(input.labels)
	if (input.description !== undefined) t.description = input.description
	if (input.milestone !== undefined) t.milestone = input.milestone
	if (input.parent !== undefined) t.parent = input.parent || null
}

/** Check rules R1-R3 on a whole board. Throws StoreError. */
function validate(b: Board) {
	const ids = new Set<string>()
	for (const t of b.tickets) {
		if (ids.has(t.id)) fail(`Duplicate ticket id "${t.id}"`)
		ids.add(t.id)
	}
	const msIds = new Set<string>()
	for (const m of b.milestones) {
		if (msIds.has(m.id)) fail(`Duplicate milestone id "${m.id}"`)
		msIds.add(m.id)
	}
	const cIds = new Set<string>()
	for (const c of b.context) {
		if (cIds.has(c.id)) fail(`Duplicate context id "${c.id}"`)
		cIds.add(c.id)
	}
	const byId = new Map(b.tickets.map((t) => [t.id, t]))
	for (const t of b.tickets) {
		if (!msIds.has(t.milestone)) fail(`Unknown milestone "${t.milestone}"`)
		if (t.parent !== null) {
			if (t.parent === t.id) fail('A ticket cannot be its own parent')
			const p = byId.get(t.parent) ?? fail(`Unknown parent "${t.parent}"`)
			if (p.parent !== null) fail(`${p.id} is a child; a child cannot have children`)
			if (p.milestone !== t.milestone) fail(`A child must have the milestone of its parent (${p.milestone})`)
		}
		for (const x of t.blockers) {
			if (x === t.id) fail('A ticket cannot block itself')
			if (!byId.has(x)) fail(`Unknown blocker "${x}"`)
		}
	}
	for (const t of b.tickets) {
		if (t.parent !== null && b.tickets.some((c) => c.parent === t.id)) fail(`${t.id} has children; it cannot be a child`)
	}
	const cycle = findCycle(b.tickets)
	if (cycle) fail(`Blocker cycle: ${cycle.join(' -> ')}`)
}

/** Return one blocker cycle as a list of ids, or null. Edge: blocker -> blocked. */
export function findCycle(tickets: Ticket[]): string[] | null {
	const succ = new Map<string, string[]>()
	for (const t of tickets) succ.set(t.id, [])
	for (const t of tickets) for (const x of t.blockers) succ.get(x)?.push(t.id)
	const state = new Map<string, number>()
	const stack: string[] = []
	const dfs = (n: string): string[] | null => {
		state.set(n, 1)
		stack.push(n)
		for (const s of succ.get(n) ?? []) {
			const st = state.get(s)
			if (st === 1) return [...stack.slice(stack.indexOf(s)), s]
			if (st === undefined) {
				const r = dfs(s)
				if (r) return r
			}
		}
		stack.pop()
		state.set(n, 2)
		return null
	}
	for (const t of tickets) {
		if (!state.has(t.id)) {
			const r = dfs(t.id)
			if (r) return r
		}
	}
	return null
}

function normalize(raw: Board, id: string): Board {
	return {
		id: raw.id ?? id,
		name: raw.name ?? id,
		prefix: raw.prefix ?? 'T',
		next_id: Math.max(raw.next_id ?? 1, 1 + Math.max(0, ...(raw.tickets ?? []).map((t) => (t.id.startsWith((raw.prefix ?? 'T') + '-') ? idNumber(t.id) : 0)))),
		milestones: (raw.milestones ?? []).map((m) => ({ id: m.id, name: m.name })),
		tickets: (raw.tickets ?? []).map((t) => ({
			id: t.id,
			title: t.title ?? '',
			status: (STATUSES.includes(t.status) ? t.status : 'backlog') as Status,
			milestone: t.milestone,
			parent: t.parent ?? null,
			blockers: [...(t.blockers ?? [])],
			assignee: t.assignee ?? null,
			labels: [...(t.labels ?? [])],
			priority: (PRIORITIES.includes(t.priority) ? t.priority : 'none') as Priority,
			description: t.description ?? '',
			created_at: t.created_at ?? now(),
			updated_at: t.updated_at ?? now(),
			// Optional fields: kept when the file has them, never added when it does not.
			...(t.started_at !== undefined ? { started_at: t.started_at } : {}),
			...(t.closed_at !== undefined ? { closed_at: t.closed_at } : {}),
			...(t.close_reason !== undefined ? { close_reason: t.close_reason } : {}),
			...(t.comments !== undefined
				? { comments: t.comments.map((c) => ({ id: c.id, author: c.author, text: c.text, created_at: c.created_at })) }
				: {}),
		})),
		context: (raw.context ?? []).map((c) => ({ id: c.id, title: c.title ?? '', body: c.body ?? '', updated_at: c.updated_at ?? now() })),
	}
}
