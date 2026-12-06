import fs from 'node:fs'
import path from 'node:path'
import { chromium } from 'playwright-core'
import { startServer } from './harness.mjs'

const TIMEOUT = 20000

function parseArgs(argv) {
	const pos = []
	const opt = { port: 5892, prefix: '' }
	for (let i = 0; i < argv.length; i++) {
		if (argv[i] === '--port') opt.port = Number(argv[++i])
		else if (argv[i] === '--prefix') opt.prefix = argv[++i] ?? ''
		else pos.push(argv[i])
	}
	return { config: pos[0], out: pos[1], ...opt }
}

const args = parseArgs(process.argv.slice(2))
if (!args.config || !args.out || !Number.isInteger(args.port)) {
	console.error('usage: node scripts/shots.mjs <workspaces.json> <out-dir> [--port N] [--prefix beads-]')
	process.exit(2)
}
const config = path.resolve(args.config)
const outDir = path.resolve(args.out)
fs.mkdirSync(outDir, { recursive: true })

function pick(board) {
	const t = board.tickets
	return (
		t.find((x) => x.status === 'in_progress') ??
		t.find((x) => x.status === 'needs_human') ??
		t.find((x) => (x.comments ?? []).length > 0) ??
		t[0]
	)
}

const fontsReady = (page) => page.evaluate(() => document.fonts.ready.then(() => true))
const settled = (page) => page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(true)))))

async function shot(page, file) {
	await fontsReady(page)
	await settled(page)
	const p = path.join(outDir, `${args.prefix}${file}`)
	await page.screenshot({ path: p })
	console.log(p)
}

async function desktop(browser, base, board, ticket) {
	const ctx = await browser.newContext({ viewport: { width: 1600, height: 900 }, deviceScaleFactor: 2 })
	try {
		const page = await ctx.newPage()
		await page.goto(`${base}/b/${board.id}`)
		await page.waitForSelector('body[data-board-ready="true"]', { timeout: TIMEOUT })
		await page.evaluate(() => window.__vib.zoomToFit())
		await page.waitForSelector('body[data-board-ready="true"]', { timeout: TIMEOUT })
		await shot(page, `${board.id}-desktop.png`)
		if (!ticket) return
		await page.locator(`[data-testid="tree-ticket"][data-ticket-id="${ticket.id}"]`).click({ timeout: TIMEOUT })
		await page.waitForSelector(`[data-testid="ticket-panel"][data-ticket-id="${ticket.id}"]`, { timeout: TIMEOUT })
		await shot(page, `${board.id}-desktop-ticket.png`)
	} finally {
		await ctx.close()
	}
}

async function phone(browser, base, board, ticket) {
	const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true })
	try {
		const page = await ctx.newPage()
		const tab = (id) => page.locator(`[data-testid="m-tab"][data-tab="${id}"]`).tap({ timeout: TIMEOUT })
		await page.goto(`${base}/b/${board.id}#now`)
		await page.waitForFunction(() => document.querySelectorAll('[data-testid="m-group"]').length === 4, null, { timeout: TIMEOUT })
		await shot(page, `${board.id}-phone-now.png`)

		await tab('activity')
		await page.waitForFunction(
			() => !!document.querySelector('[data-testid="m-activity"] [data-testid="m-event"], [data-testid="m-activity"] .m-empty'),
			null,
			{ timeout: TIMEOUT },
		)
		await shot(page, `${board.id}-phone-activity.png`)

		await tab('board')
		await page.waitForSelector('body[data-board-ready="true"]', { timeout: TIMEOUT })
		await shot(page, `${board.id}-phone-board.png`)

		await tab('now')
		if (!ticket) return
		await page.evaluate((id) => (location.hash = `now/t/${encodeURIComponent(id)}`), ticket.id)
		await page.waitForSelector(`[data-testid="m-ticket-page"][data-ticket-id="${ticket.id}"]`, { timeout: TIMEOUT })
		await shot(page, `${board.id}-phone-ticket.png`)
	} finally {
		await ctx.close()
	}
}

let server = null
let browser = null
let code = 0
try {
	server = await startServer({ port: args.port, config })
	const boards = await (await fetch(`${server.base}/api/boards`)).json()
	browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', headless: true })
	for (const b of boards) {
		const r = await fetch(`${server.base}/api/boards/${b.id}`)
		if (!r.ok) {
			console.error(`board ${b.id}: GET ${r.status}`)
			code = 1
			continue
		}
		const board = await r.json()
		const ticket = pick(board)
		try {
			await desktop(browser, server.base, board, ticket)
			await phone(browser, server.base, board, ticket)
		} catch (e) {
			console.error(`board ${b.id}: ${String(e?.message ?? e).split('\n')[0]}`)
			code = 1
		}
	}
} catch (e) {
	console.error(String(e?.stack ?? e))
	code = 1
} finally {
	await browser?.close().catch(() => {})
	await server?.stop().catch(() => {})
}
process.exit(code)
