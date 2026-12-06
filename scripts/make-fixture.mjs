import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { bd, bdEnv, migrate } from './tack-to-beads.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
export const FIXTURES = [path.join(here, 'fixtures', 'demo.json'), path.join(here, 'fixtures', 'with-children.json')]
export const MARKER = '.tack-scratch'

const gitEnv = {
	...bdEnv,
	GIT_AUTHOR_NAME: 'tack fixture',
	GIT_AUTHOR_EMAIL: 'fixture@localhost',
	GIT_COMMITTER_NAME: 'tack fixture',
	GIT_COMMITTER_EMAIL: 'fixture@localhost',
}

export function run(cmd, args, cwd, env = gitEnv) {
	const r = spawnSync(cmd, args, { cwd, env, encoding: 'utf8' })
	if (r.error) throw r.error
	if (r.status !== 0) throw new Error(`${cmd} ${args.join(' ')} in ${cwd} failed (${r.status}): ${(r.stderr || r.stdout).trim()}`)
	return r.stdout
}

function isUnder(child, parent) {
	const rel = path.relative(parent, child)
	return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel)
}

export function prepareScratchDir(dir) {
	const abs = path.resolve(dir)
	if (fs.existsSync(abs)) {
		const real = fs.realpathSync(abs)
		const entries = fs.readdirSync(real)
		if (entries.length) {
			const ours = entries.includes(MARKER) || isUnder(real, fs.realpathSync(os.tmpdir()))
			if (!ours) throw new Error(`${abs} is not empty, has no ${MARKER} marker and is not under ${os.tmpdir()}; refusing to clear it`)
			for (const e of entries) fs.rmSync(path.join(real, e), { recursive: true, force: true })
		}
	}
	fs.mkdirSync(abs, { recursive: true })
	fs.writeFileSync(path.join(abs, MARKER), '')
	return abs
}

export function initWorkspace(dir, prefix, { git = true } = {}) {
	fs.mkdirSync(dir, { recursive: true })
	if (git) run('git', ['init', '-q'], dir)
	run('bd', ['init', '-p', prefix, '--skip-hooks', '--skip-agents', '-q'], dir)
}

export function makeFixture(outDir) {
	const out = prepareScratchDir(outDir)
	const workspaces = []
	const reports = []
	for (const file of FIXTURES) {
		const board = JSON.parse(fs.readFileSync(file, 'utf8'))
		const ws = path.join(out, board.id)
		initWorkspace(ws, board.prefix)
		reports.push(migrate(file, ws))
		bd(ws, ['config', 'set', 'events-journal', 'true'])
		workspaces.push(ws)
	}
	workspaces.sort()
	const listPath = path.join(out, 'workspaces.json')
	fs.writeFileSync(listPath, JSON.stringify(workspaces, null, '\t') + '\n')
	return { listPath, reports }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
	const outDir = process.argv[2]
	if (!outDir) {
		console.error('usage: node scripts/make-fixture.mjs <out-dir>')
		process.exit(2)
	}
	try {
		const { listPath, reports } = makeFixture(outDir)
		for (const r of reports) console.error(`${r.board}: ${r.created_count} issues in ${r.workspace} (${r.ms} ms)`)
		console.log(listPath)
	} catch (e) {
		console.error(e.message)
		process.exit(1)
	}
}
