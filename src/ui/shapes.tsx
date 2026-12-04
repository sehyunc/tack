// Custom tldraw shapes: ticket card, milestone frame, dependency line.

import { useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import {
	Geometry2d,
	HTMLContainer,
	Polyline2d,
	RecordProps,
	Rectangle2d,
	SVGContainer,
	ShapeUtil,
	T,
	TLShape,
	Vec,
	useEditor,
	useValue,
} from 'tldraw'
import { STATUS_NAMES, Status, milestoneProgress, progressText } from '../shared/model'
import { boardAtom, childrenMap, chipKey, getCardTap, highlight, hoveredChipAtom, layoutAtom, openAtom, postOp, readOnlyAtom, showToast, ticketsById } from './state'
import { FRAME_GAP_Y, FRAME_PAD_TOP, HEAD_BAND } from '../layout/layout'
import { setCollapsed, toggleParent } from './actions'

export const CARD = 'vib-card'
export const MILESTONE = 'vib-milestone'
export const EDGE = 'vib-edge'

declare module 'tldraw' {
	export interface TLGlobalShapePropsMap {
		[CARD]: { w: number; h: number; tid: string }
		[MILESTONE]: { w: number; h: number; mid: string }
		[EDGE]: { from: string; to: string; pts: string; vf: string; vt: string }
	}
}

export type CardShape = TLShape<typeof CARD>
export type MilestoneShape = TLShape<typeof MILESTONE>
export type EdgeShape = TLShape<typeof EDGE>

export const STATUS_COLOR: Record<Status, { stripe: string; wash: string; dot: string }> = {
	backlog: { stripe: '#d4d4d8', wash: '#ffffff', dot: '#c7c7cc' },
	ready: { stripe: '#5f6368', wash: '#e9eaee', dot: '#7c7f86' },
	in_progress: { stripe: '#3b82f6', wash: '#e4eefd', dot: '#3b82f6' },
	in_review: { stripe: '#f59e0b', wash: '#fdf1dc', dot: '#f59e0b' },
	needs_human: { stripe: '#e5484d', wash: '#fde9ea', dot: '#e5484d' },
	done: { stripe: '#46a758', wash: '#e5f3e8', dot: '#46a758' },
}

function roundRectPath(w: number, h: number, r: number) {
	const p = new Path2D()
	p.roundRect(0, 0, w, h, r)
	return p
}

// ---------------- Card ----------------

export class CardShapeUtil extends ShapeUtil<CardShape> {
	static override type = CARD
	static override props: RecordProps<CardShape> = { w: T.number, h: T.number, tid: T.string }

	getDefaultProps(): CardShape['props'] {
		return { w: 300, h: 112, tid: '' }
	}
	getGeometry(shape: CardShape): Geometry2d {
		return new Rectangle2d({ width: shape.props.w, height: shape.props.h, isFilled: true })
	}
	override canResize() {
		return false
	}
	override canCull() {
		return false
	}
	override canSnap() {
		return false
	}
	override canBind() {
		return false
	}
	override hideResizeHandles() {
		return true
	}
	override hideRotateHandle() {
		return true
	}
	override hideSelectionBoundsFg() {
		return true
	}
	override hideSelectionBoundsBg() {
		return true
	}
	component(shape: CardShape) {
		return (
			<HTMLContainer style={{ pointerEvents: 'all', width: shape.props.w, height: shape.props.h }}>
				<CardView shape={shape} />
			</HTMLContainer>
		)
	}
	getIndicatorPath(shape: CardShape) {
		return roundRectPath(shape.props.w, shape.props.h, 8)
	}
}

const stop = (e: React.PointerEvent | React.TouchEvent | React.MouseEvent) => e.stopPropagation()

function CardView({ shape }: { shape: CardShape }) {
	const editor = useEditor()
	const tid = shape.props.tid
	const t = useValue('ticket', () => ticketsById.get().get(tid), [tid])
	const kids = useValue('kids', () => childrenMap.get().get(tid) ?? [], [tid])
	const kidStatus = useValue(
		'kidStatus',
		() => kids.map((k) => ticketsById.get().get(k)?.status ?? 'backlog').join(','),
		[kids],
	)
	const isOpen = useValue('open', () => openAtom.get().has(tid), [tid])
	const hl = useValue('hl', () => highlight(editor).get().cards.get(tid) ?? 'none', [editor, tid])
	const selected = useValue('sel', () => editor.getSelectedShapeIds().includes(shape.id), [editor, shape.id])
	const readOnly = useValue('readOnly', () => readOnlyAtom.get(), [])
	if (!t) return null
	const isParent = kids.length > 0
	const c = STATUS_COLOR[t.status]
	const attrs: Record<string, string> = {
		'data-testid': 'card',
		'data-ticket-id': t.id,
		'data-status': t.status,
		'data-highlight': hl,
		'data-selected': String(selected),
	}
	if (t.parent) attrs['data-parent-id'] = t.parent
	if (isParent) attrs['data-open'] = String(isOpen)
	const statuses = kidStatus ? (kidStatus.split(',') as Status[]) : []
	return (
		<div
			{...attrs}
			className={`vib-card${t.parent ? ' vib-card--child' : ''}${isParent ? ' vib-card--parent' : ''}`}
			onPointerDown={readOnly ? (e) => watchTap(e, tid) : undefined}
			style={{
				width: shape.props.w,
				height: shape.props.h,
				['--stripe' as string]: c.stripe,
				['--wash' as string]: c.wash,
			}}
		>
			<div className="vib-card__head">
				<div className="vib-card__title" title={t.title}>
					{t.title}
				</div>
				{isParent && (
					<button
						className="vib-card__toggle"
						data-testid="card-toggle"
						aria-label={isOpen ? 'Close sub-issues' : 'Open sub-issues'}
						onPointerDown={stop}
						onPointerUp={stop}
						onTouchStart={stop}
						onTouchEnd={stop}
						onClick={(e) => {
							e.stopPropagation()
							toggleParent(tid)
						}}
					>
						<svg width="16" height="16" viewBox="-1 -1 16 16" aria-hidden>
							<path
								d={isOpen ? 'M3 5l4 4 4-4' : 'M5 3l4 4-4 4'}
								fill="none"
								stroke="currentColor"
								strokeWidth="1.6"
								strokeLinecap="round"
								strokeLinejoin="round"
							/>
						</svg>
					</button>
				)}
			</div>
			{isParent && (
				<div className="vib-card__bars">
					{statuses.map((s, i) => (
						<span key={i} style={{ background: STATUS_COLOR[s].dot }} />
					))}
				</div>
			)}
			<div className="vib-card__foot">
				<span className="vib-dot" style={{ background: c.dot }} title={STATUS_NAMES[t.status]} />
				<span className="vib-card__id">{t.id}</span>
				<span className="vib-card__spacer" />
				{t.assignee ? (
					<span className="vib-avatar" title={t.assignee}>
						{t.assignee.slice(0, 1).toUpperCase()}
					</span>
				) : (
					<span className="vib-avatar vib-avatar--empty" />
				)}
			</div>
			{isParent && isOpen && <div className="vib-card__well" />}
			{!readOnly && <LinkHandle tid={tid} />}
		</div>
	)
}

/**
 * Phone layout: a tap on a card (no move, short press, one finger) opens the ticket. The canvas keeps the
 * pointer for pan and pinch, so the end of the tap is read on the window.
 */
/** Pointers that are down now, on the whole page (a tap while another finger pans or pinches is no tap). */
const downPointers = new Set<number>()
if (typeof window !== 'undefined') {
	window.addEventListener('pointerdown', (e) => downPointers.add(e.pointerId), true)
	for (const t of ['pointerup', 'pointercancel'] as const) window.addEventListener(t, (e) => downPointers.delete(e.pointerId), true)
}

function watchTap(e: React.PointerEvent, tid: string) {
	const onTap = getCardTap()
	if (!onTap || !e.isPrimary || [...downPointers].some((p) => p !== e.pointerId)) return
	const x0 = e.clientX
	const y0 = e.clientY
	const t0 = performance.now()
	const id = e.pointerId
	let cancelled = false
	const cancel = () => {
		cancelled = true
	}
	const down = (ev: PointerEvent) => {
		if (ev.pointerId !== id) cancel()
	}
	const move = (ev: PointerEvent) => {
		if (ev.pointerId === id && Math.hypot(ev.clientX - x0, ev.clientY - y0) > 10) cancel()
	}
	const done = () => {
		window.removeEventListener('pointerdown', down, true)
		window.removeEventListener('pointermove', move, true)
		window.removeEventListener('pointerup', up, true)
		window.removeEventListener('pointercancel', abort, true)
	}
	const up = (ev: PointerEvent) => {
		if (ev.pointerId !== id) return
		done()
		if (!cancelled && performance.now() - t0 < 600) onTap(tid)
	}
	const abort = (ev: PointerEvent) => {
		if (ev.pointerId !== id) return
		done()
	}
	window.addEventListener('pointerdown', down, true)
	window.addEventListener('pointermove', move, true)
	window.addEventListener('pointerup', up, true)
	window.addEventListener('pointercancel', abort, true)
}

/** Drag from this handle to another card: "this card blocks that card" (B6). */
function LinkHandle({ tid }: { tid: string }) {
	const [drag, setDrag] = useState<{ x0: number; y0: number; x: number; y: number } | null>(null)
	const ref = useRef<HTMLDivElement>(null)
	const end = (e: React.PointerEvent) => {
		e.stopPropagation()
		const d = drag
		setDrag(null)
		try {
			ref.current?.releasePointerCapture(e.pointerId)
		} catch {
			/* ignore */
		}
		if (!d) return
		const target = document
			.elementsFromPoint(e.clientX, e.clientY)
			.map((el) => el.closest('[data-testid="card"]'))
			.find((el) => el && el.getAttribute('data-ticket-id') !== tid)
		const to = target?.getAttribute('data-ticket-id')
		if (!to) return
		const b = boardAtom.get()
		const t = b?.tickets.find((x) => x.id === to)
		if (t?.blockers.includes(tid)) {
			showToast(`${tid} already blocks ${to}`, 'info')
			return
		}
		void postOp({ op: 'add_blocker', id: to, blocker: tid }).then((ok) => {
			if (ok) showToast(`${tid} now blocks ${to}`, 'info')
		})
	}
	return (
		<>
			<div
				ref={ref}
				className="vib-link-handle"
				data-testid="link-handle"
				title="Drag to a card: this card blocks it"
				onPointerDown={(e) => {
					e.stopPropagation()
					e.preventDefault()
					ref.current?.setPointerCapture(e.pointerId)
					setDrag({ x0: e.clientX, y0: e.clientY, x: e.clientX, y: e.clientY })
				}}
				onPointerMove={(e) => {
					if (!drag) return
					e.stopPropagation()
					setDrag({ ...drag, x: e.clientX, y: e.clientY })
				}}
				onPointerUp={end}
				onPointerCancel={(e) => {
					e.stopPropagation()
					setDrag(null)
				}}
				onTouchStart={stop}
				onTouchEnd={stop}
			/>
			{drag && <DragLine {...drag} />}
		</>
	)
}

/** The line under the pointer while the user draws a blocker; a portal to body, in screen space. */
function DragLine({ x0, y0, x, y }: { x0: number; y0: number; x: number; y: number }) {
	return createPortal(
		<svg className="vib-drag-line" width="100%" height="100%">
			<line x1={x0} y1={y0} x2={x} y2={y} />
			<circle cx={x} cy={y} r={5} />
		</svg>,
		document.body,
	)
}

// ---------------- Milestone frame ----------------

export class MilestoneShapeUtil extends ShapeUtil<MilestoneShape> {
	static override type = MILESTONE
	static override props: RecordProps<MilestoneShape> = { w: T.number, h: T.number, mid: T.string }

	getDefaultProps(): MilestoneShape['props'] {
		return { w: 400, h: 200, mid: '' }
	}
	getGeometry(shape: MilestoneShape): Geometry2d {
		return new Rectangle2d({ width: shape.props.w, height: shape.props.h, isFilled: false })
	}
	override canResize() {
		return false
	}
	override canCull() {
		return false
	}
	override canSnap() {
		return false
	}
	override canBind() {
		return false
	}
	override hideResizeHandles() {
		return true
	}
	override hideRotateHandle() {
		return true
	}
	component(shape: MilestoneShape) {
		return (
			<HTMLContainer style={{ width: shape.props.w, height: shape.props.h }}>
				<MilestoneView shape={shape} />
			</HTMLContainer>
		)
	}
	getIndicatorPath(shape: MilestoneShape) {
		return roundRectPath(shape.props.w, shape.props.h, 12)
	}
}

/** Left inset of the frame heading and footer, page units. */
const MS_INSET = 24

/**
 * Width (page units) that the frame heading can use: its frame, and to the right the free space up to
 * the next frame whose heading band could meet it. The heading wraps inside this width when it grows
 * at low zoom, so it does not cover another heading.
 */
function headingWidth(mid: string, fallback: number): number {
	const l = layoutAtom.get()
	const me = l?.frames[mid]
	if (!l || !me) return fallback - 2 * MS_INSET
	const all = Object.values(l.frames)
	let right = Math.max(...all.map((f) => f.x + f.w))
	const top = me.y - 2 * FRAME_GAP_Y
	const bottom = me.y + FRAME_PAD_TOP + 2 * FRAME_GAP_Y
	for (const f of all) {
		if (f === me || f.x < me.x + me.w) continue
		if (f.y < bottom && f.y + f.h > top) right = Math.min(right, f.x)
	}
	return Math.max(me.w - 2 * MS_INSET, right - me.x - 2 * MS_INSET)
}

/** Heading size on screen when zoomed out: as large as the free width allows, in this range (px). */
const HEAD_MIN_PX = 12.5
const HEAD_MAX_PX = 15
/** Heading size in page units at normal zoom. */
const HEAD_PAGE = 15

let measureCtx: CanvasRenderingContext2D | null = null
const widthCache = new Map<string, number>()
/** Width of the text in the heading font at 1 px font size. */
function textWidth1px(text: string): number {
	const hit = widthCache.get(text)
	if (hit !== undefined) return hit
	if (!measureCtx) measureCtx = document.createElement('canvas').getContext('2d')
	if (!measureCtx) return text.length * 0.6
	measureCtx.font = `600 100px Inter, system-ui, sans-serif`
	const w = measureCtx.measureText(text).width / 100
	// Before the web font is ready the fallback font is measured; do not keep that value.
	if (document.fonts?.status === 'loaded') widthCache.set(text, w)
	return w
}

function MilestoneView({ shape }: { shape: MilestoneShape }) {
	const editor = useEditor()
	const mid = shape.props.mid
	const zoom = useValue('zoom', () => editor.getZoomLevel(), [editor])
	const info = useValue(
		'ms',
		() => {
			const b = boardAtom.get()
			const m = b?.milestones.find((x) => x.id === mid)
			return b && m ? milestoneProgress(b, m) : null
		},
		[mid],
	)
	const collapsed = useValue('collapsed', () => layoutAtom.get()?.frames[mid]?.collapsed === true, [mid])
	const headW = useValue('headW', () => headingWidth(mid, shape.props.w), [mid, shape.props.w])
	if (!info) return null
	if (collapsed) return <MilestoneChip shape={shape} info={info} />
	// Zoomed out, the heading keeps a readable size on screen. It takes the largest size in
	// [HEAD_MIN_PX, HEAD_MAX_PX] that keeps it on one line in its free width; below that it wraps.
	const fitPx = (headW * zoom) / Math.max(1, textWidth1px(info.name) * 1.03 + 1.75)
	const screenPx = Math.min(HEAD_MAX_PX, Math.max(HEAD_MIN_PX, fitPx))
	const headFont = Math.max(HEAD_PAGE, screenPx / Math.max(zoom, 0.01))
	return (
		<div
			className="vib-ms"
			data-testid="milestone"
			data-milestone-id={mid}
			data-collapsed="false"
			style={{ width: shape.props.w, height: shape.props.h }}
		>
			<div className="vib-ms__head" style={{ width: headW, bottom: shape.props.h - (HEAD_BAND + 2), fontSize: headFont }}>
				<span className="vib-ms__title" data-testid="milestone-title">
					{info.name}
				</span>
				<MilestoneToggle mid={mid} collapsed={false} className="vib-ms__toggle" />
			</div>
			<div className="vib-ms__progress" data-testid="milestone-progress">
				<ProgressRing percent={info.percent} />
				<ProgressText text={progressText(info)} />
			</div>
		</div>
	)
}

function ProgressRing({ percent }: { percent: number }) {
	const r = 6
	const circ = 2 * Math.PI * r
	return (
		<svg viewBox="0 0 16 16" aria-hidden>
			<circle cx="8" cy="8" r={r} fill="none" stroke="#d4d4d8" strokeWidth="2.2" />
			<circle
				cx="8"
				cy="8"
				r={r}
				fill="none"
				stroke="#46a758"
				strokeWidth="2.2"
				strokeDasharray={`${(circ * percent) / 100} ${circ}`}
				transform="rotate(-90 8 8)"
			/>
		</svg>
	)
}

/** Chevron that collapses a milestone into a chip (down) or expands the chip (right). */
function MilestoneToggle({ mid, collapsed, className }: { mid: string; collapsed: boolean; className: string }) {
	return (
		<button
			className={className}
			data-testid="milestone-toggle"
			aria-label={collapsed ? 'Expand milestone' : 'Collapse milestone'}
			title={collapsed ? 'Expand milestone' : 'Collapse milestone'}
			onPointerDown={stop}
			onPointerUp={stop}
			onTouchStart={stop}
			onTouchEnd={stop}
			onDoubleClick={stop}
			onClick={(e) => {
				e.stopPropagation()
				setCollapsed(mid, !collapsed)
			}}
		>
			<svg viewBox="-1 -1 16 16" aria-hidden>
				<path
					d={collapsed ? 'M5 3l4 4-4 4' : 'M3 5l4 4 4-4'}
					fill="none"
					stroke="currentColor"
					strokeWidth="1.6"
					strokeLinecap="round"
					strokeLinejoin="round"
				/>
			</svg>
		</button>
	)
}

/**
 * A collapsed milestone: one card-like chip (CARD_W x CHIP_H) with the milestone name and its footer.
 * A click selects nothing (the right rail shows the task list); a double click or the chevron expands it.
 */
function MilestoneChip({ shape, info }: { shape: MilestoneShape; info: { name: string; percent: number; total: number } }) {
	const editor = useEditor()
	const mid = shape.props.mid
	const hl = useValue('chipHl', () => highlight(editor).get().cards.get(chipKey(mid)) ?? 'none', [editor, mid])
	// Pointer input on the chip stays away from the canvas tools (no brush, no text on double click),
	// except for the hand tool, which still pans.
	const own = (e: React.PointerEvent) => {
		if (editor.getCurrentToolId() === 'hand') return
		e.stopPropagation()
	}
	return (
		<div
			className="vib-ms vib-ms--chip"
			data-testid="milestone"
			data-milestone-id={mid}
			data-collapsed="true"
			style={{ width: shape.props.w, height: shape.props.h }}
		>
			<div
				className="vib-mschip"
				data-testid="milestone-chip"
				data-milestone-id={mid}
				data-highlight={hl}
				title={info.name}
				onPointerEnter={() => hoveredChipAtom.set(mid)}
				onPointerLeave={() => {
					if (hoveredChipAtom.get() === mid) hoveredChipAtom.set(null)
				}}
				onPointerDown={own}
				onPointerUp={own}
				onClick={() => editor.selectNone()}
				onDoubleClick={(e) => {
					e.stopPropagation()
					hoveredChipAtom.set(null)
					setCollapsed(mid, false)
				}}
			>
				<div className="vib-mschip__head">
					<span className="vib-mschip__title" data-testid="milestone-title">
						{info.name}
					</span>
					<MilestoneToggle mid={mid} collapsed className="vib-card__toggle vib-mschip__toggle" />
				</div>
				<div className="vib-mschip__foot" data-testid="milestone-progress">
					<ProgressRing percent={info.percent} />
					<ProgressText text={progressText(info)} />
				</div>
			</div>
		</div>
	)
}

/** Footer text: the percent in ink, the rest muted. The text content stays the full footer text. */
function ProgressText({ text }: { text: string }) {
	const i = text.indexOf(' • ')
	if (i < 0) return <span>{text}</span>
	return (
		<span>
			{text.slice(0, i)}
			<span className="vib-ms__rest">{text.slice(i)}</span>
		</span>
	)
}

// ---------------- Dependency line ----------------

export function parsePts(shape: EdgeShape): [number, number][] {
	return JSON.parse(shape.props.pts) as [number, number][]
}

/** SVG path through orthogonal corners with rounded corners. */
// Radius 6: the router puts tracks 8 units apart and column gaps can be narrow, so turns stay short.
export function roundedPath(pts: [number, number][], radius = 6): string {
	if (pts.length < 2) return ''
	let d = `M ${pts[0][0]} ${pts[0][1]}`
	for (let i = 1; i < pts.length - 1; i++) {
		const [px, py] = pts[i - 1]
		const [cx, cy] = pts[i]
		const [nx, ny] = pts[i + 1]
		const l1 = Math.hypot(cx - px, cy - py)
		const l2 = Math.hypot(nx - cx, ny - cy)
		const r = Math.min(radius, l1 / 2, l2 / 2)
		const ax = cx - ((cx - px) / (l1 || 1)) * r
		const ay = cy - ((cy - py) / (l1 || 1)) * r
		const bx = cx + ((nx - cx) / (l2 || 1)) * r
		const by = cy + ((ny - cy) / (l2 || 1)) * r
		d += ` L ${ax} ${ay} Q ${cx} ${cy} ${bx} ${by}`
	}
	const last = pts[pts.length - 1]
	d += ` L ${last[0]} ${last[1]}`
	return d
}

export class EdgeShapeUtil extends ShapeUtil<EdgeShape> {
	static override type = EDGE
	static override props: RecordProps<EdgeShape> = { from: T.string, to: T.string, pts: T.string, vf: T.string, vt: T.string }

	getDefaultProps(): EdgeShape['props'] {
		return { from: '', to: '', pts: '[]', vf: '', vt: '' }
	}
	getGeometry(shape: EdgeShape): Geometry2d {
		const pts = parsePts(shape)
		return new Polyline2d({ points: (pts.length >= 2 ? pts : [[0, 0], [1, 0]]).map(([x, y]) => new Vec(x, y)) })
	}
	override canResize() {
		return false
	}
	override canCull() {
		return false
	}
	override canSnap() {
		return false
	}
	override canBind() {
		return false
	}
	override hideResizeHandles() {
		return true
	}
	override hideRotateHandle() {
		return true
	}
	override hideSelectionBoundsFg() {
		return true
	}
	override hideSelectionBoundsBg() {
		return true
	}
	component(shape: EdgeShape) {
		return <EdgeView shape={shape} />
	}
	getIndicatorPath(shape: EdgeShape) {
		return new Path2D(roundedPath(parsePts(shape)))
	}
}

function EdgeView({ shape }: { shape: EdgeShape }) {
	const editor = useEditor()
	const key = `${shape.props.from}__${shape.props.to}`
	const state = useValue(
		'edgeHl',
		() => {
			const h = highlight(editor).get()
			if (!h.hovered) return 'none'
			return h.edges.has(key) ? 'on' : 'dim'
		},
		[editor, key],
	)
	const selected = useValue('sel', () => editor.getSelectedShapeIds().includes(shape.id), [editor, shape.id])
	const d = roundedPath(parsePts(shape))
	return (
		<SVGContainer>
			<path
				data-testid="edge"
				data-from={shape.props.from}
				data-to={shape.props.to}
				data-via-from={shape.props.vf || undefined}
				data-via-to={shape.props.vt || undefined}
				data-highlight={state}
				data-selected={String(selected)}
				className={`vib-edge vib-edge--${state}${selected ? ' vib-edge--selected' : ''}`}
				d={d}
				fill="none"
			/>
		</SVGContainer>
	)
}
