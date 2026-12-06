import { CONTEXT_LABEL, HIDDEN_TYPES, HUMAN_LABEL, type Board, type BoardEvent, type EventKind, type Status } from '../src/shared/model'
import { pageStatus } from './board'

export interface JournalIssue {
	id: string
	title: string
	status: string
	issue_type: string
	labels?: string[]
	is_blocked?: boolean
	ephemeral?: boolean
	updated_at?: string
	started_at?: string
	closed_at?: string
	close_reason?: string
}

export interface JournalRow {
	seq: number
	ts: string
	op: string
	issue_id: string
	actor?: string
	issue: JournalIssue | null
	dep?: { kind: string; target: string }
	comment?: { id: string; author: string; text: string; created_at: string }
}

export interface IssueState {
	title: string
	beads_status: string
	labels: string[]
	status: Status
	issue_type: string
	ephemeral: boolean
}

export interface JournalEvent {
	event: BoardEvent
	issue: IssueState | undefined
}

type Draft = Omit<BoardEvent, 'id'>
type RowDraft = Omit<Draft, 'board'>

function clean<T extends object>(e: T): T {
	for (const k of Object.keys(e) as (keyof T)[]) if (e[k] === undefined) delete e[k]
	return e
}

function stateOfIssue(i: JournalIssue): IssueState {
	const labels = i.labels ?? []
	return {
		title: i.title,
		beads_status: i.status,
		labels,
		status: pageStatus(i.status, labels, i.status === 'open' && !i.is_blocked),
		issue_type: i.issue_type,
		ephemeral: i.ephemeral === true,
	}
}

function sameSecond(a: string | undefined, ts: string): boolean {
	return a !== undefined && a.slice(0, 19) === ts.slice(0, 19)
}

function excluded(board: Board, id: string, issue: IssueState | undefined): boolean {
	if (board.milestones.some((m) => m.id === id)) return true
	if (board.context.some((c) => c.id === id)) return true
	if (!issue) return false
	if (HIDDEN_TYPES.includes(issue.issue_type) || issue.ephemeral) return true
	if (issue.labels.includes(CONTEXT_LABEL)) return true
	return issue.issue_type === 'epic' && !board.tickets.some((t) => t.id === id)
}

function firstUpdate(row: JournalRow, issue: JournalIssue, cur: IssueState): RowDraft | undefined {
	const base = { ts: row.ts, ticket: row.issue_id, title: issue.title, actor: row.actor }
	if ((issue.status === 'in_progress' || issue.status === 'hooked') && sameSecond(issue.started_at, row.ts)) return { ...base, kind: 'started', to: cur.status }
	if (issue.status === 'closed' && sameSecond(issue.closed_at, row.ts)) return { ...base, kind: 'closed', text: issue.close_reason, to: cur.status }
	if (row.actor && cur.labels.includes(HUMAN_LABEL) && issue.updated_at !== undefined && issue.updated_at.slice(0, 19) < row.ts.slice(0, 19)) return { ...base, kind: 'human', to: cur.status }
	return undefined
}

function updateEvent(row: JournalRow, issue: JournalIssue, prev: IssueState | undefined): RowDraft | undefined {
	const cur = stateOfIssue(issue)
	if (!prev) return firstUpdate(row, issue, cur)
	const base = { ts: row.ts, ticket: row.issue_id, title: issue.title, actor: row.actor }
	const hadHuman = prev.labels.includes(HUMAN_LABEL)
	const hasHuman = cur.labels.includes(HUMAN_LABEL)
	if (hasHuman && !hadHuman) return { ...base, kind: 'human', from: prev.status, to: cur.status }
	if (issue.status !== prev.beads_status) {
		const kind: EventKind = issue.status === 'in_progress' ? 'started' : issue.status === 'closed' ? 'closed' : 'status'
		return { ...base, kind, from: prev.status, to: cur.status, text: kind === 'closed' ? issue.close_reason : undefined }
	}
	if (hadHuman && !hasHuman) return { ...base, kind: 'status', from: prev.status, to: cur.status }
	return undefined
}

