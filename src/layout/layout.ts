// Pure layout module (contract section 5). No DOM, no network.
//
// Collapsed milestones (optional input `collapsed`, view state of the page):
// - Absent or empty: the output is exactly the output of the module without this feature.
// - A collapsed milestone shows as one chip. `frames[m]` is the chip rectangle (CARD_W x CHIP_H) with
//   `collapsed: true`. No card of that milestone is in `cards`.
// - The engine sees one pseudo card (CARD_W x CARD_H) in place of all tickets of the milestone, with
//   the blockers of those tickets remapped onto it (lines inside the milestone are dropped). The chip
//   is the middle band of that pseudo card, so the line ends on the pseudo card sides end on the chip.
// - Edges: one edge per drawn line. An edge with a chip end keeps the edge shape: `from` and `to` are
//   the ids of ONE real blocker -> blocked pair that the line stands for (the first in input order),
//   and `via_from` / `via_to` hold the id of the collapsed milestone whose chip is that end. Lines
//   between the same chip and the same visible card (or chip) are merged into one edge.
import { Chan, OC, Pt, RLine, laneMid, linePoints, makeChan, makeGap, makeLine, placeChannel, routeAll, simplify, TRACK } from './route'
// Built to dist-layout/layout.mjs by `npm run build`; the page imports this same source.

export interface LayoutInput {
	milestones: { id: string }[]
	tickets: { id: string; milestone: string; parent: string | null; blockers: string[] }[]
	open: string[]
	/** Ids of collapsed milestones (shown as chips). */
	collapsed?: string[]
}

export interface Box {
	x: number
	y: number
	w: number
	h: number
	/** Frames only: the milestone is collapsed and this box is its chip. */
	collapsed?: true
}

export interface LayoutEdge {
	from: string
	to: string
	points: [number, number][]
	/** The from end is the chip of this collapsed milestone; `from` is a hidden ticket of it. */
	via_from?: string
	/** The to end is the chip of this collapsed milestone; `to` is a hidden ticket of it. */
	via_to?: string
}

export interface LayoutOutput {
	cards: Record<string, Box>
	frames: Record<string, Box>
	edges: LayoutEdge[]
}

// Sizes in page units.
export const CARD_W = 300
export const CARD_H = 112
/** Height of the chip of a collapsed milestone (width CARD_W). */
export const CHIP_H = 72
export const CHILD_W = 264
export const CHILD_H = 100
export const PARENT_PAD = 16
export const CHILD_GAP = 24 // room for three line tracks between the two child columns
export const MIN_COL_GAP = 40 // column gap without lines; it grows with the tracks the lines of the milestone need
export const COL_RESERVE = 1 // spare tracks per column gap for lines from other milestones
const ROW_RESERVE = 3 // spare tracks per row gap for lines from other milestones (frames moved for short lines send more of them through one gap)
const MIN_CARD_GAP = 32 // C11 asks for 24
const PAD_MIN = 16 // a frame pad can give room to the channels down to this width
/** Column gap that the frame packing assumes before the lines size the real gaps. */
export const COL_GAP = 64
export const ROW_GAP = 24 // row gap without lines (C11 asks for 24); it grows with the tracks the lines of the milestone need
/** Row gap that the column assignment assumes (it keeps the card order independent of ROW_GAP). */
const PACK_ROW_GAP = 40
export const FRAME_PAD_X = 24 // no line changes height in a pad: lines cross it level
export const FRAME_PAD_TOP = 72
export const FRAME_PAD_BOTTOM = 64
export const FRAME_MIN_W = CARD_W + 2 * FRAME_PAD_X
export const FRAME_MIN_H = 150
export const EMPTY_FRAME_W = 560
export const FRAME_GAP_X = 40 // C11; a strip between frames grows with the tracks its lines need
export const FRAME_GAP_Y = 160
/** Wanted width / height of a frame when cards without a line inside the frame can fill columns. */
export const FRAME_ASPECT = 1.1
/** The fit canvas that the frame packing aims at (width / height). */
const FIT_W = 1296
const FIT_H = 1080

// Numbers of the ids, filled during one call of layout() and dropped before it returns (no state
// between calls).
let idNums: Map<string, number> | null = null

function idNum(id: string): number {
	const c = idNums?.get(id)
	if (c !== undefined) return c
	const m = /(\d+)$/.exec(id)
	const v = m ? Number(m[1]) : Number.MAX_SAFE_INTEGER
	idNums?.set(id, v)
	return v
}

function cmpId(a: string, b: string): number {
	const d = idNum(a) - idNum(b)
	if (d !== 0) return d
	return a < b ? -1 : a > b ? 1 : 0
}

/**
 * Longest-path ranks of a directed graph. Back edges (found by a DFS in node order) are ignored,
 * so the function also works when the graph has a cycle.
 */
function longestPathRanks(nodes: string[], edges: Map<string, Set<string>>): Map<string, number> {
	const state = new Map<string, number>() // 1 = on stack, 2 = done
	const order: string[] = [] // reverse post-order = topological order of the DAG part
	const kept = new Map<string, string[]>()
	for (const n of nodes) kept.set(n, [])
	const visit = (start: string) => {
		// iterative DFS
		const stack: { n: string; i: number; succ: string[] }[] = []
		const succOf = (n: string) => [...(edges.get(n) ?? [])].sort(cmpId)
		state.set(start, 1)
		stack.push({ n: start, i: 0, succ: succOf(start) })
		while (stack.length) {
			const top = stack[stack.length - 1]
			if (top.i < top.succ.length) {
				const s = top.succ[top.i++]
				const st = state.get(s)
				if (st === 1) continue // back edge: ignore
				kept.get(top.n)!.push(s)
				if (st === undefined) {
					state.set(s, 1)
					stack.push({ n: s, i: 0, succ: succOf(s) })
				}
			} else {
				state.set(top.n, 2)
				order.push(top.n)
				stack.pop()
			}
		}
	}
	for (const n of nodes) if (!state.has(n)) visit(n)
	order.reverse()
	const rank = new Map<string, number>()
	for (const n of nodes) rank.set(n, 0)
	for (const n of order) {
		const r = rank.get(n)!
		for (const s of kept.get(n)!) if (rank.get(s)! < r + 1) rank.set(s, r + 1)
	}
	return rank
}

/**
 * Columns of one frame. A card with lines inside the frame goes to a column in the range that L2
 * allows (after all its blockers, before the latest column its blocked cards allow); a card with no
 * line inside the frame can go to any column. Each card takes the lowest column in its range, so
 * the column heights stay balanced and the frame wastes little area.
 */
function arrangeFrame(nodes: string[], succAll: Map<string, Set<string>>, sizeOf: (id: string) => { w: number; h: number }): string[][] {
	if (!nodes.length) return []
	const inFrame = new Set(nodes)
	const rank = longestPathRanks(nodes, succAll)
	// Forward lines only (a back line of a cycle has no left-to-right order to keep).
	const fsucc = new Map<string, string[]>()
	const fpred = new Map<string, string[]>()
	for (const n of nodes) {
		fsucc.set(n, [])
		fpred.set(n, [])
	}
	for (const n of nodes) {
		for (const s of [...(succAll.get(n) ?? [])].sort(cmpId)) {
			if (!inFrame.has(s) || rank.get(s)! <= rank.get(n)!) continue
			fsucc.get(n)!.push(s)
			fpred.get(s)!.push(n)
		}
	}
	const linked = nodes.filter((n) => fsucc.get(n)!.length || fpred.get(n)!.length)
	const loose = nodes.filter((n) => !fsucc.get(n)!.length && !fpred.get(n)!.length)
	linked.sort((a, b) => rank.get(a)! - rank.get(b)! || cmpId(a, b))
	// Longest forward path from each card to a sink.
	const tail = new Map<string, number>()
	for (let i = linked.length - 1; i >= 0; i--) {
		const n = linked[i]
		let t = 0
		for (const s of fsucc.get(n)!) t = Math.max(t, tail.get(s)! + 1)
		tail.set(n, t)
	}
	const minCols = linked.length ? Math.max(...linked.map((n) => rank.get(n)!)) + 1 : 0
	let area = 0
	for (const n of nodes) {
		const s = sizeOf(n)
		area += (s.w + COL_GAP) * (s.h + PACK_ROW_GAP)
	}
	const want = Math.round(Math.sqrt(area * FRAME_ASPECT) / (CARD_W + COL_GAP))
	const nc = Math.max(minCols, Math.min(nodes.length, Math.max(1, want)))
	const heights = new Array<number>(nc).fill(0)
	const colOf = new Map<string, number>()
	const put = (n: string, lo: number, hi: number) => {
		let best = lo
		for (let j = lo + 1; j <= hi; j++) if (heights[j] < heights[best]) best = j
		colOf.set(n, best)
		heights[best] += sizeOf(n).h + PACK_ROW_GAP
	}
	for (const n of linked) {
		let lo = 0
		for (const p of fpred.get(n)!) lo = Math.max(lo, colOf.get(p)! + 1)
		put(n, lo, Math.max(lo, nc - 1 - tail.get(n)!))
	}
	// Shorter lines: move each card toward the side with more of its lines (the span sum is linear in
	// its column), inside the columns its blockers and blocked cards allow, while the target column
	// stays under the height cap. A few sweeps of this coordinate descent (network-simplex-like).
	if (linked.length) {
		let cap = 0
		for (const h of heights) if (h > cap) cap = h
		let total = 0
		for (const n of nodes) total += sizeOf(n).h + PACK_ROW_GAP
		cap = Math.max(cap, Math.ceil(total / nc))
		for (let it = 0; it < SPAN_SWEEPS; it++) {
			let moved = 0
			const order = it % 2 ? [...linked].reverse() : linked
			for (const n of order) {
				const c = colOf.get(n)!
				let lo = 0
				let hi = nc - 1
				for (const p of fpred.get(n)!) lo = Math.max(lo, colOf.get(p)! + 1)
				for (const q of fsucc.get(n)!) hi = Math.min(hi, colOf.get(q)! - 1)
				const d = fpred.get(n)!.length - fsucc.get(n)!.length
				if (d === 0) continue
				const h = sizeOf(n).h + PACK_ROW_GAP
				// walk from c toward the better end while the columns have room
				const step = d > 0 ? -1 : 1
				const end = d > 0 ? lo : hi
				let best = c
				for (let j = c + step; step < 0 ? j >= end : j <= end; j += step) if (heights[j] + h <= cap) best = j
				if (best !== c) {
					heights[c] -= h
					heights[best] += h
					colOf.set(n, best)
					moved++
				}
			}
			if (!moved) break
		}
	}
	for (const n of loose) put(n, 0, nc - 1)
	// Columns, without empty ones.
	const cols: string[][] = Array.from({ length: nc }, () => [])
	for (const n of [...linked, ...loose]) cols[colOf.get(n)!].push(n)
	const used = cols.filter((c) => c.length)
	// Order inside a column: lines first, by the mean row of the blockers (barycenter), then id.
	const rowOf = new Map<string, number>()
	for (const col of used) {
		const key = (n: string) => {
			const ps = fpred.get(n)!.filter((p) => rowOf.has(p))
			if (ps.length) return ps.reduce((s, p) => s + rowOf.get(p)!, 0) / ps.length
			return fsucc.get(n)!.length ? -1 : 1e9
		}
		col.sort((a, b) => key(a) - key(b) || cmpId(a, b))
		col.forEach((n, i) => rowOf.set(n, i))
	}
	return used
}

