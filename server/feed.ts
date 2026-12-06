import fs from 'node:fs'
import path from 'node:path'
import type http from 'node:http'
import type { Board, BoardEvent } from '../src/shared/model'
import { BdError, BdRunner } from './bd'
import { toBoard, type ExportRow } from './board'
import { activity, journalEvents, type IssueState, type JournalEvent, type JournalRow } from './activity'
import type { Workspace } from './config'

const DEBOUNCE_MS = 100
const POLL_MS = 60_000
const PING_MS = 15_000
const RETRY_MS = [1000, 2000, 5000, 10_000]

export class BoardUnavailable extends Error {}

function parseExport(text: string): ExportRow[] {
	const rows: ExportRow[] = []
	for (const line of text.split('\n')) {
		const s = line.trim()
		if (!s.startsWith('{')) continue
		const r = JSON.parse(s) as ExportRow
		if (r._type === 'issue') rows.push(r)
	}
	return rows
}

function parseReady(text: string): string[] {
	const s = text.trim()
	if (!s) return []
	const list = JSON.parse(s) as { id: string }[] | null
	return Array.isArray(list) ? list.map((r) => r.id) : []
}

function parseJournal(text: string): JournalRow[] {
	const rows: JournalRow[] = []
	for (const line of text.split('\n')) {
		const s = line.trim()
		if (!s.startsWith('{')) continue
		const r = JSON.parse(s) as JournalRow
		if (typeof r.seq === 'number') rows.push(r)
	}
	return rows
}

export class Feed {
	readonly bd: BdRunner
	private board: Board | undefined
	private boardJson = ''
	private exportText: string | undefined
	private readyText: string | undefined
	private lastError: string | undefined
	private failures = 0
	private retry: NodeJS.Timeout | undefined
	private stale = true
	private running: Promise<void> | null = null
	private queued: Promise<void> | null = null
	private readonly watchers = new Map<string, { w: fs.FSWatcher; ino: number }>()
	private manifests = ''
	private debounce: NodeJS.Timeout | undefined
	private poll: NodeJS.Timeout | undefined
	private readonly subscribers = new Set<http.ServerResponse>()
	private journalSeq = 0
	private journalFirstTs: string | undefined
	private journalLastTs: string | undefined
	private journalProbed = false
	private journalBehind = false
	private journal: JournalEvent[] = []
	private readonly journalState = new Map<string, IssueState>()
	private disposed = false

	constructor(public ws: Workspace) {
		this.bd = new BdRunner(ws.path)
	}

	rename(name: string): void {
		if (name === this.ws.name) return
		this.ws = { ...this.ws, name }
		if (this.exportText !== undefined && this.readyText !== undefined) this.publish(this.build(this.exportText, this.readyText))
	}

	private get beadsDir(): string {
		return path.join(this.ws.path, '.beads')
	}

	ticketCount(): number {
		return this.board?.tickets.length ?? 0
	}

	async get(): Promise<Board> {
		if (this.manifestChanged()) this.stale = true
		if (this.stale || !this.board) await this.refresh()
		if (!this.board) throw new BoardUnavailable(this.lastError ?? 'board not loaded')
		return this.board
	}

	async activity(limit: number): Promise<BoardEvent[]> {
		const board = await this.get()
		return activity(board, this.journal, { firstTs: this.journalFirstTs, lastTs: this.journalLastTs, on: this.journalOn() }, limit)
	}

	subscribe(req: http.IncomingMessage, res: http.ServerResponse): void {
		res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' })
		this.subscribers.add(res)
		const ping = setInterval(() => res.write(': ping\n\n'), PING_MS)
		req.on('close', () => {
			clearInterval(ping)
			this.subscribers.delete(res)
			if (this.subscribers.size === 0) {
				this.stopPoll()
				this.stopRetry()
			}
		})
		this.startPoll()
		if (this.manifestChanged()) this.stale = true
		const first = this.stale || !this.board ? this.refresh() : Promise.resolve()
		void first.then(() => {
			if (this.board && this.subscribers.has(res)) this.send(res)
		})
	}

	dispose(): void {
		this.disposed = true
		for (const { w } of this.watchers.values()) w.close()
		this.watchers.clear()
		clearTimeout(this.debounce)
		this.stopPoll()
		this.stopRetry()
		for (const res of this.subscribers) res.end()
		this.subscribers.clear()
	}

	private send(res: http.ServerResponse): void {
		try {
			res.write(`event: board\ndata: ${this.boardJson}\n\n`)
		} catch {
			this.subscribers.delete(res)
		}
	}

	private startPoll(): void {
		if (this.poll) return
		this.poll = setInterval(() => void this.refresh(), POLL_MS)
	}

	private stopPoll(): void {
		clearInterval(this.poll)
		this.poll = undefined
	}

	private stopRetry(): void {
		clearTimeout(this.retry)
		this.retry = undefined
	}

	private failed(msg: string): void {
		this.stale = true
		this.lastError = msg
		if (this.failures === 0) console.error(`board ${this.ws.id}: ${msg}`)
		this.failures++
		if (this.retry || this.disposed || this.subscribers.size === 0) return
		const ms = RETRY_MS[Math.min(this.failures, RETRY_MS.length) - 1]
		this.retry = setTimeout(() => {
			this.retry = undefined
			if (this.subscribers.size > 0) void this.refresh()
		}, ms)
	}

	private succeeded(): void {
		this.stopRetry()
		if (this.failures > 0) console.error(`board ${this.ws.id}: refresh works again after ${this.failures} failed ${this.failures === 1 ? 'try' : 'tries'}`)
		this.failures = 0
		this.lastError = undefined
	}