export function journalEvents(boardId: string, rows: readonly JournalRow[], state: Map<string, IssueState>): JournalEvent[] {
	const out: JournalEvent[] = []
	for (const row of rows) {
		const prev = state.get(row.issue_id)
		const issue = row.issue
		const title = issue?.title ?? prev?.title ?? row.issue_id
		const base = { ts: row.ts, ticket: row.issue_id, title, actor: row.actor }
		let draft: RowDraft | undefined
		switch (row.op) {
			case 'create':
				draft = { ...base, kind: 'created', to: issue ? stateOfIssue(issue).status : undefined }
				break
			case 'update':
				if (issue) draft = updateEvent(row, issue, prev)
				break
			case 'close':
				draft = { ...base, kind: 'closed', text: issue?.close_reason, from: prev?.status, to: 'done' }
				break
			case 'comment':
				if (row.comment) draft = { ...base, ts: row.comment.created_at || row.ts, kind: 'comment', actor: row.comment.author || row.actor, text: row.comment.text }
				break
			case 'dep_add':
			case 'dep_remove':
				if (row.dep?.kind === 'blocks') draft = { ...base, kind: row.op === 'dep_add' ? 'blocker_added' : 'blocker_removed', other: row.dep.target }
				break
			case 'delete':
				draft = { ...base, kind: 'deleted' }
				break
		}
		const after = issue ? stateOfIssue(issue) : undefined
		if (draft) out.push({ event: clean({ ...draft, board: boardId, id: `J${row.seq}` } as BoardEvent), issue: after ?? prev })
		if (after) state.set(row.issue_id, after)
		else if (row.op === 'delete') state.delete(row.issue_id)
	}
	return out
}

export function synthesize(board: Board): BoardEvent[] {
	const out: Draft[] = []
	for (const t of board.tickets) {
		const base = { board: board.id, ticket: t.id, title: t.title, synthetic: true as const }
		out.push(clean({ ...base, ts: t.created_at, kind: 'created' as const }))
		if (t.started_at) out.push(clean({ ...base, ts: t.started_at, kind: 'started' as const, actor: t.assignee ?? undefined, to: 'in_progress' as const }))
		if (t.closed_at) out.push(clean({ ...base, ts: t.closed_at, kind: 'closed' as const, text: t.close_reason, to: 'done' as const }))
		for (const c of t.comments ?? []) out.push(clean({ ...base, ts: c.created_at, kind: 'comment' as const, actor: c.author, text: c.text }))
	}
	out.sort((a, b) => (a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : 0))
	return out.map((e, i) => ({ ...e, id: `S${i}` }) as BoardEvent)
}

export interface JournalSpan {
	firstTs: string | undefined
	lastTs: string | undefined
	on: boolean
}

const key = (e: BoardEvent) => `${e.kind}|${e.ticket}`

export function activity(board: Board, journal: readonly JournalEvent[], span: JournalSpan, limit: number): BoardEvent[] {
	const kept = journal.filter((j) => !excluded(board, j.event.ticket, j.issue)).map((j) => j.event)
	const synth = synthesize(board)
	const { firstTs, lastTs } = span
	const keysAt = (ts: string) => new Set(kept.filter((e) => e.ts === ts).map(key))
	let outside = synth
	if (firstTs !== undefined) {
		const atFirst = keysAt(firstTs)
		const before = (e: BoardEvent) => e.ts < firstTs || (e.ts === firstTs && !atFirst.has(key(e)))
		const tailFrom = lastTs ?? firstTs
		const atLast = keysAt(tailFrom)
		const after = (e: BoardEvent) => !span.on && (e.ts > tailFrom || (e.ts === tailFrom && !atLast.has(key(e))))
		outside = synth.filter((e) => before(e) || after(e))
	}
	const all = [...outside, ...kept]
	all.sort((a, b) => (a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : 0))
	all.reverse()
	return all.slice(0, limit)
}
