import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { bdCalls } from './bd'
import { CONFIG_PATH, readConfig, watchConfig, type Workspace } from './config'
import { BoardUnavailable, Feed } from './feed'

const HOST = '127.0.0.1'
const PORT = Number(process.env.PORT || 5810)
const LICENSE_KEY = process.env.TLDRAW_LICENSE_KEY || ''
const here = path.dirname(fileURLToPath(import.meta.url))
const STATIC_DIR = path.resolve(here, '../dist')

class HttpError extends Error {
	constructor(
		readonly status: number,
		message: string,
	) {
		super(message)
	}
}

let workspaces: Workspace[] = []
const feeds = new Map<string, Feed>()

function loadConfig() {
	const next = readConfig((line) => console.error(line))
	if (next === null) return
	for (const [id, feed] of feeds) {
		const w = next.find((x) => x.id === id)
		if (w && w.path === feed.ws.path) feed.rename(w.name)
		else {
			feed.dispose()
			feeds.delete(id)
		}
	}
	const before = workspaces.map((w) => w.id).join(',')
	workspaces = next
	const after = workspaces.map((w) => w.id).join(',')
	if (before !== after) console.log(`workspaces: ${after || '(none)'}`)
	preload(workspaces.filter((w) => !feeds.has(w.id)).map((w) => w.id))
}

let preloading: Promise<void> = Promise.resolve()

function preload(ids: string[]) {
	if (ids.length === 0) return
	preloading = preloading.then(async () => {
		for (const id of ids) {
			if (!workspaces.some((w) => w.id === id)) continue
			await feedOf(id)
				.get()
				.catch(() => undefined)
		}
	})
}

function feedOf(id: string): Feed {
	const w = workspaces.find((x) => x.id === id)
	if (!w) throw new HttpError(404, `unknown board ${id}`)
	let feed = feeds.get(id)
	if (!feed) {
		feed = new Feed(w)
		feeds.set(id, feed)
	}
	return feed
}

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

function serveStatic(req: http.IncomingMessage, res: http.ServerResponse, pathname: string) {
	let decoded: string
	try {
		decoded = decodeURIComponent(pathname)
	} catch {
		throw new HttpError(400, 'bad path')
	}
	let file = path.join(STATIC_DIR, decoded)
	if (file !== STATIC_DIR && !file.startsWith(STATIC_DIR + path.sep)) {
		res.writeHead(403).end()
		return
	}
	if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) {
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

function sendJson(res: http.ServerResponse, status: number, body: unknown) {
	const s = JSON.stringify(body)
	res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
	res.end(s)
}

async function boardOf(id: string) {
	try {
		return await feedOf(id).get()
	} catch (e) {
		if (e instanceof BoardUnavailable) throw new HttpError(502, e.message)
		throw e
	}
}

const server = http.createServer(async (req, res) => {
	try {
		const url = new URL(req.url ?? '/', `http://${HOST}`)
		const p = url.pathname
		if (req.method !== 'GET' && req.method !== 'HEAD') {
			res.writeHead(405, { allow: 'GET, HEAD' }).end()
			return
		}
		if (p === '/healthz') return sendJson(res, 200, { ok: true, bd_calls: bdCalls() })
		if (p === '/api/boards') return sendJson(res, 200, workspaces.map((w) => ({ id: w.id, name: w.name, ticket_count: feeds.get(w.id)?.ticketCount() ?? 0 })))
		const m = /^\/api\/boards\/([a-z0-9-]+)(\/events|\/activity)?$/.exec(p)
		if (m) {
			const [, boardId, sub] = m
			if (!sub) return sendJson(res, 200, await boardOf(boardId))
			if (sub === '/events') return feedOf(boardId).subscribe(req, res)
			const q = url.searchParams.get('limit')
			const limit = q === null || q === '' ? 300 : Number(q)
			if (!Number.isInteger(limit) || limit < 0) throw new HttpError(400, 'limit must be a whole number, 0 or more (0 = all)')
			await boardOf(boardId)
			return sendJson(res, 200, { events: await feedOf(boardId).activity(limit === 0 ? Infinity : limit) })
		}
		if (p.startsWith('/api/')) return sendJson(res, 404, { error: 'not found' })
		return serveStatic(req, res, p)
	} catch (e) {
		if (res.headersSent) {
			res.end()
			return
		}
		if (e instanceof HttpError) sendJson(res, e.status, { error: e.message })
		else {
			console.error(e)
			sendJson(res, 500, { error: e instanceof Error ? e.message : String(e) })
		}
	}
})

loadConfig()
const unwatch = watchConfig(loadConfig)

server.listen(PORT, HOST, () => {
	console.log(`tack on http://${HOST}:${PORT} (workspaces: ${CONFIG_PATH}, tldraw license key: ${LICENSE_KEY ? 'set' : 'not set'})`)
})

const stop = () => {
	unwatch()
	for (const feed of feeds.values()) feed.dispose()
	server.close()
	process.exit(0)
}
process.on('SIGINT', stop)
process.on('SIGTERM', stop)
