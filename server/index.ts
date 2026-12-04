// One server process: web UI, page API, live channel (SSE), MCP endpoint, /healthz.

import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { Store, StoreError } from './store'
import { createMcpServer } from './mcp'

const HOST = '127.0.0.1'
const PORT = Number(process.env.PORT || 5810)
const DATA_DIR = path.resolve(process.cwd(), process.env.BOARD_DATA_DIR || './data')
// tldraw license key (optional). A key is validated in the browser and can be public.
const LICENSE_KEY = process.env.TLDRAW_LICENSE_KEY || ''
const here = path.dirname(fileURLToPath(import.meta.url))
const STATIC_DIR = path.resolve(here, '../dist')

fs.mkdirSync(DATA_DIR, { recursive: true })
const store = new Store(DATA_DIR)
store.load()

const MIME: Record<string, string> = {
	'.html': 'text/html; charset=utf-8',
	'.js': 'text/javascript; charset=utf-8',
	'.mjs': 'text/javascript; charset=utf-8',
	'.css': 'text/css; charset=utf-8',
	'.json': 'application/json; charset=utf-8',
	'.svg': 'image/svg+xml',
	'.png': 'image/png',
	'.jpg': 'image/jpeg',
	'.woff': 'font/woff',
	'.woff2': 'font/woff2',
	'.ttf': 'font/ttf',
	'.ico': 'image/x-icon',
}

function sendJson(res: http.ServerResponse, status: number, body: unknown) {
	const s = JSON.stringify(body)
	res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
	res.end(s)
}

async function readBody(req: http.IncomingMessage): Promise<unknown> {
	const chunks: Buffer[] = []
	for await (const c of req) chunks.push(c as Buffer)
	const s = Buffer.concat(chunks).toString('utf8')
	return s ? JSON.parse(s) : undefined
}

function serveStatic(req: http.IncomingMessage, res: http.ServerResponse, pathname: string) {
	let file = path.join(STATIC_DIR, decodeURIComponent(pathname))
	if (!file.startsWith(STATIC_DIR)) {
		res.writeHead(403).end()
		return
	}
	if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) {
		// Client routes (/ and /b/<id>) get the app shell.
		if (pathname.startsWith('/assets/')) {
			res.writeHead(404).end('not found')
			return
		}
		file = path.join(STATIC_DIR, 'index.html')
	}
	if (!fs.existsSync(file)) {
		res.writeHead(500).end('UI not built: run npm run build')
		return
	}
	const ext = path.extname(file)
	if (path.basename(file) === 'index.html') {
		// The app shell carries the run-time settings in a meta element.
		const esc = LICENSE_KEY.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;')
		const html = fs.readFileSync(file, 'utf8').replace('name="tldraw-license-key" content=""', `name="tldraw-license-key" content="${esc}"`)
		res.writeHead(200, { 'content-type': MIME['.html'], 'cache-control': 'no-cache' })
		res.end(req.method === 'HEAD' ? undefined : html)
		return
	}
	const immutable = file.includes(`${path.sep}assets${path.sep}`)
	res.writeHead(200, {
		'content-type': MIME[ext] ?? 'application/octet-stream',
		'cache-control': immutable ? 'public, max-age=31536000, immutable' : 'no-cache',
	})
	if (req.method === 'HEAD') res.end()
	else fs.createReadStream(file).pipe(res)
}

async function handleMcp(req: http.IncomingMessage, res: http.ServerResponse) {
	if (req.method !== 'POST') {
		sendJson(res, 405, { jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed (stateless server)' }, id: null })
		return
	}
	const body = await readBody(req)
	const server = createMcpServer(store)
	const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined })
	res.on('close', () => {
		transport.close()
		server.close()
	})
	await server.connect(transport)
	await transport.handleRequest(req, res, body)
}

/** Page writes: the human edits that the goal allows (status, add or remove a blocker). */
function pageOp(boardId: string, op: { op: string; id: string; status?: string; blocker?: string }) {
	switch (op.op) {
		case 'set_status':
			return store.updateTicket(boardId, op.id, { status: op.status })
		case 'add_blocker':
			return store.addBlocker(boardId, op.id, op.blocker ?? '')
		case 'remove_blocker':
			return store.removeBlocker(boardId, op.id, op.blocker ?? '')
		default:
			throw new StoreError(`Unknown op "${op.op}"`)
	}
}

function handleEvents(req: http.IncomingMessage, res: http.ServerResponse, boardId: string) {
	store.board(boardId) // throws if unknown
	res.writeHead(200, {
		'content-type': 'text/event-stream',
		'cache-control': 'no-store',
		connection: 'keep-alive',
	})
	const send = () => {
		try {
			res.write(`event: board\ndata: ${JSON.stringify(store.board(boardId))}\n\n`)
		} catch {
			/* closed */
		}
	}
	const onChange = (id: string) => {
		if (id === boardId) send()
	}
	store.events.on('change', onChange)
	const ping = setInterval(() => res.write(': ping\n\n'), 15000)
	send()
	req.on('close', () => {
		clearInterval(ping)
		store.events.off('change', onChange)
	})
}

const server = http.createServer(async (req, res) => {
	try {
		const url = new URL(req.url ?? '/', `http://${HOST}`)
		const p = url.pathname
		if (p === '/healthz') return sendJson(res, 200, { ok: true })
		if (p === '/mcp') return await handleMcp(req, res)
		if (p === '/api/boards' && req.method === 'GET') return sendJson(res, 200, store.listBoards())
		const m = /^\/api\/boards\/([a-z0-9-]+)(\/events|\/op|\/activity)?$/.exec(p)
		if (m) {
			const [, boardId, sub] = m
			if (!sub && req.method === 'GET') return sendJson(res, 200, store.board(boardId))
			if (sub === '/events' && req.method === 'GET') return handleEvents(req, res, boardId)
			if (sub === '/activity' && req.method === 'GET') {
				// limit: default 300; 0 = all; a whole number or the request is refused.
				const q = url.searchParams.get('limit')
				const limit = q === null || q === '' ? 300 : Number(q)
				if (!Number.isInteger(limit) || limit < 0) throw new StoreError('limit must be a whole number, 0 or more (0 = all)')
				return sendJson(res, 200, { events: store.activity(boardId, limit === 0 ? Infinity : limit) })
			}
			if (sub === '/op' && req.method === 'POST') {
				const op = (await readBody(req)) as Parameters<typeof pageOp>[1]
				return sendJson(res, 200, store.runAs('page', () => pageOp(boardId, op)))
			}
		}
		if (p.startsWith('/api/')) return sendJson(res, 404, { error: 'not found' })
		if (req.method === 'GET' || req.method === 'HEAD') return serveStatic(req, res, p)
		res.writeHead(405).end()
	} catch (e) {
		if (res.headersSent) {
			res.end()
			return
		}
		if (e instanceof StoreError) sendJson(res, 400, { error: e.message })
		else {
			console.error(e)
			sendJson(res, 500, { error: e instanceof Error ? e.message : String(e) })
		}
	}
})

server.listen(PORT, HOST, () => {
	console.log(`tack on http://${HOST}:${PORT} (data: ${DATA_DIR}, tldraw license key: ${LICENSE_KEY ? 'set' : 'not set'})`)
})

const stop = () => {
	server.close()
	process.exit(0)
}
process.on('SIGINT', stop)
process.on('SIGTERM', stop)
