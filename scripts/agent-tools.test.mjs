// Test of the beads-style agent tools (prime, ready, show, claim, unclaim, close, reopen, comment, human, blocked).
// Plain Node, no dependencies. Starts the built server (npm run build first) on a free port in 5860-5879,
// with BOARD_DATA_DIR = a temp copy of scripts/fixtures/demo.json and scripts/fixtures/with-children.json.
// Usage (in app/): node scripts/agent-tools.test.mjs
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const APP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const DEMO = path.join(APP, 'scripts/fixtures/demo.json')
const FIXTURE = path.join(APP, 'scripts/fixtures/with-children.json')
const NEW_KEYS = ['started_at', 'closed_at', 'close_reason', 'comments']

let fails = 0
let passes = 0
function ok(cond, msg, detail = '') {
	if (cond) passes++
	else fails++
	console.log(`${cond ? 'ok  ' : 'FAIL'} ${msg}${!cond && detail ? `\n     ${detail}` : ''}`)
}

function portFree(port) {
	return new Promise((resolve) => {
		const s = net.createServer()
		s.once('error', () => resolve(false))
		s.listen(port, '127.0.0.1', () => s.close(() => resolve(true)))
	})
}

async function freePort() {
	for (let p = 5860; p <= 5879; p++) if (await portFree(p)) return p
	throw new Error('no free port in 5860-5879')
}

// ---------- server ----------
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vib-agent-tools-'))
fs.copyFileSync(DEMO, path.join(dir, 'demo.json'))
fs.copyFileSync(FIXTURE, path.join(dir, 'with-children.json'))
const port = await freePort()
const child = spawn(process.execPath, ['dist-server/index.mjs'], {
	cwd: APP,
	env: { ...process.env, PORT: String(port), BOARD_DATA_DIR: dir },
	stdio: ['ignore', 'pipe', 'pipe'],
})
let serverLog = ''
child.stdout.on('data', (d) => (serverLog += d))
child.stderr.on('data', (d) => (serverLog += d))
const base = `http://127.0.0.1:${port}`

function stop() {
	// Stop only the process this script started.
	if (child.exitCode === null) child.kill('SIGTERM')
	fs.rmSync(dir, { recursive: true, force: true })
}

async function waitHealthy() {
	for (let i = 0; i < 100; i++) {
		try {
			if ((await fetch(`${base}/healthz`)).ok) return
		} catch {}
		await new Promise((r) => setTimeout(r, 100))
	}
	throw new Error(`server did not start:\n${serverLog}`)
}

// ---------- MCP over HTTP (JSON-RPC POST, SSE response) ----------
let rpcId = 0
async function rpc(method, params = {}) {
	const res = await fetch(`${base}/mcp`, {
		method: 'POST',
		headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
		body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method, params }),
	})
	const text = await res.text()
	const msgs = text
		.split('\n')
		.filter((l) => l.startsWith('data:'))
		.map((l) => JSON.parse(l.slice(5)))
	const msg = msgs.find((m) => m.id === rpcId) ?? (text.trim().startsWith('{') ? JSON.parse(text) : undefined)
	if (!msg) throw new Error(`no response to ${method}: ${res.status} ${text.slice(0, 200)}`)
	if (msg.error) throw new Error(`${method}: ${JSON.stringify(msg.error)}`)
	return msg.result
}

/** Call a tool. Returns { isError, text, json }. */
async function call(name, args = {}) {
	const r = await rpc('tools/call', { name, arguments: args })
	const text = r.content?.[0]?.text ?? ''
	let json
	try {
		json = JSON.parse(text)
	} catch {}
	return { isError: !!r.isError, text, json, n: r.content?.length ?? 0 }
}

async function good(name, args) {
	const r = await call(name, args)
	if (r.isError) ok(false, `${name} succeeds`, r.text)
	return r
}

const hasNewKey = (t) => NEW_KEYS.some((k) => k in t)

