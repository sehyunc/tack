import { useEffect, useRef, useState } from 'react'
import { useValue } from 'tldraw'
import { STATUSES, STATUS_NAMES, Status, Ticket, blocksOf, childrenOf, compareIds, statusCounts, ticketPrompt } from '../shared/model'
import { STATUS_COLOR } from './shapes'
import { Markdown } from './Markdown'
import { selectTicket } from './actions'
import { boardAtom, getEditor, postOp, showToast, ticketsById } from './state'

/** The selected ticket: exactly one selected card. */
function useSelectedTicket(): string | null {
	return useValue(
		'selectedTicket',
		() => {
			const editor = getEditor()
			if (!editor) return null
			const ids = editor.getSelectedShapeIds()
			if (ids.length !== 1) return null
			const s = editor.getShape(ids[0])
			return s && s.type === 'vib-card' ? (s.props as { tid: string }).tid : null
		},
		[],
	)
}

export function RightRail() {
	const board = useValue('board', () => boardAtom.get(), [])
	const sel = useSelectedTicket()
	const ticket = useValue('ticket', () => (sel ? ticketsById.get().get(sel) ?? null : null), [sel])
	return (
		<aside className="vib-rail vib-rail--right">
			{board && ticket ? <TicketPanel ticket={ticket} /> : board ? <TaskList /> : null}
		</aside>
	)
}

function TaskList() {
	const board = useValue('board', () => boardAtom.get(), [])!
	const counts = statusCounts(board)
	return (
		<div data-testid="task-list" className="vib-tasks">
			<div className="vib-tasks__head">{board.tickets.length} tasks on this board</div>
			<div className="vib-chips">
				{STATUSES.map((s) => (
					<span key={s} className="vib-chip" data-testid="status-count" data-status={s}>
						<span className="vib-dot" style={{ background: STATUS_COLOR[s].dot }} />
						{counts[s]} {STATUS_NAMES[s]}
					</span>
				))}
			</div>
			<div className="vib-tasks__list">
				{STATUSES.filter((s) => counts[s] > 0).map((s) => (
					<div key={s} className="vib-tasks__group">
						<h4 className="vib-h4 vib-h4--group">
							<span className="vib-dot" style={{ background: STATUS_COLOR[s].dot }} />
							{STATUS_NAMES[s]}
							<span className="vib-count">{counts[s]}</span>
						</h4>
						{board.tickets
							.filter((t) => t.status === s)
							.sort((a, b) => compareIds(a.id, b.id))
							.map((t) => (
								<button key={t.id} className="vib-row" data-testid="task-row" data-ticket-id={t.id} onClick={() => selectTicket(t.id)}>
									<span className="vib-ellipsis">{t.title}</span>
									<span className="vib-muted vib-row__id">{t.id}</span>
								</button>
							))}
					</div>
				))}
			</div>
		</div>
	)
}

function Ref({ t }: { t: Ticket }) {
	return (
		<button className="vib-ref" data-testid="ref" data-ticket-id={t.id} onClick={() => selectTicket(t.id)}>
			<span className="vib-dot" style={{ background: STATUS_COLOR[t.status].dot }} />
			<span className="vib-ellipsis">{t.title}</span>
			<span className="vib-muted vib-row__id">{t.id}</span>
		</button>
	)
}

function RefList({ testid, title, ids }: { testid: string; title: string; ids: string[] }) {
	const byId = useValue('byId', () => ticketsById.get(), [])
	const items = ids.map((id) => byId.get(id)).filter((t): t is Ticket => !!t)
	return (
		<section className="vib-section">
			<h4 className="vib-h4">{title}</h4>
			<div data-testid={testid} className="vib-refs">
				{items.length ? items.map((t) => <Ref key={t.id} t={t} />) : <div className="vib-muted">None</div>}
			</div>
		</section>
	)
}

function shortTime(iso: string): string {
	const d = new Date(iso)
	if (Number.isNaN(d.getTime())) return iso
	return d.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })
}

