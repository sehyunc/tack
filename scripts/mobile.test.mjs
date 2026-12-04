// Playwright test of the phone layout of tack (viewport below 768 px).
// Plain Node. Uses playwright-core with the system Chrome, and the MCP SDK for the agent side.
// Starts the built server (npm run build first) on a free port in 5880-5899,
// with BOARD_DATA_DIR = a temp copy of scripts/fixtures/demo.json and scripts/fixtures/with-children.json.
// Usage (in app/): npm run test:mobile
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright-core'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'

const APP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const DEMO = path.join(APP, 'scripts/fixtures/demo.json')
const FIXTURE = path.join(APP, 'scripts/fixtures/with-children.json')
const BOARD = 'with-children'
const ACTOR = 'mobile-test'
const PHONE = { width: 390, height: 844 }

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)

let passes = 0
let fails = 0
function ok(cond, msg, detail = '') {
	if (cond) passes++
	else fails++
	console.log(`${cond ? 'ok  ' : 'FAIL'} ${msg}${!cond && detail ? `\n     ${detail}` : ''}`)
}

/** Poll fn until it returns a truthy value, or until ms pass. A throw counts as false. */
async function waitFor(fn, ms = 2000, step = 50) {
	const t0 = Date.now()
	for (;;) {
		let v = false
		try {
			v = await fn()
		} catch {}
		if (v) return true
		if (Date.now() - t0 >= ms) return false
		await sleep(step)
	}
}

/** Run one group of checks. An exception fails the group and the run goes on. */
async function section(name, fn) {
	try {
		await fn()
	} catch (e) {
		ok(false, `${name}: error`, e?.stack ?? String(e))
	}
}

// ---------- ports, data, server ----------

function portFree(port) {
	return new Promise((resolve) => {
		const s = net.createServer()
		s.once('error', () => resolve(false))
		s.listen(port, '127.0.0.1', () => s.close(() => resolve(true)))
	})
}

