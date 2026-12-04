// Pure helpers of the phone layout: the groups of the Now tab, ages, day labels.

import { Board, Status, Ticket, isReady, workOrder } from '../../shared/model'

export const CAP = 5

export interface NowGroups {
	working: Ticket[]
	needs: Ticket[]
	next: Ticket[]
	done: Ticket[]
}

const time = (iso: string | undefined) => {
	const n = iso ? Date.parse(iso) : NaN
	return Number.isNaN(n) ? 0 : n
}

/** Working now, Needs you, Up next (the server's `ready` rule and order), Done lately (newest closed first). */
export function nowGroups(b: Board): NowGroups {
	const newest = (x: Ticket, y: Ticket) => time(y.updated_at) - time(x.updated_at)
	const blocks = openBlocks(b)
	return {
		working: b.tickets.filter((t) => t.status === 'in_progress' || t.status === 'in_review').sort(newest),
		needs: b.tickets
			.filter((t) => t.status === 'needs_human')
			.sort((x, y) => (blocks.get(y.id) ?? 0) - (blocks.get(x.id) ?? 0) || newest(x, y)),
		next: b.tickets.filter((t) => isReady(b, t)).sort(workOrder(b)),
		done: b.tickets
			.filter((t) => t.status === 'done')
			.sort((x, y) => time(y.closed_at ?? y.updated_at) - time(x.closed_at ?? x.updated_at)),
	}
}

/** Number of tickets, not done, that each ticket blocks. */
export function openBlocks(b: Board): Map<string, number> {
	const m = new Map<string, number>()
	for (const t of b.tickets) {
		if (t.status === 'done') continue
		for (const x of t.blockers) m.set(x, (m.get(x) ?? 0) + 1)
	}
	return m
}

/** The newest comment of a ticket as plain text, without the prefix that the store adds to a status change. */
export function newestComment(t: Ticket): { author: string; text: string; created_at: string } | null {
	const c = t.comments?.at(-1)
	if (!c) return null
	return { ...c, text: plainText(c.text.replace(/^(Closed|Needs human|Unclaimed|Reopened): /, '')) }
}

/** Markdown to one line of plain text, for a 2-line preview. */
export function plainText(md: string): string {
	return md
		.replace(/```[^\n]*\n?/g, '')
		.replace(/^\s{0,3}(#{1,6}\s+|>\s?|[-*+]\s+|\d+[.)]\s+)/gm, '')
		.replace(/\[([^\]]+)\]\([^)\s]+\)/g, '$1')
		.replace(/(\*\*|__)(\S(?:.*?\S)?)\1/g, '$2')
		.replace(/(^|[^\w*])\*(\S(?:[^*]*?\S)?)\*/g, '$1$2')
		.replace(/`+([^`]+)`+/g, '$1')
		.replace(/\s+/g, ' ')
		.trim()
}

/** "just now", "5 min ago", "14 h ago", "3 d ago", or a date after 30 days. */
export function age(iso: string | undefined, now: number, short = false): string {
	const t = time(iso)
	if (!t) return ''
	const s = Math.max(0, (now - t) / 1000)
	const tail = short ? '' : ' ago'
	if (s < 60) return 'just now'
	if (s < 3600) return `${Math.floor(s / 60)} min${tail}`
	if (s < 86400) return `${Math.floor(s / 3600)} h${tail}`
	if (s < 30 * 86400) return `${Math.floor(s / 86400)} d${tail}`
	return new Date(t).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })
}

/** Local day key, for the day groups of the time line. */
export function dayKey(iso: string): string {
	const d = new Date(iso)
	return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`
}

/** "Today", "Yesterday", or "Wed 2 Dec" (with the year when it is not this year). */
export function dayLabel(iso: string, now: number): string {
	const d = new Date(iso)
	const today = new Date(now)
	const yesterday = new Date(now - 86400000)
	if (dayKey(iso) === dayKey(today.toISOString())) return 'Today'
	if (dayKey(iso) === dayKey(yesterday.toISOString())) return 'Yesterday'
	return d.toLocaleDateString('en-GB', {
		weekday: 'short',
		day: 'numeric',
		month: 'short',
		...(d.getFullYear() !== today.getFullYear() ? { year: 'numeric' } : {}),
	})
}

/** "18:00", local time. */
export function clock(iso: string): string {
	return new Date(iso).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })
}

/** Status names of the phone: the human is "you". */
export const PHONE_STATUS: Record<Status, string> = {
	backlog: 'Backlog',
	ready: 'Ready',
	in_progress: 'In progress',
	in_review: 'In review',
	needs_human: 'Needs you',
	done: 'Done',
}
