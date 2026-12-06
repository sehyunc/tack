import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

export const bdEnv = { ...process.env, BEADS_ACTOR: process.env.BEADS_ACTOR || 'tack-migration', BD_DISABLE_METRICS: '1', DO_NOT_TRACK: '1', BD_NON_INTERACTIVE: '1' }

const STATUS_MAP = {
	done: 'closed',
	in_progress: 'in_progress',
	in_review: 'in_progress',
	needs_human: 'open',
	backlog: 'open',
	ready: 'open',
}

const PRIORITY_MAP = { urgent: 0, high: 1, medium: 2, none: 2, low: 3 }

const COMPUTED_FIELDS = ['_type', 'labels', 'dependencies', 'comments', 'dependency_count', 'dependent_count', 'comment_count']

export function bd(workspace, args, { readonly = false } = {}) {
	const full = ['-C', workspace, ...(readonly ? ['--readonly'] : []), ...args]
	const r = spawnSync('bd', full, { encoding: 'utf8', env: bdEnv, maxBuffer: 1 << 28 })
	if (r.error) throw r.error
	if (r.status !== 0) throw new Error(`bd ${full.join(' ')} failed (${r.status}): ${(r.stderr || r.stdout).trim()}`)
	return r.stdout
}

export function exportRows(workspace) {
	return bd(workspace, ['export'], { readonly: true })
		.split('\n')
		.filter((l) => l.trim())
		.map((l) => JSON.parse(l))
		.filter((r) => r._type === undefined || r._type === 'issue')
}

export function countByStatus(rows) {
	const by_status = {}
	for (const r of rows) by_status[r.status] = (by_status[r.status] || 0) + 1
	return { total: rows.length, by_status: Object.fromEntries(Object.entries(by_status).sort()) }
}

export function workspacePrefix(workspace, rows) {
	const out = bd(workspace, ['config', 'get', 'issue_prefix'], { readonly: true }).trim()
	if (out && !/\(not set\)/.test(out) && /^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(out)) {
		return { prefix: out, source: 'bd config get issue_prefix' }
	}
	const first = rows.map((r) => r.id).sort()[0]
	if (first && first.lastIndexOf('-') > 0) return { prefix: first.slice(0, first.lastIndexOf('-')), source: `existing issue id ${first}` }
	throw new Error(`cannot find the issue prefix of ${workspace}`)
}

export const ticketRef = (t) => `tack-${t.id}`
export const milestoneRef = (board, m) => `tack-ms-${board.id}-${m.id}`
export const contextRef = (board, c) => `tack-ctx-${board.id}-${c.id}`

const ms = (iso) => Date.parse(iso)
const iso = (n) => new Date(n).toISOString().replace('.000Z', 'Z')

const GRAPH_TYPES = new Set(['parent-child', 'blocks'])
const ownDeps = (row) => (row.dependencies || []).filter((d) => d.issue_id === row.id)
const depKey = (d) => `${d.type} ${d.depends_on_id}`
const commentKey = (c) => `${c.author}\u0000${ms(c.created_at)}\u0000${c.text}`

function parentOf(row) {
	return ownDeps(row).find((d) => d.type === 'parent-child')?.depends_on_id ?? null
}

function guardDependencies(rows, items, mapped, warnings) {
	const edges = new Map()
	const parent = new Map()
	const addEdge = (from, d) => {
		if (!edges.has(from)) edges.set(from, new Set())
		edges.get(from).add(d.depends_on_id)
		if (d.type === 'parent-child' && !parent.has(from)) parent.set(from, d.depends_on_id)
	}
	for (const r of rows) for (const d of ownDeps(r)) if (GRAPH_TYPES.has(d.type)) addEdge(r.id, d)
	const reaches = (from, to) => {
		const seen = new Set()
		const stack = [from]
		while (stack.length) {
			const x = stack.pop()
			if (x === to) return true
			if (seen.has(x)) continue
			seen.add(x)
			for (const y of edges.get(x) || []) stack.push(y)
		}
		return false
	}
	const isAncestor = (anc, id) => {
		const seen = new Set()
		for (let x = parent.get(id); x !== undefined && !seen.has(x); x = parent.get(x)) {
			if (x === anc) return true
			seen.add(x)
		}
		return false
	}
	const label = new Map(items.map((it) => [it.id, it.kind === 'ticket' ? `${it.src.id} (${it.id})` : `${it.ref} (${it.id})`]))
	const name = (id) => label.get(id) || id
	for (const type of ['parent-child', 'blocks']) {
		for (const it of items) {
			const row = mapped.get(it.id)
			if (!row.dependencies) continue
			const have = new Set(it.existing ? ownDeps(it.existing).map(depKey) : [])
			const hasParent = it.existing ? parentOf(it.existing) !== null : false
			row.dependencies = row.dependencies.filter((d) => {
				if (d.type !== type || have.has(depKey(d)) || (type === 'parent-child' && hasParent)) return true
				let why = null
				if (d.depends_on_id === it.id) why = 'is the ticket itself'
				else if (type === 'blocks' && isAncestor(d.depends_on_id, it.id)) why = 'is an ancestor of the ticket (its parent, a higher parent or its epic)'
				else if (reaches(d.depends_on_id, it.id)) why = 'would make a dependency cycle'
				if (why) {
					warnings.push(`${name(it.id)}: ${type === 'blocks' ? 'blocker' : 'parent'} ${name(d.depends_on_id)} ${why}; bd rejects it, skipped`)
					return false
				}
				addEdge(it.id, d)
				return true
			})
			if (!row.dependencies.length) delete row.dependencies
		}
	}
}

