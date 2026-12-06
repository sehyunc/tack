import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { chromium } from 'playwright-core'
import { APP, bdExport, bdJson, bdRun, sleep, startFixture, startServer } from './harness.mjs'

const HIDDEN = new Set(['message', 'event', 'gate', 'molecule'])
const ACTOR = 'diff-test'
const configArg = process.argv[2]
fs.mkdirSync(path.join(APP, 'scripts', 'out'), { recursive: true })

let fails = 0
const ok = (cond, msg) => {
	if (!cond) fails++
	console.log(`${cond ? 'ok  ' : 'FAIL'} ${msg}`)
}
const same = (a, b) => {
	try {
		assert.deepStrictEqual(a, b)
		return true
	} catch {
		return false
	}
}
const diffText = (got, want) => {
	const g = new Set(got)
	const w = new Set(want)
	return `missing [${want.filter((x) => !g.has(x)).slice(0, 8).join(' ')}] extra [${got.filter((x) => !w.has(x)).slice(0, 8).join(' ')}]`
}
const idNum = (id) => {
	const m = /(\d+)$/.exec(id)
	return m ? Number(m[1]) : Number.MAX_SAFE_INTEGER
}
const byCreated = (a, b) => (a.created_at < b.created_at ? -1 : a.created_at > b.created_at ? 1 : idNum(a.id) - idNum(b.id) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))

let server
let browser
let manifestsBefore

function manifests(config) {
	const out = []
	for (const e of JSON.parse(fs.readFileSync(config, 'utf8'))) {
		const root = path.join(typeof e === 'string' ? e : e.path, '.beads', 'embeddeddolt')
		for (const n of fs.existsSync(root) ? fs.readdirSync(root).sort() : []) {
			const f = path.join(root, n, '.dolt', 'noms', 'manifest')
			if (fs.existsSync(f)) out.push(f, fs.readFileSync(f, 'utf8'))
		}
	}
	return out.join('\n')
}
try {
	if (configArg) {
		const config = path.resolve(configArg)
		console.log(`config ${config} (no bd write)`)
		server = await startServer({ port: 5887, config })
		manifestsBefore = manifests(config)
	} else {
		server = await startFixture({ port: 5886 })
		console.log(`fixture ${server.dir}`)
		await enrich(server.workspaces.demo)
	}
	browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', headless: true })
	const boards = await (await fetch(`${server.base}/api/boards`)).json()
	ok(boards.length > 0, `boards: ${boards.map((b) => b.id).join(' ')}`)
	for (const b of boards) await checkBoard(b.id)
	if (manifestsBefore !== undefined) ok(manifests(path.resolve(configArg)) === manifestsBefore, 'no Dolt manifest of the config changed during the test (no bd write)')
} catch (e) {
	fails++
	console.log('FAIL', e.stack ?? e)
	if (server) console.log(server.log().split('\n').slice(-20).join('\n'))
} finally {
	await browser?.close()
	await server?.stop()
}
console.log(fails ? `${fails} FAILED` : 'ALL OK')
process.exit(fails ? 1 : 0)

async function apiBoard(id) {
	const r = await fetch(`${server.base}/api/boards/${id}`)
	if (!r.ok) throw new Error(`GET /api/boards/${id}: ${r.status} ${await r.text()}`)
	return r.json()
}

async function enrich(ws) {
	const t0 = Date.now()
	const q = (...args) => bdRun(ws, ['q', ...args], ACTOR).out.trim()
	const run = (...args) => bdRun(ws, args, ACTOR)
	const epics = bdExport(ws).filter((r) => r.issue_type === 'epic').sort(byCreated)
	const made = {}
	made.orphan = q('Orphan with no epic')
	made.orphanParent = q('Orphan parent')
	made.orphanChild = q('Orphan child', '--parent', made.orphanParent)
	made.deferred = q('Deferred work', '--parent', epics[1].id)
	run('defer', made.deferred)
	made.blockedStatus = q('Blocked status', '--parent', epics[1].id)
	run('update', made.blockedStatus, '--status', 'blocked')
	made.hooked = q('Hooked work', '--parent', epics[2].id)
	run('update', made.hooked, '--status', 'hooked')
	made.pinned = q('Pinned work', '--parent', epics[2].id)
	run('update', made.pinned, '--status', 'pinned')
	made.innerEpic = q('Inner epic', '-t', 'epic', '--parent', epics[3].id)
	made.child = q('Child of inner epic', '--parent', made.innerEpic)
	made.grandchild = q('Grandchild', '--parent', made.child)
	made.message = bdRun(ws, ['create', 'A message', '-t', 'message', '--silent'], ACTOR).out.trim()
	made.humanWork = q('Human in progress', '--parent', epics[0].id)
	run('dep', 'add', made.grandchild, made.orphan)
	run('dep', 'add', made.orphan, epics[4].id)
	run('update', made.humanWork, '--claim')
	run('label', 'add', made.humanWork, 'human')
	console.log(`wrote ${Object.keys(made).length} issues in demo in ${Date.now() - t0} ms: ${Object.entries(made).map(([k, v]) => `${k}=${v}`).join(' ')}`)
	const want = Object.entries(made).filter(([k]) => k !== 'message').map(([, v]) => v)
	const t1 = Date.now()
	for (;;) {
		const b = await apiBoard('demo')
		const ids = new Set(b.tickets.map((t) => t.id))
		const hum = b.tickets.find((t) => t.id === made.humanWork)
		const orphan = b.tickets.find((t) => t.id === made.orphan)
		if (want.every((id) => ids.has(id)) && hum?.status === 'needs_human' && orphan) break
		if (Date.now() - t1 > 15000) throw new Error('the API does not show the bd writes after 15 s')
		await sleep(100)
	}
	console.log(`API shows the writes ${Date.now() - t1} ms after the last write`)
	ok(true, 'enriched demo: no epic, deferred, blocked, hooked, pinned, nested epic, 3-level chain, message, blocks to an epic frame, human in_progress')
	made.frameTarget = epics[4].id
	return made
}