/** Comments and close reason that agents write through MCP. Hidden when the ticket has neither. */
function Activity({ ticket: t }: { ticket: Ticket }) {
	const comments = t.comments ?? []
	if (!comments.length && !t.close_reason) return null
	return (
		<section className="vib-section">
			<h4 className="vib-h4">Activity</h4>
			<div data-testid="activity" className="vib-activity">
				{t.close_reason && (
					<div className="vib-activity__close">
						<span className="vib-muted">Close reason</span> {t.close_reason}
					</div>
				)}
				{comments.map((c) => (
					<div key={c.id} className="vib-comment" data-comment-id={c.id}>
						<div className="vib-comment__head">
							<span className="vib-comment__author">{c.author}</span>
							<span className="vib-muted">{shortTime(c.created_at)}</span>
						</div>
						<div className="vib-comment__text">{c.text}</div>
					</div>
				))}
			</div>
		</section>
	)
}

async function copyText(text: string): Promise<boolean> {
	try {
		await navigator.clipboard.writeText(text)
		return true
	} catch {
		const ta = document.createElement('textarea')
		ta.value = text
		ta.style.position = 'fixed'
		ta.style.opacity = '0'
		document.body.appendChild(ta)
		ta.select()
		const ok = document.execCommand('copy')
		ta.remove()
		return ok
	}
}

