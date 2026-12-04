// Apply the layout to the tldraw store, guard the app shapes, move the camera.

import { Editor, IndexKey, TLShape, TLShapeId, TLShapePartial, getIndices, getIndicesBetween, react } from 'tldraw'
import {
	boardAtom,
	cardShapeId,
	collapsedAtom,
	edgeShapeId,
	getEditor,
	highlight,
	layoutAtom,
	milestoneShapeId,
	openAtom,
	postOp,
	readOnlyAtom,
	saveCollapsed,
	showToast,
	ticketsById,
} from './state'

const CARD = 'vib-card'
const MILESTONE = 'vib-milestone'
const EDGE = 'vib-edge'
const APP_TYPES = new Set<string>([CARD, MILESTONE, EDGE])

let applying = false

// Highlighted (on) lines are painted above the dim lines (C23): while a card is hovered, the
// on lines get indices between the last line and the first card; afterwards they get their own back.
const edgeIndex = new Map<TLShapeId, IndexKey>()
let liftRange: { lo: IndexKey; hi: IndexKey } | null = null
let lifted = new Set<TLShapeId>()

function liftEdges(editor: Editor) {
	if (!liftRange) return
	const h = highlight(editor).get()
	const want: TLShapeId[] = []
	if (h.hovered) {
		for (const key of h.edges) {
			const [from, to] = key.split('__')
			const id = edgeShapeId(from, to)
			if (edgeIndex.has(id) && editor.getShape(id)) want.push(id)
		}
	}
	const wantSet = new Set(want)
	const parts: TLShapePartial[] = []
	for (const id of lifted) if (!wantSet.has(id) && editor.getShape(id)) parts.push({ id, type: EDGE, index: edgeIndex.get(id) })
	if (want.length) {
		const idx = getIndicesBetween(liftRange.lo, liftRange.hi, want.length)
		want.forEach((id, i) => parts.push({ id, type: EDGE, index: idx[i] }))
	}
	lifted = wantSet
	if (parts.length) internal(editor, () => editor.updateShapes(parts))
}
let readyToken = 0

function setReady(v: boolean) {
	document.body.setAttribute('data-board-ready', String(v))
}

const nextFrame = () => new Promise<void>((r) => requestAnimationFrame(() => r()))
export async function settle() {
	await nextFrame()
	await nextFrame()
}

/** Run a store change that the guards allow (layout writes). */
function internal(editor: Editor, fn: () => void) {
	applying = true
	try {
		editor.run(fn, { history: 'ignore', ignoreShapeLock: true })
	} finally {
		applying = false
	}
}

/** Make the canvas match the layout output. Sets data-board-ready while it runs. */
export function applyLayout() {
	const editor = getEditor()
	const l = layoutAtom.get()
	const b = boardAtom.get()
	if (!editor || !l || !b) return
	setReady(false)
	const token = ++readyToken

	const desired: TLShapePartial[] = []
	for (const m of b.milestones) {
		const f = l.frames[m.id]
		if (!f) continue
		desired.push({ id: milestoneShapeId(m.id), type: MILESTONE, x: f.x, y: f.y, isLocked: true, props: { w: f.w, h: f.h, mid: m.id } })
	}
	for (const e of l.edges) {
		const minX = Math.min(...e.points.map((p) => p[0]))
		const minY = Math.min(...e.points.map((p) => p[1]))
		const rel = e.points.map(([x, y]) => [x - minX, y - minY])
		desired.push({
			id: edgeShapeId(e.from, e.to),
			type: EDGE,
			x: minX,
			y: minY,
			props: { from: e.from, to: e.to, pts: JSON.stringify(rel), vf: e.via_from ?? '', vt: e.via_to ?? '' },
		})
	}
	const byId = ticketsById.get()
	const cardIds = Object.keys(l.cards)
	const tops = cardIds.filter((id) => !byId.get(id)?.parent)
	const kids = cardIds.filter((id) => byId.get(id)?.parent)
	for (const id of [...tops, ...kids]) {
		const c = l.cards[id]
		desired.push({ id: cardShapeId(id), type: CARD, x: c.x, y: c.y, props: { w: c.w, h: c.h, tid: id } })
	}
	const indices = getIndices(desired.length)
	desired.forEach((s, i) => (s.index = indices[i]))
	edgeIndex.clear()
	let lastEdge: IndexKey | null = null
	let firstCard: IndexKey | null = null
	for (const s of desired) {
		if (s.type === EDGE) {
			edgeIndex.set(s.id as TLShapeId, s.index as IndexKey)
			lastEdge = s.index as IndexKey
		} else if (s.type === CARD && !firstCard) firstCard = s.index as IndexKey
	}
	const msLast = desired.filter((s) => s.type === MILESTONE).at(-1)?.index as IndexKey | undefined
	const lo = lastEdge ?? msLast
	liftRange = lo && firstCard ? { lo, hi: firstCard } : null
	lifted = new Set()

	internal(editor, () => {
		const want = new Set(desired.map((s) => s.id))
		const stale = editor
			.getCurrentPageShapes()
			.filter((s) => APP_TYPES.has(s.type) && !want.has(s.id))
			.map((s) => s.id)
		if (stale.length) editor.deleteShapes(stale)
		const create: TLShapePartial[] = []
		const update: TLShapePartial[] = []
		for (const s of desired) (editor.getShape(s.id) ? update : create).push(s)
		if (create.length) editor.createShapes(create)
		if (update.length) editor.updateShapes(update)
	})

	liftEdges(editor)
	void settle().then(() => {
		if (token === readyToken) setReady(true)
	})
}