try {
	await waitHealthy()

	// ---------- 0. Untouched board: reads add nothing, get_ticket is byte-identical ----------
	const fileBefore = fs.readFileSync(path.join(dir, 'demo.json'))
	const gtBefore = (await call('get_ticket', { board: 'demo', id: 'MA-1' })).text
	const ltBefore = (await call('list_tickets', { board: 'demo' })).text

	// ---------- 1. initialize, tools/list ----------
	const init = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'agent-tools-test', version: '0' } })
	ok(typeof init.instructions === 'string' && init.instructions.includes('prime') && init.instructions.includes('actor'), 'initialize returns instructions', init.instructions)
	const tools = (await rpc('tools/list')).tools.map((t) => t.name)
	const want = ['list_boards', 'create_board', 'get_board', 'list_tickets', 'get_ticket', 'create_ticket', 'update_ticket', 'delete_ticket', 'add_blocker', 'remove_blocker', 'create_milestone', 'update_milestone', 'list_context', 'get_context', 'put_context', 'delete_context', 'get_ticket_prompt', 'prime', 'ready', 'show', 'claim', 'unclaim', 'close', 'reopen', 'comment', 'human', 'blocked']
	ok(tools.length === 27 && want.every((n) => tools.includes(n)), `27 tools listed (${tools.length})`, want.filter((n) => !tools.includes(n)).join(','))

	// ---------- 2. prime ----------
	const p0 = await good('prime', {})
	ok(p0.n === 1 && p0.text.includes('## The loop') && p0.text.includes('demo') && p0.text.includes('with-children'), 'prime without board: guide + boards')
	const p1 = await good('prime', { board: 'with-children' })
	ok(p1.text.includes('## Board: ') && p1.text.includes('Status counts:') && p1.text.includes('MA-39') && p1.text.includes('### c1: Project overview'), 'prime with board: state, in progress, context body')

	// ---------- 3. Build a small board ----------
	await good('create_board', { id: 'agent-loop', name: 'Agent loop', prefix: 'AL' })
	const m0 = (await good('create_milestone', { board: 'agent-loop', name: 'Stage 0' })).json.id
	const m1 = (await good('create_milestone', { board: 'agent-loop', name: 'Stage 1' })).json.id
	const B = 'agent-loop'
	const A = (await good('create_ticket', { board: B, title: 'A first', milestone: m0, status: 'ready' })).json.id // AL-1
	const Bt = (await good('create_ticket', { board: B, title: 'B after A', milestone: m0, blockers: [A] })).json.id // AL-2
	const P = (await good('create_ticket', { board: B, title: 'P parent after A', milestone: m0, blockers: [A] })).json.id // AL-3
	const C = (await good('create_ticket', { board: B, title: 'C child of P', milestone: m0, parent: P })).json.id // AL-4
	const D = (await good('create_ticket', { board: B, title: 'D urgent later', milestone: m1, priority: 'urgent' })).json.id // AL-5
	const E = (await good('create_ticket', { board: B, title: 'E low', milestone: m0, priority: 'low' })).json.id // AL-6

	// New tickets show none of the new fields in the old tools.
	const fresh = (await good('list_tickets', { board: B })).json
	ok(fresh.every((t) => !hasNewKey(t)), 'new tickets carry no new fields in list_tickets')

	// ---------- 4. ready ----------
	const r1 = (await good('ready', { board: B })).json
	ok(r1.tickets.map((t) => t.id).join() === [A, E, D].join(), `ready order: ready first, milestone, priority (${r1.tickets.map((t) => t.id)})`)
	ok(r1.total === 3 && r1.returned === 3 && !('hint' in r1), 'ready total/returned')
	ok(!r1.tickets.some((t) => t.id === C), 'child of a blocked parent is not ready')
	ok(!r1.tickets.some((t) => t.id === P), 'parent with open children is not ready')
	const keys = Object.keys(r1.tickets[0]).join()
	ok(keys === 'id,title,status,priority,milestone,milestone_name,parent,assignee,labels,blocks', `ready item keys: ${keys}`)
	ok(r1.tickets[0].blocks.join() === [Bt, P].join() && r1.tickets[0].milestone_name === 'Stage 0', 'ready item blocks + milestone_name')
	const rl = (await good('ready', { board: B, limit: 1 })).json
	ok(rl.total === 3 && rl.returned === 1, 'ready limit')
	const rm = (await good('ready', { board: B, milestone: m1 })).json
	ok(rm.total === 1 && rm.tickets[0].id === D, 'ready milestone filter')

	// ---------- 5. The loop on A ----------
	const s1 = (await good('show', { board: B, id: A })).json
	ok(s1.parent === null && s1.is_blocked === false && Array.isArray(s1.comments) && s1.comments.length === 0 && s1.blocks.map((x) => x.id).join() === [Bt, P].join(), 'show A')
	const sc = (await good('show', { board: B, id: C })).json
	ok(sc.parent?.id === P && sc.is_blocked === true && sc.blocked_by.join() === A, 'show C: parent ref, blocked through parent')

	// Live: a claim shows on the page channel.
	const ctl = new AbortController()
	const live = []
	const evRes = await fetch(`${base}/api/boards/${B}/events`, { signal: ctl.signal })
	const reader = evRes.body.getReader()
	const pump = (async () => {
		const dec = new TextDecoder()
		let buf = ''
		try {
			for (;;) {
				const { value, done } = await reader.read()
				if (done) break
				buf += dec.decode(value, { stream: true })
				let i
				while ((i = buf.indexOf('\n\n')) >= 0) {
					const ev = buf.slice(0, i)
					buf = buf.slice(i + 2)
					const d = ev.split('\n').find((l) => l.startsWith('data: '))
					if (d) live.push(JSON.parse(d.slice(6)))
				}
			}
		} catch {}
	})()
	await new Promise((r) => setTimeout(r, 200))

	const cl = await good('claim', { board: B, id: A, actor: 'alice' })
	ok(cl.json.status === 'in_progress' && cl.json.assignee === 'alice' && typeof cl.json.started_at === 'string', 'claim A by alice')
	const startedAt = cl.json.started_at
	await new Promise((r) => setTimeout(r, 300))
	ok(live.some((b) => b.tickets?.find((t) => t.id === A)?.status === 'in_progress'), 'claim is pushed to the page channel')
	ctl.abort()
	await pump

	const again = await good('claim', { board: B, id: A, actor: 'alice' })
	ok(again.json.updated_at === cl.json.updated_at, 'claim again by the same actor: success, no write')
	const bob = await call('claim', { board: B, id: A, actor: 'bob' })
	ok(bob.isError && bob.text === 'ticket already claimed by alice', 'second actor claim refused with exact text', bob.text)
	const cm = await good('comment', { board: B, id: A, actor: 'alice', text: 'Changed x; verified with npm test; commit abc123' })
	ok(cm.json.id === 'k1' && cm.json.author === 'alice', 'comment k1')
	const empty = await call('comment', { board: B, id: A, actor: 'alice', text: '  ' })
	ok(empty.isError, 'empty comment refused')
	const bobClose = await call('close', { board: B, id: A, actor: 'bob' })
	ok(bobClose.isError && bobClose.text === `cannot close ${A}: assignee is "alice", actor is "bob"; pass force to override`, 'close by another actor refused', bobClose.text)
	const closed = await good('close', { board: B, id: A, actor: 'alice', reason: 'Implemented' })
	ok(closed.json.closed.status === 'done' && closed.json.closed.close_reason === 'Implemented' && !!closed.json.closed.closed_at, 'close A')
	ok(closed.json.unblocked.map((t) => t.id).join() === [Bt, C].join(), `close unblocked = [B, C] (${closed.json.unblocked.map((t) => t.id)})`)
	ok(Object.keys(closed.json.unblocked[0]).join() === 'id,title,status,priority', 'unblocked item keys')
	const sA = (await good('show', { board: B, id: A })).json
	ok(sA.comments.map((c) => c.id).join() === 'k1,k2' && sA.comments[1].text === 'Closed: Implemented', 'close adds comment k2')
	const prompt = (await good('get_ticket_prompt', { board: B, id: A })).text
	ok(prompt.includes('Close reason: Implemented') && prompt.includes('## Comments') && prompt.includes('commit abc123'), 'prompt has close reason + comments')
	const promptE = (await good('get_ticket_prompt', { board: B, id: E })).text
	ok(!promptE.includes('## Comments') && !promptE.includes('Close reason'), 'prompt without comments has no new sections')
	const closeAgain = await good('close', { board: B, id: A, actor: 'alice' })
	ok(closeAgain.json.unblocked.length === 0 && closeAgain.json.closed.updated_at === closed.json.closed.updated_at, 'close of a done ticket: no write')

	const ro = await good('reopen', { board: B, id: A, actor: 'alice', reason: 'Regression' })
	ok(ro.json.status === 'ready' && !('closed_at' in ro.json) && !('close_reason' in ro.json) && ro.json.assignee === 'alice' && ro.json.started_at === startedAt, 'reopen A')
	const ro2 = await call('reopen', { board: B, id: E, actor: 'alice' })
	ok(!ro2.isError && ro2.text === `${E} is not done (status: backlog); nothing to do`, 'reopen of not-done ticket: plain message', ro2.text)

	// ---------- 6. Refusals ----------
	const blk = await call('claim', { board: B, id: Bt, actor: 'alice' })
	ok(blk.isError && blk.text === `cannot claim blocked ticket: ${Bt} is blocked by [${A}] (pass force to override)`, 'blocked claim refused', blk.text)
	const pc = await call('close', { board: B, id: P, actor: 'alice' })
	ok(pc.isError && pc.text === `cannot close ${P}: 1 open child ticket(s); close children first or pass force`, 'parent with open children cannot close', pc.text)
	const r2 = (await good('ready', { board: B })).json
	ok(!r2.tickets.some((t) => t.id === C) && !r2.tickets.some((t) => t.id === Bt), 'after reopen: child of blocked parent and B not ready')
	const bl = (await good('blocked', { board: B })).json
	ok(bl.map((t) => t.id).join() === [Bt, P, C].join() && bl[2].blocked_by[0].id === A, `blocked list (${bl.map((t) => t.id)})`)
	const pre = await good('update_ticket', { board: B, id: E, assignee: 'carol' })
	const asg = await call('claim', { board: B, id: E, actor: 'alice' })
	ok(asg.isError && asg.text === 'ticket already assigned to "carol"; coordinate with the holder or pass force if the claim is abandoned', 'claim of ticket assigned to another refused', asg.text)
	ok(pre.json.assignee === 'carol' && (await good('ready', { board: B })).json.tickets.find((t) => t.id === E)?.assignee === 'carol', 'pre-assigned open ticket listed with assignee')
	const nh = await call('claim', { board: B, id: A, actor: 'alice', force: true })
	ok(!nh.isError, 'claim A again')

	// ---------- 7. human ----------
	const hu = await good('human', { board: B, id: D, actor: 'alice', question: 'Which API should we use?' })
	ok(hu.json.status === 'needs_human' && hu.json.comments.at(-1).text === 'Needs human: Which API should we use?', 'human')
	const hc = await call('claim', { board: B, id: D, actor: 'alice' })
	ok(hc.isError && hc.text === 'ticket not claimable: status needs_human', 'needs_human not claimable', hc.text)
	ok(!(await good('ready', { board: B })).json.tickets.some((t) => t.id === D), 'needs_human not ready')

	// ---------- 8. unclaim ----------
	await good('claim', { board: B, id: E, actor: 'alice', force: true })
	const ub = await call('unclaim', { board: B, id: E, actor: 'bob' })
	ok(ub.isError && ub.text === `ticket claimed by a different actor: ${E} is held by alice; pass force only if their claim is abandoned`, 'unclaim by another actor refused', ub.text)
	const ua = await good('unclaim', { board: B, id: E, actor: 'alice', reason: 'Out of time' })
	ok(ua.json.status === 'ready' && ua.json.assignee === null && ua.json.comments.at(-1).text === 'Unclaimed: Out of time', 'unclaim')

	// ---------- 9. Aliases and error texts ----------
	const al1 = await good('show', { board_id: B, ticket_id: A })
	ok(al1.json?.id === A, 'show with board_id + ticket_id')
	const al2 = await good('get_ticket', { board_id: B, issue_id: A })
	ok(al2.json?.id === A && Array.isArray(al2.json.blocks), 'get_ticket with board_id + issue_id')
	const al3 = await good('get_ticket_prompt', { board_id: B, ticket_id: A })
	ok(al3.text.startsWith(`# ${A}:`), 'get_ticket_prompt with aliases')
	const al4 = await good('comment', { board_id: B, issue_id: E, actor: 'alice', text: 'via alias' })
	ok(al4.json?.text === 'via alias', 'comment with aliases')
	const al5 = await good('ready', { board_id: B })
	ok(al5.json?.total >= 1, 'ready with board_id')
	const nb = await call('ready', { board: 'nope' })
	ok(nb.isError && nb.text.startsWith('no board "nope"; boards: ') && nb.text.includes('agent-loop') && nb.text.includes('demo'), 'unknown board text', nb.text)
	const nt = await call('show', { board: B, id: 'al-1' })
	ok(nt.isError && nt.text === `no ticket "al-1" on board ${B}; did you mean ${A}?`, 'unknown ticket: did you mean (case)', nt.text)
	const nt2 = await call('show', { board: B, id: '2' })
	ok(nt2.isError && nt2.text.includes(`did you mean ${Bt}?`), 'unknown ticket: did you mean (prefix)', nt2.text)
	const na = await call('claim', { board: B, id: Bt, actor: '' })
	ok(na.isError, 'claim without actor refused')

	// ---------- 10. Old paths keep closed_at true ----------
	const ud = await good('update_ticket', { board: B, id: Bt, status: 'done' })
	ok(typeof ud.json.closed_at === 'string', 'update_ticket to done sets closed_at')
	const ub2 = await good('update_ticket', { board: B, id: A, status: 'done' })
	await good('close', { board: B, id: A, actor: 'alice', reason: 'x' })
	const back = await good('update_ticket', { board: B, id: A, status: 'ready' })
	ok(ub2.json.closed_at && !('closed_at' in back.json) && !('close_reason' in back.json), 'update_ticket away from done clears closed_at and close_reason')
	const page = await fetch(`${base}/api/boards/${B}/op`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ op: 'set_status', id: E, status: 'done' }) })
	ok(page.ok && typeof (await page.json()).closed_at === 'string', 'page status menu to done sets closed_at')

	// ---------- 11. Untouched board after all of this ----------
	await good('show', { board: 'demo', id: 'MA-1' })
	await good('ready', { board: 'demo', limit: 0 })
	await good('blocked', { board: 'demo' })
	await good('prime', { board: 'demo' })
	await good('close', { board: 'demo', id: 'MA-1', actor: 'x' }) // MA-1 is done: no-op
	await good('reopen', { board: 'demo', id: 'MA-5', actor: 'x' }) // MA-5 is not done: no-op
	const gtAfter = (await call('get_ticket', { board: 'demo', id: 'MA-1' })).text
	const ltAfter = (await call('list_tickets', { board: 'demo' })).text
	ok(gtBefore === gtAfter, 'get_ticket output byte-identical before/after reads and no-ops')
	ok(ltBefore === ltAfter && JSON.parse(ltAfter).every((t) => !hasNewKey(t)), 'list_tickets identical, no new keys')
	ok(Buffer.compare(fileBefore, fs.readFileSync(path.join(dir, 'demo.json'))) === 0, 'board file unchanged on disk')
} catch (e) {
	ok(false, 'test run', e.stack)
} finally {
	stop()
}

console.log(`\n${passes} passed, ${fails} failed`)
process.exit(fails ? 1 : 0)