function TicketPanel({ ticket: t }: { ticket: Ticket }) {
	const board = useValue('board', () => boardAtom.get(), [])!
	const [menu, setMenu] = useState(false)
	const [copied, setCopied] = useState(false)
	const menuRef = useRef<HTMLDivElement>(null)
	const ms = board.milestones.find((m) => m.id === t.milestone)
	const parent = t.parent ? board.tickets.find((x) => x.id === t.parent) : undefined
	const c = STATUS_COLOR[t.status]

	useEffect(() => {
		setMenu(false)
		setCopied(false)
	}, [t.id])

	useEffect(() => {
		if (!menu) return
		const onDown = (e: PointerEvent) => {
			if (menuRef.current && !menuRef.current.contains(e.target as Node)) setMenu(false)
		}
		window.addEventListener('pointerdown', onDown)
		return () => window.removeEventListener('pointerdown', onDown)
	}, [menu])

	const setStatus = async (s: Status) => {
		setMenu(false)
		if (s === t.status) return
		// Optimistic update; the live channel brings the stored value.
		const b = boardAtom.get()
		if (b) boardAtom.set({ ...b, tickets: b.tickets.map((x) => (x.id === t.id ? { ...x, status: s } : x)) })
		const ok = await postOp({ op: 'set_status', id: t.id, status: s })
		if (!ok && b) boardAtom.set(b)
	}

	return (
		<div data-testid="ticket-panel" data-ticket-id={t.id} className="vib-panel" style={{ ['--wash' as string]: c.wash, ['--stripe' as string]: c.stripe }}>
			<div className="vib-panel__banner" aria-hidden />
			<div className="vib-panel__scroll">
				<h2 data-testid="ticket-title" className="vib-panel__title">
					{t.title}
				</h2>
				<div className="vib-panel__meta">
					<span className="vib-dot" style={{ background: c.dot }} />
					<span className="vib-panel__id">{t.id}</span>
					<span className="vib-muted">• {t.priority === 'none' ? 'No priority' : t.priority[0].toUpperCase() + t.priority.slice(1)}</span>
					<span className="vib-spacer" />
					<div className="vib-status" ref={menuRef}>
						<button data-testid="status-control" className="vib-status__btn" onClick={() => setMenu(!menu)} aria-haspopup="listbox" aria-expanded={menu}>
							<span className="vib-dot" style={{ background: c.dot }} />
							{STATUS_NAMES[t.status]}
							<span className="vib-caret is-open" />
						</button>
						{menu && (
							<div className="vib-status__menu" role="listbox">
								{STATUSES.map((s) => (
									<button
										key={s}
										role="option"
										aria-selected={s === t.status}
										data-testid="status-option"
										data-status={s}
										className={`vib-status__opt${s === t.status ? ' is-current' : ''}`}
										onClick={() => void setStatus(s)}
									>
										<span className="vib-dot" style={{ background: STATUS_COLOR[s].dot }} />
										{STATUS_NAMES[s]}
									</button>
								))}
							</div>
						)}
					</div>
					{t.assignee ? (
						<span className="vib-avatar vib-avatar--lg" title={t.assignee}>
							{t.assignee.slice(0, 1).toUpperCase()}
						</span>
					) : (
						<span className="vib-avatar vib-avatar--lg vib-avatar--empty" title="Unassigned" />
					)}
				</div>
				<div className="vib-iconrow">
					<button className="vib-iconbtn" title="Copy link to this ticket" aria-label="Copy link" onClick={() => void copyText(`${location.origin}/b/${board.id}?ticket=${t.id}`)}>
						<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
							<path d="M6.5 9.5a3 3 0 0 0 4.2 0l2-2a3 3 0 0 0-4.2-4.2l-.8.8M9.5 6.5a3 3 0 0 0-4.2 0l-2 2a3 3 0 0 0 4.2 4.2l.8-.8" />
						</svg>
					</button>
					<button className="vib-iconbtn" title="Copy ticket id" aria-label="Copy id" onClick={() => void copyText(t.id)}>
						<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden>
							<path d="M6.5 2.5l-1 11M10.5 2.5l-1 11M3 6h10.5M2.5 10H13" />
						</svg>
					</button>
					<button className="vib-iconbtn" title="Copy branch name" aria-label="Copy branch name" onClick={() => void copyText(`${t.id.toLowerCase()}-${t.title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40)}`)}>
						<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
							<circle cx="5" cy="3.5" r="1.6" />
							<circle cx="5" cy="12.5" r="1.6" />
							<circle cx="11" cy="6" r="1.6" />
							<path d="M5 5.1v5.8M11 7.6c0 2.4-6 1.2-6 3.2" />
						</svg>
					</button>
				</div>
				{t.labels.length > 0 && (
					<div className="vib-labels">
						{t.labels.map((l) => (
							<span key={l} className="vib-label">
								<span className="vib-dot vib-dot--sm" style={{ background: c.dot }} />
								{l}
							</span>
						))}
					</div>
				)}
				<div data-testid="ticket-description" className="vib-desc">
					{t.description.trim() ? <Markdown text={t.description} /> : <span className="vib-muted">No description</span>}
				</div>
				<RefList testid="sub-issues" title="Sub-issues" ids={childrenOf(board, t.id)} />
				<RefList testid="depends-on" title="Depends on" ids={t.blockers} />
				<RefList testid="blocks" title="Blocks" ids={blocksOf(board, t.id)} />
				<section className="vib-section">
					<h4 className="vib-h4">Part of</h4>
					<div data-testid="part-of" className="vib-refs">
						{ms && (
							<div className="vib-ref" data-testid="ref" data-milestone-id={ms.id}>
								<span className="vib-ring" />
								<span className="vib-ellipsis">{ms.name}</span>
							</div>
						)}
						{parent && <Ref t={parent} />}
					</div>
				</section>
				<Activity ticket={t} />
			</div>
			<div className="vib-panel__foot">
				<button
					data-testid="copy-prompt"
					className="vib-btn vib-btn--wide"
					onClick={async () => {
						const ok = await copyText(ticketPrompt(board, t.id))
						setCopied(ok)
						if (!ok) showToast('Copy failed')
					}}
				>
					<svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor" aria-hidden>
						<path d="M8 1.5l1.4 3.9 3.9 1.4-3.9 1.4L8 12.1 6.6 8.2 2.7 6.8l3.9-1.4L8 1.5zM12.5 10.5l.6 1.6 1.6.6-1.6.6-.6 1.6-.6-1.6-1.6-.6 1.6-.6.6-1.6z" />
					</svg>
					{copied ? 'Copied' : 'Copy as prompt'}
				</button>
			</div>
		</div>
	)
}