const PASS1_ROUNDS = 4 // rounds that size the row gaps of a frame for the tracks of its own lines
const SPAN_SWEEPS = 8 // coordinate descent sweeps of the column assignment
const ORDER_SWEEPS = 6 // down and up barycenter sweeps of the layered order

/** Where a long line passes one card column: the gap (number of cards above it) and its rank in the column. */
interface Pass {
	slot: number
	rank: number
}

/**
 * Layered crossing reduction inside one frame (Sugiyama). Layers are the card columns. A line that
 * spans more than one column gets a dummy node in each column it passes, so it takes a lane between
 * two cards there. Barycenter sweeps down and up order cards and dummies together; the order with the
 * fewest crossings between neighbour columns wins. Cards without a line in the frame stay at the
 * bottom of their column. Returns the new card order and, per line, its lane in each column it passes.
 */
function orderFrame(cols: string[][], links: [string, string][], colOf: Map<string, number>): { cols: string[][]; passes: Map<string, Pass[]> } {
	const n = cols.length
	const passes = new Map<string, Pass[]>()
	if (n < 2 || !links.length) return { cols, passes }
	const layers: number[][] = cols.map(() => [])
	const name: string[] = []
	const up: number[][] = []
	const down: number[][] = []
	const nodeOf = new Map<string, number>()
	const mk = (k: number, id: string) => {
		const i = name.length
		name.push(id)
		up.push([])
		down.push([])
		layers[k].push(i)
		return i
	}
	for (let k = 0; k < n; k++) for (const id of cols[k]) nodeOf.set(id, mk(k, id))
	const chains: { key: string; ka: number; ds: number[] }[] = []
	for (const [a, b] of links) {
		const ka = colOf.get(a)!
		const kb = colOf.get(b)!
		let prev = nodeOf.get(a)!
		const ds: number[] = []
		for (let j = ka + 1; j < kb; j++) {
			const d = mk(j, '')
			ds.push(d)
			down[prev].push(d)
			up[d].push(prev)
			prev = d
		}
		const t = nodeOf.get(b)!
		down[prev].push(t)
		up[t].push(prev)
		if (ds.length) chains.push({ key: `${a}>${b}`, ka, ds })
	}
	const N = name.length
	const loose: string[][] = cols.map(() => [])
	for (let k = 0; k < n; k++) {
		const keep: number[] = []
		for (const i of layers[k]) {
			if (name[i] !== '' && !up[i].length && !down[i].length) loose[k].push(name[i])
			else keep.push(i)
		}
		layers[k] = keep
	}
	const pos = new Float64Array(N)
	const key = new Float64Array(N)
	for (const L of layers) L.forEach((i, p) => (pos[i] = p))
	// initial order: dummies follow their line from the left
	for (let k = 1; k < n; k++) {
		const L = layers[k]
		for (const i of L) key[i] = name[i] === '' ? pos[up[i][0]] - 0.5 : pos[i]
		L.sort((a, b) => key[a] - key[b] || a - b)
		L.forEach((i, p) => (pos[i] = p))
	}
	// crossings between neighbour layers: inversions of the right ends, edges sorted by the left end
	let nE = 0
	for (let i = 0; i < down.length; i++) nE += down[i].length
	const buf = new Float64Array(nE)
	let bit = new Int32Array(64)
	const cross = (): number => {
		let c = 0
		for (let k = 0; k + 1 < n; k++) {
			let cnt = 0
			for (const i of layers[k]) for (const j of down[i]) buf[cnt++] = pos[i] * 65536 + pos[j]
			const es = buf.subarray(0, cnt).sort()
			const m = layers[k + 1].length + 2
			if (bit.length < m) bit = new Int32Array(m * 2)
			bit.fill(0, 0, m)
			let seen = 0
			let start = 0
			for (let e = 0; e < es.length; e++) {
				if (e > start && Math.floor(es[e] / 65536) !== Math.floor(es[start] / 65536)) {
					for (let f = start; f < e; f++) for (let x = (es[f] % 65536) + 1; x < m; x += x & -x) bit[x]++
					seen += e - start
					start = e
				}
				let le = 0
				for (let x = (es[e] % 65536) + 1; x > 0; x -= x & -x) le += bit[x]
				c += seen - le
			}
		}
		return c
	}
	const snapshot = () => layers.map((L) => L.slice())
	let best = snapshot()
	let bestC = cross()
	const sortLayer = (k: number, nb: number[][]) => {
		const L = layers[k]
		for (const i of L) {
			const ns = nb[i]
			if (!ns.length) {
				key[i] = pos[i]
				continue
			}
			let s = 0
			for (const j of ns) s += pos[j]
			key[i] = s / ns.length
		}
		L.sort((a, b) => key[a] - key[b] || pos[a] - pos[b])
		L.forEach((i, p) => (pos[i] = p))
	}
	for (let it = 0; it < ORDER_SWEEPS && bestC > 0; it++) {
		const before = bestC
		for (let k = 1; k < n; k++) sortLayer(k, up)
		let c = cross()
		if (c < bestC) {
			bestC = c
			best = snapshot()
		}
		for (let k = n - 2; k >= 0; k--) sortLayer(k, down)
		c = cross()
		if (c < bestC) {
			bestC = c
			best = snapshot()
		}
		if (bestC >= before && it >= 1) break
	}
	// result: per column the cards with a line and the lanes in the chosen order, then the cards
	// without a line; a lane below the last card with a line goes below every card
	const slot = new Int32Array(N)
	const rank = new Int32Array(N)
	const out: string[][] = []
	for (let k = 0; k < n; k++) {
		const L = best[k]
		let lastReal = -1
		for (let p = 0; p < L.length; p++) if (name[L[p]] !== '') lastReal = p
		const real: string[] = []
		for (let p = 0; p < L.length; p++) {
			const i = L[p]
			rank[i] = p
			if (name[i] !== '') real.push(name[i])
			else slot[i] = p > lastReal ? -1 : real.length
		}
		for (const id of loose[k]) real.push(id)
		out.push(real)
	}
	for (const { key: kk, ka, ds } of chains) passes.set(kk, ds.map((d, j) => ({ slot: slot[d] < 0 ? out[ka + 1 + j].length : slot[d], rank: rank[d] })))
	return { cols: out, passes }
}

/**
 * Pack the frames. A frame lies fully to the right of each frame it depends on (C13); other frames
 * can share an x band, one above the other. Each frame takes the place that keeps the predicted
 * board box (with the chain of frames that must follow it) smallest for the fit canvas.
 */
function placeFrames(ids: string[], msEdges: Map<string, Set<string>>, size: Map<string, { w: number; h: number }>, links: MsLink[], out: Record<string, Box>) {
	const rank = longestPathRanks(ids, msEdges)
	const idx = new Map(ids.map((m, i) => [m, i]))
	const fsucc = new Map<string, string[]>(ids.map((m) => [m, []]))
	const fpred = new Map<string, string[]>(ids.map((m) => [m, []]))
	for (const m of ids) {
		for (const s of msEdges.get(m) ?? []) {
			if (!fsucc.has(s) || rank.get(s)! <= rank.get(m)!) continue
			fsucc.get(m)!.push(s)
			fpred.get(s)!.push(m)
		}
	}
	// Width of the longest chain that starts at each frame.
	const tail = new Map<string, number>()
	const byRankDesc = [...ids].sort((a, b) => rank.get(b)! - rank.get(a)! || idx.get(a)! - idx.get(b)!)
	for (const m of byRankDesc) {
		let t = 0
		for (const s of fsucc.get(m)!) t = Math.max(t, FRAME_GAP_X + tail.get(s)!)
		tail.set(m, size.get(m)!.w + t)
	}
	const placed: Box[] = []
	const free = (x: number, y: number, w: number, h: number) =>
		placed.every((r) => x >= r.x + r.w + FRAME_GAP_X || x + w + FRAME_GAP_X <= r.x || y >= r.y + r.h + FRAME_GAP_Y || y + h + FRAME_GAP_Y <= r.y)
	let x1 = 0
	let y1 = 0
	const done = new Set<string>()
	while (done.size < ids.length) {
		// Next frame: all its blockers placed; the longest chain first, then stage order.
		let m = ''
		for (const c of ids) {
			if (done.has(c) || !fpred.get(c)!.every((p) => done.has(p))) continue
			if (!m || tail.get(c)! > tail.get(m)!) m = c
		}
		const { w, h } = size.get(m)!
		let xmin = 0
		for (const p of fpred.get(m)!) xmin = Math.max(xmin, out[p].x + out[p].w + FRAME_GAP_X)
		const xs = new Set<number>([xmin])
		for (const r of placed) {
			if (r.x >= xmin) xs.add(r.x)
			if (r.x + r.w + FRAME_GAP_X >= xmin) xs.add(r.x + r.w + FRAME_GAP_X)
			if (r.x + r.w - w >= xmin) xs.add(r.x + r.w - w)
		}
		const ys = [0, ...placed.map((r) => r.y + r.h + FRAME_GAP_Y)].sort((a, b) => a - b)
		let best: { x: number; y: number; cost: number } | null = null
		for (const x of [...xs].sort((a, b) => a - b)) {
			const y = ys.find((yy) => free(x, yy, w, h))!
			const W = Math.max(x1, x + tail.get(m)!)
			const H = Math.max(y1, y + h)
			const cost = Math.max(W / FIT_W, H / FIT_H)
			if (!best || cost < best.cost - 1e-9 || (cost < best.cost + 1e-9 && y + x < best.y + best.x)) best = { x, y, cost }
		}
		out[m] = { x: best!.x, y: best!.y, w, h }
		placed.push(out[m])
		x1 = Math.max(x1, best!.x + w)
		y1 = Math.max(y1, best!.y + h)
		done.add(m)
	}
	arrangeFrames(ids, fsucc, fpred, links, out)
}