	private build(exportText: string, readyText: string): Board {
		return toBoard({ id: this.ws.id, name: this.ws.name, workspace: this.ws.path }, parseExport(exportText), parseReady(readyText))
	}

	private publish(board: Board): void {
		this.board = board
		const json = JSON.stringify(board)
		if (json === this.boardJson) return
		this.boardJson = json
		for (const res of this.subscribers) this.send(res)
	}

	private nomsDirs(): string[] {
		const root = path.join(this.beadsDir, 'embeddeddolt')
		let names: string[]
		try {
			names = fs.readdirSync(root)
		} catch {
			return []
		}
		return names.map((n) => path.join(root, n, '.dolt', 'noms')).filter((d) => fs.existsSync(path.join(d, 'manifest')))
	}

	private readManifests(): string {
		return this.nomsDirs()
			.map((d) => {
				try {
					return fs.readFileSync(path.join(d, 'manifest'), 'utf8')
				} catch {
					return ''
				}
			})
			.join('\n')
	}

	private inode(dir: string): number | undefined {
		try {
			return fs.statSync(dir).ino
		} catch {
			return undefined
		}
	}

	private unwatch(dir: string): void {
		this.watchers.get(dir)?.w.close()
		this.watchers.delete(dir)
	}

	private watch(dir: string): void {
		const ino = this.inode(dir)
		if (ino === undefined) return
		try {
			const w = fs.watch(dir, { persistent: false }, (_event, name) => {
				if (name === null || String(name) === 'manifest') this.manifestEvent()
			})
			w.on('error', () => {
				w.close()
				if (this.watchers.get(dir)?.w === w) this.watchers.delete(dir)
			})
			this.watchers.set(dir, { w, ino })
		} catch {
			this.watchers.delete(dir)
		}
	}

	private ensureWatch(): void {
		if (this.disposed) return
		const dirs = this.nomsDirs()
		for (const [dir, { ino }] of this.watchers) if (!dirs.includes(dir) || this.inode(dir) !== ino) this.unwatch(dir)
		for (const d of dirs) if (!this.watchers.has(d)) this.watch(d)
	}

	private manifestChanged(): boolean {
		this.ensureWatch()
		const now = this.readManifests()
		if (now === this.manifests) return false
		this.manifests = now
		return true
	}

	private manifestEvent(): void {
		clearTimeout(this.debounce)
		this.debounce = setTimeout(() => {
			const now = this.readManifests()
			if (now === this.manifests) return
			this.manifests = now
			this.stale = true
			if (this.subscribers.size > 0) void this.refresh()
		}, DEBOUNCE_MS)
	}

	refresh(): Promise<void> {
		if (this.queued) return this.queued
		if (this.running) {
			this.queued = this.running.then(() => {
				this.queued = null
				return this.start()
			})
			return this.queued
		}
		return this.start()
	}

	private start(): Promise<void> {
		const p = this.load().finally(() => {
			if (this.running === p) this.running = null
		})
		this.running = p
		return p
	}

	private journalOn(): boolean {
		try {
			const text = fs.readFileSync(path.join(this.beadsDir, 'config.yaml'), 'utf8')
			return /^events-journal:\s*["']?(true|1|yes|on)["']?\s*$/im.test(text)
		} catch {
			return false
		}
	}

	private async load(): Promise<void> {
		if (this.disposed) return
		if (!fs.existsSync(this.beadsDir)) {
			this.failed(`no .beads folder in ${this.ws.path}`)
			return
		}
		this.ensureWatch()
		this.manifests = this.readManifests()
		this.stale = false
		try {
			const exportText = await this.bd.run(['export'])
			const readyText = await this.bd.run(['ready', '--json', '--limit', '0'])
			if (exportText === this.exportText && readyText === this.readyText && this.board && !this.journalBehind) {
				this.succeeded()
				return
			}
			const board = this.build(exportText, readyText)
			const exportChanged = exportText !== this.exportText
			let journalError: string | undefined
			if ((exportChanged || this.journalBehind) && (this.journalSeq > 0 || !this.journalProbed || this.journalOn())) {
				try {
					await this.readJournal()
					this.journalProbed = true
					this.journalBehind = false
				} catch (e) {
					this.journalBehind = true
					journalError = `journal: ${e instanceof Error ? e.message : String(e)}`
				}
			}
			this.exportText = exportText
			this.readyText = readyText
			this.publish(board)
			if (journalError) this.failed(journalError)
			else this.succeeded()
		} catch (e) {
			this.failed(e instanceof Error ? e.message : String(e))
		}
	}

	private resetJournal(seq: number): void {
		this.journalSeq = seq
		this.journalFirstTs = undefined
		this.journalLastTs = undefined
		this.journal = []
		this.journalState.clear()
	}

	private async readJournal(): Promise<void> {
		let text: string
		try {
			text = await this.bd.run(['events', 'tail', '--json', '--since', String(this.journalSeq)])
		} catch (e) {
			const out = e instanceof BdError ? e.stdout + e.stderr : ''
			const floor = /"floor"\s*:\s*(\d+)/.exec(out)
			if (!floor) throw e
			this.resetJournal(Math.max(0, Number(floor[1]) - 1))
			text = await this.bd.run(['events', 'tail', '--json', '--since', String(this.journalSeq)])
		}
		const rows = parseJournal(text).filter((r) => r.seq > this.journalSeq)
		if (rows.length === 0) return
		if (this.journalFirstTs === undefined) this.journalFirstTs = rows[0].ts
		this.journalLastTs = rows[rows.length - 1].ts
		this.journalSeq = rows[rows.length - 1].seq
		this.journal.push(...journalEvents(this.ws.id, rows, this.journalState))
	}
}
