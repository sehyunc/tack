// MCP tools (contract section 3). Each tool calls the store module.

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import { Store, StoreError } from './store'
import { ticketPrompt } from '../src/shared/model'
import { primeText } from './prime'

type ToolResult = { content: { type: 'text'; text: string }[]; isError?: boolean }

/** plain: true = text as is; 'auto' = text as is when the value is a string, else JSON. */
function run(fn: () => unknown, plain: boolean | 'auto' = false): ToolResult {
	try {
		const v = fn()
		const asText = plain === true || (plain === 'auto' && typeof v === 'string')
		return { content: [{ type: 'text', text: asText ? String(v) : JSON.stringify(v, null, 2) }] }
	} catch (e) {
		return { content: [{ type: 'text', text: e instanceof Error ? e.message : String(e) }], isError: true }
	}
}

const statusEnum = z.enum(['backlog', 'ready', 'in_progress', 'in_review', 'needs_human', 'done'])
const priorityEnum = z.enum(['none', 'low', 'medium', 'high', 'urgent'])

export const INSTRUCTIONS = [
	'Tack: the visual issue board and task tracker of this project. A human watches the board live in a browser.',
	'Call `prime` first (with a `board` id when you know it): it gives the workflow guide and the board state.',
	'The loop: ready → show → claim → comment → close.',
	'Pass the same `actor` name (a short stable name for you or your session) in every call.',
	'Hand decisions that only the human can make to `human`; do not keep a separate TODO list.',
].join('\n')

// Aliases that agents used to other trackers send. Accepted on the agent tools and on get_ticket(_prompt).
const aliases = {
	board_id: z.string().optional().describe('Alias of `board`'),
	ticket_id: z.string().optional().describe('Alias of `id`'),
	issue_id: z.string().optional().describe('Alias of `id`'),
}
type Aliased = { board?: string; board_id?: string; id?: string; ticket_id?: string; issue_id?: string }
function boardArg(a: Aliased): string {
	const v = a.board ?? a.board_id
	if (!v) throw new StoreError('board is required: pass the board id (list_boards lists them)')
	return v
}
function idArg(a: Aliased): string {
	const v = a.id ?? a.ticket_id ?? a.issue_id
	if (!v) throw new StoreError('id is required: pass the ticket id, for example MA-12')
	return v
}

