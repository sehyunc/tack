import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export interface Workspace {
	id: string
	name: string
	path: string
}

export const CONFIG_PATH = path.resolve(process.env.TACK_WORKSPACES || path.join(os.homedir(), '.config', 'tack', 'workspaces.json'))

const ID = /^[a-z0-9-]+$/

export function slug(s: string): string {
	return s
		.toLowerCase()
		.replace(/[^a-z0-9-]+/g, '-')
		.replace(/-+/g, '-')
		.replace(/^-|-$/g, '')
}

function entry(raw: unknown, i: number): Workspace | string {
	const obj = typeof raw === 'string' ? { path: raw } : raw
	if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return `entry ${i}: not a string or an object`
	const { path: p, id, name } = obj as { path?: unknown; id?: unknown; name?: unknown }
	if (typeof p !== 'string' || !path.isAbsolute(p)) return `entry ${i}: path must be an absolute folder`
	const folder = path.resolve(p)
	const base = path.basename(folder)
	if (id !== undefined && (typeof id !== 'string' || !ID.test(id))) return `entry ${i}: id must match [a-z0-9-]+`
	if (name !== undefined && typeof name !== 'string') return `entry ${i}: name must be a string`
	const wid = (id as string | undefined) ?? slug(base)
	if (!wid) return `entry ${i}: no id can be made from ${folder}`
	return { id: wid, name: (name as string | undefined) || base, path: folder }
}

export function parseConfig(text: string, log: (line: string) => void): Workspace[] | null {
	let data: unknown
	try {
		data = JSON.parse(text)
	} catch (e) {
		log(`config ${CONFIG_PATH}: bad JSON, keep the current boards: ${(e as Error).message}`)
		return null
	}
	if (!Array.isArray(data)) {
		log(`config ${CONFIG_PATH}: not a JSON array, keep the current boards`)
		return null
	}
	const out: Workspace[] = []
	data.forEach((raw, i) => {
		const w = entry(raw, i)
		if (typeof w === 'string') log(`config ${CONFIG_PATH}: skip ${w}`)
		else if (out.some((x) => x.id === w.id)) log(`config ${CONFIG_PATH}: skip entry ${i}: duplicate id ${w.id}`)
		else out.push(w)
	})
	return out
}

export function readConfig(log: (line: string) => void): Workspace[] | null {
	let text: string
	try {
		text = fs.readFileSync(CONFIG_PATH, 'utf8')
	} catch (e) {
		if ((e as NodeJS.ErrnoException).code === 'ENOENT') return []
		log(`config ${CONFIG_PATH}: ${(e as Error).message}, keep the current boards`)
		return null
	}
	return parseConfig(text, log)
}

export function watchConfig(onChange: () => void): () => void {
	const listener = (cur: fs.Stats, prev: fs.Stats) => {
		if (cur.mtimeMs !== prev.mtimeMs || cur.size !== prev.size || cur.ino !== prev.ino) onChange()
	}
	fs.watchFile(CONFIG_PATH, { interval: 1000, persistent: false }, listener)
	return () => fs.unwatchFile(CONFIG_PATH, listener)
}