/** Lines between two milestones: frame-local heights of the out and in ports, and the number of lines. */
interface MsLink {
	a: string
	b: string
	ya: number
	yb: number
	w: number
}

const FRAME_CROSS = 1000 // cost of a predicted crossing of two lines between frames
const FRAME_HIT = 3000 // cost of a predicted line through a foreign frame (or of a too narrow strip)
const ARRANGE_SWEEPS = 1
const DY_WEIGHT = 2 // a change of height of a line between frames counts double (it sends lines through the top and bottom gaps)
const NARROW_STRIP = FRAME_GAP_X // frame edges closer than this (and not level) leave a strip with too few tracks

/**
 * The milestone level as its own layered graph: after the packing fixed the board box, move frames
 * (and swap frames stacked in one x band) where the lines between frames get fewer crossings and
 * shorter, without a larger board box and with the strict milestone order (C13). Each line is
 * predicted as: out of its frame on the right at its port height, a jog in the gap in front of the
 * target frame, in on the left at its port height.
 */
function arrangeFrames(ids: string[], fsucc: Map<string, string[]>, fpred: Map<string, string[]>, links: MsLink[], out: Record<string, Box>) {
	if (!links.length || ids.length < 3) return
	let W0 = 1
	let H0 = 1
	const boxCost = () => {
		let x0 = Infinity
		let y0 = Infinity
		let x1 = -Infinity
		let y1 = -Infinity
		for (const m of ids) {
			const f = out[m]
			if (f.x < x0) x0 = f.x
			if (f.y < y0) y0 = f.y
			if (f.x + f.w > x1) x1 = f.x + f.w
			if (f.y + f.h > y1) y1 = f.y + f.h
		}
		// the board box may not grow on either axis
		return Math.max((x1 - x0) / W0, (y1 - y0) / H0)
	}
	const byMs = new Map<string, number[]>(ids.map((m) => [m, []]))
	links.forEach((l, i) => {
		byMs.get(l.a)!.push(i)
		byMs.get(l.b)!.push(i)
	})
	// predicted path of a link: y out, x of the jog, y in, x of the start and of the end
	const P = new Float64Array(links.length * 5)
	const setPath = (i: number) => {
		const l = links[i]
		const A = out[l.a]
		const B = out[l.b]
		P[i * 5] = A.y + l.ya
		P[i * 5 + 1] = B.x - FRAME_GAP_X / 2
		P[i * 5 + 2] = B.y + l.yb
		P[i * 5 + 3] = A.x + A.w
		P[i * 5 + 4] = B.x
	}
	for (let i = 0; i < links.length; i++) setPath(i)
	// crossings of two predicted paths (horizontal h1, vertical v, horizontal h2 each)
	const hv = (hy: number, hx0: number, hx1: number, vx: number, vy0: number, vy1: number) => {
		const lo = vy0 < vy1 ? vy0 : vy1
		const hi = vy0 < vy1 ? vy1 : vy0
		return hy > lo && hy < hi && vx > Math.min(hx0, hx1) && vx < Math.max(hx0, hx1) ? 1 : 0
	}
	const cross = (i: number, j: number) => {
		const ya = P[i * 5]
		const xm = P[i * 5 + 1]
		const yb = P[i * 5 + 2]
		const xs = P[i * 5 + 3]
		const xe = P[i * 5 + 4]
		const ya2 = P[j * 5]
		const xm2 = P[j * 5 + 1]
		const yb2 = P[j * 5 + 2]
		const xs2 = P[j * 5 + 3]
		const xe2 = P[j * 5 + 4]
		if (xe <= xs2 || xe2 <= xs) return 0
		let c = 0
		c += hv(ya, xs, xm, xm2, ya2, yb2) + hv(yb, xm, xe, xm2, ya2, yb2)
		c += hv(ya2, xs2, xm2, xm, ya, yb) + hv(yb2, xm2, xe2, xm, ya, yb)
		return c
	}
	/** Does the predicted path of link i run through frame f? */
	const through = (i: number, f: Box) => {
		const ya = P[i * 5]
		const xm = P[i * 5 + 1]
		const yb = P[i * 5 + 2]
		const xs = P[i * 5 + 3]
		const xe = P[i * 5 + 4]
		const fy1 = f.y + f.h
		const fx1 = f.x + f.w
		if (ya > f.y && ya < fy1 && xs < fx1 && xm > f.x) return true
		if (yb > f.y && yb < fy1 && xm < fx1 && xe > f.x) return true
		return xm > f.x && xm < fx1 && (ya > yb ? ya : yb) > f.y && (ya < yb ? ya : yb) < fy1
	}
	const hits = (i: number) => {
		const l = links[i]
		let n = 0
		for (const m of ids) if (m !== l.a && m !== l.b && through(i, out[m])) n++
		return n
	}
	/** Cost of the lines of frame m (and their crossings with all other lines). */
	const costOf = (m: string) => {
		let c = 0
		const mine = byMs.get(m)!
		for (const i of mine) {
			const w = links[i].w
			c += w * (DY_WEIGHT * Math.abs(P[i * 5] - P[i * 5 + 2]) + P[i * 5 + 4] - P[i * 5 + 3]) + w * FRAME_HIT * hits(i)
			for (let j = 0; j < links.length; j++) {
				if (j === i) continue
				const lj = links[j]
				if (lj.a === links[i].a && lj.b === links[i].b) continue
				// a pair of own lines is seen twice
				const k = cross(i, j)
				if (k) c += (lj.a === m || lj.b === m ? 0.5 : 1) * k * w * lj.w * FRAME_CROSS
			}
		}
		// other lines that a frame at this place blocks
		const f = out[m]
		// a frame edge close to the edge of another frame makes a strip too narrow for tracks
		for (const o of ids) {
			if (o === m) continue
			const r = out[o]
			const d1 = Math.abs(f.x - r.x)
			const d2 = Math.abs(f.x - r.x - r.w)
			const d3 = Math.abs(f.x + f.w - r.x)
			const d4 = Math.abs(f.x + f.w - r.x - r.w)
			if (d1 > 0.5 && d1 < NARROW_STRIP) c += FRAME_HIT
			if (d2 > 0.5 && d2 < NARROW_STRIP) c += FRAME_HIT
			if (d3 > 0.5 && d3 < NARROW_STRIP) c += FRAME_HIT
			if (d4 > 0.5 && d4 < NARROW_STRIP) c += FRAME_HIT
		}
		for (let j = 0; j < links.length; j++) {
			const l = links[j]
			if (l.a === m || l.b === m) continue
			if (through(j, f)) c += l.w * FRAME_HIT
		}
		return c
	}
	const free = (m: string, x: number, y: number, w: number, h: number) => {
		for (const o of ids) {
			if (o === m) continue
			const r = out[o]
			if (!(x >= r.x + r.w + FRAME_GAP_X || x + w + FRAME_GAP_X <= r.x || y >= r.y + r.h + FRAME_GAP_Y || y + h + FRAME_GAP_Y <= r.y)) return false
		}
		return true
	}
	const move = (m: string, x: number, y: number) => {
		out[m].x = x
		out[m].y = y
		for (const i of byMs.get(m)!) setPath(i)
	}
	{
		let x0 = Infinity
		let y0 = Infinity
		let x1 = -Infinity
		let y1 = -Infinity
		for (const m of ids) {
			const f = out[m]
			x0 = Math.min(x0, f.x)
			y0 = Math.min(y0, f.y)
			x1 = Math.max(x1, f.x + f.w)
			y1 = Math.max(y1, f.y + f.h)
		}
		W0 = x1 - x0
		H0 = y1 - y0
	}
	let box = boxCost()
	for (let it = 0; it < ARRANGE_SWEEPS; it++) {
		let moved = 0
		for (const m of ids) {
			// a frame without lines to other frames moves only off a too narrow strip
			if (!byMs.get(m)!.length && !costOf(m)) continue
			const f = out[m]
			const { w, h } = f
			let xmin = -Infinity
			let xmax = Infinity
			for (const p of fpred.get(m)!) xmin = Math.max(xmin, out[p].x + out[p].w + FRAME_GAP_X)
			for (const q of fsucc.get(m)!) xmax = Math.min(xmax, out[q].x - FRAME_GAP_X - w)
			const xs = new Set<number>([f.x])
			if (Number.isFinite(xmin)) xs.add(xmin)
			const ys = new Set<number>([f.y])
			// only frames that can share an x band with this one give places
			const bx0 = (Number.isFinite(xmin) ? Math.min(xmin, f.x) : -Infinity) - FRAME_GAP_X
			const bx1 = (Number.isFinite(xmax) ? Math.max(xmax, f.x) : Infinity) + w + FRAME_GAP_X
			for (const o of ids) {
				if (o === m) continue
				const r = out[o]
				if (r.x + r.w < bx0 || r.x > bx1) continue
				xs.add(r.x)
				xs.add(r.x + r.w + FRAME_GAP_X)
				xs.add(r.x + r.w - w)
				xs.add(r.x - FRAME_GAP_X - w)
				ys.add(r.y)
				ys.add(r.y + r.h + FRAME_GAP_Y)
				ys.add(r.y - FRAME_GAP_Y - h)
				ys.add(r.y + r.h - h)
			}
			// heights that make a line between frames straight
			for (const i of byMs.get(m)!) {
				const l = links[i]
				ys.add(l.a === m ? out[l.b].y + l.yb - l.ya : out[l.a].y + l.ya - l.yb)
			}
			const x0 = f.x
			const y0 = f.y
			// box of the other frames
			let ox0 = Infinity
			let oy0 = Infinity
			let ox1 = -Infinity
			let oy1 = -Infinity
			for (const o of ids) {
				if (o === m) continue
				const r = out[o]
				if (r.x < ox0) ox0 = r.x
				if (r.y < oy0) oy0 = r.y
				if (r.x + r.w > ox1) ox1 = r.x + r.w
				if (r.y + r.h > oy1) oy1 = r.y + r.h
			}
			let bestC = costOf(m)
			let bx = x0
			let by = y0
			// the top and the bottom of the board
			ys.add(oy0)
			ys.add(oy1 - h)
			ys.add(Math.min(oy0, y0))
			ys.add(Math.max(oy1, y0 + h) - h)
			const yok: number[] = []
			for (const y of ys) if (Math.max(oy1, y + h) - Math.min(oy0, y) <= H0 * box + 1e-6) yok.push(y)
			const near: Box[] = []
			for (const x of xs) {
				if (x < xmin || x > xmax) continue
				if (Math.max(ox1, x + w) - Math.min(ox0, x) > W0 * box + 1e-6) continue
				// frames that share the x band need a vertical gap
				near.length = 0
				for (const o of ids) {
					if (o === m) continue
					const r = out[o]
					if (x < r.x + r.w + FRAME_GAP_X && x + w + FRAME_GAP_X > r.x) near.push(r)
				}
				for (const y of yok) {
					if (x === x0 && y === y0) continue
					let ok = true
					for (const r of near) {
						if (!(y >= r.y + r.h + FRAME_GAP_Y || y + h + FRAME_GAP_Y <= r.y)) {
							ok = false
							break
						}
					}
					if (!ok) continue
					move(m, x, y)
					const c = costOf(m)
					if (c < bestC - 1e-6) {
						bestC = c
						bx = x
						by = y
					}
				}
			}
			move(m, bx, by)
			if (bx !== x0 || by !== y0) moved++
		}
		// swap two frames stacked in one x band
		for (let i = 0; i < ids.length; i++) {
			for (let j = 0; j < ids.length; j++) {
				const a = ids[i]
				const b = ids[j]
				const A = out[a]
				const B = out[b]
				if (a === b || A.y >= B.y || A.x + A.w <= B.x || B.x + B.w <= A.x) continue
				const ax = A.x
				const ay = A.y
				const bx = B.x
				const by = B.y
				move(b, bx, ay)
				move(a, ax, ay + B.h + FRAME_GAP_Y)
				if (free(a, A.x, A.y, A.w, A.h) && free(b, B.x, B.y, B.w, B.h) && boxCost() <= box + 1e-9) {
					const after = costOf(a) + costOf(b)
					move(a, ax, ay)
					move(b, bx, by)
					if (after < costOf(a) + costOf(b) - 1e-6) {
						move(b, bx, ay)
						move(a, ax, ay + B.h + FRAME_GAP_Y)
						moved++
						continue
					}
				}
				move(a, ax, ay)
				move(b, bx, by)
			}
		}
		box = Math.min(box, boxCost())
		if (!moved) break
	}
	// the board starts at 0, 0
	let mx = Infinity
	let my = Infinity
	for (const m of ids) {
		mx = Math.min(mx, out[m].x)
		my = Math.min(my, out[m].y)
	}
	for (const m of ids) {
		out[m].x -= mx
		out[m].y -= my
	}
}

