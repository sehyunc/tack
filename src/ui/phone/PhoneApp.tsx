// Phone layout (viewport below 768 px): a read-only monitor of the agent's work.
// Tabs Now, Activity, Board; a full-screen ticket page; a board list. Live through the page's SSE feed.

import { ReactNode, useCallback, useEffect, useRef, useState } from 'react'
import { useValue } from 'tldraw'
import type { BoardEvent } from '../../../server/events'
import { Board, Status, Ticket, blocksOf, childrenOf, statusCounts } from '../../shared/model'
import { STATUS_COLOR } from '../shapes'
import { Markdown } from '../Markdown'
import { boardAtom, readOnlyAtom, setCardTap } from '../state'
import { BoardCanvas } from '../App'
import { CAP, PHONE_STATUS, age, clock, dayKey, dayLabel, newestComment, nowGroups, openBlocks, plainText } from './derive'

type Tab = 'now' | 'activity' | 'board'
const TABS: { id: Tab; label: string }[] = [
	{ id: 'now', label: 'Now' },
	{ id: 'activity', label: 'Activity' },
	{ id: 'board', label: 'Board' },
]

// ---------- last board (localStorage; the page works without it) ----------

const LAST_KEY = 'tack:lastBoard'
export function lastBoard(): string | null {
	try {
		return localStorage.getItem(LAST_KEY)
	} catch {
		return null
	}
}
export function saveLastBoard(id: string) {
	try {
		localStorage.setItem(LAST_KEY, id)
	} catch {
		/* no storage */
	}
}

// ---------- route: the hash is "<tab>" or "<tab>/t/<ticket id>" ----------

