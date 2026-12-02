// The text of the `prime` tool: the workflow guide for an agent that is new to this server,
// plus the state of one board when the caller gives a board id.

import { STATUSES, progressText, milestoneProgress } from '../src/shared/model'
import { Store } from './store'

const CONTEXT_LIMIT = 6000

export const GUIDE = `# Tack: agent guide

This server is Tack, a visual issue board. A human watches it live in a browser: each change you make shows on the page within 2 s.
The board is the source of truth for task tracking in this project. Do not keep a separate markdown TODO list.

## Statuses
- backlog: not groomed yet; workable when unblocked.
- ready: groomed; workable when unblocked.
- in_progress: claimed by an agent (see assignee).
- in_review: work finished; waits for the human's review.
- needs_human: a decision only the human can make. Agents do not take these.
- done: closed, with a close reason.

## The loop
1. \`ready(board)\`: the tickets you can start now, best first.
2. \`show(board, id)\`: the full ticket, its dependencies and its comments.
3. \`claim(board, id, actor)\`: take the ticket (assignee = you, status in_progress). If refused, take another ticket.
4. Do the work.
5. \`comment(board, id, actor, text)\`: what changed, what you verified, commit ids.
6. \`close(board, id, actor, reason)\`: the ticket is done. The result lists the tickets that the close unblocked.
- A decision only the human can make: \`human(board, id, actor, question)\`, then continue with other work.
- You stop work on a claimed ticket: \`unclaim(board, id, actor, reason)\`.
- New follow-up work: \`create_ticket\`, then \`add_blocker(board, id, blocker)\` (ticket \`id\` depends on \`blocker\`).
- Nothing ready: \`blocked(board)\` shows which tickets wait on which.
- A ticket closed too early: \`reopen(board, id, actor, reason)\`.

## Session close
Before you say "done", close or comment every ticket you claimed.

## Rules
- Always pass \`actor\`: a short stable name for you or your session. Use the same name in every call.
- Do not delete tickets. Do not edit tickets that another agent claimed.
- Priorities are words: none, low, medium, high, urgent.
- Context documents (\`list_context\`, \`get_context\`) hold the project background. Read them before your first ticket.
`

export function primeText(store: Store, boardId?: string): string {
	const out = [GUIDE]
	if (boardId === undefined) {
		out.push('## Boards')
		const boards = store.listBoards()
		out.push(...(boards.length ? boards.map((b) => `- ${b.id}: ${b.name} (${b.ticket_count} tickets)`) : ['- none']))
		out.push('', 'Call `prime(board)` with a board id for the state of that board.', '')
		return out.join('\n')
	}
	const b = store.board(boardId)
	const summary = store.boardSummary(boardId)
	out.push(`## Board: ${b.name} (${b.id})`, '')
	out.push('Milestones (in stage order):')
	out.push(...(b.milestones.length ? b.milestones.map((m) => { const p = milestoneProgress(b, m); return `- ${m.id} ${m.name}: ${progressText(p)}, ${p.done} done` }) : ['- none']))
	out.push('')
	out.push(`Status counts: ${STATUSES.map((s) => `${s} ${summary.status_counts[s]}`).join(', ')}`)
	const ready = store.ready(boardId, { limit: 0 })
	out.push(`Ready to work on: ${ready.total} ticket${ready.total === 1 ? '' : 's'} (call \`ready\`)${ready.hint ? `; ${ready.hint}` : ''}`)
	out.push('')
	out.push('In progress:')
	const active = b.tickets.filter((t) => t.status === 'in_progress')
	out.push(...(active.length ? active.map((t) => `- ${t.id}: ${t.title} (assignee: ${t.assignee ?? 'none'})`) : ['- none']))
	out.push('')
	out.push('Context documents:')
	if (!b.context.length) out.push('- none')
	else {
		out.push(...b.context.map((c) => `- ${c.id}: ${c.title}`))
		const total = b.context.reduce((n, c) => n + c.body.length, 0)
		if (total < CONTEXT_LIMIT) {
			for (const c of b.context) out.push('', `### ${c.id}: ${c.title}`, '', c.body.trim() || '(empty)')
		} else out.push('', 'The documents are long: read each one with `get_context(board, id)`.')
	}
	out.push('')
	return out.join('\n')
}
