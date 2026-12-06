import { chromium } from 'playwright-core'
import { bdJson, bdRun, sleep, startFixture, startServer } from './harness.mjs'

const PORT = Number(process.argv[2] ?? 5890)
const BOARD = 'with-children'
const ACTOR = 'mobile-test'
const PHONE = { width: 390, height: 844 }
const LIVE_MS = 3000

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)

let passes = 0
let fails = 0
function ok(cond, msg, detail = '') {
	if (cond) passes++
	else fails++
	console.log(`${cond ? 'ok  ' : 'FAIL'} ${msg}${!cond && detail ? `\n     ${detail}` : ''}`)
}

async function waitFor(fn, ms = LIVE_MS, step = 50) {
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

async function section(name, fn) {
	try {
		await fn()
	} catch (e) {
		ok(false, `${name}: error`, e?.stack ?? String(e))
	}
}

let fixture = null
let server = null
let base = ''
let ws = ''

async function api(p) {
	const r = await fetch(`${base}${p}`)
	if (!r.ok) throw new Error(`GET ${p}: ${r.status}`)
	return r.json()
}

const bd = (args) => bdRun(ws, args, ACTOR)

function readyCards(board) {
	const status = new Map(board.tickets.map((t) => [t.id, t.status]))
	return bdJson(ws, ['ready', '--limit', '0'])
		.map((r) => r.id)
		.filter((id) => status.get(id) === 'ready')
}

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
const events = (page) =>
	page.$$eval('[data-testid="m-event"]', (els) => els.map((e) => ({ kind: e.dataset.kind, ticket: e.dataset.ticketId, text: e.textContent ?? '' })))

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

async function stopFixtureServer() {
	process.kill(fixture.pid, 'SIGTERM')
	const gone = await waitFor(() => {
		try {
			process.kill(fixture.pid, 0)
			return false
		} catch {
			return true
		}
	}, 10000)
	if (!gone) throw new Error(`server ${fixture.pid} did not stop`)
}

const allActivity = async () => (await api(`/api/boards/${BOARD}/activity?limit=0`)).events

let claimed = ''

try {
	fixture = await startFixture({ port: PORT })
	server = fixture
	base = fixture.base
	ws = fixture.workspaces[BOARD]
	browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', headless: true })

	await section('setup', async () => {
		const board = await api(`/api/boards/${BOARD}`)
		const ready = readyCards(board)
		if (!ready.length) throw new Error(`no ready card on ${BOARD}`)
		claimed = ready[0]
		bd(['update', claimed, '--claim'])
		bd(['comment', claimed, 'mobile setup comment'])
		const t = (await api(`/api/boards/${BOARD}`)).tickets.find((x) => x.id === claimed)
		ok(t?.status === 'in_progress' && t.assignee === ACTOR && t.comments.at(-1)?.text === 'mobile setup comment', `setup: ${claimed} claimed by ${ACTOR} and commented`, JSON.stringify(t))
	})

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

	await section('check 2', async () => {
		const page = await phone()
		await openPhone(page)
		const board = await api(`/api/boards/${BOARD}`)
		const ready = readyCards(board)
		const T = board.tickets
		const doneSorted = T.filter((t) => t.status === 'done').sort((x, y) => doneTime(y) - doneTime(x))
		const want = {
			working: T.filter((t) => t.status === 'in_progress').length,
			needs: T.filter((t) => t.status === 'needs_human').length,
			next: ready.length,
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
		ok(shownWorking.includes(claimed), `working shows the claimed ${claimed}`)
		const humans = T.filter((t) => t.labels.includes('human')).map((t) => t.id).sort()
		ok(same([...shownNeeds].sort(), humans), 'Needs you = the cards with label human', `shown ${shownNeeds.join(',')}; want ${humans.join(',')}`)

		const shownNext = await ticketIds(page, group('next'))
		ok(same(shownNext, ready.slice(0, 5)), 'Up next shows the first 5 bd ready cards in bd order', `shown ${shownNext.join(',')}; want ${ready.slice(0, 5).join(',')}`)

		const shownDone = await ticketIds(page, group('done'))
		const wantDone = doneSorted.slice(0, 5).map((t) => t.id)
		ok(same(shownDone, wantDone), 'done shows the 5 newest by closed_at', `shown ${shownDone.join(',')}; want ${wantDone.join(',')}`)

		for (const [g, n] of [
			['next', want.next],
			['done', want.done],
		]) {
			const more = await page.$$eval(`${group(g)} [data-testid="m-more"]`, (els) => els.map((e) => e.textContent.trim()))
			const wantMore = n > 5 ? [`${n - 5} more`] : []
			ok(same(more, wantMore), `${g}: more button ${wantMore.length ? `"${wantMore[0]}"` : 'absent'}`, `shown ${JSON.stringify(more)}`)
		}

		if (want.next > 5) {
			await page.locator(`${group('next')} [data-testid="m-more"]`).tap()
			const all = await ticketIds(page, group('next'))
			ok(same(all, ready), 'Up next after "more" = every bd ready card in bd order', `shown ${all.join(',')}; want ${ready.join(',')}`)
		}
		await page.close()
	})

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
			const before = await page.$eval(`[data-testid="card"][data-ticket-id="${c.id}"]`, (e) => JSON.stringify(e.getBoundingClientRect()))
			await page.touchscreen.tap(c.x + c.w / 2, c.y + c.h / 2)
			ok(await waitTicketPage(page, c.id), `ticket page opens from Board (${c.id})`)
			await page.goBack()
			ok(await waitFor(async () => (await pageTicket(page)) === null), 'back closes the ticket page opened from Board')
			ok((await activeTab(page)) === 'board', 'Board tab still active after back')
			const after = await page.$eval(`[data-testid="card"][data-ticket-id="${c.id}"]`, (e) => JSON.stringify(e.getBoundingClientRect()))
			ok(before === after, `tap leaves the card where it was (${c.id})`, `${before} -> ${after}`)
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
		ok(await waitTicketPage(page, id, 15000), 'reload with a ticket page open shows the page again')
		await page.close()

		const direct = await phone()
		await direct.goto(`${base}/b/${BOARD}#activity/t/${id}`)
		ok(await waitTicketPage(direct, id, 15000), `direct load of #activity/t/${id} shows the ticket page`)
		await direct.goBack()
		ok(await waitFor(async () => (await pageTicket(direct)) === null), 'back after a direct load closes the ticket page')
		ok(direct.url().startsWith(`${base}/b/${BOARD}`) && (await activeTab(direct)) === 'activity', `back after a direct load stays on the Activity tab (${direct.url()})`)
		await direct.close()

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

	await section('check 4: live comment and close', async () => {
		const page = await phone()
		await openPhone(page)
		const text = `mobile live ${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
		const t0 = bd(['comment', claimed, text]).end
		const cardClamp = `${group('working')} [data-testid="m-ticket"][data-ticket-id="${claimed}"] .m-clamp`
		const shown = await waitFor(async () => (await textOf(page, cardClamp)).includes(text))
		ok(shown, `bd comment shows in the working card in under 3 s after the write (${Date.now() - t0} ms)`)

		await tab(page, 'activity').tap()
		const top = await waitFor(async () => (await events(page)).slice(0, 3).some((e) => e.kind === 'comment' && e.ticket === claimed && e.text.includes(text)))
		ok(top, 'Activity shows the comment event in the first 3 entries in under 3 s')
		const ev = (await allActivity()).find((e) => e.kind === 'comment' && e.ticket === claimed && e.text === text)
		ok(/^J\d+$/.test(ev?.id ?? '') && ev.actor === ACTOR, `the comment event comes from the bd journal with the actor (${ev?.id}, ${ev?.actor})`, JSON.stringify(ev))

		await tab(page, 'now').tap()
		const t1 = bd(['close', claimed, '-r', 'mobile test close']).end
		const inDone = await waitFor(async () => (await ticketIds(page, group('done'))).includes(claimed))
		ok(inDone, `closed ticket is in the done group in under 3 s after the write (${Date.now() - t1} ms)`)
		const stillWorking = (await ticketIds(page, group('working'))).includes(claimed)
		ok(!stillWorking, 'closed ticket left the working group')
		ok((await ticketIds(page, group('done')))[0] === claimed, 'closed ticket is the first of done')

		await tab(page, 'activity').tap()
		const closedEv = await waitFor(async () =>
			(await events(page)).some((e) => e.kind === 'closed' && e.ticket === claimed && e.text.includes('mobile test close')),
		)
		ok(closedEv, 'Activity shows a closed event with the reason in under 3 s')
		await page.close()
	})

	await section('check 4: live claim and human', async () => {
		const page = await phone()
		await openPhone(page)
		let board = await api(`/api/boards/${BOARD}`)
		const ready = readyCards(board)
		const [toClaim, toAsk] = ready
		if (!toAsk) throw new Error('fewer than 2 ready cards')

		const t0 = bd(['update', toClaim, '--claim']).end
		const working = await waitFor(async () => (await ticketIds(page, group('working'))).includes(toClaim))
		ok(working, `bd update --claim moves ${toClaim} to working in under 3 s after the write (${Date.now() - t0} ms)`)
		const after = readyCards(await api(`/api/boards/${BOARD}`))
		const shownNext = await ticketIds(page, group('next'))
		ok(same(shownNext, after.slice(0, 5)) && !after.includes(toClaim), 'Up next follows bd ready after the claim', `shown ${shownNext.join(',')}; bd ${after.join(',')}`)

		const question = `Which one, ${Date.now()}?`
		bd(['label', 'add', toAsk, 'human'])
		const t1 = bd(['comment', toAsk, question]).end
		const needs = await waitFor(async () => (await textOf(page, `${group('needs')} [data-testid="m-ticket"][data-ticket-id="${toAsk}"] .m-clamp`)).includes(question))
		ok(needs, `label human + comment puts ${toAsk} in Needs you with the question in under 3 s after the write (${Date.now() - t1} ms)`)
		ok(!(await ticketIds(page, group('next'))).includes(toAsk), `${toAsk} left Up next`)

		await tab(page, 'activity').tap()
		const humanEv = await waitFor(async () => (await events(page)).some((e) => e.kind === 'human' && e.ticket === toAsk))
		ok(humanEv, `Activity shows a human event for ${toAsk}`)
		const startedEv = await waitFor(async () => (await events(page)).some((e) => e.kind === 'started' && e.ticket === toClaim))
		ok(startedEv, `Activity shows a started event for ${toClaim}`)

		await tab(page, 'now').tap()
		bd(['update', toClaim, '--status', 'open'])
		const t2 = bd(['reopen', claimed]).end
		const back = await waitFor(async () => {
			const done = await ticketIds(page, group('done'))
			const work = await ticketIds(page, group('working'))
			return !work.includes(toClaim) && !done.includes(claimed)
		})
		ok(back, `bd update --status open and bd reopen show in under 3 s after the write (${Date.now() - t2} ms)`)
		board = await api(`/api/boards/${BOARD}`)
		const final = readyCards(board)
		const shownAll = await waitFor(async () => same(await ticketIds(page, group('next')), final.slice(0, 5)))
		ok(shownAll, 'Up next follows bd ready after unclaim and reopen', `bd ${final.join(',')}`)
		await page.close()
	})

	await section('check 5', async () => {
		const before = await allActivity()
		ok(before.some((e) => /^J\d+$/.test(e.id)) && before.some((e) => /^S\d+$/.test(e.id)), `activity has journal (J) and synthesized (S) events (${before.length})`)
		const ids = before.map((e) => e.id)
		ok(new Set(ids).size === ids.length, 'activity ids are unique')
		await closeContexts()
		await stopFixtureServer()
		server = await startServer({ port: PORT, config: fixture.config })
		base = server.base
		const after = await allActivity()
		const key = (e) => JSON.stringify(e)
		const a = new Set(after.map(key))
		const missing = before.filter((e) => !a.has(key(e)))
		const b = new Set(before.map(key))
		const extra = after.filter((e) => !b.has(key(e)))
		ok(missing.length === 0 && extra.length === 0 && after.length === before.length, `the same ${before.length} activity events after a restart`, `missing ${JSON.stringify(missing.slice(0, 3))}\n     extra ${JSON.stringify(extra.slice(0, 3))}`)

		const all = (await api(`/api/boards/${BOARD}/activity?limit=0`)).events.length
		const two = (await api(`/api/boards/${BOARD}/activity?limit=2`)).events.length
		const dflt = (await api(`/api/boards/${BOARD}/activity`)).events.length
		const bad = (await fetch(`${base}/api/boards/${BOARD}/activity?limit=abc`)).status
		const neg = (await fetch(`${base}/api/boards/${BOARD}/activity?limit=-1`)).status
		ok(all > two && two === 2 && dflt === Math.min(all, 300) && bad === 400 && neg === 400, `activity limit: 0 gives all (${all}), 2 gives 2 (${two}), none gives ${dflt}, "abc" gives ${bad}, -1 gives ${neg}`)
	})

	await section('check 6', async () => {
		const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } })
		contexts.push(ctx)
		const page = await ctx.newPage()
		await page.goto(`${base}/b/${BOARD}`)
		ok(await waitFor(async () => (await page.$('.vib-app')) !== null, 15000), 'desktop: .vib-app present')
		ok((await page.$('[data-testid="m-app"]')) === null, 'desktop: no m-app')
		ok(await waitFor(async () => (await page.$$('[data-testid="card"]')).length > 0, 15000), 'desktop: cards present')
	})

	for (const [w, h] of [
		[390, 844],
		[320, 640],
		[767, 900],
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

	await section('check 8', async () => {
		const page = await phone()
		await openPhone(page, '#now')
		await page.locator('[data-testid="m-board-button"]').tap()
		ok(await page.locator('[data-testid="m-board-picker"]').isVisible(), 'board picker visible')
		const boards = await api('/api/boards')
		const listed = await waitFor(async () => (await page.locator('[data-testid="m-board-item"]').count()) === boards.length, 5000)
		ok(listed && boards.length === 2, `picker lists ${boards.length} boards (${await page.locator('[data-testid="m-board-item"]').count()})`)
		await page.locator('[data-testid="m-board-item"][data-board-id="demo"]').tap()
		await page.waitForURL(/\/b\/demo/, { timeout: 15000 })
		ok(new URL(page.url()).pathname === '/b/demo', `picker opens /b/demo (${page.url()})`)

		const name = boards.find((b) => b.id === 'demo')?.name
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
	if (server && server !== fixture) await server.stop().catch(() => {})
	await fixture?.stop().catch(() => {})
}

console.log(`\n${passes} passed, ${fails} failed`)
process.exit(fails ? 1 : 0)
