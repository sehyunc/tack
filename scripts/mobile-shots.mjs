// Phone layout screenshots with playwright-core and the system Chrome.
// Usage: node scripts/mobile-shots.mjs <baseUrl> <boardId> <outDir>
// Start the server first on a temp copy of the board data, not on the real data:
//   mkdir -p /tmp/tack-data && cp <board data files> /tmp/tack-data/
//   PORT=5890 BOARD_DATA_DIR=/tmp/tack-data npm run start
// Then: node scripts/mobile-shots.mjs http://127.0.0.1:5890 ar /tmp/tack-shots
import fs from 'node:fs'
import path from 'node:path'
import { chromium } from 'playwright-core'

const [baseArg, board, outArg] = process.argv.slice(2)
if (!baseArg || !board || !outArg) {
	console.error('usage: node scripts/mobile-shots.mjs <baseUrl> <boardId> <outDir>')
	process.exit(1)
}

const base = baseArg.replace(/\/$/, '')
const outDir = path.resolve(outArg)
fs.mkdirSync(outDir, { recursive: true })
const TIMEOUT = 15000
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', headless: true })
let step = 'start'
let code = 0

try {
	const context = await browser.newContext({
		viewport: { width: 390, height: 844 },
		deviceScaleFactor: 2,
		isMobile: true,
		hasTouch: true,
	})
	const page = await context.newPage()

	const shot = async (file) => {
		const file_path = path.join(outDir, file)
		await page.screenshot({ path: file_path })
		console.log(file_path)
	}

	// 1. Now tab
	step = 'now: m-group'
	await page.goto(`${base}/b/${board}#now`)
	await page.waitForSelector('[data-testid="m-group"]', { timeout: TIMEOUT })
	await sleep(500)
	await shot('mobile-now.png')

	// 2. Activity tab
	step = 'activity: tap tab'
	await page.locator('[data-testid="m-tab"][data-tab="activity"]').tap({ timeout: TIMEOUT })
	step = 'activity: m-event (3 s)'
	await page.waitForSelector('[data-testid="m-event"]', { timeout: 3000 }).catch(() => null)
	await sleep(300)
	await shot('mobile-activity.png')

	// 3. Board tab
	step = 'board: tap tab'
	await page.locator('[data-testid="m-tab"][data-tab="board"]').tap({ timeout: TIMEOUT })
	step = 'board: boardReady and card'
	await page.waitForFunction(
		() => document.body.dataset.boardReady === 'true' && !!document.querySelector('[data-testid="card"]'),
		null,
		{ timeout: TIMEOUT },
	)
	await sleep(1000)
	await shot('mobile-board.png')

	// 4. Ticket page from the Now tab
	step = 'ticket: tap Now tab'
	await page.locator('[data-testid="m-tab"][data-tab="now"]').tap({ timeout: TIMEOUT })
	step = 'ticket: tap first ticket'
	const working = page.locator('[data-testid="m-group"][data-group="working"] [data-testid="m-ticket"]').first()
	const target = (await working.count()) ? working : page.locator('[data-testid="m-ticket"]').first()
	await target.tap({ timeout: TIMEOUT })
	step = 'ticket: m-ticket-page'
	await page.waitForSelector('[data-testid="m-ticket-page"]', { timeout: TIMEOUT })
	await sleep(300)
	await shot('mobile-ticket.png')

	// 5. Board list, opened from the ticket page's parent screen
	step = 'boards: back from ticket page'
	await page.goBack({ timeout: TIMEOUT })
	step = 'boards: ticket page gone'
	await page.waitForSelector('[data-testid="m-ticket-page"]', { state: 'detached', timeout: TIMEOUT })
	step = 'boards: tap board button'
	await page.locator('[data-testid="m-board-button"]').tap({ timeout: TIMEOUT })
	step = 'boards: m-board-picker'
	await page.waitForSelector('[data-testid="m-board-picker"]', { timeout: TIMEOUT })
	await sleep(300)
	await shot('mobile-boards.png')
} catch (e) {
	console.error(`mobile-shots: failed at step "${step}": ${String(e.message).split('\n')[0]}`)
	code = 1
} finally {
	await browser.close()
}
process.exit(code)