/**
 * A line from frame A to frame B changes height between A and B. When frames between them in height
 * cover the whole x range from A to B, no line can pass: move B, and every frame that starts at or
 * right of B, to the right of those frames. The shift keeps the order and the gaps of the frames.
 */
function unblockFrames(ids: string[], msEdges: Map<string, Set<string>>, out: Record<string, Box>) {
	const pairs: [string, string][] = []
	for (const a of ids) for (const b of msEdges.get(a) ?? []) if (out[b] && out[a].x + out[a].w <= out[b].x) pairs.push([a, b])
	if (!pairs.length) return
	pairs.sort((p, q) => out[p[1]].x - out[q[1]].x)
	for (const [a, b] of pairs) {
		const A = out[a]
		const B = out[b]
		const x0 = A.x + A.w
		const x1 = B.x
		// frames that lie between the bodies of A and B in height and overlap the x range [x0, x1]
		const lo = Math.min(A.y + A.h - FOOT_BAND, B.y + B.h - FOOT_BAND)
		const hi = Math.max(A.y + HEAD_BAND, B.y + HEAD_BAND)
		const sep: Box[] = []
		for (const m of ids) {
			const C = out[m]
			if (m === a || m === b || C.x >= x1 || C.x + C.w <= x0) continue
			if (C.y >= lo && C.y + C.h <= hi) sep.push(C)
		}
		if (!sep.length) continue
		// a free x between them (with room for a track) is enough
		sep.sort((p, q) => p.x - q.x)
		let reach = x0
		for (const C of sep) {
			if (C.x - reach >= 4 * CLEAR) break
			reach = Math.max(reach, C.x + C.w)
		}
		if (reach + 4 * CLEAR <= x1) continue
		const dx = reach + FRAME_GAP_X - x1
		for (const m of ids) if (out[m].x >= x1) out[m].x += dx
	}
}

/** Weighted median of values (lower median). */
function wmedian(vs: number[], ws: number[]): number {
	const idx = vs.map((_, i) => i).sort((a, b) => vs[a] - vs[b])
	let tot = 0
	for (const w of ws) tot += w
	let acc = 0
	for (const i of idx) {
		acc += ws[i]
		if (acc >= tot / 2 - 1e-9) return vs[i]
	}
	return vs[idx[idx.length - 1]]
}

/**
 * Tops of the cards of one column, in the given order, with gaps of `gap` or more, inside
 * [lo, lo + span]. Each card comes as near its target as the order allows (weighted L1, pool
 * adjacent violators on the shifted targets).
 */
function fitColumn(hs: number[], ts: number[], ws: number[], gap: number, lo: number, span: number): number[] {
	const n = hs.length
	const off: number[] = []
	let o = 0
	for (let i = 0; i < n; i++) {
		off.push(o)
		o += hs[i] + gap
	}
	const colH = o - gap
	const zmax = lo + Math.max(0, span - colH)
	const blocks: { vs: number[]; ws: number[]; v: number; n: number }[] = []
	for (let i = 0; i < n; i++) {
		const b = { vs: [ts[i] - off[i]], ws: [ws[i]], v: ts[i] - off[i], n: 1 }
		blocks.push(b)
		while (blocks.length > 1 && blocks[blocks.length - 2].v > blocks[blocks.length - 1].v) {
			const c = blocks.pop()!
			const a = blocks[blocks.length - 1]
			a.vs.push(...c.vs)
			a.ws.push(...c.ws)
			a.n += c.n
			a.v = wmedian(a.vs, a.ws)
		}
	}
	const out: number[] = []
	for (const b of blocks) {
		const z = Math.round(Math.min(zmax, Math.max(lo, b.v)))
		for (let j = 0; j < b.n; j++) out.push(z + off[out.length])
	}
	return out
}

export const HEAD_BAND = 44 // lines keep out of the frame heading (the heading text ends 2 units below)
const FOOT_BAND = 40 // and out of the frame footer
const CLEAR = 4 // line to card distance (a line on a card border counts as through it)
const PAD_JOG = 60 // extra cost of a jog in the narrow frame pads
const MERGE_CUT = 3 * TRACK // frame edges closer than this make one cut
const COVERED_JOG = 400 // extra cost of a jog in a strip between frames that a frame covers
const INNER_JOG = 4 // extra cost of a jog between two card columns
// Out ports sit a little below the card middle and in ports a little above it, so the out port of one
// column and the in port of the next column are never level (C15).
const PORT_SHIFT = TRACK / 2

/** True when two polylines have parallel pieces closer than TRACK that overlap (C15). */
function tooClose(a: Pt[], b: Pt[]): boolean {
	for (let i = 1; i < a.length; i++) {
		const [p, q] = [a[i - 1], a[i]]
		const hA = Math.abs(p[1] - q[1]) < 0.01
		for (let j = 1; j < b.length; j++) {
			const [r, t] = [b[j - 1], b[j]]
			const hB = Math.abs(r[1] - t[1]) < 0.01
			if (hA !== hB) continue
			const c = hA ? 1 : 0
			const o = 1 - c
			if (Math.abs(p[c] - r[c]) >= TRACK) continue
			const ov = Math.min(Math.max(p[o], q[o]), Math.max(r[o], t[o])) - Math.max(Math.min(p[o], q[o]), Math.min(r[o], t[o]))
			if (ov > 0.5) return true
		}
	}
	return false
}

interface MsLocal {
	cols: string[][]
	colW: number[]
	colX: number[]
	y: Map<string, number> // top-level card y, frame-local
	row: number // extra height of every row gap (room for the lanes)
	w: number
	h: number
}

interface Pair {
	a: string // visible from card
	b: string // visible to card
}

export function layout(input: LayoutInput): LayoutOutput {
	idNums = new Map()
	try {
		const collapsed = input.collapsed
		if (collapsed && collapsed.length > 0) return layoutCollapsed(input, collapsed)
		return layoutInner(input, NO_CHIPS)
	} finally {
		idNums = null
	}
}

const NO_CHIPS: ReadonlyMap<string, ChipRoom> = new Map()