function newTicketId(board, t, prefix) {
	const dash = t.id.lastIndexOf('-')
	const samePrefix = board.prefix && board.prefix.toLowerCase() === prefix.toLowerCase()
	if (samePrefix && dash > 0 && t.id.slice(0, dash).toLowerCase() === board.prefix.toLowerCase()) return `${prefix}-${t.id.slice(dash + 1)}`
	return `${prefix}-${t.id.toLowerCase().replace(/-/g, '')}`
}

export function planRows(board, rows, prefix) {
	const byRef = new Map()
	const warnings = []
	for (const r of [...rows].sort((a, b) => ms(a.created_at) - ms(b.created_at) || a.id.localeCompare(b.id))) {
		if (!r.external_ref) continue
		if (byRef.has(r.external_ref)) warnings.push(`external_ref ${r.external_ref} is on ${byRef.get(r.external_ref).id} and ${r.id}; using ${byRef.get(r.external_ref).id}`)
		else byRef.set(r.external_ref, r)
	}
	const existingIds = new Set(rows.map((r) => r.id))
	const tickets = board.tickets || []
	const milestones = board.milestones || []
	const contexts = board.context || []

	for (const t of tickets) if (!(t.status in STATUS_MAP)) throw new Error(`ticket ${t.id} has unknown status ${t.status}`)

	const items = []
	const take = (ref, freshId) => {
		const existing = byRef.get(ref) || null
		const id = existing ? existing.id : freshId
		if (!existing && existingIds.has(id)) throw new Error(`id ${id} for ${ref} already exists in the workspace with external_ref ${rows.find((r) => r.id === id).external_ref ?? '(none)'}`)
		return { id, existing }
	}

	const ticketIds = new Map()
	const ticketItems = tickets.map((t) => {
		const it = take(ticketRef(t), newTicketId(board, t, prefix))
		ticketIds.set(t.id, it.id)
		return { kind: 'ticket', src: t, ref: ticketRef(t), ...it }
	})
	const epicIds = new Map()
	const epicItems = milestones.map((m) => {
		const it = take(milestoneRef(board, m), `${prefix}-ms-${board.id}-${m.id}`)
		epicIds.set(m.id, it.id)
		return { kind: 'epic', src: m, ref: milestoneRef(board, m), ...it }
	})
	const contextItems = contexts.map((c) => ({ kind: 'context', src: c, ref: contextRef(board, c), ...take(contextRef(board, c), `${prefix}-ctx-${board.id}-${c.id}`) }))
	items.push(...epicItems, ...contextItems, ...ticketItems)

	const seen = new Map()
	for (const it of items) {
		if (seen.has(it.id)) throw new Error(`two board items map to the id ${it.id}: ${seen.get(it.id)} and ${it.ref}`)
		seen.set(it.id, it.ref)
	}

	const created = tickets.map((t) => ms(t.created_at)).filter(Number.isFinite)
	const updated = [...tickets.map((t) => ms(t.updated_at)), ...contexts.map((c) => ms(c.updated_at))].filter(Number.isFinite)
	const base = created.length ? Math.min(...created) : updated.length ? Math.min(...updated) : 0

	const mapped = new Map()
	milestones.forEach((m, k) => {
		const own = tickets.filter((t) => t.milestone === m.id)
		const createdAt = iso(base - (milestones.length - k) * 1000)
		const row = {
			id: epicIds.get(m.id),
			title: m.name,
			issue_type: 'epic',
			status: 'open',
			priority: 2,
			created_at: createdAt,
			updated_at: iso(Math.max(ms(createdAt), ...own.map((t) => ms(t.updated_at || t.created_at)).filter(Number.isFinite))),
			external_ref: milestoneRef(board, m),
		}
		if (own.length && own.every((t) => t.status === 'done')) {
			row.status = 'closed'
			row.closed_at = iso(Math.max(...own.map((t) => ms(t.closed_at || t.updated_at))))
			row.close_reason = 'all tickets done'
		}
		mapped.set(row.id, row)
	})
	contexts.forEach((c, j) => {
		const row = {
			id: contextItems[j].id,
			title: c.title,
			issue_type: 'task',
			status: 'pinned',
			priority: 2,
			created_at: iso(base - 86400000 + j * 1000),
			updated_at: c.updated_at || iso(base),
			external_ref: contextRef(board, c),
			labels: ['context'],
		}
		if (c.body) row.description = c.body
		mapped.set(row.id, row)
	})
	for (const t of tickets) {
		const id = ticketIds.get(t.id)
		const row = {
			id,
			title: t.title,
			issue_type: 'task',
			status: STATUS_MAP[t.status],
			priority: PRIORITY_MAP[t.priority] ?? 2,
			created_at: t.created_at,
			updated_at: t.updated_at || t.created_at,
			external_ref: ticketRef(t),
		}
		if (t.description) row.description = t.description
		if (t.assignee) row.assignee = t.assignee
		if (t.started_at) row.started_at = t.started_at
		else if (row.status === 'in_progress') row.started_at = row.updated_at
		if (t.status === 'done') {
			row.closed_at = t.closed_at || row.updated_at
			if (t.close_reason) row.close_reason = t.close_reason
		}
		const labels = [...(t.labels || [])]
		if (t.status === 'needs_human') labels.push('human')
		if (labels.length) row.labels = [...new Set(labels)]
		const deps = []
		const parentId = t.parent ? ticketIds.get(t.parent) : null
		if (t.parent && !parentId) warnings.push(`ticket ${t.id}: parent ${t.parent} is not on the board`)
		const parentTarget = parentId || epicIds.get(t.milestone) || null
		if (!parentId && t.milestone && !epicIds.has(t.milestone)) warnings.push(`ticket ${t.id}: milestone ${t.milestone} is not on the board`)
		if (parentTarget) deps.push({ issue_id: id, depends_on_id: parentTarget, type: 'parent-child', created_at: t.created_at })
		for (const b of new Set(t.blockers || [])) {
			const target = ticketIds.get(b)
			if (!target) warnings.push(`ticket ${t.id}: blocker ${b} is not on the board`)
			else deps.push({ issue_id: id, depends_on_id: target, type: 'blocks', created_at: t.created_at })
		}
		if (deps.length) row.dependencies = deps
		if (t.comments?.length) row.comments = t.comments.map((c) => ({ author: c.author, text: c.text, created_at: c.created_at }))
		mapped.set(id, row)
	}

	guardDependencies(rows, items, mapped, warnings)

	const out = []
	let existing_matched = 0
	let unchanged = 0
	for (const it of items) {
		const row = mapped.get(it.id)
		if (!it.existing) {
			out.push(row)
			continue
		}
		existing_matched++
		const e = it.existing
		const hasParent = parentOf(e) !== null
		const newer = ms(row.updated_at) > ms(e.updated_at)
		const eLabels = new Set(e.labels || [])
		const eDeps = new Set(ownDeps(e).map(depKey))
		const eComments = new Set((e.comments || []).map(commentKey))
		const labels = newer ? (row.labels || []).filter((l) => !eLabels.has(l)) : []
		const deps = (row.dependencies || []).filter((d) => (d.type !== 'parent-child' || !hasParent) && !eDeps.has(depKey(d)))
		const comments = (row.comments || []).filter((c) => !eComments.has(commentKey(c)))
		if (!newer && !labels.length && !deps.length && !comments.length) {
			unchanged++
			continue
		}
		const next = newer ? { ...row } : { ...e }
		for (const f of COMPUTED_FIELDS) delete next[f]
		if (labels.length) next.labels = labels
		if (deps.length) next.dependencies = deps
		if (comments.length) next.comments = comments
		out.push(next)
	}
	return { rows: out, existing_matched, unchanged, warnings }
}

