// The board event log: what changed on a board, one JSON line per event.
// diffEvents and synthesize are pure. EventLog keeps one append-only file per board.

import fs from 'node:fs'
import path from 'node:path'
import type { Board, Comment, Status, Ticket } from '../src/shared/model'

export type EventKind =
	| 'created'
	| 'started'
	| 'comment'
	| 'closed'
	| 'human'
	| 'status'
	| 'blocker_added'
	| 'blocker_removed'
	| 'deleted'

export interface BoardEvent {
	/** logged: `L${n}` where n is the 0-based line index in the board's log file; synthesized: `S${n}`. */
	id: string
	/** ISO time, same format as the store's now(): 2026-12-04T10:00:00Z */
	ts: string
	board: string
	kind: EventKind
	/** Ticket id the event is about (for blocker events: the blocked ticket). */
	ticket: string
	/** Title of that ticket at the time of the event. */
	title: string
	/** Who did it, when known. */
	actor?: string
	/** Comment text, close reason, question, or reason (prefix stripped). */
	text?: string
	/** kind status/started/closed/human: status before. */
	from?: Status
	/** Status after. */
	to?: Status
	/** blocker_added / blocker_removed: the id of the blocker ticket. */
	other?: string
	/** Set only on synthesized events. */
	synthetic?: true
}

type Draft = Omit<BoardEvent, 'id'>

/** Comment prefixes that the store writes with a status change. */
const PREFIX = {
	closed: 'Closed: ',
	human: 'Needs human: ',
	unclaimed: 'Unclaimed: ',
	reopened: 'Reopened: ',
} as const
const FOLD_PREFIXES: string[] = [PREFIX.closed, PREFIX.human, PREFIX.unclaimed, PREFIX.reopened]

function strip(text: string, prefix: string): string {
	return text.slice(prefix.length)
}

function foldedText(c: Comment): string | undefined {
	const p = FOLD_PREFIXES.find((x) => c.text.startsWith(x))
	return p === undefined ? undefined : strip(c.text, p)
}

function statusKind(to: Status): EventKind {
	if (to === 'in_progress') return 'started'
	if (to === 'done') return 'closed'
	if (to === 'needs_human') return 'human'
	return 'status'
}

/** Remove keys whose value is undefined, so the JSON line stays short. */
function clean(e: Draft): Draft {
	for (const k of Object.keys(e) as (keyof Draft)[]) if (e[k] === undefined) delete e[k]
	return e
}

/** Events of one store write: compare the board before and after. Pure. */
export function diffEvents(before: Board, after: Board, ts: string, actor?: string): Omit<BoardEvent, 'id'>[] {
	const out: Draft[] = []
	const oldById = new Map(before.tickets.map((t) => [t.id, t]))
	const afterIds = new Set(after.tickets.map((t) => t.id))

	for (const t of after.tickets) {
		const b = oldById.get(t.id)
		const base = { board: after.id, ticket: t.id, title: t.title }
		if (!b) {
			out.push(clean({ ...base, ts, kind: 'created', actor }))
			continue
		}

		const oldComments = new Set((b.comments ?? []).map((c) => c.id))
		let fresh = (t.comments ?? []).filter((c) => !oldComments.has(c.id))

		if (t.status !== b.status) {
			const fold = fresh.find((c) => foldedText(c) !== undefined)
			const kind = statusKind(t.status)
			const foldText = fold ? foldedText(fold) : undefined
			// A close reason wins over the folded comment text; they are normally equal.
			const text = kind === 'closed' ? t.close_reason || foldText : foldText
			out.push(
				clean({
					...base,
					ts,
					kind,
					actor: actor ?? fold?.author,
					text,
					from: b.status,
					to: t.status,
				}),
			)
			if (fold) fresh = fresh.filter((c) => c.id !== fold.id)
		}

		// A prefixed comment without a status change (a second question to the human, an unclaim of a ticket
		// that is already ready): the same kind as synthesize gives it, so the log and the synthesized past agree.
		for (const c of fresh.filter((x) => foldedText(x) !== undefined)) {
			const kind: EventKind = c.text.startsWith(PREFIX.closed) ? 'closed' : c.text.startsWith(PREFIX.human) ? 'human' : 'status'
			out.push(clean({ ...base, ts: c.created_at, kind, actor: actor ?? c.author, text: foldedText(c), from: b.status, to: t.status }))
		}
		fresh = fresh.filter((x) => foldedText(x) === undefined)

		for (const c of fresh) {
			out.push(clean({ ...base, ts: c.created_at, kind: 'comment', actor: c.author, text: c.text }))
		}

		const oldBlockers = new Set(b.blockers)
		const newBlockers = new Set(t.blockers)
		for (const x of t.blockers) {
			if (!oldBlockers.has(x)) out.push(clean({ ...base, ts, kind: 'blocker_added', other: x, actor }))
		}
		for (const x of b.blockers) {
			// A blocker deleted in this same write is not a removal of this ticket's blocker.
			if (!newBlockers.has(x) && afterIds.has(x)) out.push(clean({ ...base, ts, kind: 'blocker_removed', other: x, actor }))
		}
	}

	for (const b of before.tickets) {
		if (!afterIds.has(b.id)) out.push(clean({ board: after.id, ticket: b.id, title: b.title, ts, kind: 'deleted', actor }))
	}
	return out
}

/** Events reconstructed from ticket fields (for the time before the log). Pure. Ids `S0`, `S1`, ... */
export function synthesize(board: Board): BoardEvent[] {
	const out: Draft[] = []
	for (const t of board.tickets) out.push(...synthesizeTicket(board.id, t))
	out.sort((a, b) => (a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : 0))
	return out.map((e, i) => ({ ...e, id: `S${i}` }) as BoardEvent)
}