/** Keep the user from moving, editing or deleting app shapes (B7); delete of a line removes the blocker (B6). */
export function installGuards(editor: Editor) {
	react('lift-on-edges', () => liftEdges(editor))
	const isApp = (s: TLShape) => APP_TYPES.has(s.type)
	editor.sideEffects.registerBeforeChangeHandler('shape', (prev, next) => (applying || !isApp(prev) ? next : prev))
	const pending = new Set<string>()
	editor.sideEffects.registerBeforeDeleteHandler('shape', (shape) => {
		if (applying || !isApp(shape)) return
		if (shape.type === EDGE) {
			const { from, to, vf, vt } = shape.props as { from: string; to: string; vf: string; vt: string }
			if (vf || vt) {
				// A line at a chip stands for one or more blockers of hidden tickets.
				showToast('Expand the milestone to remove this line', 'info')
				return false
			}
			// The phone layout is read-only: a line is never removed there.
			if (readOnlyAtom.get()) return false
			const key = `${from}__${to}`
			if (!pending.has(key)) {
				pending.add(key)
				void postOp({ op: 'remove_blocker', id: to, blocker: from }).finally(() => pending.delete(key))
			}
		}
		return false
	})
	// Shapes that the user makes (paste, drawing tools) are not part of the board.
	editor.sideEffects.registerAfterCreateHandler('shape', (shape) => {
		if (applying) return
		setTimeout(() => internal(editor, () => editor.deleteShapes([shape.id])), 0)
	})
}

// ---------------- parents, selection, camera ----------------

export function toggleParent(tid: string, open?: boolean) {
	const cur = new Set(openAtom.get())
	const want = open ?? !cur.has(tid)
	if (want === cur.has(tid)) return
	if (want) cur.add(tid)
	else cur.delete(tid)
	openAtom.set(cur)
	const editor = getEditor()
	if (editor && !want) {
		// Children that close lose the selection.
		const kids = new Set((boardAtom.get()?.tickets ?? []).filter((t) => t.parent === tid).map((t) => cardShapeId(t.id)))
		const sel = editor.getSelectedShapeIds().filter((id) => !kids.has(id))
		if (sel.length !== editor.getSelectedShapeIds().length) editor.setSelectedShapes(sel)
	}
	applyLayout()
}

/** Collapse a milestone into a chip, or expand it again (view state, kept per board). */
export function setCollapsed(mid: string, on: boolean) {
	const b = boardAtom.get()
	if (!b || !b.milestones.some((m) => m.id === mid)) return
	const cur = new Set(collapsedAtom.get())
	if (on === cur.has(mid)) return
	if (on) cur.add(mid)
	else cur.delete(mid)
	collapsedAtom.set(cur)
	saveCollapsed(b.id, b.milestones.map((m) => m.id).filter((m) => cur.has(m)))
	const editor = getEditor()
	if (editor && on) {
		// Cards that the chip hides lose the selection.
		const hidden = new Set(b.tickets.filter((t) => t.milestone === mid).map((t) => cardShapeId(t.id)))
		const sel = editor.getSelectedShapeIds().filter((id) => !hidden.has(id))
		if (sel.length !== editor.getSelectedShapeIds().length) editor.setSelectedShapes(sel)
	}
	applyLayout()
}