async function checkBoard(id) {
	const board = await apiBoard(id)
	const ws = board.workspace
	console.log(`--- ${id} (${ws})`)
	const rows = bdExport(ws)
	const readyIds = bdJson(ws, ['ready', '--limit', '0']).map((r) => r.id)
	const list = bdJson(ws, ['list', '--all', '--limit', '0'])

	ok(same(board.ready, readyIds), `board.ready = bd ready --limit 0 (${readyIds.length} ids, same order)`)

	const listIds = list.map((r) => r.id)
	const kept = rows.filter((r) => !HIDDEN.has(r.issue_type) && !r.ephemeral)
	const hiddenRows = rows.length - kept.length
	const listKept = list.filter((r) => !HIDDEN.has(r.issue_type) && !r.ephemeral)
	ok(same(new Set(listKept.map((r) => r.id)), new Set(kept.map((r) => r.id))), `bd list --all and bd export hold the same issues (${listKept.length}; hidden in export ${hiddenRows}, in list ${list.length - listKept.length})`)

	const listParent = new Map(list.map((r) => [r.id, r.parent ?? null]))
	const exportParent = new Map(rows.map((r) => [r.id, r.dependencies?.find((d) => d.type === 'parent-child' && d.issue_id === r.id)?.depends_on_id ?? null]))
	const parentMismatch = listIds.filter((x) => exportParent.has(x) && listParent.get(x) !== exportParent.get(x))
	ok(parentMismatch.length === 0, `bd list parent = export parent-child dependency ${parentMismatch.slice(0, 5).join(' ')}`)

	const isContext = (r) => (r.labels ?? []).includes('context')
	const rest = kept.filter((r) => !isContext(r))
	const restById = new Map(rest.map((r) => [r.id, r]))
	const parentOf = (x) => {
		const p = listParent.get(x)
		return p && p !== x && restById.has(p) ? p : null
	}
	const frames = rest.filter((r) => r.issue_type === 'epic' && !parentOf(r.id)).sort(byCreated).map((r) => r.id)
	const frameSet = new Set(frames)
	const cards = rest.filter((r) => !frameSet.has(r.id))
	const cardIds = new Set(cards.map((r) => r.id))
	const contextCount = kept.length - rest.length

	const listCards = listKept.filter((r) => !isContext(r) && !frameSet.has(r.id))
	ok(board.tickets.length === listCards.length, `cards ${board.tickets.length} = bd list --all ${list.length} - hidden ${list.length - listKept.length} - frames ${frames.length} - context ${contextCount} = ${listCards.length}`)
	ok(same(board.tickets.map((t) => t.id), [...cards].sort(byCreated).map((r) => r.id)), `card ids in created_at order ${diffText(board.tickets.map((t) => t.id), cards.map((r) => r.id))}`)
	ok(same(board.context.map((c) => c.id), kept.filter(isContext).sort(byCreated).map((r) => r.id)), `context docs ${contextCount}`)

	const place = (x) => {
		const chain = [x]
		for (let p = parentOf(x); p; p = parentOf(p)) {
			if (chain.includes(p)) return { milestone: 'no-epic', parent: null }
			chain.push(p)
		}
		const root = chain[chain.length - 1]
		if (frameSet.has(root)) return { milestone: root, parent: chain.length > 2 ? chain[chain.length - 2] : null }
		return { milestone: 'no-epic', parent: chain.length > 1 ? root : null }
	}
	const needsNoEpic = cards.some((r) => place(r.id).milestone === 'no-epic')
	ok(same(board.milestones.map((m) => m.id), needsNoEpic ? [...frames, 'no-epic'] : frames), `frames = ${frames.length} top-level epics in created_at order${needsNoEpic ? ' + no-epic' : ''}`)

	const ready = new Set(readyIds)
	const statusOf = (r) => {
		const labels = r.labels ?? []
		if (r.status === 'closed') return 'done'
		if (labels.includes('human')) return 'needs_human'
		if (r.status === 'in_progress' || r.status === 'hooked') return 'in_progress'
		if (r.status === 'deferred') return 'deferred'
		return ready.has(r.id) ? 'ready' : 'blocked'
	}
	const tById = new Map(board.tickets.map((t) => [t.id, t]))
	const wrong = { parent: [], milestone: [], status: [], blockers: [] }
	let blockerDeps = 0
	let ignoredDeps = 0
	for (const r of cards) {
		const t = tById.get(r.id)
		if (!t) continue
		const p = place(r.id)
		if (t.parent !== p.parent) wrong.parent.push(`${r.id}:${t.parent}!=${p.parent}`)
		if (t.milestone !== p.milestone) wrong.milestone.push(`${r.id}:${t.milestone}!=${p.milestone}`)
		if (t.status !== statusOf(r)) wrong.status.push(`${r.id}:${t.status}!=${statusOf(r)}(${r.status})`)
		const want = []
		for (const d of r.dependencies ?? []) {
			if (d.type !== 'blocks' || d.issue_id !== r.id) continue
			if (cardIds.has(d.depends_on_id)) want.push(d.depends_on_id)
			else ignoredDeps++
		}
		const wantSet = [...new Set(want)].sort()
		blockerDeps += wantSet.length
		if (new Set(t.blockers).size !== t.blockers.length || !same([...t.blockers].sort(), wantSet)) wrong.blockers.push(`${r.id}:[${t.blockers}]!=[${wantSet}]`)
	}
	for (const [k, v] of Object.entries(wrong)) ok(v.length === 0, `${k} of every card agrees with bd ${v.slice(0, 5).join(' ')}`)
	const blockerEntries = board.tickets.reduce((n, t) => n + t.blockers.length, 0)
	ok(blockerEntries === blockerDeps, `blocker entries ${blockerEntries} = blocks dependencies between cards ${blockerDeps} (ignored: ${ignoredDeps} to non-cards)`)

	const humanReady = readyIds.filter((x) => tById.has(x) && (restById.get(x)?.labels ?? []).includes('human'))
	const framesReady = readyIds.filter((x) => frameSet.has(x))
	const wantReady = readyIds.filter((x) => !frameSet.has(x) && !humanReady.includes(x))
	const gotReady = board.tickets.filter((t) => t.status === 'ready').sort((a, b) => readyIds.indexOf(a.id) - readyIds.indexOf(b.id)).map((t) => t.id)
	ok(same(gotReady, wantReady), `ready cards ${gotReady.length} = bd ready ${readyIds.length} - frames ${framesReady.length} - human ${humanReady.length} = ${wantReady.length}`)

	const counts = {}
	for (const t of board.tickets) counts[t.status] = (counts[t.status] ?? 0) + 1
	console.log(`     statuses ${JSON.stringify(counts)}; beads ${JSON.stringify(cards.reduce((m, r) => ((m[r.status] = (m[r.status] ?? 0) + 1), m), {}))}`)

	await checkPage(board, blockerEntries)
}