const KNOWN_IMPORT_KEYS = new Set(['created', 'ids', 'schema_version', 'source', 'skipped', 'skipped_dependencies', 'stale_skipped_ids', 'tie_kept_local_ids', 'updated_issues'])

function checkImport(rows, after, result, warnings) {
	const byId = new Map(after.map((r) => [r.id, r]))
	const reasons = (result.skipped_dependencies || []).map(String)
	if (result.skipped) warnings.push(`bd import skipped ${result.skipped} rows`)
	for (const [k, v] of Object.entries(result)) {
		if (KNOWN_IMPORT_KEYS.has(k) || !/skip|fail|error|reject|invalid/i.test(k)) continue
		if (v && (!Array.isArray(v) || v.length) && (typeof v !== 'object' || Object.keys(v).length)) warnings.push(`bd import ${k}: ${JSON.stringify(v)}`)
	}
	const missing = []
	for (const r of rows) {
		const a = byId.get(r.id)
		if (!a) {
			missing.push(r.id)
			warnings.push(`${r.id} (${r.external_ref}) is not in beads after bd import`)
			continue
		}
		const deps = new Set(ownDeps(a).map(depKey))
		for (const d of r.dependencies || []) {
			if (deps.has(depKey(d))) continue
			const why = reasons.find((s) => s.startsWith(`${r.id} -> ${d.depends_on_id}:`))
			warnings.push(`${r.id}: bd import did not add the ${d.type} dependency on ${d.depends_on_id}${why ? ` (${why.slice(why.indexOf(':') + 1).trim()})` : ''}`)
		}
		const labels = new Set(a.labels || [])
		for (const l of r.labels || []) if (!labels.has(l)) warnings.push(`${r.id}: bd import did not add the label ${l}`)
		const comments = new Set((a.comments || []).map(commentKey))
		for (const c of r.comments || []) if (!comments.has(commentKey(c))) warnings.push(`${r.id}: bd import did not add the comment by ${c.author} at ${c.created_at}`)
	}
	const planned = new Set(rows.flatMap((r) => (r.dependencies || []).map((d) => `${r.id} -> ${d.depends_on_id}:`)))
	for (const s of reasons) if (![...planned].some((p) => s.startsWith(p))) warnings.push(`bd import skipped dependency ${s}`)
	return missing
}