async function freePort() {
	for (let p = 5880; p <= 5899; p++) if (await portFree(p)) return p
	throw new Error('no free port in 5880-5899')
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vib-mobile-'))
let port = 0
let base = ''
let child = null
let serverLog = ''

const running = (c) => !!c && c.exitCode === null && c.signalCode === null

function startServer() {
	serverLog = ''
	child = spawn(process.execPath, ['dist-server/index.mjs'], {
		cwd: APP,
		env: { ...process.env, PORT: String(port), BOARD_DATA_DIR: dir },
		stdio: ['ignore', 'pipe', 'pipe'],
	})
	child.stdout.on('data', (d) => (serverLog += d))
	child.stderr.on('data', (d) => (serverLog += d))
}

async function waitHealthy() {
	const c = child
	for (let i = 0; i < 100; i++) {
		if (!running(c)) throw new Error(`server exited:\n${serverLog}`)
		try {
			if ((await fetch(`${base}/healthz`)).ok) return
		} catch {}
		await sleep(100)
	}
	throw new Error(`server did not start:\n${serverLog}`)
}

/** Stop only the child this script started. */
async function stopServer() {
	const c = child
	child = null
	if (!running(c)) return
	const exited = new Promise((r) => c.once('exit', r))
	c.kill('SIGTERM')
	await exited
}

async function api(p) {
	const r = await fetch(`${base}${p}`)
	if (!r.ok) throw new Error(`GET ${p}: ${r.status}`)
	return r.json()
}

// ---------- MCP ----------

let mcp = null
async function connectMcp() {
	if (mcp) await mcp.close().catch(() => {})
	mcp = new Client({ name: 'mobile-test', version: '0.0.1' })
	await mcp.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`)))
}

/** Call a tool. Returns the parsed JSON of its one text item. Throws on isError. */
async function tool(name, args) {
	const r = await mcp.callTool({ name, arguments: args })
	const text = r.content?.[0]?.text ?? ''
	if (r.isError) throw new Error(`${name}: ${text}`)
	return JSON.parse(text)
}

// ---------- browser ----------

let browser = null
const contexts = []
const pageErrors = []

async function phone(width = PHONE.width, height = PHONE.height) {
	const ctx = await browser.newContext({ viewport: { width, height }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 })
	contexts.push(ctx)
	const page = await ctx.newPage()
	page.on('pageerror', (e) => pageErrors.push(e.message))
	return page
}

async function closeContexts() {
	while (contexts.length) await contexts.pop().close().catch(() => {})
}

/** Open the board on the phone and wait for the Now groups. */
async function openPhone(page, hash = '') {
	await page.goto(`${base}/b/${BOARD}${hash}`)
	await page.waitForFunction(() => document.querySelectorAll('[data-testid="m-group"]').length === 4, null, { timeout: 15000 })
}

const tab = (page, id) => page.locator(`[data-testid="m-tab"][data-tab="${id}"]`)
const activeTab = (page) => page.$eval('[data-testid="m-tab"][aria-selected="true"]', (e) => e.dataset.tab)
const group = (g) => `[data-testid="m-group"][data-group="${g}"]`
const ticketIds = (page, scope) => page.$$eval(`${scope} [data-testid="m-ticket"]`, (els) => els.map((e) => e.dataset.ticketId))
const textOf = (page, sel) => page.$eval(sel, (e) => e.textContent ?? '')
const pageTicket = (page) => page.$eval('[data-testid="m-ticket-page"]', (e) => e.dataset.ticketId).catch(() => null)
const waitTicketPage = (page, id, ms = 5000) => waitFor(async () => (await pageTicket(page)) === id, ms)

/** Time of a ticket for the Done group: closed_at, else updated_at. */
function doneTime(t) {
	const n = Date.parse(t.closed_at ?? t.updated_at ?? '')
	return Number.isNaN(n) ? 0 : n
}

async function panelVisible(page, id) {
	if (id === 'board') {
		return page.$eval('[data-testid="m-board"]', (e) => {
			const r = e.getBoundingClientRect()
			return e.getAttribute('aria-hidden') === 'false' && r.width > 0 && r.height > 0
		})
	}
	return page.locator(`[data-testid="m-${id}"]`).isVisible()
}

/** Overflow check: document width and every element of the phone app outside the canvas. */
async function overflow(page, label) {
	const r = await page.evaluate(() => {
		const W = window.innerWidth
		const offenders = []
		for (const el of document.querySelector('[data-testid="m-app"]').querySelectorAll('*')) {
			if (el.closest('[data-testid="m-board"]')) continue
			const b = el.getBoundingClientRect()
			if (b.width === 0 || b.height === 0) continue
			if (b.right > W + 1) {
				offenders.push({
					tag: el.tagName.toLowerCase(),
					cls: String(el.getAttribute('class') ?? ''),
					testid: el.getAttribute('data-testid'),
					right: Math.round(b.right),
				})
			}
		}
		return { innerWidth: W, scrollWidth: document.documentElement.scrollWidth, offenders }
	})
	const bad = r.scrollWidth > r.innerWidth || r.offenders.length > 0
	ok(!bad, `no horizontal overflow at ${r.innerWidth} wide: ${label}`, `scrollWidth ${r.scrollWidth}; offenders ${JSON.stringify(r.offenders.slice(0, 10))}`)
}

const logged = async () =>
	(await api(`/api/boards/${BOARD}/activity?limit=2000`)).events.map((e) => e.id).filter((id) => id.startsWith('L'))

// ---------- run ----------

let claimed = ''

try {
	fs.copyFileSync(DEMO, path.join(dir, 'demo.json'))
	fs.copyFileSync(FIXTURE, path.join(dir, 'with-children.json'))
	port = await freePort()
	base = `http://127.0.0.1:${port}`
	startServer()
	await waitHealthy()
	await connectMcp()
	browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', headless: true })

	// ---------- setup: one claimed ticket, with a comment ----------
	await section('setup', async () => {
		const rd = await tool('ready', { board: BOARD, limit: 0 })
		if (!rd.tickets.length) throw new Error(`no ready ticket on ${BOARD}`)
		claimed = rd.tickets[0].id
		await tool('claim', { board: BOARD, id: claimed, actor: ACTOR })
		await tool('comment', { board: BOARD, id: claimed, actor: ACTOR, text: 'mobile setup comment' })
		ok(true, `setup: ${claimed} claimed and commented`)
	})

	// ---------- 1. tabs ----------
	await section('check 1', async () => {
		const page = await phone()
		await openPhone(page)
		ok((await page.locator('[data-testid="m-tab"]').count()) === 3, 'three tabs present')
		for (const id of ['now', 'activity', 'board']) {
			await tab(page, id).tap()
			const state = Object.fromEntries(
				await page.$$eval('[data-testid="m-tab"]', (els) => els.map((e) => [e.dataset.tab, e.getAttribute('aria-selected')])),
			)
			const selOk = Object.entries(state).every(([k, v]) => (k === id ? v === 'true' : v === 'false'))
			const panel = await panelVisible(page, id)
			ok(selOk && panel, `tab ${id}: selected and panel visible`, JSON.stringify(state))
		}
		await page.close()
	})

	// ---------- 2. Now groups ----------
	await section('check 2', async () => {
		const page = await phone()
		await openPhone(page)
		const board = await api(`/api/boards/${BOARD}`)
		const rd = await tool('ready', { board: BOARD, limit: 0 })
		const T = board.tickets
		const doneSorted = T.filter((t) => t.status === 'done').sort((x, y) => doneTime(y) - doneTime(x))
		const want = {
			working: T.filter((t) => t.status === 'in_progress' || t.status === 'in_review').length,
			needs: T.filter((t) => t.status === 'needs_human').length,
			next: rd.total,
			done: doneSorted.length,
		}

		const order = await page.$$eval('[data-testid="m-group"]', (els) => els.map((e) => e.dataset.group))
		ok(same(order, ['working', 'needs', 'next', 'done']), 'Now groups in order: working, needs, next, done', order.join(', '))

		for (const g of ['working', 'needs', 'next', 'done']) {
			const n = Number(await textOf(page, `${group(g)} [data-testid="m-group-count"]`))
			ok(n === want[g], `${g} count is ${want[g]}`, `shown ${n}`)
		}

		const shownWorking = await ticketIds(page, group('working'))
		const shownNeeds = await ticketIds(page, group('needs'))
		ok(shownWorking.length === want.working && shownNeeds.length === want.needs, 'working and needs show every ticket', `working ${shownWorking.length}, needs ${shownNeeds.length}`)

		const shownNext = await ticketIds(page, group('next'))
		const wantNext = rd.tickets.slice(0, 5).map((t) => t.id)
		ok(same(shownNext, wantNext), `next shows the first 5 ready ids in order`, `shown ${shownNext.join(',')}; want ${wantNext.join(',')}`)

		const shownDone = await ticketIds(page, group('done'))
		const wantDone = doneSorted.slice(0, 5).map((t) => t.id)
		ok(same(shownDone, wantDone), `done shows the 5 newest by closed_at`, `shown ${shownDone.join(',')}; want ${wantDone.join(',')}`)

		for (const [g, n] of [
			['next', want.next],
			['done', want.done],
		]) {
			const more = await page.$$eval(`${group(g)} [data-testid="m-more"]`, (els) => els.map((e) => e.textContent.trim()))
			const wantMore = n > 5 ? [`${n - 5} more`] : []
			ok(same(more, wantMore), `${g}: more button ${wantMore.length ? `"${wantMore[0]}"` : 'absent'}`, `shown ${JSON.stringify(more)}`)
		}
		await page.close()
	})

	// ---------- 3. ticket page from each tab, back, reload ----------
	await section('check 3: from Now', async () => {
		const page = await phone()
		await openPhone(page)
		const id = (await ticketIds(page, group('working')))[0]
		await page.locator(`${group('working')} [data-testid="m-ticket"]`).first().tap()
		ok(await waitTicketPage(page, id), `ticket page opens from Now (${id})`)
		await page.goBack()
		ok(await waitFor(async () => (await pageTicket(page)) === null), 'back closes the ticket page opened from Now')
		ok((await activeTab(page)) === 'now', 'Now tab still active after back')
		await page.close()
	})

	await section('check 3: from Activity', async () => {
		const page = await phone()
		await openPhone(page)
		await tab(page, 'activity').tap()
		await waitFor(async () => (await page.$$eval('[data-testid="m-event"]:not([disabled])', (els) => els.length)) > 0, 5000)
		const ev = page.locator('[data-testid="m-event"]:not([disabled])').first()
		const id = await ev.getAttribute('data-ticket-id')
		await ev.tap()
		ok(await waitTicketPage(page, id), `ticket page opens from Activity (${id})`)
		await page.goBack()
		ok(await waitFor(async () => (await pageTicket(page)) === null), 'back closes the ticket page opened from Activity')
		ok((await activeTab(page)) === 'activity', 'Activity tab still active after back')
		await page.close()
	})

	await section('check 3: from Board', async () => {
		const page = await phone()
		await openPhone(page)
		await tab(page, 'board').tap()
		await page.waitForSelector('body[data-board-ready="true"]', { timeout: 15000 })
		const cands = await page.evaluate(() => {
			const host = document.querySelector('[data-testid="m-board"]').getBoundingClientRect()
			return [...document.querySelectorAll('[data-testid="card"]')]
				.map((el) => {
					const r = el.getBoundingClientRect()
					const inside = r.width > 0 && r.height > 0 && r.left >= 0 && r.top >= host.top && r.right <= window.innerWidth && r.bottom <= host.bottom
					return { id: el.dataset.ticketId, x: r.left, y: r.top, w: r.width, h: r.height, inside }
				})
				.filter((c) => c.inside)
		})
		ok(cands.length > 0, `visible cards on the Board tab (${cands.length})`)
		if (cands.length) {
			const c = cands[0]
			await page.touchscreen.tap(c.x + c.w / 2, c.y + c.h / 2)
			ok(await waitTicketPage(page, c.id), `ticket page opens from Board (${c.id})`)
			await page.goBack()
			ok(await waitFor(async () => (await pageTicket(page)) === null), 'back closes the ticket page opened from Board')
			ok((await activeTab(page)) === 'board', 'Board tab still active after back')
		}
		await page.close()
	})

	await section('check 3: reload', async () => {
		const page = await phone()
		await openPhone(page)
		const id = (await ticketIds(page, group('working')))[0]
		await page.locator(`${group('working')} [data-testid="m-ticket"]`).first().tap()
		ok(await waitTicketPage(page, id), `reload setup: ticket page open (${id})`)
		await page.reload()
		ok(await waitTicketPage(page, id), 'reload with a ticket page open shows the page again')
		await page.close()

		// A page loaded directly on a ticket: back closes the ticket and stays in the app.
		const direct = await phone()
		await direct.goto(`${base}/b/${BOARD}#activity/t/${id}`)
		ok(await waitTicketPage(direct, id, 15000), `direct load of #activity/t/${id} shows the ticket page`)
		await direct.goBack()
		ok(await waitFor(async () => (await pageTicket(direct)) === null), 'back after a direct load closes the ticket page')
		ok(direct.url().startsWith(`${base}/b/${BOARD}`) && (await activeTab(direct)) === 'activity', `back after a direct load stays on the Activity tab (${direct.url()})`)
		await direct.close()

		// The same from "/" (the app moves to /b/<board> after the board list loads).
		const root = await phone()
		await root.goto(`${base}/#now/t/${id}`)
		ok(await waitTicketPage(root, id, 15000), `direct load of /#now/t/${id} shows the ticket page`)
		await root.locator('[data-testid="m-back"]').tap()
		ok(await waitFor(async () => (await pageTicket(root)) === null), 'Back button after a load of / closes the ticket page')
		await root.goBack()
		await root.waitForTimeout(300)
		ok(!root.url().includes('/t/'), `one Back step closed the ticket: the history has no second ticket entry (${root.url()})`)
		await root.close()
	})

	// ---------- 4. live updates ----------
	await section('check 4', async () => {
		const page = await phone()
		await openPhone(page)
		const text = `mobile live ${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
		await tool('comment', { board: BOARD, id: claimed, actor: ACTOR, text })
		const cardClamp = `${group('working')} [data-testid="m-ticket"][data-ticket-id="${claimed}"] .m-clamp`
		const t0 = Date.now()
		const shown = await waitFor(async () => (await textOf(page, cardClamp)).includes(text), 2000)
		ok(shown, `comment shows in the working card within 2 s (${Date.now() - t0} ms)`)

		await tab(page, 'activity').tap()
		const top = await waitFor(async () => {
			const first = await page.$$eval('[data-testid="m-event"]', (els) => els.slice(0, 3).map((e) => [e.dataset.kind, e.dataset.ticketId]))
			return first.some(([k, t]) => k === 'comment' && t === claimed)
		}, 2000)
		ok(top, 'Activity shows a comment event for the ticket in the first 3 entries within 2 s')

		await tool('close', { board: BOARD, id: claimed, actor: ACTOR, reason: 'mobile test close' })
		await tab(page, 'now').tap()
		const t1 = Date.now()
		const inDone = await waitFor(async () => (await ticketIds(page, group('done'))).includes(claimed), 2000)
		ok(inDone, `closed ticket is in the done group within 2 s (${Date.now() - t1} ms)`)
		const stillWorking = (await ticketIds(page, group('working'))).includes(claimed)
		ok(!stillWorking, 'closed ticket left the working group')

		await tab(page, 'activity').tap()
		const closedEv = await waitFor(
			() => page.$$eval(`[data-testid="m-event"][data-kind="closed"][data-ticket-id="${claimed}"]`, (els) => els.length > 0),
			2000,
		)
		ok(closedEv, 'Activity shows a closed event for the ticket within 2 s')
		await page.close()
	})

	// ---------- 5. restart keeps the logged events ----------
	await section('check 5', async () => {
		const before = await logged()
		ok(before.length > 0, `logged (L) events exist before restart (${before.length})`)
		await closeContexts()
		await stopServer()
		startServer()
		await waitHealthy()
		await connectMcp()
		const after = new Set(await logged())
		const missing = before.filter((id) => !after.has(id))
		ok(missing.length === 0, `all ${before.length} logged events are present after restart`, `missing: ${missing.slice(0, 10).join(', ')}`)
		const b = await api(`/api/boards/${BOARD}`)
		ok(b.tickets.find((t) => t.id === claimed)?.status === 'done', `${claimed} is still done after restart`)

		// limit: 0 = all, a bad value is refused.
		const all = (await api(`/api/boards/${BOARD}/activity?limit=0`)).events.length
		const two = (await api(`/api/boards/${BOARD}/activity?limit=2`)).events.length
		const bad = (await fetch(`${base}/api/boards/${BOARD}/activity?limit=abc`)).status
		ok(all > two && two === 2 && bad === 400, `activity limit: 0 gives all (${all}), 2 gives 2 (${two}), "abc" gives 400 (${bad})`)

		// A second question to the human on a ticket that already waits for the human is a "human" event too.
		const nh = b.tickets.find((t) => t.status === 'needs_human')
		await tool('human', { board: BOARD, id: nh.id, actor: ACTOR, question: 'second question' })
		const ev = (await api(`/api/boards/${BOARD}/activity?limit=5`)).events.find((e) => e.ticket === nh.id)
		ok(ev?.kind === 'human' && ev?.text === 'second question', `second human handoff on ${nh.id} logs kind human`, JSON.stringify(ev))
	})

	// ---------- 6. desktop ----------
	await section('check 6', async () => {
		const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } })
		contexts.push(ctx)
		const page = await ctx.newPage()
		await page.goto(`${base}/b/${BOARD}`)
		ok(await waitFor(async () => (await page.$('.vib-app')) !== null, 15000), 'desktop: .vib-app present')
		ok((await page.$('[data-testid="m-app"]')) === null, 'desktop: no m-app')
		ok(await waitFor(async () => (await page.$$('[data-testid="card"]')).length > 0, 15000), 'desktop: cards present')
	})

	// ---------- 7. no horizontal overflow ----------
	for (const [w, h] of [
		[390, 844],
		[320, 640],
	]) {
		await section(`check 7 at ${w}`, async () => {
			const page = await phone(w, h)
			await openPhone(page)
			await overflow(page, 'Now')
			await tab(page, 'activity').tap()
			await waitFor(async () => (await page.$$('[data-testid="m-event"]')).length > 0, 5000)
			await overflow(page, 'Activity')
			await tab(page, 'now').tap()
			await page.locator(`${group('working')} [data-testid="m-ticket"]`).first().tap()
			ok(await waitFor(async () => (await pageTicket(page)) !== null, 5000), `ticket page open at ${w} wide`)
			await overflow(page, 'ticket page')
			await page.close()
		})
	}

	// ---------- 8. board picker and last board ----------
	await section('check 8', async () => {
		const page = await phone()
		await openPhone(page, '#now')
		await page.locator('[data-testid="m-board-button"]').tap()
		ok(await page.locator('[data-testid="m-board-picker"]').isVisible(), 'board picker visible')
		const listed = await waitFor(async () => (await page.locator('[data-testid="m-board-item"]').count()) === 2, 5000)
		ok(listed, `picker lists 2 boards (${await page.locator('[data-testid="m-board-item"]').count()})`)
		await page.locator('[data-testid="m-board-item"][data-board-id="demo"]').tap()
		await page.waitForURL(/\/b\/demo/, { timeout: 15000 })
		ok(new URL(page.url()).pathname === '/b/demo', `picker opens /b/demo (${page.url()})`)

		const name = (await api('/api/boards')).find((b) => b.id === 'demo')?.name
		const p2 = await page.context().newPage()
		p2.on('pageerror', (e) => pageErrors.push(e.message))
		await p2.goto(`${base}/`)
		const named = await waitFor(async () => (await textOf(p2, '[data-testid="m-board-button"] .m-boardbtn__name')).trim() === name, 15000)
		ok(named, `/ opens the last board: button shows "${name}"`)
		await p2.close()
	})

	ok(pageErrors.length === 0, 'no uncaught page errors in the phone pages', pageErrors.slice(0, 5).join('\n'))
} catch (e) {
	ok(false, 'test run', e?.stack ?? String(e))
} finally {
	await closeContexts()
	await browser?.close().catch(() => {})
	await mcp?.close().catch(() => {})
	await stopServer()
	fs.rmSync(dir, { recursive: true, force: true })
}

console.log(`\n${passes} passed, ${fails} failed`)
process.exit(fails ? 1 : 0)