async function checkPage(board, blockerEntries) {
	const context = await browser.newContext({ viewport: { width: 1600, height: 900 } })
	const page = await context.newPage()
	const errors = []
	page.on('pageerror', (e) => errors.push(e.message))
	await page.goto(`${server.base}/b/${board.id}`)
	await page.waitForSelector('body[data-board-ready="true"]', { timeout: 15000 })
	const parents = [...new Set(board.tickets.filter((t) => t.parent).map((t) => t.parent))]
	for (const p of parents) {
		const child = board.tickets.find((t) => t.parent === p)
		await page.locator(`[data-testid="tree-ticket"][data-ticket-id="${child.id}"]`).click()
		await page.waitForSelector('body[data-board-ready="true"]', { timeout: 15000 })
	}
	await page.keyboard.press('Escape')
	await page.evaluate(() => window.__vib.zoomToFit())
	const open = await page.locator('[data-testid="card"][data-open="true"]').count()
	const cardsDrawn = await page.locator('[data-testid="card"]').count()
	const edges = await page.locator('[data-testid="edge"]').count()
	const collapsed = await page.evaluate(() => window.__vib.collapsed().length)
	ok(open === parents.length && collapsed === 0, `page: ${open} of ${parents.length} parents open, ${collapsed} collapsed`)
	ok(cardsDrawn === board.tickets.length, `page: ${cardsDrawn} cards drawn = ${board.tickets.length} tickets`)
	ok(edges === blockerEntries, `page: ${edges} lines drawn = ${blockerEntries} blocker entries`)
	ok(errors.length === 0, `page: no page error ${errors.slice(0, 3).join(' | ')}`)
	await page.screenshot({ path: path.join(APP, 'scripts', 'out', `diff-${board.id}.png`) })
	await context.close()
}