export function migrate(boardJsonPath, workspace) {
	const t0 = performance.now()
	const ws = path.resolve(workspace)
	if (!fs.existsSync(path.join(ws, '.beads')) || !fs.statSync(path.join(ws, '.beads')).isDirectory()) {
		throw new Error(`${ws} has no .beads folder; run bd init there first`)
	}
	const board = JSON.parse(fs.readFileSync(boardJsonPath, 'utf8'))
	const before = exportRows(ws)
	const { prefix, source } = workspacePrefix(ws, before)
	const { rows, existing_matched, unchanged, warnings } = planRows(board, before, prefix)
	let importResult = {}
	let import_exit = null
	if (rows.length) {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tack-to-beads-'))
		try {
			const file = path.join(dir, `${board.id}.jsonl`)
			fs.writeFileSync(file, rows.map((r) => JSON.stringify(r)).join('\n') + '\n')
			const r = spawnSync('bd', ['-C', ws, 'import', file, '--json'], { encoding: 'utf8', env: bdEnv, maxBuffer: 1 << 28 })
			if (r.error) throw r.error
			import_exit = r.status
			try {
				importResult = JSON.parse(r.stdout)
			} catch {
				warnings.push(`bd import printed no JSON: ${r.stdout.trim().split('\n')[0] || '(empty)'}`)
			}
			if (r.status !== 0) warnings.push(`bd import exited ${r.status}: ${(r.stderr || r.stdout).trim().split('\n').slice(0, 3).join(' | ')}`)
		} finally {
			fs.rmSync(dir, { recursive: true, force: true })
		}
	}
	const after = rows.length ? exportRows(ws) : before
	const missing_rows = rows.length ? checkImport(rows, after, importResult, warnings) : []
	const beforeIds = new Set(before.map((r) => r.id))
	const created = after.map((r) => r.id).filter((id) => !beforeIds.has(id)).sort((a, b) => a.localeCompare(b, 'en', { numeric: true }))
	return {
		board: board.id,
		workspace: ws,
		prefix,
		prefix_source: source,
		before: countByStatus(before),
		after: countByStatus(after),
		created,
		created_count: created.length,
		existing_matched,
		rows_written: rows.length,
		unchanged,
		import_exit,
		missing_rows,
		stale_skipped: importResult.stale_skipped_ids || [],
		events_journal: bd(ws, ['config', 'get', 'events-journal'], { readonly: true }).trim() === 'true',
		warnings,
		ms: Math.round(performance.now() - t0),
	}
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
	const [boardPath, workspace] = process.argv.slice(2)
	if (!boardPath || !workspace) {
		console.error('usage: node scripts/tack-to-beads.mjs <tack-board.json> <beads-workspace>')
		process.exit(2)
	}
	try {
		const report = migrate(boardPath, workspace)
		console.log(JSON.stringify(report, null, '\t'))
		if (report.missing_rows.length || (report.import_exit ?? 0) !== 0) {
			console.error(`bd import did not write ${report.missing_rows.length} planned rows${report.missing_rows.length ? `: ${report.missing_rows.join(' ')}` : ''}; exit ${report.import_exit}`)
			process.exit(1)
		}
	} catch (e) {
		console.error(e.message)
		process.exit(1)
	}
}
