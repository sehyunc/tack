// Call every MCP tool once and check the results. Writes to the server's data dir: use a temp BOARD_DATA_DIR.
// Usage: node scripts/mcp-test.mjs http://127.0.0.1:5812/mcp
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'

const url = process.argv[2] ?? 'http://127.0.0.1:5812/mcp'
const client = new Client({ name: 'mcp-test', version: '0.0.1' })
await client.connect(new StreamableHTTPClientTransport(new URL(url)))

let fails = 0
const ok = (cond, msg) => {
	if (!cond) fails++
	console.log(`${cond ? 'ok  ' : 'FAIL'} ${msg}`)
}
async function call(name, args = {}, expectError = false) {
	const r = await client.callTool({ name, arguments: args })
	const text = r.content?.[0]?.text ?? ''
	if (!!r.isError !== expectError) console.log(`  unexpected isError=${r.isError} for ${name}: ${text}`)
	ok(!!r.isError === expectError && r.content.length === 1, `${name}${expectError ? ' (error)' : ''}`)
	if (r.isError || name === 'get_ticket_prompt') return text
	return JSON.parse(text)
}

const tools = (await client.listTools()).tools.map((t) => t.name).sort()
ok(tools.length === 27, `27 tools (17 contract tools + 10 agent tools): ${tools.join(", ")}`)

const boards = await call('list_boards')
ok(boards.some((b) => b.id === 'demo' && b.ticket_count === 38), 'list_boards has demo with 38')
const nb = await call('create_board', { id: 'mcp-test', name: 'MCP test', prefix: 'MT' })
ok(nb.id === 'mcp-test', 'create_board summary')
await call('create_board', { id: 'mcp-test', name: 'dup', prefix: 'MT' }, true)
const m1 = await call('create_milestone', { board: 'mcp-test', name: 'Stage A' })
const m0 = await call('create_milestone', { board: 'mcp-test', name: 'Stage 0' })
const mOrder = await call('create_milestone', { board: 'mcp-test', name: 'Stage A.5', after: m1.id })
const g = await call('get_board', { board: 'mcp-test' })
ok(g.milestones.map((m) => m.id).join() === [m1.id, mOrder.id, m0.id].join(), `milestone order with after: ${g.milestones.map((m) => m.id)}`)
const um = await call('update_milestone', { board: 'mcp-test', id: m0.id, name: 'Stage Z' })
ok(um.name === 'Stage Z', 'update_milestone')
const t1 = await call('create_ticket', { board: 'mcp-test', title: 'First', milestone: m1.id })
ok(t1.id === 'MT-1' && t1.status === 'backlog', `create_ticket id ${t1.id}`)
const t2 = await call('create_ticket', { board: 'mcp-test', title: 'Second', milestone: m1.id, blockers: ['MT-1'], status: 'ready' })
ok(t2.id === 'MT-2' && t2.blockers[0] === 'MT-1', 'create_ticket with blockers')
const c1 = await call('create_ticket', { board: 'mcp-test', title: 'Child', milestone: m1.id, parent: 'MT-1' })
await call('create_ticket', { board: 'mcp-test', title: 'Grandchild', milestone: m1.id, parent: c1.id }, true)
await call('create_ticket', { board: 'mcp-test', title: 'Wrong ms child', milestone: m0.id, parent: 'MT-1' }, true)
await call('add_blocker', { board: 'mcp-test', id: 'MT-1', blocker: 'MT-2' }, true) // cycle
await call('add_blocker', { board: 'mcp-test', id: 'MT-1', blocker: 'MT-1' }, true) // self
const ab = await call('add_blocker', { board: 'mcp-test', id: c1.id, blocker: 'MT-2' })
ok(ab.blockers.includes('MT-2'), 'add_blocker')
const gt = await call('get_ticket', { board: 'mcp-test', id: 'MT-1' })
ok(gt.blocks.includes('MT-2') && gt.children.includes(c1.id), 'get_ticket blocks/children')
const ut = await call('update_ticket', { board: 'mcp-test', id: 'MT-1', status: 'done', description: 'Line 1\n\nLine 2' })
ok(ut.status === 'done', 'update_ticket')
await call('update_ticket', { board: 'mcp-test', id: 'MT-1', status: 'nope' }, true)
const unb = await call('list_tickets', { board: 'mcp-test', unblocked: true })
ok(unb.map((t) => t.id).includes('MT-2') && !unb.some((t) => t.id === 'MT-1'), `list_tickets unblocked: ${unb.map((t) => t.id)}`)
const byParent = await call('list_tickets', { board: 'mcp-test', parent: 'MT-1' })
ok(byParent.length === 1 && byParent[0].id === c1.id, 'list_tickets parent')
const rb = await call('remove_blocker', { board: 'mcp-test', id: c1.id, blocker: 'MT-2' })
ok(!rb.blockers.includes('MT-2'), 'remove_blocker')
const prompt = await call('get_ticket_prompt', { board: 'mcp-test', id: 'MT-1' })
ok(prompt.includes('MT-1') && prompt.includes('First') && prompt.includes('Done') && prompt.includes('Stage A') && prompt.includes('Line 2') && prompt.includes('MT-2') && prompt.includes(c1.id), 'get_ticket_prompt contents')
const doc = await call('put_context', { board: 'mcp-test', title: 'Doc', body: '# Hi' })
const doc2 = await call('put_context', { board: 'mcp-test', title: 'Doc 2', body: 'x', id: doc.id })
ok(doc2.id === doc.id && doc2.title === 'Doc 2', 'put_context update')
const lc = await call('list_context', { board: 'mcp-test' })
ok(lc.length === 1, 'list_context')
const gc = await call('get_context', { board: 'mcp-test', id: doc.id })
ok(gc.body === 'x', 'get_context')
const dc = await call('delete_context', { board: 'mcp-test', id: doc.id })
ok(dc.deleted === doc.id, 'delete_context')
const del = await call('delete_ticket', { board: 'mcp-test', id: 'MT-1' })
ok(del.deleted.length === 2, `delete_ticket with child: ${del.deleted}`)
const after = await call('get_ticket', { board: 'mcp-test', id: 'MT-2' })
ok(after.blockers.length === 0, 'R4 blocker removed')
const gb = await call('get_board', { board: 'demo' })
ok(gb.status_counts.done !== undefined && gb.milestones[0].percent >= 0, `get_board market: ${JSON.stringify(gb.milestones[0])}`)
await call('get_board', { board: 'nope' }, true)

await client.close()
console.log(fails ? `${fails} FAILED` : 'ALL OK')
process.exit(fails ? 1 : 0)