/** Collapsed milestones, in stage order. */
export function collapsedIds(): string[] {
	const cur = collapsedAtom.get()
	return (boardAtom.get()?.milestones ?? []).map((m) => m.id).filter((m) => cur.has(m))
}

/** Expand the milestone of a hidden ticket and open the parent of a closed child, so that its card is visible. */
function ensureVisible(tid: string) {
	const t = ticketsById.get().get(tid)
	if (t && collapsedAtom.get().has(t.milestone)) setCollapsed(t.milestone, false)
	if (t?.parent && !openAtom.get().has(t.parent)) toggleParent(t.parent, true)
}

function centerCamera(editor: Editor, cx: number, cy: number, z: number) {
	const vsb = editor.getViewportScreenBounds()
	editor.setCamera({ x: vsb.w / (2 * z) - cx, y: vsb.h / (2 * z) - cy, z }, { immediate: true })
}

/** B4: select a ticket and bring its card into view. */
export function selectTicket(tid: string) {
	const editor = getEditor()
	if (!editor || !ticketsById.get().has(tid)) return
	ensureVisible(tid)
	const id: TLShapeId = cardShapeId(tid)
	editor.select(id)
	const box = layoutAtom.get()?.cards[tid]
	if (!box) return
	const vp = editor.getViewportPageBounds()
	const inView = box.x >= vp.x && box.y >= vp.y && box.x + box.w <= vp.x + vp.w && box.y + box.h <= vp.y + vp.h
	if (!inView) {
		const vsb = editor.getViewportScreenBounds()
		let z = editor.getZoomLevel()
		const fit = Math.min(vsb.w / (box.w + 80), vsb.h / (box.h + 80))
		z = Math.min(Math.max(z, 0.5), fit)
		centerCamera(editor, box.x + box.w / 2, box.y + box.h / 2, z)
	}
}

/** Margin on each side of the tight axis when the camera fits the board (share of the canvas). */
const FIT_MARGIN = 0.025

/** Fit the bounds of all milestone frames into the canvas, centred. */
export function fitFrames() {
	const editor = getEditor()
	const l = layoutAtom.get()
	if (!editor) return
	const fs = Object.values(l?.frames ?? {})
	if (!fs.length) {
		editor.zoomToFit({ immediate: true })
		return
	}
	const x0 = Math.min(...fs.map((f) => f.x))
	const y0 = Math.min(...fs.map((f) => f.y))
	const x1 = Math.max(...fs.map((f) => f.x + f.w))
	const y1 = Math.max(...fs.map((f) => f.y + f.h))
	const vsb = editor.getViewportScreenBounds()
	const z = Math.min((vsb.w * (1 - 2 * FIT_MARGIN)) / (x1 - x0), (vsb.h * (1 - 2 * FIT_MARGIN)) / (y1 - y0))
	centerCamera(editor, (x0 + x1) / 2, (y0 + y1) / 2, z)
}

export const vibApi = {
	async zoomToFit() {
		fitFrames()
		await settle()
	},
	async zoomToTicket(id: string, zoom: number) {
		const editor = getEditor()
		if (!editor) return
		ensureVisible(id)
		const box = layoutAtom.get()?.cards[id]
		if (box) centerCamera(editor, box.x + box.w / 2, box.y + box.h / 2, zoom)
		await settle()
	},
	async setCollapsed(milestoneId: string, collapsed: boolean) {
		setCollapsed(milestoneId, collapsed)
		await settle()
	},
	collapsed(): string[] {
		return collapsedIds()
	},
	async setZoom(zoom: number) {
		const editor = getEditor()
		if (!editor) return
		const c = editor.getViewportPageBounds().center
		centerCamera(editor, c.x, c.y, zoom)
		await settle()
	},
}