function synthesizeTicket(boardId: string, t: Ticket): Draft[] {
	const out: Draft[] = []
	const base = { board: boardId, ticket: t.id, title: t.title, synthetic: true as const }
	const comments = t.comments ?? []

	out.push(clean({ ...base, ts: t.created_at, kind: 'created' }))
	if (t.started_at) {
		out.push(clean({ ...base, ts: t.started_at, kind: 'started', actor: t.assignee ?? undefined, to: 'in_progress' }))
	}
	if (t.closed_at) {
		const closer = comments.find((c) => c.created_at === t.closed_at && c.text.startsWith('Closed: '))
		out.push(clean({ ...base, ts: t.closed_at, kind: 'closed', text: t.close_reason, actor: closer?.author, to: 'done' }))
	}
	for (const c of comments) {
		const actor = c.author
		const ts = c.created_at
		if (c.text.startsWith(PREFIX.closed)) {
			if (c.created_at === t.closed_at) continue
			out.push(clean({ ...base, ts, kind: 'closed', text: strip(c.text, PREFIX.closed), actor, to: 'done' }))
		} else if (c.text.startsWith(PREFIX.human)) {
			out.push(clean({ ...base, ts, kind: 'human', text: strip(c.text, PREFIX.human), actor, to: 'needs_human' }))
		} else if (c.text.startsWith(PREFIX.unclaimed)) {
			out.push(clean({ ...base, ts, kind: 'status', text: strip(c.text, PREFIX.unclaimed), actor, to: 'ready' }))
		} else if (c.text.startsWith(PREFIX.reopened)) {
			out.push(clean({ ...base, ts, kind: 'status', text: strip(c.text, PREFIX.reopened), actor, to: 'ready' }))
		} else {
			out.push(clean({ ...base, ts, kind: 'comment', text: c.text, actor }))
		}
	}
	return out
}

/**
 * Merge: synthesized events before the first logged event's ts (all of them if the log is empty),
 * plus all logged events; newest first; at most `limit`.
 */
export function activity(board: Board, logged: BoardEvent[], limit: number): BoardEvent[] {
	const synth = synthesize(board)
	let first: string | undefined
	for (const e of logged) if (first === undefined || e.ts < first) first = e.ts
	// Synthesized events up to the first logged second; in that same second, drop those that the log has too.
	const same = new Set(logged.filter((e) => e.ts === first).map((e) => `${e.kind}|${e.ticket}`))
	const older = first === undefined ? synth : synth.filter((e) => e.ts < first! || (e.ts === first && !same.has(`${e.kind}|${e.ticket}`)))
	const all = [...older, ...logged]
	// Stable sort oldest first, then reverse: newest first, and later writes first within one ts.
	all.sort((a, b) => (a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : 0))
	all.reverse()
	return all.slice(0, limit)
}

/** Append-only log files, one per board, in memory after load. */
export class EventLog {
	private lists = new Map<string, BoardEvent[]>()
	/** Next line index per board. Counts every line, also lines that load skipped. */
	private next = new Map<string, number>()
	/** Boards whose file ends without a newline: the next append starts with one. */
	private openLine = new Set<string>()
	/** Boards whose file could not be read: no append (it could reuse ids); the board itself still works. */
	private broken = new Set<string>()

	constructor(private readonly dir: string) {}

	private file(boardId: string): string {
		return path.join(this.dir, `${boardId}.events.jsonl`)
	}

	load(boardId: string): void {
		this.broken.delete(boardId)
		this.openLine.delete(boardId)
		let text: string
		try {
			text = fs.readFileSync(this.file(boardId), 'utf8')
		} catch (e) {
			if ((e as NodeJS.ErrnoException).code !== 'ENOENT') {
				console.error(`event log ${boardId}: cannot read, the log is off for this board: ${(e as Error).message}`)
				this.broken.add(boardId)
				this.lists.set(boardId, [])
				return
			}
			text = ''
		}
		const lines = text.split('\n')
		if (lines[lines.length - 1] === '') lines.pop()
		if (text.length > 0 && !text.endsWith('\n')) this.openLine.add(boardId)
		const list: BoardEvent[] = []
		lines.forEach((line, i) => {
			try {
				const ev = JSON.parse(line) as Omit<BoardEvent, 'id'>
				if (ev && typeof ev === 'object' && !Array.isArray(ev)) list.push({ ...ev, id: `L${i}` } as BoardEvent)
				else throw new Error('not an object')
			} catch (e) {
				console.error(`event log ${boardId}: skip line ${i + 1}: ${(e as Error).message}`)
			}
		})
		this.lists.set(boardId, list)
		this.next.set(boardId, lines.length)
	}

	/** Append events to the file and to memory. Returns them with their ids. */
	append(boardId: string, events: Omit<BoardEvent, 'id'>[]): BoardEvent[] {
		if (events.length === 0 || this.broken.has(boardId)) return []
		let n = this.next.get(boardId) ?? 0
		const out: BoardEvent[] = []
		let body = this.openLine.has(boardId) ? '\n' : ''
		for (const e of events) {
			const ev = { ...e, id: `L${n}` } as BoardEvent
			body += JSON.stringify(ev) + '\n'
			out.push(ev)
			n++
		}
		const fd = fs.openSync(this.file(boardId), 'a')
		try {
			fs.writeFileSync(fd, body)
			fs.fsyncSync(fd)
		} finally {
			fs.closeSync(fd)
		}
		this.openLine.delete(boardId)
		this.next.set(boardId, n)
		const list = this.lists.get(boardId) ?? []
		list.push(...out)
		this.lists.set(boardId, list)
		return out
	}

	/** Logged events of one board, oldest first. */
	list(boardId: string): BoardEvent[] {
		return [...(this.lists.get(boardId) ?? [])]
	}
}
