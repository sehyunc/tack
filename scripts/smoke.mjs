// Browser smoke test with playwright-core and the system Chrome.
// Start the server first on a temp data copy of the two fixture boards:
//   mkdir -p /tmp/tack-data && cp scripts/fixtures/demo.json scripts/fixtures/with-children.json /tmp/tack-data/
//   PORT=5812 BOARD_DATA_DIR=/tmp/tack-data npm run start
// Then: node scripts/smoke.mjs http://127.0.0.1:5812
import fs from 'node:fs'
import { chromium } from 'playwright-core'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { layout } from '../dist-layout/layout.mjs'

const base = process.argv[2] ?? 'http://127.0.0.1:5812'
const outDir = new URL('./out/', import.meta.url).pathname
fs.mkdirSync(outDir, { recursive: true })
const BOARD = 'with-children'

let fails = 0
const ok = (cond, msg) => {
	if (!cond) fails++
	console.log(`${cond ? 'ok  ' : 'FAIL'} ${msg}`)
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const mcp = new Client({ name: 'smoke', version: '0.0.1' })
await mcp.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`)))
const tool = async (name, args) => {
	const r = await mcp.callTool({ name, arguments: args })
	const text = r.content[0].text
	if (r.isError) return { error: text }
	return name === 'get_ticket_prompt' ? text : JSON.parse(text)
}
async function until(fn, ms = 2000) {
	const t0 = Date.now()
	while (Date.now() - t0 < ms) {
		if (await fn()) return Date.now() - t0
		await sleep(50)
	}
	return -1
}

const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', headless: true })
const context = await browser.newContext({ viewport: { width: 1600, height: 1000 } })
await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: base })
const page = await context.newPage()
const outside = []
page.on('request', (r) => {
	const u = r.url()
	if (!u.startsWith(base) && !u.startsWith('data:') && !u.startsWith('blob:')) outside.push(u)
})
page.on('pageerror', (e) => console.log('PAGE ERROR', e.message))
page.on('console', (m) => {
	if (m.type() === 'error') console.log('console error:', m.text())
})

const ready = () => page.waitForSelector('body[data-board-ready="true"]', { timeout: 10000 })
const card = (id) => page.locator(`[data-testid="card"][data-ticket-id="${id}"]`)

// ---- load ----
await page.goto(`${base}/b/${BOARD}`)
await ready()
await page.evaluate(() => window.__vib.zoomToFit())
const board = await (await fetch(`${base}/api/boards/${BOARD}`)).json()
const tops = board.tickets.filter((t) => !t.parent)
ok((await page.locator('[data-testid="card"]').count()) === tops.length, `cards = ${tops.length} top-level`)
ok((await page.locator('[data-testid="milestone"]').count()) === board.milestones.length, 'milestone frames')
const m4 = page.locator('[data-testid="milestone"][data-milestone-id="m0"] [data-testid="milestone-progress"]')
ok((await m4.textContent()).includes('57% • 7 issues'), `m0 footer: ${await m4.textContent()}`)
ok((await page.locator('[data-testid="edge"]').count()) > 20, `edges: ${await page.locator('[data-testid="edge"]').count()}`)
ok((await page.locator('[data-testid="task-list"]').count()) === 1, 'task list')
ok((await page.locator('[data-testid="status-count"]').count()) === 6, 'status counts')
ok((await page.locator('[data-testid="task-row"]').count()) === board.tickets.length, 'task rows')
ok((await page.locator('[data-testid="board-link"]').count()) >= 2, 'board links')
ok((await page.locator('[data-testid="tree-milestone"]').count()) === board.milestones.length, 'tree milestones')
ok((await page.locator('[data-testid="tree-ticket"]').count()) === board.tickets.length, 'tree tickets')
ok((await card('MA-40').getAttribute('data-open')) === 'false', 'parent starts closed')
ok((await card('MA-1').getAttribute('data-open')) === null, 'no data-open on non-parent')
await page.screenshot({ path: `${outDir}/01-board.png` })

// ---- page boxes equal the layout module (up to one translation) ----
async function checkBoxes(open, label) {
	const L = layout({
		milestones: board.milestones.map((m) => ({ id: m.id })),
		tickets: board.tickets.map((t) => ({ id: t.id, milestone: t.milestone, parent: t.parent, blockers: t.blockers })),
		open,
	})
	const dom = await page.evaluate(() => {
		const z = window.__vibZoom?.() ?? null
		const r = {}
		for (const el of document.querySelectorAll('[data-testid="card"]')) {
			const b = el.getBoundingClientRect()
			r['c:' + el.getAttribute('data-ticket-id')] = [b.x, b.y, b.width, b.height]
		}
		for (const el of document.querySelectorAll('[data-testid="milestone"]')) {
			const b = el.getBoundingClientRect()
			r['f:' + el.getAttribute('data-milestone-id')] = [b.x, b.y, b.width, b.height]
		}
		return { r, z }
	})
	const anyKey = Object.keys(L.cards)[0]
	const ref = L.cards[anyKey]
	const d0 = dom.r['c:' + anyKey]
	const z = d0[2] / ref.w
	let worst = 0
	for (const [k, v] of Object.entries(dom.r)) {
		const [kind, id] = k.split(':')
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
	ok(worst <= 1 && Object.keys(dom.r).length === Object.keys(L.cards).length + Object.keys(L.frames).length, `${label}: DOM boxes = layout (max diff ${worst.toFixed(3)})`)
}
await page.evaluate(() => window.__vib.setZoom(1))
await checkBoxes([], 'closed')

// ---- toggle parent ----
await page.evaluate(() => window.__vib.zoomToTicket('MA-40', 1))
await card('MA-40').hover()
await card('MA-40').locator('[data-testid="card-toggle"]').click()
await ready()
ok((await card('MA-40').getAttribute('data-open')) === 'true', 'toggle opens parent')
ok((await page.locator('[data-testid="card"][data-parent-id="MA-40"]').count()) === 3, 'children visible')
await page.mouse.move(5, 500)
await page.screenshot({ path: `${outDir}/02-open-parent.png` })
await checkBoxes(['MA-40'], 'MA-40 open')
// B1: line from closed-parent child ends at parent; ids of real tickets
const e = page.locator('[data-testid="edge"][data-from="MA-26"]')
ok((await e.count()) >= 1, 'edge of closed child MA-26 carries real id')

// ---- hover (B2) ----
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

// ---- select (B3) ----
await card('MA-10').click()
await page.waitForSelector('[data-testid="ticket-panel"][data-ticket-id="MA-10"]')
ok((await card('MA-10').getAttribute('data-selected')) === 'true', 'selected attr')
ok((await page.locator('[data-testid="depends-on"] [data-testid="ref"]').count()) === 1, 'depends-on list')
ok((await page.locator('[data-testid="blocks"] [data-testid="ref"]').count()) >= 2, 'blocks list')
ok((await page.locator('[data-testid="part-of"] [data-testid="ref"][data-milestone-id="m1"]').count()) === 1, 'part-of milestone')
await page.screenshot({ path: `${outDir}/04-selected.png` })

// ---- status (B5) ----
await page.locator('[data-testid="status-control"]').click()
await page.locator('[data-testid="status-option"][data-status="in_review"]').click()
const tStatus = await until(async () => (await tool('get_ticket', { board: BOARD, id: 'MA-10' })).status === 'in_review')
ok(tStatus >= 0, `status in store after ${tStatus} ms`)
ok((await card('MA-10').getAttribute('data-status')) === 'in_review', 'card status attr')

// ---- copy as prompt ----
await page.locator('[data-testid="copy-prompt"]').click()
await sleep(200)
const clip = await page.evaluate(() => navigator.clipboard.readText())
const prompt = await tool('get_ticket_prompt', { board: BOARD, id: 'MA-10' })
ok(clip === prompt, 'clipboard equals get_ticket_prompt')

// ---- escape / empty canvas ----
await page.keyboard.press('Escape')
await page.waitForSelector('[data-testid="task-list"]')
ok(true, 'Escape shows task list')
await card('MA-10').click()
await page.waitForSelector('[data-testid="ticket-panel"]')
const canvasBox = await page.locator('.tl-canvas').boundingBox()
// Find a point of the canvas with no card, frame or control on it.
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

// ---- tree click on a closed child (B4) ----
await page.locator('[data-testid="tree-ticket"][data-ticket-id="MA-27"]').click()
await ready()
ok((await card('MA-39').getAttribute('data-open')) === 'true', 'tree click opens parent')
ok((await page.locator('[data-testid="ticket-panel"][data-ticket-id="MA-27"]').count()) === 1, 'tree click selects')
const vb = await card('MA-27').boundingBox()
ok(vb && vb.x >= canvasBox.x && vb.x + vb.width <= canvasBox.x + canvasBox.width && vb.y >= canvasBox.y && vb.y + vb.height <= canvasBox.y + canvasBox.height, 'card in view')
await page.locator('[data-testid="task-row"]').first().count()

// ---- live rule: MCP -> page ----
await tool('update_ticket', { board: BOARD, id: 'MA-1', title: 'Renamed by MCP' })
const tLive = await until(async () => ((await card('MA-1').textContent()) ?? '').includes('Renamed by MCP'))
ok(tLive >= 0, `MCP title change on page after ${tLive} ms`)
const nt = await tool('create_ticket', { board: BOARD, title: 'New from MCP', milestone: 'm6', blockers: ['MA-38'] })
const tNew = await until(async () => (await card(nt.id).count()) === 1)
ok(tNew >= 0, `MCP new ticket ${nt.id} on page after ${tNew} ms`)
await ready()

// ---- B6: draw a blocker line, refuse a cycle, delete a line ----
await page.keyboard.press('Escape')
await page.evaluate(() => window.__vib.zoomToTicket('MA-16', 0.7))
const a = card('MA-17')
const b = card('MA-19')
await a.hover()
const h = a.locator('[data-testid="link-handle"]')
ok(await h.isVisible(), 'link handle visible on hover')
const hb = await h.boundingBox()
const bb = await b.boundingBox()
await page.mouse.move(hb.x + hb.width / 2, hb.y + hb.height / 2)
await page.mouse.down()
await page.mouse.move(bb.x + bb.width / 2, bb.y + bb.height / 2, { steps: 8 })
await page.mouse.up()
const tAdd = await until(async () => (await tool('get_ticket', { board: BOARD, id: 'MA-19' })).blockers.includes('MA-17'))
ok(tAdd >= 0, `drag adds blocker MA-17 -> MA-19 (${tAdd} ms)`)
await ready()
// cycle: MA-19 -> MA-17
await b.hover()
const hb2 = await b.locator('[data-testid="link-handle"]').boundingBox()
const ab2 = await a.boundingBox()
await page.mouse.move(hb2.x + hb2.width / 2, hb2.y + hb2.height / 2)
await page.mouse.down()
await page.mouse.move(ab2.x + ab2.width / 2, ab2.y + ab2.height / 2, { steps: 8 })
await page.mouse.up()
await sleep(400)
ok((await page.locator('[data-testid="toast"]').count()) === 1, `cycle refused with message: ${await page.locator('[data-testid="toast"]').textContent().catch(() => '')}`)
ok(!(await tool('get_ticket', { board: BOARD, id: 'MA-17' })).blockers.includes('MA-19'), 'cycle not stored')
await page.screenshot({ path: `${outDir}/05-link.png` })
// select the new line and delete it
const edge = page.locator('[data-testid="edge"][data-from="MA-17"][data-to="MA-19"]')
const pt = await edge.evaluate((p) => {
	const len = p.getTotalLength()
	const q = p.getPointAtLength(len * 0.5)
	const m = p.getScreenCTM()
	return { x: q.x * m.a + q.y * m.c + m.e, y: q.x * m.b + q.y * m.d + m.f }
})
await page.mouse.move(5, 500)
await page.mouse.click(pt.x, pt.y)
await sleep(100)
await page.keyboard.press('Delete')
const tDel = await until(async () => !(await tool('get_ticket', { board: BOARD, id: 'MA-19' })).blockers.includes('MA-17'))
ok(tDel >= 0, `select line + Delete removes blocker (${tDel} ms)`)

// ---- B7: cards do not move ----
await ready()
const before = await card('MA-16').boundingBox()
await page.mouse.move(before.x + 60, before.y + 30)
await page.mouse.down()
await page.mouse.move(before.x + 260, before.y + 200, { steps: 10 })
await page.mouse.up()
await sleep(200)
const after = await card('MA-16').boundingBox()
ok(Math.abs(after.x - before.x) < 1 && Math.abs(after.y - before.y) < 1, 'card drag does not move card')

// ---- context dialog ----
await page.locator('[data-testid="context-link"]').first().click()
await page.waitForSelector('[data-testid="context-dialog"]')
ok((await page.locator('[data-testid="context-body"]').textContent()).includes('Overview'), 'context dialog body')
await page.locator('[data-testid="context-close"]').click()
ok((await page.locator('[data-testid="context-dialog"]').count()) === 0, 'context dialog closes')

// ---- / shows the first board ----
await page.goto(`${base}/`)
await ready()
ok((await page.locator('[data-testid="card"]').count()) === 38, '/ shows first board (demo)')
await page.evaluate(() => window.__vib.zoomToFit())
await page.screenshot({ path: `${outDir}/06-market-fit.png` })
await page.evaluate(() => window.__vib.zoomToTicket('MA-24', 0.9))
await page.screenshot({ path: `${outDir}/07-market-zoom.png` })

ok(outside.length === 0, `no request leaves ${base}: ${outside.slice(0, 5).join(' ')}`)
await browser.close()
await mcp.close()
console.log(fails ? `${fails} FAILED` : 'ALL OK')
process.exit(fails ? 1 : 0)
