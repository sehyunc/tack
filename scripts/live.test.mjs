import { chromium } from 'playwright-core'
import { bdCalls, bdRun, sleep, startFixture } from './harness.mjs'

const BOARD = 'with-children'
const RUNS = 3
const LIMIT_MS = 3000
const IDLE_S = Number(process.env.LIVE_IDLE_S ?? 120)
const CLOSED_S = Number(process.env.LIVE_CLOSED_S ?? 60)

let fails = 0
const ok = (cond, msg) => {
	if (!cond) fails++
	console.log(`${cond ? 'ok  ' : 'FAIL'} ${msg}`)
}

const fx = await startFixture({ port: 5888 })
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
	const board = await (await fetch(`${fx.base}/api/boards/${BOARD}`)).json()
	const epic = board.milestones[0].id
	const page = await (await browser.newContext({ viewport: { width: 1600, height: 900 } })).newPage()
	const errors = []
	page.on('pageerror', (e) => errors.push(e.message))
	await page.goto(`${fx.base}/b/${BOARD}`)
	await page.waitForSelector('body[data-board-ready="true"]', { timeout: 15000 })
	await page.evaluate(() => {
		window.__liveMark = 1
		const holds = (c) => {
			if (c.kind === 'title') return [...document.querySelectorAll('[data-testid="card"]')].some((e) => e.textContent.includes(c.text))
			if (c.kind === 'status') return document.querySelector(`[data-testid="card"][data-ticket-id="${c.id}"]`)?.getAttribute('data-status') === c.status
			return [...document.querySelectorAll(`[data-testid="ticket-panel"][data-ticket-id="${c.id}"] .vib-comment__text`)].some((e) => e.textContent.includes(c.text))
		}
		window.__arm = (c) => {
			window.__hit = null
			if (holds(c)) throw new Error(`condition already true: ${JSON.stringify(c)}`)
			const done = () => {
				if (window.__hit !== null || !holds(c)) return
				window.__hit = Date.now()
				mo.disconnect()
				clearInterval(iv)
			}
			const mo = new MutationObserver(done)
			mo.observe(document.body, { subtree: true, childList: true, attributes: true, characterData: true })
			const iv = setInterval(done, 20)
		}
	})

	const results = { create: [], claim: [], comment: [], close: [] }
	async function measure(kind, cond, args) {
		await page.evaluate((c) => window.__arm(c), cond)
		const r = bdRun(ws, args, 'live-test')
		const start = r.end - r.ms
		await page.waitForFunction(() => window.__hit !== null, null, { timeout: 15000, polling: 20 })
		const hit = await page.evaluate(() => window.__hit)
		results[kind].push({ fromEnd: hit - r.end, fromStart: hit - start, bd: r.ms })
		await sleep(500)
		return r
	}

	for (let i = 0; i < RUNS; i++) {
		const title = `Live card ${i} ${Date.now()}`
		const r = await measure('create', { kind: 'title', text: title }, ['q', title, '--parent', epic])
		const id = r.out.trim()
		ok((await page.locator(`[data-testid="card"][data-ticket-id="${id}"]`).count()) === 1, `run ${i + 1}: new card ${id}`)
		await measure('claim', { kind: 'status', id, status: 'in_progress' }, ['update', id, '--claim'])
		await page.locator(`[data-testid="tree-ticket"][data-ticket-id="${id}"]`).click()
		await page.waitForSelector(`[data-testid="ticket-panel"][data-ticket-id="${id}"]`)
		const text = `live comment ${i} ${Date.now()}`
		await measure('comment', { kind: 'comment', id, text }, ['comment', id, text])
		await measure('close', { kind: 'status', id, status: 'done' }, ['close', id, '-r', `closed by live test ${i}`])
		await page.keyboard.press('Escape')
	}
	ok((await page.evaluate(() => window.__liveMark)) === 1, 'no reload during the writes')
	ok(errors.length === 0, `no page error ${errors.slice(0, 3).join(' | ')}`)

	const stat = (xs) => {
		const s = [...xs].sort((a, b) => a - b)
		return { min: s[0], median: s[Math.floor(s.length / 2)], max: s[s.length - 1] }
	}
	const pad = (v, n) => String(v).padStart(n)
	console.log('')
	console.log('write     runs | from bd end (ms): min median    max | from bd start (ms): min median    max | bd command (ms): min median    max')
	for (const [kind, xs] of Object.entries(results)) {
		const e = stat(xs.map((x) => x.fromEnd))
		const s = stat(xs.map((x) => x.fromStart))
		const b = stat(xs.map((x) => x.bd))
		console.log(`${kind.padEnd(9)} ${pad(xs.length, 4)} | ${pad(e.min, 22)} ${pad(e.median, 6)} ${pad(e.max, 6)} | ${pad(s.min, 24)} ${pad(s.median, 6)} ${pad(s.max, 6)} | ${pad(b.min, 21)} ${pad(b.median, 6)} ${pad(b.max, 6)}`)
	}
	for (const [kind, xs] of Object.entries(results)) {
		console.log(`${kind} each run from bd end: ${xs.map((x) => x.fromEnd).join(' ')} ms; from bd start: ${xs.map((x) => x.fromStart).join(' ')} ms`)
		ok(xs.length === RUNS && xs.every((x) => x.fromEnd < LIMIT_MS), `${kind}: all ${RUNS} runs under ${LIMIT_MS} ms from the end of the bd command`)
	}
	console.log('')

	await sleep(2000)
	const idle0 = await bdCalls(fx.base)
	const t0 = Date.now()
	await sleep(IDLE_S * 1000)
	const idle1 = await bdCalls(fx.base)
	const perMin = ((idle1 - idle0) * 60000) / (Date.now() - t0)
	console.log(`idle, page open: ${idle1 - idle0} bd calls in ${((Date.now() - t0) / 1000).toFixed(0)} s = ${perMin.toFixed(2)} per minute`)
	ok(perMin <= 6, `idle with the page open: ${perMin.toFixed(2)} bd calls per minute (limit 6)`)

	await page.close()
	await sleep(1000)
	const closed0 = await bdCalls(fx.base)
	const t1 = Date.now()
	await sleep(CLOSED_S * 1000)
	const closed1 = await bdCalls(fx.base)
	console.log(`idle, page closed: ${closed1 - closed0} bd calls in ${((Date.now() - t1) / 1000).toFixed(0)} s`)
	ok(closed1 === closed0, `idle with no page: ${closed1 - closed0} bd calls (expect 0)`)
}
