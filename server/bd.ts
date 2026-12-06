import { execFile } from 'node:child_process'

const BD = process.env.TACK_BD || 'bd'
const TIMEOUT_MS = 30_000
const MAX_BUFFER = 64 * 1024 * 1024

let calls = 0

export function bdCalls(): number {
	return calls
}

export class BdError extends Error {
	constructor(
		message: string,
		readonly stdout: string,
		readonly stderr: string,
	) {
		super(message)
	}
}

export class BdRunner {
	private tail: Promise<unknown> = Promise.resolve()

	constructor(readonly workspace: string) {}

	run(args: string[]): Promise<string> {
		const job = this.tail.then(() => this.exec(args))
		this.tail = job.catch(() => undefined)
		return job
	}

	private exec(args: string[]): Promise<string> {
		calls++
		const argv = ['-C', this.workspace, '--readonly', ...args]
		return new Promise((resolve, reject) => {
			execFile(
				BD,
				argv,
				{ maxBuffer: MAX_BUFFER, timeout: TIMEOUT_MS, killSignal: 'SIGKILL', env: { ...process.env, BD_NON_INTERACTIVE: '1', BD_DISABLE_METRICS: '1', DO_NOT_TRACK: '1' } },
				(err, stdout, stderr) => {
					if (err) {
						const detail = String(stderr).trim().split('\n').filter((l) => l && !l.startsWith('warning:') && !l.startsWith('  ')).pop()
						reject(new BdError(`bd ${args[0]} failed: ${detail || err.message}`, String(stdout), String(stderr)))
						return
					}
					resolve(String(stdout))
				},
			)
		})
	}
}
