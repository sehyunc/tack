import fs from 'node:fs'
import path from 'node:path'
import { chromium } from 'playwright-core'
import { layout } from '../dist-layout/layout.mjs'
import { STATUSES, STATUS_NAMES, blocksOf, milestoneProgress, progressText, statusCounts, ticketPrompt } from '../src/shared/model.ts'
import { APP, bdRun, sleep, startFixture } from './harness.mjs'

const port = Number(process.argv[2] ?? 5885)
const outDir = path.join(APP, 'scripts', 'out')
fs.mkdirSync(outDir, { recursive: true })
const BOARD = 'with-children'
const fixture = JSON.parse(fs.readFileSync(path.join(APP, 'scripts', 'fixtures', `${BOARD}.json`), 'utf8'))

let fails = 0
const ok = (cond, msg) => {
	if (!cond) fails++
	console.log(`${cond ? 'ok  ' : 'FAIL'} ${msg}`)
}

async function until(fn, ms = 5000) {
	const t0 = Date.now()
	while (Date.now() - t0 < ms) {
		if (await fn()) return Date.now() - t0
		await sleep(50)
	}
	return -1
}

const fx = await startFixture({ port })
const base = fx.base
const ws = fx.workspaces[BOARD]
let browser
try {
	browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', headless: true })
	await run()
} catch (e) {
	fails++
	console.log('FAIL', e.stack ?? e)
	console.log(fx.log().split('\n').slice(-20).join('\n'))
} finally {
	await browser?.close()
	await fx.stop()
}
console.log(fails ? `${fails} FAILED` : 'ALL OK')
process.exit(fails ? 1 : 0)