/** Layout with collapsed milestones: rewrite the input, run the engine, turn the pseudo cards into chips. */
function layoutCollapsed(input: LayoutInput, collapsedIds: string[]): LayoutOutput {
	const msIds = new Set(input.milestones.map((m) => m.id))
	const coll = new Set(collapsedIds.filter((m) => msIds.has(m)))
	if (!coll.size) return layoutInner(input, NO_CHIPS)
	const ticketIds = new Set(input.tickets.map((t) => t.id))
	// One pseudo card per collapsed milestone; its id is not a ticket id.
	const pseudoOf = new Map<string, string>()
	const msOfPseudo = new Map<string, string>()
	for (const m of input.milestones) {
		if (!coll.has(m.id) || pseudoOf.has(m.id)) continue
		let id = `\u0001chip:${m.id}`
		while (ticketIds.has(id)) id += '_'
		pseudoOf.set(m.id, id)
		msOfPseudo.set(id, m.id)
	}
	const hiddenMs = new Map<string, string>()
	for (const t of input.tickets) if (coll.has(t.milestone)) hiddenMs.set(t.id, t.milestone)
	const map = (id: string) => {
		const m = hiddenMs.get(id)
		return m === undefined ? id : pseudoOf.get(m)!
	}
	// The first real pair (input order) of each remapped line.
	const rep = new Map<string, { from: string; to: string }>()
	const pseudoBlockers = new Map<string, string[]>([...msOfPseudo.keys()].map((p) => [p, []]))
	const tickets: LayoutInput['tickets'] = []
	for (const t of input.tickets) {
		const mt = map(t.id)
		const bs: string[] = []
		for (const b of t.blockers) {
			if (!ticketIds.has(b) || b === t.id) continue
			const mb = map(b)
			if (mb === mt) continue
			const k = mb + '\n' + mt
			if (!rep.has(k)) rep.set(k, { from: b, to: t.id })
			if (!bs.includes(mb)) bs.push(mb)
		}
		if (mt === t.id) tickets.push({ id: t.id, milestone: t.milestone, parent: t.parent, blockers: bs })
		else {
			const acc = pseudoBlockers.get(mt)!
			for (const b of bs) if (!acc.includes(b)) acc.push(b)
		}
	}
	for (const [p, m] of msOfPseudo) tickets.push({ id: p, milestone: m, parent: null, blockers: pseudoBlockers.get(p)! })
	const open = input.open.filter((id) => !hiddenMs.has(id))
	const mapped: LayoutInput = { milestones: input.milestones, tickets, open }

	// Visible end of a line end: the pseudo card, the closed parent of a child, or the card itself.
	const openSet = new Set(open)
	const parentOf = new Map<string, string>()
	for (const t of tickets) if (t.parent && ticketIds.has(t.parent) && !hiddenMs.has(t.parent)) parentOf.set(t.id, t.parent)
	const vis = (id: string) => {
		const p = parentOf.get(id)
		return p !== undefined && !openSet.has(p) ? p : id
	}
	const finish = (raw: LayoutOutput): LayoutOutput => {
		const cards: Record<string, Box> = {}
		for (const id in raw.cards) if (!msOfPseudo.has(id)) cards[id] = raw.cards[id]
		const frames: Record<string, Box> = {}
		for (const m in raw.frames) {
			const p = pseudoOf.get(m)
			if (p === undefined) frames[m] = raw.frames[m]
			else {
				const c = raw.cards[p]
				frames[m] = { x: c.x, y: c.y + (CARD_H - CHIP_H) / 2, w: CARD_W, h: CHIP_H, collapsed: true }
			}
		}
		const edges: LayoutEdge[] = []
		const seen = new Set<string>()
		for (const e of raw.edges) {
			const mf = msOfPseudo.get(e.from)
			const mt = msOfPseudo.get(e.to)
			if (mf === undefined && mt === undefined) {
				edges.push(e)
				continue
			}
			const key = vis(e.from) + '\n' + vis(e.to)
			if (seen.has(key)) continue
			seen.add(key)
			const r = rep.get(e.from + '\n' + e.to)!
			const out: LayoutEdge = { from: r.from, to: r.to, points: e.points }
			if (mf !== undefined) out.via_from = mf
			if (mt !== undefined) out.via_to = mt
			edges.push(out)
		}
		return { cards, frames, edges }
	}

	// First try: each chip takes only its own room, so the rest of the board packs tighter. The packing
	// and the line strips are heuristics, so that board can come out a little larger than the board with
	// nothing collapsed; then each chip keeps the room of its full frame instead (the frame sizes of the
	// board with nothing collapsed, the chip in the middle of the room), and the smaller board wins.
	const tight = finish(layoutInner(mapped, new Map([...msOfPseudo.keys()].map((p) => [p, null]))))
	const base = layoutInner(input, NO_CHIPS)
	const tb = boardBox(tight.frames)
	const bb = boardBox(base.frames)
	if (tb.w <= bb.w && tb.h <= bb.h) return tight
	const rooms = new Map<string, ChipRoom>()
	for (const [p, m] of msOfPseudo) rooms.set(p, { w: base.frames[m].w, h: base.frames[m].h })
	const roomy = finish(layoutInner(mapped, rooms))
	const rb = boardBox(roomy.frames)
	return rb.w * rb.h < tb.w * tb.h ? roomy : tight
}

function boardBox(frames: Record<string, Box>): { w: number; h: number } {
	let x0 = Infinity
	let y0 = Infinity
	let x1 = -Infinity
	let y1 = -Infinity
	for (const m in frames) {
		const f = frames[m]
		x0 = Math.min(x0, f.x)
		y0 = Math.min(y0, f.y)
		x1 = Math.max(x1, f.x + f.w)
		y1 = Math.max(y1, f.y + f.h)
	}
	return x1 < x0 ? { w: 0, h: 0 } : { w: x1 - x0, h: y1 - y0 }
}

/** Frame size that the pseudo card of a chip reserves in the engine; null: the card alone. */
type ChipRoom = { w: number; h: number } | null