interface Route {
	tab: Tab
	ticket: string | null
}
function parseHash(): Route {
	const h = decodeURIComponent(location.hash.replace(/^#/, ''))
	const m = /^(now|activity|board)?(?:\/?t\/([^/]+))?$/.exec(h)
	return { tab: ((m?.[1] as Tab | undefined) ?? 'now'), ticket: m?.[2] ?? null }
}
const hashOf = (r: Route) => `#${r.tab}${r.ticket ? `/t/${encodeURIComponent(r.ticket)}` : ''}`

function useRoute() {
	const [route, setRoute] = useState<Route>(() => {
		const r = parseHash()
		// A page loaded on a ticket: put its tab under it in the history, so the browser back closes the ticket.
		if (r.ticket && !history.state?.tackTicket) {
			const url = `${location.pathname}${location.search}`
			history.replaceState(null, '', `${url}${hashOf({ tab: r.tab, ticket: null })}`)
			history.pushState({ tackTicket: 1 }, '', `${url}${hashOf(r)}`)
		}
		return r
	})
	useEffect(() => {
		const on = () => setRoute(parseHash())
		window.addEventListener('popstate', on)
		window.addEventListener('hashchange', on)
		return () => {
			window.removeEventListener('popstate', on)
			window.removeEventListener('hashchange', on)
		}
	}, [])
	const go = useCallback((r: Route, push: boolean) => {
		const url = `${location.pathname}${location.search}${hashOf(r)}`
		// Each ticket page opened in the page is one history entry, so the browser back closes it.
		if (push) history.pushState({ tackTicket: (history.state?.tackTicket ?? 0) + 1 }, '', url)
		else history.replaceState(history.state, '', url)
		setRoute(r)
	}, [])
	return [route, go] as const
}

/** The time now, renewed each 30 s, for the relative ages. */
function useNow() {
	const [now, setNow] = useState(() => Date.now())
	useEffect(() => {
		const i = setInterval(() => setNow(Date.now()), 30000)
		return () => clearInterval(i)
	}, [])
	return now
}

// ---------- shell ----------

export function PhoneApp() {
	const board = useValue('board', () => boardAtom.get(), [])
	const [route, go] = useRoute()
	const [picker, setPicker] = useState(false)
	const [boardSeen, setBoardSeen] = useState(route.tab === 'board')
	const now = useNow()
	const routeRef = useRef(route)
	routeRef.current = route

	const openTicket = useCallback((id: string) => go({ tab: routeRef.current.tab, ticket: id }, true), [go])
	const closeTicket = useCallback(() => {
		if (history.state?.tackTicket) history.back()
		else go({ tab: routeRef.current.tab, ticket: null }, false)
	}, [go])

	useEffect(() => {
		readOnlyAtom.set(true)
		setCardTap(openTicket)
		return () => {
			readOnlyAtom.set(false)
			setCardTap(null)
		}
	}, [openTicket])

	useEffect(() => {
		if (route.tab === 'board') setBoardSeen(true)
	}, [route.tab])

	useEffect(() => {
		document.title = board ? `tack · ${board.name}` : 'tack'
	}, [board?.name])

	const ticket = route.ticket && board ? board.tickets.find((t) => t.id === route.ticket) ?? null : null

	return (
		<div className="m-app" data-testid="m-app">
			<header className="m-top">
				<span className="m-brand">tack</span>
				<button className="m-boardbtn" data-testid="m-board-button" onClick={() => setPicker(true)} aria-haspopup="dialog">
					<span className="m-boardbtn__name">{board?.name ?? ' '}</span>
					<svg className="m-chev" width="12" height="12" viewBox="0 0 12 12" aria-hidden>
						<path d="M2.5 4.5l3.5 3.5 3.5-3.5" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
					</svg>
				</button>
			</header>
			<main className="m-main">
				<section className="m-panel" data-testid="m-now" hidden={route.tab !== 'now'}>
					{board && <NowTab board={board} now={now} open={openTicket} />}
				</section>
				<section className="m-panel" data-testid="m-activity" hidden={route.tab !== 'activity'}>
					{board && <ActivityTab board={board} now={now} open={openTicket} />}
				</section>
				{/* The canvas mounts at the first visit and stays, so the camera keeps its place. */}
				<section className={`m-canvas${route.tab === 'board' ? '' : ' is-away'}`} data-testid="m-board" aria-hidden={route.tab !== 'board'}>
					{boardSeen && <BoardCanvas phone />}
				</section>
			</main>
			<nav className="m-tabs" role="tablist">
				{TABS.map((t) => (
					<button
						key={t.id}
						role="tab"
						aria-selected={route.tab === t.id}
						data-testid="m-tab"
						data-tab={t.id}
						className={`m-tab${route.tab === t.id ? ' is-on' : ''}`}
						onClick={() => go({ tab: t.id, ticket: null }, false)}
					>
						<i aria-hidden />
						{t.label}
					</button>
				))}
			</nav>
			{route.ticket && board && <TicketPage key={route.ticket} id={route.ticket} ticket={ticket} board={board} now={now} open={openTicket} back={closeTicket} />}
			{picker && <BoardPicker current={board?.id ?? null} tab={route.tab} close={() => setPicker(false)} />}
		</div>
	)
}

// ---------- Now ----------

function Group({ id, title, count, children, empty }: { id: string; title: string; count: number; children: ReactNode; empty: string }) {
	return (
		<section className="m-group" data-testid="m-group" data-group={id}>
			<h2 className="m-h">
				{title}
				<span className="m-n" data-testid="m-group-count">
					{count}
				</span>
			</h2>
			{count ? children : <p className="m-empty" data-testid="m-empty">{empty}</p>}
		</section>
	)
}

function More({ hidden, shown, toggle }: { hidden: number; shown: boolean; toggle: () => void }) {
	if (hidden <= 0) return null
	return (
		<button className="m-more" data-testid="m-more" onClick={toggle}>
			{shown ? 'Show less' : `${hidden} more`}
		</button>
	)
}

function NowTab({ board: b, now, open }: { board: Board; now: number; open: (id: string) => void }) {
	const g = nowGroups(b)
	const blocks = openBlocks(b)
	const msName = (t: Ticket) => b.milestones.find((m) => m.id === t.milestone)?.name ?? t.milestone
	const [allNext, setAllNext] = useState(false)
	const [allDone, setAllDone] = useState(false)
	const next = allNext ? g.next : g.next.slice(0, CAP)
	const done = allDone ? g.done : g.done.slice(0, CAP)
	return (
		<div className="m-body">
			<Group id="working" title="Working now" count={g.working.length} empty="Nothing in progress.">
				{g.working.map((t) => {
					const c = newestComment(t)
					return (
						<Card key={t.id} t={t} open={open}>
							<div className="m-meta">
								{[t.id, t.assignee, msName(t), `updated ${age(t.updated_at, now)}`].filter(Boolean).join(' · ')}
							</div>
							{t.status === 'in_review' && <span className="m-tag">In review</span>}
							{c && <div className="m-clamp">{c.text}</div>}
						</Card>
					)
				})}
			</Group>
			<Group id="needs" title="Needs you" count={g.needs.length} empty="No question for you.">
				{g.needs.map((t) => {
					const n = blocks.get(t.id) ?? 0
					const c = newestComment(t)
					return (
						<Card key={t.id} t={t} open={open}>
							<div className="m-meta">
								{[t.id, msName(t), n ? `blocks ${n} ${n === 1 ? 'ticket' : 'tickets'}` : 'blocks nothing'].join(' · ')}
							</div>
							{c && <div className="m-clamp">{c.text}</div>}
						</Card>
					)
				})}
			</Group>
			<Group id="next" title="Up next" count={g.next.length} empty="No ticket is ready to start.">
				<div className="m-rows">
					{next.map((t) => (
						<Row key={t.id} t={t} open={open} right={t.id} />
					))}
				</div>
				<More hidden={g.next.length - CAP} shown={allNext} toggle={() => setAllNext(!allNext)} />
			</Group>
			<Group id="done" title="Done lately" count={g.done.length} empty="Nothing done yet.">
				<div className="m-rows">
					{done.map((t) => (
						<Row key={t.id} t={t} open={open} right={age(t.closed_at ?? t.updated_at, now, true)} />
					))}
				</div>
				<More hidden={g.done.length - CAP} shown={allDone} toggle={() => setAllDone(!allDone)} />
			</Group>
		</div>
	)
}

function Card({ t, open, children }: { t: Ticket; open: (id: string) => void; children: ReactNode }) {
	const c = STATUS_COLOR[t.status]
	return (
		<button
			className="m-card"
			data-testid="m-ticket"
			data-ticket-id={t.id}
			style={{ ['--stripe' as string]: c.stripe, ['--wash' as string]: c.wash }}
			onClick={() => open(t.id)}
		>
			<div className="m-card__title">{t.title}</div>
			{children}
		</button>
	)
}

function Row({ t, open, right }: { t: Ticket; open: (id: string) => void; right: string }) {
	return (
		<button className="m-row" data-testid="m-ticket" data-ticket-id={t.id} onClick={() => open(t.id)}>
			<span className="m-dot" style={{ background: STATUS_COLOR[t.status].dot }} />
			<span className="m-row__title">{t.title}</span>
			<span className="m-row__right">{right}</span>
		</button>
	)
}

// ---------- Activity ----------

function useActivity(board: Board) {
	const [events, setEvents] = useState<BoardEvent[] | null>(null)
	useEffect(() => {
		let gone = false
		// The board object changes on each live update (SSE), so the list follows it.
		fetch(`/api/boards/${board.id}/activity?limit=300`)
			.then((r) => (r.ok ? r.json() : Promise.reject(new Error(String(r.status)))))
			.then((j: { events: BoardEvent[] }) => {
				if (!gone) setEvents(j.events)
			})
			.catch(() => undefined)
		return () => {
			gone = true
		}
	}, [board])
	return events
}

const KIND_COLOR: Record<BoardEvent['kind'], string> = {
	started: STATUS_COLOR.in_progress.dot,
	comment: STATUS_COLOR.in_progress.dot,
	closed: STATUS_COLOR.done.dot,
	human: STATUS_COLOR.needs_human.dot,
	status: STATUS_COLOR.ready.dot,
	created: STATUS_COLOR.backlog.dot,
	blocker_added: STATUS_COLOR.ready.dot,
	blocker_removed: STATUS_COLOR.ready.dot,
	deleted: STATUS_COLOR.backlog.dot,
}

function headline(e: BoardEvent): string {
	switch (e.kind) {
		case 'started':
			return `Started ${e.ticket}`
		case 'comment':
			return `Comment on ${e.ticket}`
		case 'closed':
			return `Closed ${e.ticket}`
		case 'human':
			return `Handed to you: ${e.ticket}`
		case 'created':
			return `Created ${e.ticket}`
		case 'deleted':
			return `Deleted ${e.ticket}`
		case 'blocker_added':
			return `${e.ticket} waits on ${e.other ?? '?'}`
		case 'blocker_removed':
			return `${e.ticket} no longer waits on ${e.other ?? '?'}`
		case 'status':
			return e.from && e.to
				? `${e.ticket}: ${PHONE_STATUS[e.from]} → ${PHONE_STATUS[e.to]}`
				: `${e.ticket} moved${e.to ? ` to ${PHONE_STATUS[e.to]}` : ''}`
	}
}

function Strip({ board }: { board: Board }) {
	const c = statusCounts(board)
	const items: { key: string; label: string; n: number; s: Status }[] = [
		{ key: 'working', label: 'Working', n: c.in_progress + c.in_review, s: 'in_progress' },
		{ key: 'needs', label: 'Needs you', n: c.needs_human, s: 'needs_human' },
		{ key: 'open', label: 'Open', n: c.backlog + c.ready, s: 'backlog' },
		{ key: 'done', label: 'Done', n: c.done, s: 'done' },
	]
	return (
		<div className="m-strip" data-testid="m-strip">
			{items.map((i) => (
				<div key={i.key} className="m-strip__item" data-testid="m-strip-item" data-key={i.key}>
					<b>
						<span className="m-dot m-dot--sm" style={{ background: STATUS_COLOR[i.s].dot }} />
						{i.n}
					</b>
					<span>{i.label}</span>
				</div>
			))}
		</div>
	)
}

function ActivityTab({ board, now, open }: { board: Board; now: number; open: (id: string) => void }) {
	const events = useActivity(board)
	const exists = new Set(board.tickets.map((t) => t.id))
	const days: { key: string; label: string; items: BoardEvent[] }[] = []
	for (const e of events ?? []) {
		const k = dayKey(e.ts)
		if (days.at(-1)?.key !== k) days.push({ key: k, label: dayLabel(e.ts, now), items: [] })
		days.at(-1)!.items.push(e)
	}
	return (
		<div className="m-body">
			<Strip board={board} />
			{events && events.length === 0 && <p className="m-empty">No changes yet.</p>}
			{days.map((d) => (
				<section key={d.key} className="m-day-group">
					<h2 className="m-day" data-testid="m-day">
						{d.label}
					</h2>
					{d.items.map((e) => {
						const can = exists.has(e.ticket)
						return (
							<button
								key={e.id}
								className="m-ev"
								data-testid="m-event"
								data-kind={e.kind}
								data-ticket-id={e.ticket}
								disabled={!can}
								onClick={() => can && open(e.ticket)}
							>
								<span className="m-dot" style={{ background: KIND_COLOR[e.kind] }} />
								<span className="m-ev__body">
									<span className="m-ev__head">
										<span className="m-ev__what">{headline(e)}</span>
										<time className="m-ev__time" dateTime={e.ts} title={age(e.ts, now)}>
											{clock(e.ts)}
										</time>
									</span>
									<span className="m-meta m-ev__meta">{[e.actor, e.title].filter(Boolean).join(' · ')}</span>
									{e.text && <span className="m-clamp">{plainText(e.text)}</span>}
								</span>
							</button>
						)
					})}
				</section>
			))}
		</div>
	)
}

// ---------- ticket page ----------

/** The description, cut at about 10 lines with "Show all", so the comments stay near the top. */
function Description({ text }: { text: string }) {
	const ref = useRef<HTMLDivElement>(null)
	const [long, setLong] = useState(false)
	const [all, setAll] = useState(false)
	useEffect(() => {
		const el = ref.current
		if (el) setLong(el.scrollHeight > el.clientHeight + 4)
	}, [text])
	return (
		<section className="m-sec m-desc">
			<h2 className="m-h">Description</h2>
			<div ref={ref} className={`m-desc__text${all ? '' : ' is-cut'}${long && !all ? ' is-long' : ''}`}>
				{text.trim() ? <Markdown text={text} /> : <p className="m-empty">No description.</p>}
			</div>
			{long && (
				<button className="m-more" onClick={() => setAll(!all)}>
					{all ? 'Show less' : 'Show all'}
				</button>
			)}
		</section>
	)
}

function RefList({ title, ids, board, open, testid }: { title: string; ids: string[]; board: Board; open: (id: string) => void; testid: string }) {
	const items = ids.map((id) => board.tickets.find((t) => t.id === id)).filter((t): t is Ticket => !!t)
	return (
		<section className="m-sec">
			<h2 className="m-h">
				{title}
				<span className="m-n">{items.length}</span>
			</h2>
			<div className="m-rows" data-testid={testid}>
				{items.length ? (
					items.map((t) => (
						<button key={t.id} className="m-row" data-testid="m-ref" data-ticket-id={t.id} onClick={() => open(t.id)}>
							<span className="m-dot" style={{ background: STATUS_COLOR[t.status].dot }} />
							<span className="m-row__title">{t.title}</span>
							<span className="m-row__right">{t.id}</span>
						</button>
					))
				) : (
					<p className="m-empty">None</p>
				)}
			</div>
		</section>
	)
}

function TicketPage({
	id,
	ticket: t,
	board: b,
	now,
	open,
	back,
}: {
	id: string
	ticket: Ticket | null
	board: Board
	now: number
	open: (id: string) => void
	back: () => void
}) {
	const ms = t ? b.milestones.find((m) => m.id === t.milestone) : undefined
	const parent = t?.parent ? b.tickets.find((x) => x.id === t.parent) : undefined
	const kids = t ? childrenOf(b, t.id) : []
	const comments = [...(t?.comments ?? [])].reverse()
	const c = t ? STATUS_COLOR[t.status] : STATUS_COLOR.backlog
	const pageRef = useRef<HTMLDivElement>(null)
	useEffect(() => {
		// Focus moves into the page, and back to where it was when the page closes.
		const prev = document.activeElement as HTMLElement | null
		pageRef.current?.focus({ preventScroll: true })
		return () => prev?.focus?.({ preventScroll: true })
	}, [])
	return (
		<div ref={pageRef} tabIndex={-1} className="m-page" data-testid="m-ticket-page" data-ticket-id={id} role="dialog" aria-modal="true" aria-label={t?.title ?? id}>
			<header className="m-page__bar">
				<button className="m-back" data-testid="m-back" onClick={back} aria-label="Back">
					<svg width="12" height="20" viewBox="0 0 12 20" aria-hidden>
						<path d="M10 2L2 10l8 8" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" />
					</svg>
					Back
				</button>
				<span className="m-page__id">{id}</span>
			</header>
			<div className="m-page__scroll" style={{ ['--stripe' as string]: c.stripe, ['--wash' as string]: c.wash }}>
				{!t ? (
					<p className="m-empty m-body">This ticket is not on the board.</p>
				) : (
					<div className="m-body">
						<h1 className="m-title" data-testid="m-ticket-title">
							{t.title}
						</h1>
						<div className="m-facts">
							<span className="m-chip" data-testid="m-ticket-status" data-status={t.status}>
								<span className="m-dot m-dot--sm" style={{ background: c.dot }} />
								{PHONE_STATUS[t.status]}
							</span>
							<span className="m-chip">{t.assignee ?? 'Unassigned'}</span>
							{ms && <span className="m-chip m-chip--ms">{ms.name}</span>}
						</div>
						<div className="m-meta">
							{t.id} · updated {age(t.updated_at, now)}
						</div>
						{parent && (
							<button className="m-row m-parent" data-testid="m-ref" data-ticket-id={parent.id} onClick={() => open(parent.id)}>
								<span className="m-muted">Part of</span>
								<span className="m-row__title">{parent.title}</span>
								<span className="m-row__right">{parent.id}</span>
							</button>
						)}
						{t.close_reason && (
							<section className="m-close">
								<h2 className="m-h">Close reason</h2>
								<p>{t.close_reason}</p>
							</section>
						)}
						<Description text={t.description} />
						<section className="m-sec">
							<h2 className="m-h">
								Comments<span className="m-n">{comments.length}</span>
							</h2>
							{comments.length ? (
								comments.map((k) => (
									<article key={k.id} className="m-comment" data-testid="m-comment">
										<div className="m-comment__head">
											<span className="m-comment__author">{k.author}</span>
											<span className="m-muted">{age(k.created_at, now)}</span>
										</div>
										<div className="m-comment__text">
											<Markdown text={k.text} />
										</div>
									</article>
								))
							) : (
								<p className="m-empty">No comments.</p>
							)}
						</section>
						<RefList title="Depends on" ids={t.blockers} board={b} open={open} testid="m-depends-on" />
						<RefList title="Blocks" ids={blocksOf(b, t.id)} board={b} open={open} testid="m-blocks" />
						{kids.length > 0 && <RefList title="Sub-issues" ids={kids} board={b} open={open} testid="m-sub-issues" />}
					</div>
				)}
			</div>
		</div>
	)
}

// ---------- board list ----------

function BoardPicker({ current, tab, close }: { current: string | null; tab: Tab; close: () => void }) {
	const [boards, setBoards] = useState<{ id: string; name: string; ticket_count: number }[] | null>(null)
	useEffect(() => {
		void fetch('/api/boards')
			.then((r) => r.json())
			.then(setBoards)
			.catch(() => setBoards([]))
	}, [])
	return (
		<div className="m-sheet-back" onClick={close}>
			<div className="m-sheet" data-testid="m-board-picker" role="dialog" aria-modal="true" aria-label="Boards" onClick={(e) => e.stopPropagation()}>
				<div className="m-sheet__head">
					<h2 className="m-sheet__title">Boards</h2>
					<button className="m-sheet__done" onClick={close}>
						Done
					</button>
				</div>
				<div className="m-sheet__list">
					{(boards ?? []).map((x) => (
						<a
							key={x.id}
							href={`/b/${x.id}#${tab}`}
							className={`m-boarditem${x.id === current ? ' is-on' : ''}`}
							data-testid="m-board-item"
							data-board-id={x.id}
							aria-current={x.id === current ? 'true' : undefined}
							onClick={(e) => {
								saveLastBoard(x.id)
								if (x.id === current) {
									e.preventDefault()
									close()
								}
							}}
						>
							<span className="m-boarditem__name">{x.name}</span>
							<span className="m-row__right">{x.ticket_count}</span>
							{x.id === current && (
								<svg width="16" height="16" viewBox="0 0 16 16" aria-hidden className="m-check">
									<path d="M3 8.5l3.2 3L13 4.5" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
								</svg>
							)}
						</a>
					))}
				</div>
			</div>
		</div>
	)
}