export function createMcpServer(store: Store): McpServer {
	const server = new McpServer({ name: 'tack', version: '0.1.0' }, { instructions: INSTRUCTIONS })
	const board = z.string().describe('Board id')
	const boardA = z.string().optional().describe('Board id (required; alias: board_id)')
	const idA = z.string().optional().describe('Ticket id, for example MA-12 (required; aliases: ticket_id, issue_id)')
	const actor = z.string().describe('Your short stable name (the same in every call), for example claude-1')
	const force = z.boolean().optional().describe('Override the safety checks. Use only when the other claim is abandoned or the human said so.')

	server.registerTool('list_boards', { description: 'List all boards: id, name, ticket count. For the workflow guide and a board overview, call prime.', inputSchema: {} }, () =>
		run(() => store.listBoards()),
	)

	server.registerTool(
		'create_board',
		{
			description: 'Create a new empty board (no milestones, no tickets). id: [a-z0-9-]+. New ticket ids are PREFIX-<number>.',
			inputSchema: { id: z.string(), name: z.string(), prefix: z.string() },
		},
		(a) => run(() => store.createBoard(a.id, a.name, a.prefix)),
	)

	server.registerTool(
		'get_board',
		{
			description: 'Board summary: milestones in stage order with progress (percent, total, done), ticket count per status, context document ids and titles.',
			inputSchema: { board },
		},
		(a) => run(() => store.boardSummary(a.board)),
	)

	server.registerTool(
		'list_tickets',
		{
			description:
				'List full ticket objects, with optional filters (all filters must match). unblocked=true: tickets that are not done and whose own blockers are all done. For "what can I work on", call `ready` instead: it also checks parent blockers, open children and status, and sorts by priority.',
			inputSchema: {
				board,
				status: statusEnum.optional(),
				milestone: z.string().optional(),
				parent: z.string().nullable().optional().describe('Parent ticket id; null for top-level tickets'),
				unblocked: z.boolean().optional(),
			},
		},
		(a) => run(() => store.listTickets(a.board, { status: a.status, milestone: a.milestone, parent: a.parent, unblocked: a.unblocked })),
	)

	server.registerTool(
		'get_ticket',
		{
			description: 'One ticket (all stored fields) plus `blocks` (ids of tickets it blocks) and `children` (ids). For a richer view with titles, blocked state and comments, call `show`.',
			inputSchema: { board: boardA, id: idA, ...aliases },
		},
		(a) => run(() => store.ticketDetail(boardArg(a), idArg(a))),
	)

	server.registerTool(
		'create_ticket',
		{
			description:
				'Create a ticket (default status backlog, priority none). milestone: a milestone id from get_board. A child (with parent) takes the milestone of its parent; a child cannot have children. blockers: ids of tickets this ticket depends on.',
			inputSchema: {
				board,
				title: z.string(),
				milestone: z.string(),
				status: statusEnum.optional(),
				parent: z.string().nullable().optional(),
				blockers: z.array(z.string()).optional(),
				assignee: z.string().nullable().optional(),
				labels: z.array(z.string()).optional(),
				priority: priorityEnum.optional(),
				description: z.string().optional(),
			},
		},
		(a) => {
			const { board: b, ...rest } = a
			return run(() => store.createTicket(b, rest))
		},
	)

	server.registerTool(
		'update_ticket',
		{
			description:
				'Update fields of a ticket; fields you leave out keep their value. Blockers change through add_blocker and remove_blocker. A parent that changes milestone takes its children along. Agents: change status with claim, close, human, unclaim and reopen instead.',
			inputSchema: {
				board,
				id: z.string(),
				title: z.string().optional(),
				status: statusEnum.optional(),
				milestone: z.string().optional(),
				parent: z.string().nullable().optional(),
				assignee: z.string().nullable().optional(),
				labels: z.array(z.string()).optional(),
				priority: priorityEnum.optional(),
				description: z.string().optional(),
			},
		},
		(a) => {
			const { board: b, id, ...rest } = a
			return run(() => store.updateTicket(b, id, rest))
		},
	)

	server.registerTool(
		'delete_ticket',
		{ description: 'Delete a ticket and its children, and remove it from all blocker lists. Cannot be undone; agents do not delete tickets (close them instead).', inputSchema: { board, id: z.string() } },
		(a) => run(() => store.deleteTicket(a.board, a.id)),
	)

	server.registerTool(
		'add_blocker',
		{ description: 'Ticket `id` depends on ticket `blocker` (blocker must be done first). Refused when it makes a cycle; no change when the link exists.', inputSchema: { board, id: z.string(), blocker: z.string() } },
		(a) => run(() => store.addBlocker(a.board, a.id, a.blocker)),
	)

	server.registerTool(
		'remove_blocker',
		{ description: 'Remove `blocker` from the blockers of ticket `id` (ticket `id` no longer depends on it).', inputSchema: { board, id: z.string(), blocker: z.string() } },
		(a) => run(() => store.removeBlocker(a.board, a.id, a.blocker)),
	)

	server.registerTool(
		'create_milestone',
		{
			description: 'Create a milestone (a stage of the board), at the end or after the milestone id `after`. Its id is m<number>.',
			inputSchema: { board, name: z.string(), after: z.string().optional() },
		},
		(a) => run(() => store.createMilestone(a.board, a.name, a.after)),
	)

	server.registerTool(
		'update_milestone',
		{ description: 'Rename a milestone.', inputSchema: { board, id: z.string(), name: z.string() } },
		(a) => run(() => store.updateMilestone(a.board, a.id, a.name)),
	)

	server.registerTool('list_context', { description: 'List the context documents of a board (project background in Markdown): id, title, updated_at.', inputSchema: { board } }, (a) =>
		run(() => store.listContext(a.board)),
	)

	server.registerTool(
		'get_context',
		{ description: 'Get one context document with its full Markdown body.', inputSchema: { board, id: z.string() } },
		(a) => run(() => store.getContext(a.board, a.id)),
	)

	server.registerTool(
		'put_context',
		{
			description: 'Create a context document, or update it when `id` is given.',
			inputSchema: { board, title: z.string(), body: z.string(), id: z.string().optional() },
		},
		(a) => run(() => store.putContext(a.board, a.title, a.body, a.id)),
	)

	server.registerTool(
		'delete_context',
		{ description: 'Delete a context document.', inputSchema: { board, id: z.string() } },
		(a) => run(() => store.deleteContext(a.board, a.id)),
	)

	server.registerTool(
		'get_ticket_prompt',
		{
			description: 'The ticket as one plain-text prompt (the same text as "Copy as prompt" on the page): fields, description, dependencies, sub-issues, comments.',
			inputSchema: { board: boardA, id: idA, ...aliases },
		},
		(a) => run(() => ticketPrompt(store.board(boardArg(a)), store.ticket(boardArg(a), idArg(a)).id), true),
	)

	// ---------- agent workflow (beads-style) ----------

	server.registerTool(
		'prime',
		{
			description:
				'Start here. The workflow guide for agents (Markdown). Without board: the guide and the list of boards. With board: also milestone progress, status counts, ready count, tickets in progress and the context documents.',
			inputSchema: { board: z.string().optional().describe('Board id (optional; alias: board_id)'), board_id: aliases.board_id },
		},
		(a) => run(() => primeText(store, a.board ?? a.board_id), true),
	)

	server.registerTool(
		'ready',
		{
			description:
				'What can I work on: open tickets (backlog or ready) that are not blocked and are not parents with open children. Best first: status ready, then milestone order, then priority, then id. Returns {total, returned, tickets}; a `hint` says why when the list is empty.',
			inputSchema: {
				board: boardA,
				limit: z.number().int().min(0).optional().describe('Maximum number of tickets (default 10; 0 = all)'),
				milestone: z.string().optional().describe('Only this milestone id'),
				assignee: z.string().optional().describe('Only tickets assigned to this name'),
				unassigned: z.boolean().optional().describe('Only tickets without an assignee'),
				board_id: aliases.board_id,
			},
		},
		(a) => run(() => store.ready(boardArg(a), { limit: a.limit, milestone: a.milestone, assignee: a.assignee, unassigned: a.unassigned })),
	)

	server.registerTool(
		'show',
		{
			description:
				'One ticket with everything you need to start: all fields, milestone_name, depends_on, blocks, children and parent (each with title and status), is_blocked, blocked_by (ids not done) and comments.',
			inputSchema: { board: boardA, id: idA, ...aliases },
		},
		(a) => run(() => store.show(boardArg(a), idArg(a))),
	)

	server.registerTool(
		'claim',
		{
			description:
				'Take a ticket for yourself: assignee = actor, status in_progress, in one atomic step. Only backlog or ready tickets that are not blocked. Claiming your own in_progress ticket again is a no-op. Returns the ticket.',
			inputSchema: { board: boardA, id: idA, actor, force, ...aliases },
		},
		(a) => run(() => store.claim(boardArg(a), idArg(a), a.actor, a.force)),
	)

	server.registerTool(
		'unclaim',
		{
			description: 'Release a ticket you claimed: assignee cleared, status ready. `reason` is kept as a comment. Returns the ticket.',
			inputSchema: { board: boardA, id: idA, actor, reason: z.string().optional().describe('Why you release it'), force, ...aliases },
		},
		(a) => run(() => store.unclaim(boardArg(a), idArg(a), a.actor, a.reason, a.force)),
	)

	server.registerTool(
		'close',
		{
			description:
				'Mark a ticket done with a reason (kept as close_reason and as a comment). Refused when it has open children, is blocked, or is assigned to another actor. Returns {closed, unblocked}: `unblocked` lists the tickets that became ready because of this close.',
			inputSchema: {
				board: boardA,
				id: idA,
				actor,
				reason: z.string().optional().describe('What was done (default "Closed")'),
				force,
				...aliases,
			},
		},
		(a) => run(() => store.close(boardArg(a), idArg(a), a.actor, a.reason, a.force)),
	)

	server.registerTool(
		'reopen',
		{
			description: 'Reopen a done ticket: status ready, close reason cleared, assignee kept. `reason` is kept as a comment. Returns the ticket.',
			inputSchema: { board: boardA, id: idA, actor, reason: z.string().optional().describe('Why the ticket is open again'), ...aliases },
		},
		(a) => run(() => store.reopen(boardArg(a), idArg(a), a.actor, a.reason), 'auto'),
	)

	server.registerTool(
		'comment',
		{
			description: 'Add a comment to a ticket (any status): what changed, what you verified, commit ids. Returns the comment.',
			inputSchema: { board: boardA, id: idA, actor, text: z.string().describe('The comment (Markdown)'), ...aliases },
		},
		(a) => run(() => store.comment(boardArg(a), idArg(a), a.actor, a.text)),
	)

	server.registerTool(
		'human',
		{
			description:
				'Hand a decision to the human: status needs_human and a comment "Needs human: <question>". Agents do not work on needs_human tickets. Returns the ticket.',
			inputSchema: { board: boardA, id: idA, actor, question: z.string().describe('The decision the human must make'), ...aliases },
		},
		(a) => run(() => store.human(boardArg(a), idArg(a), a.actor, a.question)),
	)

	server.registerTool(
		'blocked',
		{
			description: 'Tickets that are not done and are blocked (by their own blockers or by the blockers of their parent), with what blocks them. Milestone order, then id.',
			inputSchema: { board: boardA, board_id: aliases.board_id },
		},
		(a) => run(() => store.blocked(boardArg(a))),
	)

	return server
}