async function run() {
	const api = async (p) => (await fetch(`${base}${p}`)).json()
	const getBoard = () => api(`/api/boards/${BOARD}`)

	const context = await browser.newContext({ viewport: { width: 1600, height: 1000 } })
	await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: base })
	const page = await context.newPage()
	const outside = []
	const nonGet = []
	page.on('request', (r) => {
		const u = r.url()
		if (!u.startsWith(base) && !u.startsWith('data:') && !u.startsWith('blob:')) outside.push(u)
		if (r.method() !== 'GET') nonGet.push(`${r.method()} ${u}`)
	})
	page.on('pageerror', (e) => console.log('PAGE ERROR', e.message))
	page.on('console', (m) => {
		if (m.type() === 'error') console.log('console error:', m.text())
	})

	const ready = () => page.waitForSelector('body[data-board-ready="true"]', { timeout: 10000 })
	const card = (id) => page.locator(`[data-testid="card"][data-ticket-id="${id}"]`)
	const edge = (from, to) => page.locator(`[data-testid="edge"][data-from="${from}"][data-to="${to}"]`)

	await page.goto(`${base}/b/${BOARD}`)
	await ready()
	await page.evaluate(() => window.__vib.zoomToFit())
	const board = await getBoard()
	const boards = await api('/api/boards')
	const tops = board.tickets.filter((t) => !t.parent)
	const parents = [...new Set(board.tickets.filter((t) => t.parent).map((t) => t.parent))]
	const msByName = new Map(board.milestones.map((m) => [m.name, m.id]))
	const msId = (fixtureMs) => msByName.get(fixture.milestones.find((m) => m.id === fixtureMs).name)

	ok((await page.locator('[data-testid="card"]').count()) === tops.length, `cards = ${tops.length} top-level`)
	ok((await page.locator('[data-testid="milestone"]').count()) === board.milestones.length, `milestone frames = ${board.milestones.length}`)
	const m0 = fixture.milestones[0]
	const m0Tickets = fixture.tickets.filter((t) => t.milestone === m0.id)
	const m0Text = progressText({ percent: Math.round((100 * m0Tickets.filter((t) => t.status === 'done').length) / m0Tickets.length), total: m0Tickets.length })
	ok(m0Text === progressText(milestoneProgress(board, board.milestones[0])), `fixture footer ${m0Text} = API footer`)
	const m0Foot = await page.locator(`[data-testid="milestone"][data-milestone-id="${msId(m0.id)}"] [data-testid="milestone-progress"]`).textContent()
	ok(m0Foot.includes(m0Text), `${msId(m0.id)} footer: ${m0Foot}`)
	const closedLayout = layout({
		milestones: board.milestones.map((m) => ({ id: m.id })),
		tickets: board.tickets.map((t) => ({ id: t.id, milestone: t.milestone, parent: t.parent, blockers: t.blockers })),
		open: [],
	})
	const edgeCount = await page.locator('[data-testid="edge"]').count()
	ok(edgeCount === closedLayout.edges.length && edgeCount > 20, `edges: ${edgeCount} = layout ${closedLayout.edges.length}`)
	ok((await page.locator('[data-testid="task-list"]').count()) === 1, 'task list')
	ok((await page.locator('[data-testid="status-count"]').count()) === 6, '6 status counts')
	const counts = statusCounts(board)
	for (const s of STATUSES) {
		const text = await page.locator(`[data-testid="status-count"][data-status="${s}"]`).textContent()
		ok(text.trim() === `${counts[s]} ${STATUS_NAMES[s]}`, `status count ${s}: ${text.trim()}`)
	}
	ok((await page.locator('[data-testid="task-row"]').count()) === board.tickets.length, `task rows = ${board.tickets.length}`)
	ok((await page.locator('[data-testid="board-link"]').count()) === boards.length, `board links = ${boards.length}`)
	ok((await page.locator('[data-testid="tree-milestone"]').count()) === board.milestones.length, 'tree milestones')
	ok((await page.locator('[data-testid="tree-ticket"]').count()) === board.tickets.length, 'tree tickets')
	ok(parents.includes('MA-40') && (await card('MA-40').getAttribute('data-open')) === 'false', 'parent MA-40 starts closed')
	ok((await card('MA-1').getAttribute('data-open')) === null, 'no data-open on non-parent')
	ok((await page.locator('[data-testid="status-control"]').count()) === 0, 'no status control')
	await page.screenshot({ path: `${outDir}/01-board.png` })

	async function checkBoxes(b, open, label) {
		const L = layout({
			milestones: b.milestones.map((m) => ({ id: m.id })),
			tickets: b.tickets.map((t) => ({ id: t.id, milestone: t.milestone, parent: t.parent, blockers: t.blockers })),
			open,
		})
		const dom = await page.evaluate(() => {
			const r = {}
			for (const el of document.querySelectorAll('[data-testid="card"]')) {
				const x = el.getBoundingClientRect()
				r['c:' + el.getAttribute('data-ticket-id')] = [x.x, x.y, x.width, x.height]
			}
			for (const el of document.querySelectorAll('[data-testid="milestone"]')) {
				const x = el.getBoundingClientRect()
				r['f:' + el.getAttribute('data-milestone-id')] = [x.x, x.y, x.width, x.height]
			}
			return r
		})
		const anyKey = Object.keys(L.cards)[0]
		const ref = L.cards[anyKey]
		const d0 = dom['c:' + anyKey]
		const z = d0[2] / ref.w
		let worst = 0
		for (const [k, v] of Object.entries(dom)) {
			const [kind, id] = [k.slice(0, 1), k.slice(2)]
			const lb = kind === 'c' ? L.cards[id] : L.frames[id]
			if (!lb) {
				worst = Infinity
				continue
			}
			const dx = v[0] / z - d0[0] / z - (lb.x - ref.x)
			const dy = v[1] / z - d0[1] / z - (lb.y - ref.y)
			const dw = v[2] / z - lb.w
			const dh = v[3] / z - lb.h
			worst = Math.max(worst, Math.abs(dx), Math.abs(dy), Math.abs(dw), Math.abs(dh))
		}
		ok(worst <= 1 && Object.keys(dom).length === Object.keys(L.cards).length + Object.keys(L.frames).length, `${label}: DOM boxes = layout (max diff ${worst.toFixed(3)})`)
	}
	await page.evaluate(() => window.__vib.setZoom(1))
	await checkBoxes(board, [], 'closed')

	await page.evaluate(() => window.__vib.zoomToTicket('MA-40', 1))
	await card('MA-40').hover()
	ok((await card('MA-40').locator('[data-testid="link-handle"]').count()) === 0, 'no link handle on hover')
	ok((await page.locator('[data-testid="link-handle"]').count()) === 0, 'no link handle on the page')
	await card('MA-40').locator('[data-testid="card-toggle"]').click()
	await ready()
	const kids40 = board.tickets.filter((t) => t.parent === 'MA-40').length
	ok((await card('MA-40').getAttribute('data-open')) === 'true', 'toggle opens parent')
	ok((await page.locator('[data-testid="card"][data-parent-id="MA-40"]').count()) === kids40, `children visible: ${kids40}`)
	await page.mouse.move(5, 500)
	await page.screenshot({ path: `${outDir}/02-open-parent.png` })
	await checkBoxes(board, ['MA-40'], 'MA-40 open')
	const hiddenChild = board.tickets.find((t) => t.parent === 'MA-39' && board.tickets.some((x) => x.blockers.includes(t.id)))
	ok(hiddenChild && (await page.locator(`[data-testid="edge"][data-from="${hiddenChild.id}"]`).count()) >= 1, `edge of closed child ${hiddenChild?.id} carries its real id`)

	await page.evaluate(() => window.__vib.zoomToTicket('MA-10', 0.8))
	await card('MA-10').hover()
	await sleep(150)
	ok((await card('MA-10').getAttribute('data-highlight')) === 'source', 'hover source')
	const linked = await page.locator('[data-testid="card"][data-highlight="linked"]').count()
	const on = await page.locator('[data-testid="edge"][data-highlight="on"]').count()
	const dim = await page.locator('[data-testid="edge"][data-highlight="dim"]').count()
	ok(linked > 0 && on > 0 && dim > 0, `hover linked=${linked} on=${on} dim=${dim}`)
	ok((await page.locator('[data-testid="edge"][data-highlight="none"]').count()) === 0, 'no none edges while hover')
	await page.screenshot({ path: `${outDir}/03-hover.png` })
	await page.mouse.move(5, 500)
	await sleep(150)
	ok((await page.locator('[data-testid="card"][data-highlight="none"]').count()) === (await page.locator('[data-testid="card"]').count()), 'no hover: all none')

	const t10 = board.tickets.find((t) => t.id === 'MA-10')
	await card('MA-10').click()
	await page.waitForSelector('[data-testid="ticket-panel"][data-ticket-id="MA-10"]')
	ok((await card('MA-10').getAttribute('data-selected')) === 'true', 'selected attr')
	ok((await page.locator('[data-testid="ticket-status"]').getAttribute('data-status')) === t10.status, `ticket status chip ${t10.status}`)
	ok((await page.locator('[data-testid="depends-on"] [data-testid="ref"]').count()) === t10.blockers.length, `depends-on list ${t10.blockers.length}`)
	ok((await page.locator('[data-testid="blocks"] [data-testid="ref"]').count()) === blocksOf(board, 'MA-10').length, `blocks list ${blocksOf(board, 'MA-10').length}`)
	ok((await page.locator(`[data-testid="part-of"] [data-testid="ref"][data-milestone-id="${t10.milestone}"]`).count()) === 1, `part-of ${t10.milestone}`)
	await page.screenshot({ path: `${outDir}/04-selected.png` })

	await page.locator('[data-testid="copy-prompt"]').click()
	await sleep(200)
	const clip = await page.evaluate(() => navigator.clipboard.readText())
	ok(clip === ticketPrompt(await getBoard(), 'MA-10'), 'clipboard equals ticketPrompt of the API board')

	await page.keyboard.press('Escape')
	await page.waitForSelector('[data-testid="task-list"]')
	ok(true, 'Escape shows task list')
	await card('MA-10').click()
	await page.waitForSelector('[data-testid="ticket-panel"]')
	const canvasBox = await page.locator('.tl-canvas').boundingBox()
	const emptyPoint = await page.evaluate((box) => {
		for (let y = box.y + box.height - 120; y > box.y + 80; y -= 40)
			for (let x = box.x + 30; x < box.x + box.width - 30; x += 40)
				if (document.elementFromPoint(x, y)?.classList.contains('tl-background')) return { x, y }
		return null
	}, canvasBox)
	ok(emptyPoint !== null, 'the canvas has an empty point')
	await page.mouse.click(emptyPoint.x, emptyPoint.y)
	await sleep(200)
	ok((await page.locator('[data-testid="task-list"]').count()) === 1, 'click empty canvas shows task list')

	await page.locator('[data-testid="tree-ticket"][data-ticket-id="MA-27"]').click()
	await ready()
	ok((await card('MA-39').getAttribute('data-open')) === 'true', 'tree click opens parent')
	ok((await page.locator('[data-testid="ticket-panel"][data-ticket-id="MA-27"]').count()) === 1, 'tree click selects')
	const vb = await card('MA-27').boundingBox()
	ok(vb && vb.x >= canvasBox.x && vb.x + vb.width <= canvasBox.x + canvasBox.width && vb.y >= canvasBox.y && vb.y + vb.height <= canvasBox.y + canvasBox.height, 'card in view')

	await page.evaluate(() => (window.__smokeMark = 1))
	const noReload = async () => (await page.evaluate(() => window.__smokeMark)) === 1

	const target = board.tickets.find((t) => !t.parent && t.status === 'ready')
	await page.locator(`[data-testid="tree-ticket"][data-ticket-id="${target.id}"]`).click()
	await page.waitForSelector(`[data-testid="ticket-panel"][data-ticket-id="${target.id}"]`)
	const panelStatus = () => page.locator('[data-testid="ticket-status"]').getAttribute('data-status')
	bdRun(ws, ['update', target.id, '--claim'], 'smoke')
	const tClaim = await until(async () => (await panelStatus()) === 'in_progress' && (await card(target.id).getAttribute('data-status')) === 'in_progress')
	ok(tClaim >= 0, `bd update --claim ${target.id}: in_progress on page after ${tClaim} ms`)
	bdRun(ws, ['update', target.id, '--status', 'deferred'], 'smoke')
	const tDefer = await until(async () => (await panelStatus()) === 'deferred' && (await card(target.id).getAttribute('data-status')) === 'deferred')
	ok(tDefer >= 0, `bd update --status deferred ${target.id}: deferred on page after ${tDefer} ms`)
	bdRun(ws, ['close', target.id, '-r', 'closed by smoke'], 'smoke')
	const tClose = await until(async () => (await panelStatus()) === 'done' && (await card(target.id).getAttribute('data-status')) === 'done')
	ok(tClose >= 0, `bd close ${target.id}: done on page after ${tClose} ms`)
	ok((await page.locator('[data-testid="activity"]').textContent()).includes('closed by smoke'), 'close reason in the panel')
	ok(await noReload(), 'status changes without reload')

	bdRun(ws, ['update', 'MA-1', '--title', 'Renamed by bd'], 'smoke')
	const tLive = await until(async () => ((await card('MA-1').textContent()) ?? '').includes('Renamed by bd'))
	ok(tLive >= 0, `bd title change on page after ${tLive} ms`)
	const m6 = msId(fixture.milestones[fixture.milestones.length - 1].id)
	const newId = bdRun(ws, ['q', 'New from bd', '--parent', m6], 'smoke').out.trim()
	const tNew = await until(async () => (await card(newId).count()) === 1)
	ok(tNew >= 0, `bd q --parent ${m6}: new card ${newId} after ${tNew} ms`)
	await ready()

	await page.keyboard.press('Escape')
	ok(!(await getBoard()).tickets.find((t) => t.id === 'MA-19').blockers.includes('MA-17'), 'MA-19 has no blocker MA-17 yet')
	bdRun(ws, ['dep', 'add', 'MA-19', 'MA-17'], 'smoke')
	const tAdd = await until(async () => (await edge('MA-17', 'MA-19').count()) === 1)
	ok(tAdd >= 0, `bd dep add MA-19 MA-17: line on page after ${tAdd} ms`)
	await ready()
	await page.evaluate(() => window.__vib.zoomToTicket('MA-19', 0.7))
	await page.mouse.move(5, 500)
	await page.screenshot({ path: `${outDir}/05-line.png` })
	const pt = await edge('MA-17', 'MA-19').evaluate((p) => {
		const q = p.getPointAtLength(p.getTotalLength() * 0.5)
		const m = p.getScreenCTM()
		return { x: q.x * m.a + q.y * m.c + m.e, y: q.x * m.b + q.y * m.d + m.f }
	})
	await page.mouse.click(pt.x, pt.y)
	await sleep(150)
	ok((await edge('MA-17', 'MA-19').getAttribute('data-selected')) === 'true', 'click selects the line')
	await page.keyboard.press('Delete')
	await page.keyboard.press('Backspace')
	await sleep(600)
	ok((await edge('MA-17', 'MA-19').count()) === 1, 'Delete and Backspace leave the line on the page')
	ok((await getBoard()).tickets.find((t) => t.id === 'MA-19').blockers.includes('MA-17'), 'Delete and Backspace leave the blocker in bd')
	bdRun(ws, ['dep', 'remove', 'MA-19', 'MA-17'], 'smoke')
	const tDel = await until(async () => (await edge('MA-17', 'MA-19').count()) === 0)
	ok(tDel >= 0, `bd dep remove MA-19 MA-17: line gone after ${tDel} ms`)
	ok(await noReload(), 'line changes without reload')

	await ready()
	const before = await card('MA-16').boundingBox()
	await page.mouse.move(before.x + 60, before.y + 30)
	await page.mouse.down()
	await page.mouse.move(before.x + 260, before.y + 200, { steps: 10 })
	await page.mouse.up()
	await sleep(200)
	const after = await card('MA-16').boundingBox()
	ok(Math.abs(after.x - before.x) < 1 && Math.abs(after.y - before.y) < 1, 'card drag does not move card')

	const links = page.locator('[data-testid="context-link"]')
	ok((await links.count()) === fixture.context.length, `context docs in the left rail: ${fixture.context.length}`)
	ok((await links.first().textContent()).includes(fixture.context[0].title), `context title ${fixture.context[0].title}`)
	await links.first().click()
	await page.waitForSelector('[data-testid="context-dialog"]')
	const firstLine = fixture.context[0].body.split('\n')[0].replace(/^#+\s*/, '')
	ok((await page.locator('[data-testid="context-body"]').textContent()).includes(firstLine), `context dialog body has "${firstLine}"`)
	await page.locator('[data-testid="context-close"]').click()
	ok((await page.locator('[data-testid="context-dialog"]').count()) === 0, 'context dialog closes')

	const cm = (await getBoard()).milestones[1].id
	await page.evaluate((id) => window.__vib.setCollapsed(id, true), cm)
	await ready()
	const chip = page.locator(`[data-testid="milestone-chip"][data-milestone-id="${cm}"]`)
	ok((await chip.count()) === 1, `collapse ${cm}: chip on the page`)
	ok((await page.locator(`[data-testid="milestone"][data-milestone-id="${cm}"]`).getAttribute('data-collapsed')) === 'true', 'frame data-collapsed')
	await page.screenshot({ path: `${outDir}/06-chip.png` })
	await page.reload()
	await ready()
	ok((await chip.count()) === 1 && JSON.stringify(await page.evaluate(() => window.__vib.collapsed())) === JSON.stringify([cm]), 'reload keeps the chip')
	await page.evaluate((id) => window.__vib.setCollapsed(id, false), cm)
	await ready()
	ok((await chip.count()) === 0, 'expand removes the chip')

	await page.goto(`${base}/`)
	await ready()
	const first = await api(`/api/boards/${boards[0].id}`)
	ok((await page.locator('[data-testid="card"]').count()) === first.tickets.filter((t) => !t.parent).length, `/ shows first board (${boards[0].id})`)
	await page.evaluate(() => window.__vib.zoomToFit())
	await page.screenshot({ path: `${outDir}/07-first-fit.png` })

	const post = await fetch(`${base}/api/boards/${BOARD}/op`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })
	ok(post.status === 405 || post.status === 404, `POST /api/boards/${BOARD}/op: ${post.status}`)
	ok(nonGet.length === 0, `no request with a method other than GET: ${nonGet.slice(0, 5).join(' ')}`)
	ok(outside.length === 0, `no request leaves ${base}: ${outside.slice(0, 5).join(' ')}`)
}
