import { useEffect, useState } from 'react'
import { useValue } from 'tldraw'
import { STATUS_NAMES, compareIds, milestoneProgress } from '../shared/model'
import { STATUS_COLOR } from './shapes'
import { Markdown } from './Markdown'
import { selectTicket } from './actions'
import { boardAtom, contextOpenAtom } from './state'

export function LeftRail() {
	const board = useValue('board', () => boardAtom.get(), [])
	const [boards, setBoards] = useState<{ id: string; name: string; ticket_count: number }[]>([])
	const [collapsed, setCollapsed] = useState<Set<string>>(new Set())
	const [folded, setFolded] = useState<Set<string>>(new Set())
	const fold = (k: string) =>
		setFolded((f) => {
			const n = new Set(f)
			if (n.has(k)) n.delete(k)
			else n.add(k)
			return n
		})
	const head = (k: string, label: string) => (
		<button className="vib-h3 vib-h3--fold" aria-expanded={!folded.has(k)} onClick={() => fold(k)}>
			{label}
			<svg width="12" height="12" viewBox="-1 -1 12 12" aria-hidden className={folded.has(k) ? 'is-folded' : ''}>
				<path d="M2 3.5l3 3 3-3" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
			</svg>
		</button>
	)

	useEffect(() => {
		void fetch('/api/boards')
			.then((r) => r.json())
			.then(setBoards)
	}, [board])

	const tickets = board?.tickets ?? []
	return (
		<aside className="vib-rail vib-rail--left">
			<div className="vib-brand">
				<span className="vib-brand__serif">tack</span>
			</div>

			<section>
				{head('boards', 'Boards')}
				{!folded.has('boards') && <nav data-testid="board-list" className="vib-list">
					{boards.map((b) => (
						<a
							key={b.id}
							href={`/b/${b.id}`}
							data-testid="board-link"
							data-board-id={b.id}
							className={`vib-list__item${b.id === board?.id ? ' is-active' : ''}`}
						>
							<span className="vib-ellipsis">{b.name}</span>
							<span className="vib-muted">{b.ticket_count}</span>
						</a>
					))}
				</nav>}
			</section>

			<section>
				{head('context', 'Context')}
				{!folded.has('context') && <div data-testid="context-list" className="vib-list">
					{(board?.context ?? []).map((c) => (
						<button
							key={c.id}
							data-testid="context-link"
							data-context-id={c.id}
							className="vib-list__item"
							onClick={() => contextOpenAtom.set(c.id)}
						>
							<span className="vib-ellipsis">{c.title}</span>
						</button>
					))}
					{board && board.context.length === 0 && <div className="vib-muted vib-pad">No documents</div>}
				</div>}
			</section>

			<section className="vib-grow">
				{head('issues', 'Issues')}
				<div data-testid="issues-tree" className="vib-tree" hidden={folded.has('issues')}>
					{(board?.milestones ?? []).map((m) => {
						const tops = tickets.filter((t) => t.milestone === m.id && !t.parent).sort((a, b) => compareIds(a.id, b.id))
						const p = board ? milestoneProgress(board, m) : null
						const isCollapsed = collapsed.has(m.id)
						return (
							<div key={m.id} data-testid="tree-milestone" data-milestone-id={m.id} className="vib-tree__ms">
								<button
									className="vib-tree__msrow"
									onClick={() => {
										const s = new Set(collapsed)
										if (s.has(m.id)) s.delete(m.id)
										else s.add(m.id)
										setCollapsed(s)
									}}
								>
									<span className={`vib-caret${isCollapsed ? '' : ' is-open'}`} />
									<span className="vib-ellipsis">{m.name}</span>
									<span className="vib-muted">{p ? `${p.percent}%` : ''}</span>
								</button>
								{!isCollapsed &&
									tops.map((t) => {
										const kids = tickets.filter((k) => k.parent === t.id).sort((a, b) => compareIds(a.id, b.id))
										return (
											<div key={t.id}>
												<TreeTicket id={t.id} title={t.title} status={t.status} depth={1} />
												{kids.map((k) => (
													<TreeTicket key={k.id} id={k.id} title={k.title} status={k.status} depth={2} />
												))}
											</div>
										)
									})}
							</div>
						)
					})}
				</div>
			</section>
			<ContextDialog />
		</aside>
	)
}

function TreeTicket({ id, title, status, depth }: { id: string; title: string; status: keyof typeof STATUS_NAMES; depth: number }) {
	return (
		<button
			data-testid="tree-ticket"
			data-ticket-id={id}
			className="vib-tree__ticket"
			style={{ paddingLeft: `calc(var(--row-pad) + ${depth} * var(--tree-step))` }}
			onClick={() => selectTicket(id)}
			title={`${id} · ${STATUS_NAMES[status]}`}
		>
			<span className="vib-dot" style={{ background: STATUS_COLOR[status].dot }} />
			<span className="vib-ellipsis">{title}</span>
		</button>
	)
}

function ContextDialog() {
	const openId = useValue('ctx', () => contextOpenAtom.get(), [])
	const doc = useValue('doc', () => boardAtom.get()?.context.find((c) => c.id === openId) ?? null, [openId])
	if (!openId || !doc) return null
	return (
		<div className="vib-dialog-backdrop" onClick={() => contextOpenAtom.set(null)}>
			<div
				className="vib-dialog"
				role="dialog"
				aria-modal="true"
				data-testid="context-dialog"
				onClick={(e) => e.stopPropagation()}
			>
				<div className="vib-dialog__head">
					<h2 data-testid="context-title">{doc.title}</h2>
					<button data-testid="context-close" className="vib-btn" onClick={() => contextOpenAtom.set(null)}>
						Done
					</button>
				</div>
				<div data-testid="context-body" className="vib-dialog__body">
					<Markdown text={doc.body} />
				</div>
			</div>
		</div>
	)
}
