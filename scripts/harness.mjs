import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { bdEnv } from './tack-to-beads.mjs'
import { makeFixture } from './make-fixture.mjs'

export const APP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

export function bdRun(workspace, args, actor = 'test-agent') {
	const t0 = Date.now()
	const r = spawnSync('bd', ['-C', workspace, ...args], { encoding: 'utf8', env: { ...bdEnv, BEADS_ACTOR: actor }, maxBuffer: 64 * 1024 * 1024 })
	if (r.status !== 0) throw new Error(`bd ${args.join(' ')} failed: ${r.stderr || r.stdout}`)
	return { out: r.stdout, ms: Date.now() - t0, end: Date.now() }
}

export function bdJson(workspace, args) {
	const { out } = bdRun(workspace, ['--readonly', ...args, '--json'])
	return out.trim() ? JSON.parse(out) : []
}

export function bdExport(workspace) {
	return bdRun(workspace, ['--readonly', 'export']).out
		.split('\n')
		.filter(Boolean)
		.map((l) => JSON.parse(l))
		.filter((r) => r._type === 'issue')
}

export async function startServer({ port, config }) {
	if (port < 5880 || port > 5899) throw new Error('test ports are 5880-5899')
	const base = `http://127.0.0.1:${port}`
	let log = ''
	const child = spawn(process.execPath, ['dist-server/index.mjs'], {
		cwd: APP,
		env: { ...process.env, PORT: String(port), TACK_WORKSPACES: config },
		stdio: ['ignore', 'pipe', 'pipe'],
	})
	child.stdout.on('data', (d) => (log += d))
	child.stderr.on('data', (d) => (log += d))
	const running = () => child.exitCode === null && child.signalCode === null
	const stop = async () => {
		if (!running()) return
		const exited = new Promise((r) => child.once('exit', r))
		child.kill('SIGTERM')
		await exited
	}
	for (let i = 0; i < 100; i++) {
		if (!running()) throw new Error(`server exited:\n${log}`)
		try {
			if ((await fetch(`${base}/healthz`)).ok) return { base, stop, log: () => log, pid: child.pid }
		} catch {}
		await sleep(100)
	}
	await stop()
	throw new Error(`server did not start:\n${log}`)
}

export async function startFixture({ port }) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tack-fixture-'))
	const config = makeFixture(dir).listPath
	const server = await startServer({ port, config })
	return {
		...server,
		dir,
		config,
		workspaces: { demo: path.join(dir, 'demo'), 'with-children': path.join(dir, 'with-children') },
		async stop() {
			await server.stop()
			fs.rmSync(dir, { recursive: true, force: true })
		},
	}
}

export async function bdCalls(base) {
	return (await (await fetch(`${base}/healthz`)).json()).bd_calls
}
