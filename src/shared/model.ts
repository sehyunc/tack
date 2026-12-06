export const STATUSES = ['blocked', 'ready', 'in_progress', 'needs_human', 'deferred', 'done'] as const
export type Status = (typeof STATUSES)[number]

export const STATUS_NAMES: Record<Status, string> = {
	blocked: 'Blocked',
	ready: 'Ready to start',
	in_progress: 'In Progress',
	needs_human: 'Needs S',
	deferred: 'Deferred',
	done: 'Done',
}

export const PRIORITIES = ['none', 'low', 'medium', 'high', 'urgent'] as const
export type Priority = (typeof PRIORITIES)[number]

export const HUMAN_LABEL = 'human'
export const CONTEXT_LABEL = 'context'
export const NO_EPIC = 'no-epic'
export const HIDDEN_TYPES: readonly string[] = ['message', 'event', 'gate', 'molecule']

export interface Milestone {
	id: string
	name: string
}

export interface Ticket {
	id: string
	title: string
	status: Status
	beads_status: string
	type: string
	milestone: string
	parent: string | null
	blockers: string[]
	assignee: string | null
	labels: string[]
	priority: Priority
	description: string
	created_at: string
	updated_at: string
	started_at?: string
	closed_at?: string
	close_reason?: string
	comments?: Comment[]
}

export interface Comment {
	id: string
	author: string
	text: string
	created_at: string
}

export interface ContextDoc {
	id: string
	title: string
	body: string
	updated_at: string
}

export interface Board {
	id: string
	name: string
	workspace: string
	milestones: Milestone[]
	tickets: Ticket[]
	context: ContextDoc[]
	ready: string[]
}

export type EventKind = 'created' | 'started' | 'comment' | 'closed' | 'human' | 'status' | 'blocker_added' | 'blocker_removed' | 'deleted'

export interface BoardEvent {
	id: string
	ts: string
	board: string
	kind: EventKind
	ticket: string
	title: string
	actor?: string
	text?: string
	from?: Status
	to?: Status
	other?: string
	synthetic?: true
}

export interface MilestoneProgress {
	id: string
	name: string
	percent: number
	total: number
	done: number
}

export function milestoneProgress(board: Board, m: Milestone): MilestoneProgress {
	const ts = board.tickets.filter((t) => t.milestone === m.id)
	const done = ts.filter((t) => t.status === 'done').length
	const total = ts.length
	const percent = total === 0 ? 0 : Math.round((100 * done) / total)
	return { id: m.id, name: m.name, percent, total, done }
}

export function progressText(p: { percent: number; total: number }): string {
	return `${p.percent}% • ${p.total} ${p.total === 1 ? 'issue' : 'issues'}`
}

export function statusCounts(board: Board): Record<Status, number> {
	const out = Object.fromEntries(STATUSES.map((s) => [s, 0])) as Record<Status, number>
	for (const t of board.tickets) out[t.status] = (out[t.status] ?? 0) + 1
	return out
}

export function blocksOf(board: Board, id: string): string[] {
	return board.tickets.filter((t) => t.blockers.includes(id)).map((t) => t.id)
}

export function childrenOf(board: Board, id: string): string[] {
	return board.tickets.filter((t) => t.parent === id).map((t) => t.id)
}

export function blockedBy(board: Board, t: Ticket): string[] {
	const byId = new Map(board.tickets.map((x) => [x.id, x]))
	const open = (ids: string[]) => ids.filter((x) => byId.get(x)?.status !== 'done')
	const out = open(t.blockers)
	const p = t.parent ? byId.get(t.parent) : undefined
	if (p) for (const x of open(p.blockers)) if (!out.includes(x)) out.push(x)
	return out
}

export function idNumber(id: string): number {
	const m = /(\d+)$/.exec(id)
	return m ? Number(m[1]) : Number.MAX_SAFE_INTEGER
}

export function compareIds(a: string, b: string): number {
	const d = idNumber(a) - idNumber(b)
	if (d !== 0) return d
	return a < b ? -1 : a > b ? 1 : 0
}

export function ticketPrompt(board: Board, id: string): string {
	const byId = new Map(board.tickets.map((t) => [t.id, t]))
	const t = byId.get(id)
	if (!t) throw new Error(`Unknown ticket ${id}`)
	const ms = board.milestones.find((m) => m.id === t.milestone)
	const ref = (rid: string) => `- ${rid}: ${byId.get(rid)?.title ?? '(unknown)'}`
	const blocks = blocksOf(board, id)
	const children = childrenOf(board, id)
	const lines: string[] = []
	lines.push(`# ${t.id}: ${t.title}`)
	lines.push('')
	lines.push(`Board: ${board.name} (${board.id})`)
	lines.push(`Beads workspace: ${board.workspace}`)
	lines.push(`Status: ${STATUS_NAMES[t.status]}`)
	lines.push(`Milestone: ${ms?.name ?? t.milestone}`)
	if (t.parent) lines.push(`Parent: ${t.parent}: ${byId.get(t.parent)?.title ?? ''}`)
	if (t.priority !== 'none') lines.push(`Priority: ${t.priority}`)
	if (t.assignee) lines.push(`Assignee: ${t.assignee}`)
	if (t.labels.length) lines.push(`Labels: ${t.labels.join(', ')}`)
	if (t.close_reason) lines.push(`Close reason: ${t.close_reason}`)
	lines.push('')
	lines.push('## Description')
	lines.push(t.description.trim() ? t.description : '(no description)')
	lines.push('')
	lines.push('## Depends on')
	lines.push(...(t.blockers.length ? t.blockers.map(ref) : ['- none']))
	lines.push('')
	lines.push('## Blocks')
	lines.push(...(blocks.length ? blocks.map(ref) : ['- none']))
	if (children.length) {
		lines.push('')
		lines.push('## Sub-issues')
		lines.push(...children.map(ref))
	}
	if (t.comments?.length) {
		lines.push('')
		lines.push('## Comments')
		for (const c of t.comments) lines.push(`- ${c.author} (${c.created_at}): ${c.text.replace(/\n/g, '\n  ')}`)
	}
	lines.push('')
	return lines.join('\n')
}

export function isReady(_b: Board, t: Ticket): boolean {
	return t.status === 'ready'
}

export function workOrder(b: Board) {
	const at = new Map(b.ready.map((id, i) => [id, i]))
	const rank = (t: Ticket) => at.get(t.id) ?? Number.MAX_SAFE_INTEGER
	return (x: Ticket, y: Ticket) => rank(x) - rank(y) || compareIds(x.id, y.id)
}
