// Page state: board data, open parents, layout. Reactive atoms from tldraw's signals library.

import { atom, computed, Editor, TLShapeId, createShapeId } from 'tldraw'
import { Board, Status, Ticket } from '../shared/model'
import { layout, LayoutOutput } from '../layout/layout'

export const boardAtom = atom<Board | null>('board', null)
export const openAtom = atom<ReadonlySet<string>>('open', new Set())
/** Collapsed milestones (view state of this page, kept per board in localStorage). */
export const collapsedAtom = atom<ReadonlySet<string>>('collapsed', new Set())
/** Milestone whose chip is under the pointer. */
export const hoveredChipAtom = atom<string | null>('hoveredChip', null)

const collapsedKey = (boardId: string) => `tack:collapsed:${boardId}`
/** Collapsed milestones of a board from localStorage (empty when storage is not there). */
export function loadCollapsed(boardId: string): string[] {
	try {
		const v = JSON.parse(localStorage.getItem(collapsedKey(boardId)) ?? '[]') as unknown
		return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []
	} catch {
		return []
	}
}
export function saveCollapsed(boardId: string, ids: Iterable<string>) {
	try {
		const list = [...ids]
		if (list.length) localStorage.setItem(collapsedKey(boardId), JSON.stringify(list))
		else localStorage.removeItem(collapsedKey(boardId))
	} catch {
		/* the page works without storage */
	}
}
/** Key of a chip in the highlight maps and in the line ends (ticket ids have no colon). */
export const chipKey = (mid: string) => `ms:${mid}`
export const toastAtom = atom<{ text: string; kind: 'error' | 'info'; n: number } | null>('toast', null)
export const contextOpenAtom = atom<string | null>('contextOpen', null)

/** Phone layout: the canvas is read-only (no blocker drag, no line delete) and a tap on a card calls this. */
export const readOnlyAtom = atom('readOnly', false)
let cardTap: ((tid: string) => void) | null = null
export function setCardTap(fn: ((tid: string) => void) | null) {
	cardTap = fn
}
export function getCardTap() {
	return cardTap
}

const editorAtom = atom<Editor | null>('editor', null)
export function setEditor(e: Editor | null) {
	editorAtom.set(e)
}
/** The editor (reactive: a useValue that calls this re-runs when the editor mounts). */
export function getEditor(): Editor | null {
	return editorAtom.get()
}

export const ticketsById = computed('ticketsById', () => {
	const b = boardAtom.get()
	return new Map<string, Ticket>((b?.tickets ?? []).map((t) => [t.id, t]))
})

export const childrenMap = computed('childrenMap', () => {
	const m = new Map<string, string[]>()
	for (const t of boardAtom.get()?.tickets ?? []) {
		if (t.parent) {
			if (!m.has(t.parent)) m.set(t.parent, [])
			m.get(t.parent)!.push(t.id)
		}
	}
	return m
})

export const layoutAtom = computed<LayoutOutput | null>('layout', () => {
	const b = boardAtom.get()
	if (!b) return null
	return layout({
		milestones: b.milestones.map((m) => ({ id: m.id })),
		tickets: b.tickets.map((t) => ({ id: t.id, milestone: t.milestone, parent: t.parent, blockers: t.blockers })),
		open: [...openAtom.get()],
		collapsed: [...collapsedAtom.get()],
	})
})

export const cardShapeId = (tid: string): TLShapeId => createShapeId(`card_${tid}`)
export const milestoneShapeId = (mid: string): TLShapeId => createShapeId(`ms_${mid}`)
export const edgeShapeId = (from: string, to: string): TLShapeId => createShapeId(`edge_${from}__${to}`)

/** Visible card of a ticket: itself, or its parent when the parent is closed. */
export function visibleCard(tid: string, l: LayoutOutput): string | null {
	if (l.cards[tid]) return tid
	const p = ticketsById.get().get(tid)?.parent
	if (p && l.cards[p]) return p
	return null
}

export interface DrawnEdge {
	from: string
	to: string
	a: string // visible blocker card, or chipKey of a collapsed milestone
	b: string // visible blocked card, or chipKey of a collapsed milestone
	points: [number, number][]
}

export const drawnEdges = computed<DrawnEdge[]>('drawnEdges', () => {
	const l = layoutAtom.get()
	if (!l) return []
	return l.edges.map((e) => ({
		...e,
		a: e.via_from ? chipKey(e.via_from) : visibleCard(e.from, l)!,
		b: e.via_to ? chipKey(e.via_to) : visibleCard(e.to, l)!,
	}))
})

/** False when the pointer is outside the canvas (tldraw keeps its last hovered shape then). */
export const pointerInCanvasAtom = atom('pointerInCanvas', false)

/** Hovered ticket id (cards only). */
export function hoveredTicket(editor: Editor): string | null {
	if (!pointerInCanvasAtom.get()) return null
	const id = editor.getHoveredShapeId()
	if (!id) return null
	const s = editor.getShape(id)
	if (!s || s.type !== 'vib-card') return null
	return (s.props as { tid: string }).tid
}

export const highlightOf = (editor: Editor) =>
	computed('highlight', () => {
		const chip = pointerInCanvasAtom.get() ? hoveredChipAtom.get() : null
		const h = hoveredTicket(editor) ?? (chip && layoutAtom.get()?.frames[chip]?.collapsed ? chipKey(chip) : null)
		// keys: ticket ids and chipKey(milestone id)
		const cards = new Map<string, 'source' | 'linked'>()
		const edges = new Set<string>()
		if (h) {
			cards.set(h, 'source')
			for (const e of drawnEdges.get()) {
				if (e.a === h || e.b === h) {
					edges.add(`${e.from}__${e.to}`)
					const other = e.a === h ? e.b : e.a
					if (!cards.has(other)) cards.set(other, 'linked')
				}
			}
		}
		return { hovered: h, cards, edges }
	})

let highlightCache: { editor: Editor; c: ReturnType<typeof highlightOf> } | null = null
export function highlight(editor: Editor) {
	if (!highlightCache || highlightCache.editor !== editor) highlightCache = { editor, c: highlightOf(editor) }
	return highlightCache.c
}

export function showToast(text: string, kind: 'error' | 'info' = 'error') {
	const n = (toastAtom.get()?.n ?? 0) + 1
	toastAtom.set({ text, kind, n })
	setTimeout(() => {
		if (toastAtom.get()?.n === n) toastAtom.set(null)
	}, 4000)
}

// ---------- server calls ----------

export async function postOp(op: { op: string; id: string; status?: Status; blocker?: string }): Promise<boolean> {
	const b = boardAtom.get()
	if (!b) return false
	const res = await fetch(`/api/boards/${b.id}/op`, {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify(op),
	})
	if (!res.ok) {
		const body = (await res.json().catch(() => ({}))) as { error?: string }
		showToast(body.error ?? `Request failed (${res.status})`)
		return false
	}
	return true
}