function layoutInner(input: LayoutInput, chips: ReadonlyMap<string, ChipRoom>): LayoutOutput {
	const open = new Set(input.open)
	const byId = new Map(input.tickets.map((t) => [t.id, t]))
	const childrenOf = new Map<string, string[]>()
	for (const t of input.tickets) {
		if (t.parent && byId.has(t.parent)) {
			if (!childrenOf.has(t.parent)) childrenOf.set(t.parent, [])
			childrenOf.get(t.parent)!.push(t.id)
		}
	}
	for (const list of childrenOf.values()) list.sort(cmpId)
	const childIndex = new Map<string, number>()
	for (const list of childrenOf.values()) list.forEach((c, i) => childIndex.set(c, i))

	const top = (id: string): string => {
		const t = byId.get(id)
		return t && t.parent && byId.has(t.parent) ? t.parent : id
	}
	const isOpen = (id: string) => open.has(id) && (childrenOf.get(id)?.length ?? 0) > 0
	const visible = (id: string): string => {
		const t = byId.get(id)!
		if (t.parent && byId.has(t.parent)) return isOpen(t.parent) ? id : t.parent
		return id
	}
	const isChild = (id: string) => {
		const t = byId.get(id)!
		return !!(t.parent && byId.has(t.parent))
	}

	// All lines blocker -> blocked, in a fixed order.
	const lines: { from: string; to: string }[] = []
	for (const t of [...input.tickets].sort((a, b) => cmpId(a.id, b.id))) {
		for (const b of [...t.blockers].sort(cmpId)) if (byId.has(b) && b !== t.id) lines.push({ from: b, to: t.id })
	}

	// Card sizes (top-level).
	const sizeOf = (id: string): { w: number; h: number } => {
		const kids = childrenOf.get(id) ?? []
		if (!isOpen(id)) return { w: CARD_W, h: CARD_H }
		const rows = Math.ceil(kids.length / 2)
		return {
			w: PARENT_PAD * 2 + CHILD_W * 2 + CHILD_GAP,
			h: CARD_H + rows * CHILD_H + (rows - 1) * CHILD_GAP + PARENT_PAD,
		}
	}
	/** Box of a child relative to its parent's box origin. */
	const childOffset = (cid: string): { x: number; y: number } => {
		const i = childIndex.get(cid)!
		return { x: PARENT_PAD + (i % 2) * (CHILD_W + CHILD_GAP), y: CARD_H + Math.floor(i / 2) * (CHILD_H + CHILD_GAP) }
	}

	const milestoneIds = input.milestones.map((m) => m.id)
	const msIndex = new Map(milestoneIds.map((m, i) => [m, i]))
	const topLevelByMs = new Map<string, string[]>()
	for (const m of milestoneIds) topLevelByMs.set(m, [])
	for (const t of input.tickets) {
		if (t.parent && byId.has(t.parent)) continue
		if (!topLevelByMs.has(t.milestone)) continue
		topLevelByMs.get(t.milestone)!.push(t.id)
	}
	for (const list of topLevelByMs.values()) list.sort(cmpId)

	// Graph of top-level cards inside each milestone, and graph of milestones.
	const inner = new Map<string, Set<string>>()
	const msEdges = new Map<string, Set<string>>()
	for (const { from, to } of lines) {
		const a = top(from)
		const b = top(to)
		if (a === b) continue
		const ma = byId.get(a)!.milestone
		const mb = byId.get(b)!.milestone
		if (ma === mb) {
			if (!inner.has(a)) inner.set(a, new Set())
			inner.get(a)!.add(b)
		} else if (msIndex.has(ma) && msIndex.has(mb)) {
			if (!msEdges.has(ma)) msEdges.set(ma, new Set())
			msEdges.get(ma)!.add(mb)
		}
	}

	// Visible pairs (one route per pair; every real line of the pair gets the same points).
	const pairOf = new Map<number, Pair>()
	const pairs: Pair[] = []
	const lineIdx = new Map<string, number>()
	input.tickets.forEach((t, i) => lineIdx.set(t.id, i))
	const NT = input.tickets.length
	const pairKey = (a: string, b: string) => lineIdx.get(a)! * NT + lineIdx.get(b)!
	for (const { from, to } of lines) {
		const a = visible(from)
		const b = visible(to)
		if (a === b) continue
		const k = pairKey(a, b)
		if (!pairOf.has(k)) {
			const p = { a, b }
			pairOf.set(k, p)
			pairs.push(p)
		}
	}

	// Rows: a card sits level with its blockers where the column order allows it (straight lines);
	// a card with no blocker in the frame sits level with the cards it blocks. The frame height does
	// not change: a column shorter than the frame gets holes.
	const predIn = new Map<string, string[]>()
	for (const [a, ss] of inner) for (const b of ss) {
		if (!predIn.has(b)) predIn.set(b, [])
		predIn.get(b)!.push(a)
	}
	/** Rows of one frame; returns how far the cards reach below top + span (port separation can need it). */
	const alignRows = (cols: string[][], y: Map<string, number>, gap: number, top: number, span: number): number => {
		const colIx = new Map<string, number>()
		cols.forEach((c, k) => c.forEach((id) => colIx.set(id, k)))
		// blockers in columns to the left, blocked cards in columns to the right
		const before = new Map<string, string[]>()
		const after = new Map<string, string[]>()
		for (const col of cols) {
			for (const id of col) {
				const k = colIx.get(id)!
				const ps = predIn.get(id)
				before.set(id, ps ? ps.filter((q) => (colIx.get(q) ?? k) < k) : [])
				const ss = inner.get(id)
				const a: string[] = []
				if (ss) for (const q of ss) if ((colIx.get(q) ?? k) > k) a.push(q)
				after.set(id, a)
			}
		}
		const ts: number[] = []
		const ws: number[] = []
		const hs: number[] = []
		const fit = (k: number, target: (id: string) => number | null) => {
			const col = cols[k]
			ts.length = 0
			ws.length = 0
			hs.length = 0
			for (const id of col) {
				hs.push(sizeOf(id).h)
				const t = target(id)
				if (t === null) {
					ts.push(y.get(id)!)
					ws.push(0.01)
				} else {
					ts.push(t)
					ws.push(1)
				}
			}
			const ys = fitColumn(hs, ts, ws, gap, top, span)
			col.forEach((id, i) => y.set(id, ys[i]))
		}
		const med = (ids: string[]) => {
			const v = ids.map((p) => y.get(p)!).sort((a, b) => a - b)
			return v[(v.length - 1) >> 1]
		}
		for (let k = 1; k < cols.length; k++) {
			fit(k, (id) => {
				const ps = before.get(id)!
				return ps.length ? med(ps) : null
			})
		}
		for (let k = cols.length - 2; k >= 0; k--) {
			fit(k, (id) => {
				if (before.get(id)!.length) return y.get(id)!
				const ss = after.get(id)!
				return ss.length ? med(ss) : null
			})
		}
		// Out ports sit PORT_SHIFT below the middle and in ports PORT_SHIFT above it. A card whose in
		// ports (or those of its children) come closer than TRACK to the height of an out port of a card
		// of the column to its left would put two unrelated pieces level (C15): move it to the nearest
		// height that keeps them apart (down while the column fits, else up with the cards above it,
		// else down below the span: the frame grows, from its own cards only).
		let over = 0
		for (let k = 1; k < cols.length; k++) {
			const col = cols[k]
			const left = cols[k - 1]
			for (let i = 0; i < col.length; i++) {
				const ins = portOffsets(col[i], false)
				const bad: number[] = []
				for (const a of left) {
					const ya = y.get(a)!
					for (const o of portOffsets(a, true)) for (const q of ins) bad.push(ya + o - q)
				}
				const inBad = (v: number) => {
					for (const c of bad) if (Math.abs(v - c) < TRACK) return true
					return false
				}
				const yb = y.get(col[i])!
				if (!inBad(yb)) continue
				const cands: number[] = []
				for (const c of bad) for (const v of [c - TRACK, c + TRACK]) if (!inBad(v)) cands.push(v)
				cands.sort((p, q) => Math.abs(p - yb) - Math.abs(q - yb) || p - q)
				// a move that keeps the column in the span; else the nearest move down (the frame grows)
				const down = cands.find((v) => v >= yb)
				if (down !== undefined) cands.push(down)
				for (let ci = 0; ci < cands.length; ci++) {
					const ny = cands[ci]
					const last = ci === cands.length - 1 && down !== undefined
					if (ny >= yb) {
						let end = ny
						let ok = true
						for (let j = i; j < col.length; j++) {
							const yj = j === i ? ny : Math.max(y.get(col[j])!, end)
							end = yj + sizeOf(col[j]).h + gap
							if (end - gap > top + span) ok = false
						}
						if (!ok && !last) continue
						end = ny
						for (let j = i; j < col.length; j++) {
							const yj = j === i ? ny : Math.max(y.get(col[j])!, end)
							y.set(col[j], yj)
							end = yj + sizeOf(col[j]).h + gap
						}
						over = Math.max(over, end - gap - top - span)
						break
					}
					// the cards above move up as needed and must stay below the top
					const ups: number[] = []
					let next = ny
					for (let j = i - 1; j >= 0; j--) {
						const yj = Math.min(y.get(col[j])!, next - gap - sizeOf(col[j]).h)
						ups.push(yj)
						next = yj
					}
					if (next < top) continue
					y.set(col[i], ny)
					for (let j = i - 1, q = 0; j >= 0; j--, q++) y.set(col[j], ups[q])
					break
				}
			}
		}
		return over
	}

	/** Heights of the out ports (or in ports) of a top-level card and its shown children, from its top. */
	const portCache = new Map<string, number[]>()
	const portOffsets = (id: string, out: boolean): number[] => {
		const key = (out ? 'o' : 'i') + id
		let v = portCache.get(key)
		if (v) return v
		v = [CARD_H / 2 + (out ? PORT_SHIFT : -PORT_SHIFT)]
		if (isOpen(id)) {
			const kids = childrenOf.get(id)!
			kids.forEach((c, i) => {
				const cy = childOffset(c).y
				if (out) v!.push(i % 2 === 0 && i + 1 < kids.length ? cy - CLEAR : cy + CHILD_H / 2 + PORT_SHIFT)
				else v!.push(i % 2 === 1 ? cy + CHILD_H + CLEAR : cy + CHILD_H / 2 - PORT_SHIFT)
			})
		}
		portCache.set(key, v)
		return v
	}

	// Columns and card heights per milestone (frame-local). The shape of a frame depends only on the
	// tickets of its own milestone (C17).
	const loc = new Map<string, MsLocal>()
	const colOf = new Map<string, number>()
	const passOf = new Map<string, Pass[]>()
	for (const m of milestoneIds) {
		const cols0 = arrangeFrame(topLevelByMs.get(m)!, inner, sizeOf)
		const lc = new Map<string, number>()
		cols0.forEach((c, k) => c.forEach((id) => lc.set(id, k)))
		const links: [string, string][] = []
		for (const col of cols0) {
			for (const a of col) {
				const ss = inner.get(a)
				if (!ss) continue
				for (const b of ss) if ((lc.get(b) ?? -1) > lc.get(a)!) links.push([a, b])
			}
		}
		const ord = orderFrame(cols0, links, lc)
		const cols = ord.cols
		for (const [k, v] of ord.passes) passOf.set(k, v)
		const y = new Map<string, number>()
		let contentH = 0
		const colW: number[] = []
		cols.forEach((col, ci) => {
			let yy = FRAME_PAD_TOP
			for (const n of col) {
				colOf.set(n, ci)
				y.set(n, yy)
				yy += sizeOf(n).h + ROW_GAP
			}
			contentH = Math.max(contentH, yy - ROW_GAP - FRAME_PAD_TOP)
			colW.push(Math.max(...col.map((n) => sizeOf(n).w)))
		})
		contentH += alignRows(cols, y, ROW_GAP, FRAME_PAD_TOP, contentH)
		loc.set(m, { cols, colW, colX: [], y, row: 0, w: 0, h: Math.max(FRAME_MIN_H, contentH + FRAME_PAD_TOP + FRAME_PAD_BOTTOM) })
		// The pseudo card of a collapsed milestone: no heading and no footer band, so its frame is the
		// card height (the chip is the middle band of the card).
		if (chips.size > 0 && cols.length === 1 && cols[0].length === 1 && chips.has(cols[0][0])) {
			const room = chips.get(cols[0][0])
			const h = room ? Math.max(CARD_H, room.h) : CARD_H
			y.set(cols[0][0], Math.round((h - CARD_H) / 2))
			loc.get(m)!.h = h
		}
	}

	// Ports. `box` gives the box of a visible card in the current coordinates.
	type BoxOf = (id: string) => Box
	const outPort = (a: string, box: BoxOf): { sx: number; sy: number; pre: Pt[] } => {
		const A = box(a)
		if (isChild(a)) {
			const P = box(top(a))
			const i = childIndex.get(a)!
			const mid = A.y + A.h / 2
			const sib = childrenOf.get(top(a))!.length > i + 1
			if (i % 2 === 0 && sib) {
				const xg = P.x + PARENT_PAD + CHILD_W + CHILD_GAP / 2 - TRACK
				return { sx: xg, sy: A.y - CLEAR, pre: [[A.x + A.w, mid], [xg, mid]] }
			}
			return { sx: A.x + A.w, sy: mid + PORT_SHIFT, pre: [] }
		}
		return { sx: A.x + A.w, sy: A.y + CARD_H / 2 + PORT_SHIFT, pre: [] }
	}
	const inPort = (b: string, box: BoxOf): { ex: number; ey: number; post: Pt[] } => {
		const B = box(b)
		if (isChild(b)) {
			const P = box(top(b))
			const i = childIndex.get(b)!
			const mid = B.y + B.h / 2
			if (i % 2 === 1) {
				const xg = P.x + PARENT_PAD + CHILD_W + CHILD_GAP / 2 + TRACK
				return { ex: xg, ey: B.y + B.h + CLEAR, post: [[xg, mid], [B.x, mid]] }
			}
			return { ex: B.x, ey: mid - PORT_SHIFT, post: [] }
		}
		return { ex: B.x, ey: B.y + CARD_H / 2 - PORT_SHIFT, post: [] }
	}

	/** Obstacle columns and channels of one milestone. ch[k + 1] is the channel right of card column k. */
	const buildMs = (m: string, fx: number, fy: number, fw: number, box: BoxOf) => {
		const L = loc.get(m)!
		const n = L.cols.length
		const fh = L.h
		const colOCs: OC[] = L.cols.map((col, k) => {
			const gaps = []
			const slots: number[] = []
			let lo = fy + HEAD_BAND
			for (const id of col) {
				const B = box(id)
				const g = makeGap(lo, B.y - CLEAR)
				slots.push(g ? gaps.length : -1)
				if (g) gaps.push(g)
				lo = B.y + B.h + CLEAR
			}
			const g = makeGap(lo, fy + fh - FOOT_BAND)
			slots.push(g ? gaps.length : -1)
			if (g) gaps.push(g)
			for (const g of gaps) g.std = ROW_GAP + L.row - 2 * CLEAR
			return { x: fx + (L.colX[k] ?? 0), gaps, slots }
		})
		const ch: Chan[] = []
		for (let k = -1; k < n; k++) {
			const x0 = k < 0 ? fx : fx + (L.colX[k] ?? 0) + L.colW[k]
			const x1 = k === n - 1 ? fx + fw : fx + (L.colX[k + 1] ?? 0)
			const c = makeChan(x0 + CLEAR, x1 - CLEAR, k < 0 || k === n - 1 ? PAD_JOG : INNER_JOG)
			c.hard = k < 0 || k === n - 1
			ch.push(c)
		}
		return { colOCs, ch }
	}

	/** Route of an intra-milestone pair between top-level columns ca < cb. */
	const intraLine = (p: Pair, ms: { colOCs: OC[]; ch: Chan[] }, box: BoxOf): RLine => {
		const ca = colOf.get(top(p.a))!
		const cb = colOf.get(top(p.b))!
		const o = outPort(p.a, box)
		const i = inPort(p.b, box)
		const ocs = ms.colOCs.slice(ca + 1, cb)
		const L = makeLine(p.a, p.b, o.sx, o.sy, i.ex, i.ey, ms.ch.slice(ca + 1, cb + 1), ocs, o.pre, i.post)
		const ps = passOf.get(`${top(p.a)}>${top(p.b)}`)
		if (ps && ps.length === ocs.length) {
			const gi = ps.map((q, j) => ocs[j].slots![q.slot] ?? -1)
			if (gi.every((g) => g >= 0)) {
				L.fgi = gi
				L.frank = ps.map((q) => q.rank)
			}
		}
		return L
	}
	const isIntra = (p: Pair) => {
		const ta = top(p.a)
		const tb = top(p.b)
		return ta !== tb && byId.get(ta)!.milestone === byId.get(tb)!.milestone && colOf.get(ta)! < colOf.get(tb)!
	}

	// Pass 1 (per milestone, frame-local): route the milestone's own lines to size the column gaps.
	// Only the milestone's own tickets count, so other milestones cannot change its frame size (C17).
	const pairsByMs = new Map<string, Pair[]>()
	for (const p of pairs) {
		if (!isIntra(p)) continue
		const m = byId.get(top(p.a))!.milestone
		if (!pairsByMs.has(m)) pairsByMs.set(m, [])
		pairsByMs.get(m)!.push(p)
	}
	for (const m of milestoneIds) {
		const L = loc.get(m)!
		const n = L.cols.length
		const need = new Array(Math.max(0, n - 1)).fill(0)
		const ps = pairsByMs.get(m) ?? []
		if (ps.length) {
			const localBox: BoxOf = (id) => {
				if (isChild(id)) {
					const P = top(id)
					const o = childOffset(id)
					return { x: o.x, y: L.y.get(P)! + o.y, w: CHILD_W, h: CHILD_H }
				}
				const s = sizeOf(id)
				return { x: 0, y: L.y.get(id)!, w: s.w, h: s.h }
			}
			const ms = buildMs(m, 0, 0, 0, localBox)
			routeAll(ps.map((p) => intraLine(p, ms, localBox)), ms.colOCs, ms.ch)
			for (let k = 0; k < n - 1; k++) need[k] = ms.ch[k + 1].depth
			// Row gaps the same way: when a gap in a column needs more tracks than it has, all row gaps of
			// the frame grow (or the top band, or the bottom band). One row pitch for the whole frame keeps
			// the out port of a card and the in port of a card in the next column apart (C15). The rows
			// move after that (alignment), so the gaps are measured again on the new rows, a bounded number
			// of times, until every gap holds its tracks.
			const req: number[][] = L.cols.map((col) => new Array(col.length + 1).fill(0))
			L.cols.forEach((col, k) => {
				for (const g of ms.colOCs[k].gaps) {
					const used = new Set(g.members.map((mm) => Math.round(mm.line.y[mm.k] * 100))).size
					if (!used) continue
					const slot = col.filter((id) => L.y.get(id)! < g.lo).length
					req[k][slot] = Math.max(req[k][slot], (used - 1 + ROW_RESERVE) * TRACK)
				}
			})
			let topX = 0
			let row = 0
			let foot = 0
			for (let iter = 0; iter < PASS1_ROUNDS; iter++) {
				let dTop = 0
				let dRow = 0
				let dFoot = 0
				L.cols.forEach((col, k) => {
					let lo = HEAD_BAND
					for (let s = 0; s <= col.length; s++) {
						const hi = s < col.length ? L.y.get(col[s])! - CLEAR : L.h - FOOT_BAND
						const d = Math.max(0, Math.ceil(req[k][s] - (hi - lo)))
						if (s === 0) dTop = Math.max(dTop, d)
						else if (s < col.length) dRow = Math.max(dRow, d)
						else dFoot = Math.max(dFoot, d)
						if (s < col.length) lo = L.y.get(col[s])! + sizeOf(col[s]).h + CLEAR
					}
				})
				if (!dTop && !dRow && !dFoot) break
				topX += dTop
				row += dRow
				foot += dFoot
				let h = FRAME_MIN_H
				let span = 0
				for (const col of L.cols) {
					let yy = FRAME_PAD_TOP + topX
					for (const id of col) {
						L.y.set(id, yy)
						yy += sizeOf(id).h + ROW_GAP + row
					}
					h = Math.max(h, yy - ROW_GAP - row + FRAME_PAD_BOTTOM + foot)
					span = Math.max(span, yy - ROW_GAP - row - FRAME_PAD_TOP - topX)
				}
				L.h = h + alignRows(L.cols, L.y, ROW_GAP + row, FRAME_PAD_TOP + topX, span)
				L.row = row
			}
		}
		let x = FRAME_PAD_X
		for (let k = 0; k < n; k++) {
			L.colX.push(x)
			if (k < n - 1) x += L.colW[k] + Math.max(MIN_COL_GAP, TRACK * (need[k] + COL_RESERVE) + 2 * CLEAR)
		}
		const contentW = n ? x + L.colW[n - 1] - FRAME_PAD_X : 0
		L.w = n ? Math.max(FRAME_MIN_W, contentW + FRAME_PAD_X * 2) : EMPTY_FRAME_W
		// A chip has no side pads either: its lines leave it straight into the strips between frames.
		if (chips.size > 0 && n === 1 && L.cols[0].length === 1 && chips.has(L.cols[0][0])) {
			const room = chips.get(L.cols[0][0])
			L.w = room ? Math.max(CARD_W, room.w) : CARD_W
			L.colX[0] = Math.round((L.w - CARD_W) / 2)
		}
	}

	const cards: Record<string, Box> = {}
	const frames: Record<string, Box> = {}

	// Frames: packed (frame sizes come from pass 1).
	// Lines between milestones, per pair of milestones: mean frame-local port heights.
	const msLinks = new Map<string, MsLink>()
	for (const p of pairs) {
		const ta = top(p.a)
		const tb = top(p.b)
		const ma = byId.get(ta)!.milestone
		const mb = byId.get(tb)!.milestone
		if (ma === mb || !msIndex.has(ma) || !msIndex.has(mb)) continue
		const k = ma + '\n' + mb
		let l = msLinks.get(k)
		if (!l) msLinks.set(k, (l = { a: ma, b: mb, ya: 0, yb: 0, w: 0 }))
		l.ya += loc.get(ma)!.y.get(ta)! + CARD_H / 2
		l.yb += loc.get(mb)!.y.get(tb)! + CARD_H / 2
		l.w++
	}
	const links = [...msLinks.values()]
	for (const l of links) {
		l.ya /= l.w
		l.yb /= l.w
	}
	placeFrames(milestoneIds, msEdges, new Map(milestoneIds.map((m) => [m, { w: loc.get(m)!.w, h: loc.get(m)!.h }])), links, frames)
	unblockFrames(milestoneIds, msEdges, frames)

	// Absolute card boxes; children of open parents in a 2-column grid.
	for (const m of milestoneIds) {
		const f = frames[m]
		const L = loc.get(m)!
		L.cols.forEach((col, k) => {
			for (const id of col) {
				const s = sizeOf(id)
				const b = { x: f.x + L.colX[k], y: f.y + L.y.get(id)!, w: s.w, h: s.h }
				cards[id] = b
				if (isOpen(id)) {
					for (const cid of childrenOf.get(id)!) {
						const o = childOffset(cid)
						cards[cid] = { x: b.x + o.x, y: b.y + o.y, w: CHILD_W, h: CHILD_H }
					}
				}
			}
		})
	}

	// Pass 2: all lines on the whole board.
	const absBox: BoxOf = (id) => cards[id]
	const allOCs: OC[] = []
	const allChans: Chan[] = []
	const msParts = new Map<string, { colOCs: OC[]; ch: Chan[] }>()
	for (const m of milestoneIds) {
		const f = frames[m]
		const ms = buildMs(m, f.x, f.y, f.w, absBox)
		msParts.set(m, ms)
		allOCs.push(...ms.colOCs)
		allChans.push(...ms.ch)
	}
	// Between the frames: the frame edges cut the board into vertical strips. Each strip is a channel;
	// each cut is an obstacle column with gaps between the frames that touch it. In a strip that a frame
	// covers, a jog must not cross that frame; a jog clear of it costs no extra.
	const FAR = 1e5
	const frameList = milestoneIds.map((m) => frames[m])
	const raw = [...new Set(frameList.flatMap((f) => [f.x, f.x + f.w]))].sort((a, b) => a - b)
	// Frame edges closer than MERGE_CUT make one cut: a strip that narrow holds no track.
	const cutLo: number[] = []
	const cutHi: number[] = []
	const cutIndex = new Map<number, number>()
	for (const c of raw) {
		const j = cutLo.length - 1
		if (j >= 0 && c - cutLo[j] < MERGE_CUT) cutHi[j] = c
		else {
			cutLo.push(c)
			cutHi.push(c)
		}
		cutIndex.set(c, cutLo.length - 1)
	}
	const passages: OC[] = cutLo.map((c0, j) => {
		const c1 = cutHi[j]
		const blocks = frameList.filter((f) => f.x <= c1 && f.x + f.w >= c0).sort((a, b) => a.y - b.y)
		const gaps = []
		let lo = -FAR
		for (const f of blocks) {
			const g = makeGap(lo, f.y - 2 * CLEAR)
			if (g) gaps.push(g)
			lo = Math.max(lo, f.y + f.h + 2 * CLEAR)
		}
		const g = makeGap(lo, FAR)
		if (g) gaps.push(g)
		return { x: c1 + 0.25, gaps }
	})
	const gutters: Chan[] = []
	const stripX = (j: number, lo: number[], hi: number[]) => {
		let x0 = hi[j] + 2 * CLEAR
		let x1 = lo[j + 1] - 2 * CLEAR
		if (x1 < x0) x0 = x1 = (hi[j] + lo[j + 1]) / 2
		return [x0, x1]
	}
	for (let j = 0; j + 1 < cutLo.length; j++) {
		const cover = frameList.filter((f) => f.x <= cutHi[j] && f.x + f.w >= cutLo[j + 1])
		const [x0, x1] = stripX(j, cutLo, cutHi)
		const ch = makeChan(x0, x1, cover.length ? COVERED_JOG : 0)
		// Every strip gets as wide as its tracks need, after the routing (the frames right of it move
		// right). A vertical piece in a strip that a frame covers must not cross that frame.
		ch.cap = Infinity
		if (cover.length) ch.block = cover.flatMap((f) => [f.y - 2 * CLEAR, f.y + f.h + 2 * CLEAR])
		gutters.push(ch)
	}
	allChans.push(...gutters)
	allOCs.push(...passages)

	/** A sibling line that does not run from the left child column to the right one. */
	const isBack = (p: Pair) => !(childIndex.get(p.a)! % 2 === 0 && childIndex.get(p.b)! % 2 === 1)
	const backIndex = new Map<Pair, number>()
	const backCount = new Map<string, number>()
	for (const p of pairs) {
		const ta = top(p.a)
		if (ta !== top(p.b) || !isBack(p)) continue
		const n = backCount.get(ta) ?? 0
		backIndex.set(p, n)
		backCount.set(ta, n + 1)
	}
	const routed = new Map<Pair, RLine>()
	const direct = new Map<Pair, Pt[]>()
	const sibling: Pair[] = []
	const fallback: Pair[] = []
	for (const p of pairs) {
		const ta = top(p.a)
		const tb = top(p.b)
		if (ta === tb) {
			sibling.push(p)
			continue
		}
		if (isIntra(p)) {
			const ms = msParts.get(byId.get(ta)!.milestone)!
			routed.set(p, intraLine(p, ms, absBox))
			continue
		}
		const m1 = byId.get(ta)!.milestone
		const m2 = byId.get(tb)!.milestone
		if (m1 === m2 || frames[m1].x + frames[m1].w > frames[m2].x) {
			fallback.push(p)
			continue
		}
		const fp = cutIndex.get(frames[m1].x + frames[m1].w)!
		const fq = cutIndex.get(frames[m2].x)!
		const A = msParts.get(m1)!
		const B = msParts.get(m2)!
		const ca = colOf.get(ta)!
		const cb = colOf.get(tb)!
		const o = outPort(p.a, absBox)
		const i = inPort(p.b, absBox)
		// The line crosses the frame pads level (no jog there): from the last card column of A it runs
		// straight into the strips between the frames, and it changes height there before it enters B.
		const chans = [...A.ch.slice(ca + 1, A.ch.length - 1), ...gutters.slice(fp, fq), ...B.ch.slice(1, cb + 1)]
		const ocs = [...A.colOCs.slice(ca + 1), ...passages.slice(fp + 1, fq), ...B.colOCs.slice(0, cb)]
		routed.set(p, makeLine(p.a, p.b, o.sx, o.sy, i.ex, i.ey, chans, ocs, o.pre, i.post))
	}
	routeAll([...routed.values()], allOCs, allChans)

	// Widen the strips whose tracks do not fit: everything right of the strip moves right.
	// Frame sizes and the order inside the frames stay (C17); frames keep their left-right order (C13).
	const gShift: number[] = []
	let shift = 0
	for (let j = 0; j < cutLo.length; j++) {
		if (j > 0) {
			const d = gutters[j - 1].depth
			const need = (d > 1 ? (d - 1) * TRACK : 0) + 4 * CLEAR + 2 * CLEAR
			shift += Math.max(0, need - (cutLo[j] - cutHi[j - 1]))
		}
		gShift.push(shift)
	}
	if (shift > 0) {
		for (const m of milestoneIds) {
			const f = frames[m]
			const dx = gShift[cutIndex.get(f.x)!]
			if (!dx) continue
			f.x += dx
			for (const col of loc.get(m)!.cols) {
				for (const id of col) {
					cards[id].x += dx
					if (isOpen(id)) for (const cid of childrenOf.get(id)!) cards[cid].x += dx
				}
			}
			for (const ch of msParts.get(m)!.ch) {
				ch.x0 += dx
				ch.x1 += dx
			}
		}
		const nLo = cutLo.map((c, j) => c + gShift[j])
		const nHi = cutHi.map((c, j) => c + gShift[j])
		gutters.forEach((ch, j) => {
			;[ch.x0, ch.x1] = stripX(j, nLo, nHi)
		})
	}

	// Widen the channels that need more tracks than they have, with room from channels of the same
	// frame that have more than they need (the pads too: no line changes height in a pad). The frame
	// keeps its size (C17); only its columns move.
	for (const m of milestoneIds) {
		const L = loc.get(m)!
		const n = L.cols.length
		if (n < 2) continue
		const part = msParts.get(m)!
		const f = frames[m]
		// width and need of each channel, pads at both ends
		const width: number[] = [L.colX[0]]
		const need: number[] = [Math.max(PAD_MIN, part.ch[0].depth > 1 ? (part.ch[0].depth - 1) * TRACK + 2 * CLEAR : 0)]
		for (let k = 1; k < n; k++) {
			width.push(L.colX[k] - L.colX[k - 1] - L.colW[k - 1])
			const d = part.ch[k].depth
			need.push(Math.max(MIN_CARD_GAP, d > 1 ? (d - 1) * TRACK + 2 * CLEAR : 2 * CLEAR))
		}
		width.push(f.w - L.colX[n - 1] - L.colW[n - 1])
		need.push(Math.max(PAD_MIN, part.ch[n].depth > 1 ? (part.ch[n].depth - 1) * TRACK + 2 * CLEAR : 0))
		let deficit = 0
		let slack = 0
		for (let k = 0; k <= n; k++) {
			if (need[k] > width[k]) deficit += need[k] - width[k]
			else slack += width[k] - need[k]
		}
		if (deficit <= 0 || slack <= 0) continue
		const give = Math.min(1, slack / deficit)
		const take = Math.min(1, deficit / slack)
		const nw = width.map((w, k) => (need[k] > w ? w + (need[k] - w) * give : w - (w - need[k]) * take))
		// whole units keep the output free of rounding noise
		let x = nw[0]
		for (let k = 0; k < n; k++) {
			const nx = Math.round(x)
			const dx = nx - L.colX[k]
			L.colX[k] = nx
			if (dx) {
				for (const id of L.cols[k]) {
					cards[id].x += dx
					if (isOpen(id)) for (const cid of childrenOf.get(id)!) cards[cid].x += dx
				}
			}
			x = nx + L.colW[k] + nw[k + 1]
		}
		for (let k = -1; k < n; k++) {
			const ch = part.ch[k + 1]
			const x0 = k < 0 ? f.x : f.x + L.colX[k] + L.colW[k]
			const x1 = k === n - 1 ? f.x + f.w : f.x + L.colX[k + 1]
			ch.x0 = x0 + CLEAR
			ch.x1 = x1 - CLEAR
		}
	}
	for (const [p, R] of routed) {
		const o = outPort(p.a, absBox)
		const i = inPort(p.b, absBox)
		R.sx = o.sx
		R.pre = o.pre
		R.ex = i.ex
		R.post = i.post
	}
	for (const ch of allChans) placeChannel(ch)
	const siblingPlaced = new Map<string, { p: Pair; pts: Pt[] }[]>()
	// forward sibling lines first (they have one route), then the others
	const sibOrder = [...sibling].sort((x, y) => Number(isBack(x)) - Number(isBack(y)))
	for (const p of sibOrder) {
		const pts = siblingRoute(p)
		direct.set(p, pts)
		const P = top(p.a)
		if (!siblingPlaced.has(P)) siblingPlaced.set(P, [])
		siblingPlaced.get(P)!.push({ p, pts })
	}
	for (const p of fallback) direct.set(p, fallbackRoute(p))

	function siblingRoute(p: Pair): Pt[] {
		const P = cards[top(p.a)]
		const A = cards[p.a]
		const B = cards[p.b]
		const ia = childIndex.get(p.a)!
		const ib = childIndex.get(p.b)!
		const ma = A.y + A.h / 2
		const mb = B.y + B.h / 2
		if (!isBack(p)) {
			const xg = P.x + PARENT_PAD + CHILD_W + CHILD_GAP / 2
			return simplify([[A.x + A.w, ma], [xg, ma], [xg, mb], [B.x, mb]])
		}
		// around the children: out on the right pad, then across the parent heading (or along the
		// bottom pad), in on the left pad. Take the first variant that keeps clear of the sibling
		// lines placed before it.
		const i = backIndex.get(p) ?? 0
		const o = outPort(p.a, absBox)
		const e = inPort(p.b, absBox)
		const yh = P.y + CARD_H - 3 * TRACK - TRACK * i
		const yb = P.y + P.h - CLEAR
		const variants: Pt[][] = []
		for (const yy of [yh, yb]) {
			for (const slot of [0, 1]) {
				const xr = P.x + P.w - CLEAR - TRACK * slot
				const xl = P.x + CLEAR + TRACK * slot
				variants.push(simplify([...o.pre, [o.sx, o.sy], [xr, o.sy], [xr, yy], [xl, yy], [xl, e.ey], [e.ex, e.ey], ...e.post]))
			}
		}
		const placed = siblingPlaced.get(top(p.a)) ?? []
		const ok = variants.find((v) => placed.every((q) => q.p.a === p.a || q.p.b === p.b || !tooClose(v, q.pts))) ?? variants[0]
		return ok
	}

	function fallbackRoute(p: Pair): Pt[] {
		const o = outPort(p.a, absBox)
		const i = inPort(p.b, absBox)
		const A = cards[top(p.a)]
		const B = cards[top(p.b)]
		const yb = Math.max(A.y + A.h, B.y + B.h) + 24
		const x1 = A.x + A.w + 16
		const x2 = B.x - 16
		return simplify([...o.pre, [o.sx, o.sy], [x1, o.sy], [x1, yb], [x2, yb], [x2, i.ey], [i.ex, i.ey], ...i.post])
	}

	// Edges: every real line gets the points of its visible pair.
	const edges: LayoutEdge[] = []
	const ptsOf = new Map<Pair, Pt[]>()
	for (const { from, to } of lines) {
		const a = visible(from)
		const b = visible(to)
		if (a === b) continue
		const p = pairOf.get(pairKey(a, b))!
		let pts = ptsOf.get(p)
		if (!pts) {
			const r = routed.get(p)
			pts = r ? linePoints(r) : direct.get(p)!
			ptsOf.set(p, pts)
		}
		const points: [number, number][] = new Array(pts.length)
		for (let i = 0; i < pts.length; i++) points[i] = [pts[i][0], pts[i][1]]
		edges.push({ from, to, points })
	}

	return { cards, frames, edges }
}
