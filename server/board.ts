import {
	CONTEXT_LABEL,
	HIDDEN_TYPES,
	HUMAN_LABEL,
	NO_EPIC,
	compareIds,
	type Board,
	type Comment,
	type ContextDoc,
	type Milestone,
	type Priority,
	type Status,
	type Ticket,
} from '../src/shared/model'

export interface ExportDependency {
	issue_id: string
	depends_on_id: string
	type: string
	created_at?: string
}

export interface ExportComment {
	id: string | number
	issue_id?: string
	author: string
	text: string
	created_at: string
}

export interface ExportRow {
	_type?: string
	id: string
	title: string
	description?: string
	status: string
	priority?: number
	issue_type: string
	assignee?: string
	owner?: string
	created_at: string
	updated_at: string
	started_at?: string
	closed_at?: string
	close_reason?: string
	external_ref?: string
	ephemeral?: boolean
	labels?: string[]
	dependencies?: ExportDependency[]
	comments?: ExportComment[]
}

export interface BoardMeta {
	id: string
	name: string
	workspace: string
}

const PRIORITY: Record<number, Priority> = { 0: 'urgent', 1: 'high', 2: 'none', 3: 'low', 4: 'low' }

export function mapPriority(p: number | undefined): Priority {
	return PRIORITY[p ?? 2] ?? 'none'
}

export function pageStatus(beadsStatus: string, labels: readonly string[], ready: boolean): Status {
	if (beadsStatus === 'closed') return 'done'
	if (labels.includes(HUMAN_LABEL)) return 'needs_human'
	if (beadsStatus === 'in_progress' || beadsStatus === 'hooked') return 'in_progress'
	if (beadsStatus === 'deferred') return 'deferred'
	if (ready) return 'ready'
	return 'blocked'
}

function byCreated(a: ExportRow, b: ExportRow): number {
	if (a.created_at < b.created_at) return -1
	if (a.created_at > b.created_at) return 1
	return compareIds(a.id, b.id)
}

function parentId(r: ExportRow): string | undefined {
	return r.dependencies?.find((d) => d.type === 'parent-child' && d.issue_id === r.id)?.depends_on_id
}

export function isHiddenRow(r: { issue_type: string; ephemeral?: boolean }): boolean {
	return HIDDEN_TYPES.includes(r.issue_type) || r.ephemeral === true
}

export function toBoard(meta: BoardMeta, rows: readonly ExportRow[], readyIds: readonly string[]): Board {
	const kept = rows.filter((r) => !isHiddenRow(r))
	const contextRows = kept.filter((r) => (r.labels ?? []).includes(CONTEXT_LABEL))
	const rest = kept.filter((r) => !(r.labels ?? []).includes(CONTEXT_LABEL))
	const byId = new Map(rest.map((r) => [r.id, r]))

	const parentOf = (r: ExportRow): ExportRow | undefined => {
		const p = parentId(r)
		return p === undefined || p === r.id ? undefined : byId.get(p)
	}

	const frameRows = rest.filter((r) => r.issue_type === 'epic' && parentOf(r) === undefined).sort(byCreated)
	const frameIds = new Set(frameRows.map((r) => r.id))
	const cardRows = rest.filter((r) => !frameIds.has(r.id)).sort(byCreated)
	const cardIds = new Set(cardRows.map((r) => r.id))
	const ready = new Set(readyIds)

	const place = (r: ExportRow): { milestone: string; parent: string | null } => {
		const chain: ExportRow[] = [r]
		const seen = new Set([r.id])
		for (let p = parentOf(r); p !== undefined; p = parentOf(p)) {
			if (seen.has(p.id)) return { milestone: NO_EPIC, parent: null }
			seen.add(p.id)
			chain.push(p)
		}
		const root = chain[chain.length - 1]
		if (frameIds.has(root.id)) {
			const top = chain[chain.length - 2]
			return { milestone: root.id, parent: top.id === r.id ? null : top.id }
		}
		return { milestone: NO_EPIC, parent: root.id === r.id ? null : root.id }
	}

	const tickets: Ticket[] = cardRows.map((r) => {
		const labels = r.labels ?? []
		const { milestone, parent } = place(r)
		const blockers: string[] = []
		for (const d of r.dependencies ?? []) {
			if (d.type !== 'blocks' || d.issue_id !== r.id) continue
			if (cardIds.has(d.depends_on_id) && !blockers.includes(d.depends_on_id)) blockers.push(d.depends_on_id)
		}
		const t: Ticket = {
			id: r.id,
			title: r.title,
			status: pageStatus(r.status, labels, ready.has(r.id)),
			beads_status: r.status,
			type: r.issue_type,
			milestone,
			parent,
			blockers,
			assignee: r.assignee || null,
			labels: [...labels],
			priority: mapPriority(r.priority),
			description: r.description ?? '',
			created_at: r.created_at,
			updated_at: r.updated_at,
		}
		if (r.started_at) t.started_at = r.started_at
		if (r.closed_at) t.closed_at = r.closed_at
		if (r.close_reason) t.close_reason = r.close_reason
		t.comments = (r.comments ?? []).map((c): Comment => ({ id: String(c.id), author: c.author, text: c.text, created_at: c.created_at }))
		return t
	})

	const milestones: Milestone[] = frameRows.map((r) => ({ id: r.id, name: r.title }))
	if (tickets.some((t) => t.milestone === NO_EPIC)) milestones.push({ id: NO_EPIC, name: 'No epic' })

	const context: ContextDoc[] = [...contextRows]
		.sort(byCreated)
		.map((r) => ({ id: r.id, title: r.title, body: r.description ?? '', updated_at: r.updated_at }))

	return {
		id: meta.id,
		name: meta.name,
		workspace: meta.workspace,
		milestones,
		tickets,
		context,
		ready: [...readyIds],
	}
}
