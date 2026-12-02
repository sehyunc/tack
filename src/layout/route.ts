// Orthogonal channel router for the layout module (pure, no DOM).
//
// The board is a left-to-right sequence of obstacle columns (card columns, frame walls, frame columns)
// and vertical channels between them. A line runs from its start port through a fixed sequence of
// channels and obstacle columns to its end port. It crosses each obstacle column horizontally through
// a free gap, and it changes height only inside a channel.
//
// 1. chooseGaps: a line inside one frame takes the lanes that the layered order of the frame gave it
//    (one gap per card column it passes). For the other lines a dynamic program picks one gap per
//    obstacle column (short, few jogs, not congested).
// 2. assignTracks: inside each gap, every line (or every bundle of lines from one source) gets its own
//    horizontal track, 8 units or more from the next one. Lanes keep their layered order as one
//    block, kept off the card edges; the other lines pass above or below that block.
// 3. assignChannels: inside each channel, the vertical pieces get ordered x tracks (few crossings,
//    8 units or more apart where their ranges overlap). Lines that share the source or the target
//    share one trunk.

export type Pt = [number, number]

export const TRACK = 8 // minimum distance between unrelated parallel line pieces
const JOG = 24 // cost of one change of height (two bends)
const CONG = 6 // cost per other source that already uses a gap
const FULL = 4000 // cost of a gap without a free track
const BLOCKED = 1e6 // cost of a vertical piece through a frame

export interface Gap {
	lo: number
	hi: number
	cap: number
	srcs: Set<string> // sources of the lines that the dynamic program put here
	units: Set<string> // tracks those lines need (one per source and incoming height)
	base: number // tracks that the lanes of the layered order need here
	std: number // height of a plain row gap of the frame: lanes in a higher gap sit as in a plain one
	members: { line: RLine; k: number }[]
}

export interface OC {
	x: number // sort key: obstacle columns are processed left to right
	gaps: Gap[]
	slots?: number[] // gap index per slot (cards above), -1 when that gap is closed
}

export interface Chan {
	x0: number
	x1: number
	jog: number // extra cost of a jog in this channel
	items: { line: RLine; k: number }[]
	depth: number
	cap: number // tracks that fit (Infinity while the width is not known)
	jogs: number // lines that change height here (from the dynamic program)
	left: Mark[] // heights of the pieces that enter from the left side
	right: Mark[] // heights of the end ports on the right side
	groups: Group[] // groups with a vertical piece, `pos` = track index
	flat: Group[] // groups without a vertical piece
	hard: boolean // its width cannot grow: a jog past its capacity costs much more
	block: number[] | null // y ranges (lo, hi pairs) that a vertical piece here must not cross (frames)
}

interface Mark {
	y: number
	src: string
	dst: string
	line: RLine
	kc: number // index of the channel in line.chans
}

export interface RLine {
	src: string // visible from card
	dst: string // visible to card
	sx: number
	sy: number
	ex: number
	ey: number
	pre: Pt[] // points before (sx, sy)
	post: Pt[] // points after (ex, ey)
	chans: Chan[]
	ocs: OC[]
	ty: number[] // target height per obstacle column (from the dynamic program)
	gi: number[] // gap index per obstacle column
	y: number[] // track height per obstacle column
	x: number[] // track x per channel
	si: number // number of the source card and of the target card in this routing (trunk keys)
	di: number
	fgi: number[] | null // fixed gap per obstacle column (lane from the layered order), or null
	frank: number[] // rank of the lane in its column (order of the tracks in a gap)
}

export function makeGap(lo: number, hi: number): Gap | null {
	if (hi < lo) return null
	return { lo, hi, cap: Math.floor((hi - lo) / TRACK) + 1, srcs: new Set(), units: new Set(), base: 0, std: Infinity, members: [] }
}

export function makeChan(x0: number, x1: number, jog: number): Chan {
	return { x0, x1, jog, items: [], depth: 0, cap: x1 >= x0 ? Math.floor((x1 - x0) / TRACK) + 1 : Infinity, jogs: 0, left: [], right: [], groups: [], flat: [], hard: false, block: null }
}

export function makeLine(src: string, dst: string, sx: number, sy: number, ex: number, ey: number, chans: Chan[], ocs: OC[], pre: Pt[] = [], post: Pt[] = []): RLine {
	return { src, dst, sx, sy, ex, ey, pre, post, chans, ocs, ty: [], gi: [], y: [], x: [], si: 0, di: 0, fgi: null, frank: [] }
}

const clamp = (v: number, lo: number, hi: number) => (v < lo ? lo : v > hi ? hi : v)

const KEEP = 2 // states kept per gap in the dynamic program
const WINDOW = 320 // gaps farther than this above or below both ends are not tried
const MARGIN = 12 // distance of a clamped track from the card edge (a line on a card border reads badly)
const EDGE = 6 // wanted distance of a track from the gap edge (the gap edge is CLEAR from the card)

/** Middle of the lanes of a gap (a gap below a short column holds them as a plain row gap does). */
export function laneMid(g: Gap): number {
	return g.lo + Math.min(g.hi - g.lo, g.std) / 2
}

function chooseGaps(L: RLine) {
	const K = L.ocs.length
	if (!K) {
		countJogs(L)
		return
	}
	if (L.fgi) {
		for (let k = 0; k < K; k++) {
			const g = L.ocs[k].gaps[L.fgi[k]]
			L.gi[k] = L.fgi[k]
			L.ty[k] = laneMid(g)
			g.members.push({ line: L, k })
		}
		countJogs(L)
		return
	}
	// states of the previous step as flat arrays: height, cost
	let pY: number[] = [L.sy]
	let pC: number[] = [0]
	const sGi: number[][] = []
	const sY: number[][] = []
	const sB: number[][] = []
	const cand: number[] = []
	const kY = new Float64Array(KEEP)
	const kC = new Float64Array(KEEP)
	const kB = new Int32Array(KEEP)
	let kn = 0
	let byCost = new Int32Array(16)
	const ylo = Math.min(L.sy, L.ey) - WINDOW
	const yhi = Math.max(L.sy, L.ey) + WINDOW
	for (let k = 0; k < K; k++) {
		const oc = L.ocs[k]
		const ch = L.chans[k]
		const jog = jogCost(ch) + (K - k) * 0.5 // later jogs are a little cheaper
		// earlier states by cost (ties by index), so the scan can stop early
		const nb = pC.length
		if (byCost.length < nb) byCost = new Int32Array(nb * 2)
		for (let i = 0; i < nb; i++) {
			let j = i
			while (j > 0 && pC[byCost[j - 1]] > pC[i]) {
				byCost[j] = byCost[j - 1]
				j--
			}
			byCost[j] = i
		}
		const gi: number[] = []
		const ys: number[] = []
		const cs: number[] = []
		const bs: number[] = []
		let any = false
		for (const G of oc.gaps) if (G.hi >= ylo && G.lo <= yhi) any = true
		for (let g = 0; g < oc.gaps.length; g++) {
			const G = oc.gaps[g]
			if (any && (G.hi < ylo || G.lo > yhi)) continue
			const used = G.srcs.has(L.src)
			const n = G.units.size + G.base
			const cong = used ? 0 : n >= G.cap ? FULL * (1 + n - G.cap) : n * CONG
			// a track that cannot run level with an end keeps off the card edges
			const mg = G.hi - G.lo < 1e4 ? Math.min(MARGIN, (G.hi - G.lo) / 2) : 0
			cand.length = 0
			const add = (v: number) => {
				const c = v < G.lo ? G.lo + mg : v > G.hi ? G.hi - mg : v
				for (let i = 0; i < cand.length; i++) if (Math.abs(cand[i] - c) < 0.5) return
				cand.push(c)
			}
			add(L.sy)
			add(L.ey)
			for (let i = 0; i < pY.length; i++) add(pY[i])
			// best KEEP states of this gap
			kn = 0
			for (let ci = 0; ci < cand.length; ci++) {
				const y = cand[ci]
				let best = Infinity
				let arg = -1
				for (let oi = 0; oi < nb; oi++) {
					const pi = byCost[oi]
					if (pC[pi] > best) break
					const d = Math.abs(y - pY[pi])
					const c = pC[pi] + d + (d > 0.5 ? jogAt(ch, jog, pY[pi], y) : 0)
					if (c < best || (c === best && pi < arg)) {
						best = c
						arg = pi
					}
				}
				const c = best + cong
				// insert sorted by cost, then height
				let at = kn
				while (at > 0 && (kC[at - 1] > c || (kC[at - 1] === c && kY[at - 1] > y))) at--
				if (at >= KEEP) continue
				const len = Math.min(kn + 1, KEEP)
				for (let q = len - 1; q > at; q--) {
					kY[q] = kY[q - 1]
					kC[q] = kC[q - 1]
					kB[q] = kB[q - 1]
				}
				kY[at] = y
				kC[at] = c
				kB[at] = arg
				kn = len
			}
			for (let i = 0; i < kn; i++) {
				gi.push(g)
				ys.push(kY[i])
				cs.push(kC[i])
				bs.push(kB[i])
			}
		}
		sGi.push(gi)
		sY.push(ys)
		sB.push(bs)
		pY = ys
		pC = cs
	}
	const jogEnd = jogCost(L.chans[K])
	let best = Infinity
	let arg = -1
	for (let pi = 0; pi < pY.length; pi++) {
		const d = Math.abs(L.ey - pY[pi])
		const c = pC[pi] + d + (d > 0.5 ? jogAt(L.chans[K], jogEnd, pY[pi], L.ey) : 0)
		if (c < best) {
			best = c
			arg = pi
		}
	}
	for (let k = K - 1; k >= 0; k--) {
		L.gi[k] = sGi[k][arg]
		L.ty[k] = sY[k][arg]
		arg = sB[k][arg]
	}
	for (let k = 0; k < K; k++) {
		const g = L.ocs[k].gaps[L.gi[k]]
		g.srcs.add(L.src)
		g.units.add(L.src + '@' + Math.round(k ? L.ty[k - 1] : L.sy))
		g.members.push({ line: L, k })
	}
	countJogs(L)
}

/** Count the jogs of a routed line in its channels (the jog cost of later lines). */
function countJogs(L: RLine) {
	const K = L.ocs.length
	for (let k = 0; k <= K; k++) {
		const a = k === 0 ? L.sy : L.ty[k - 1]
		const b = k === K ? L.ey : L.ty[k]
		if (Math.abs(a - b) > 0.5) L.chans[k].jogs++
	}
}

/**
 * Cost of a jog from height a to b. In a channel with blocked ranges (frames that cover a strip), a
 * vertical piece through a frame is forbidden and a jog clear of the frames costs no extra.
 */
function jogAt(ch: Chan, base: number, a: number, b: number): number {
	const bl = ch.block
	if (!bl) return base
	const lo = a < b ? a : b
	const hi = a < b ? b : a
	for (let i = 0; i < bl.length; i += 2) if (hi > bl[i] && lo < bl[i + 1]) return base + BLOCKED
	return base - ch.jog
}

/** Cost of a change of height in a channel: fixed part plus congestion. */
function jogCost(ch: Chan): number {
	const c = JOG + ch.jog
	if (ch.cap === Infinity) return c
	return c + (ch.jogs >= ch.cap ? (ch.hard ? FULL : FULL / 8) : (ch.jogs * 16) / ch.cap)
}

interface Unit {
	lines: { line: RLine; k: number }[]
	prev: number
	pref: number
	next: number
	rank: number
	key: number // sort key in the gap
}

/** Tracks in pref order, TRACK apart, inside the gap (closer when the gap is too small). */
function place(list: Unit[], g: Gap): number[] {
	const n = list.length
	const pos = list.map((u) => u.pref)
	for (let i = 1; i < n; i++) if (pos[i] < pos[i - 1] + TRACK) pos[i] = pos[i - 1] + TRACK
	if (pos[n - 1] > g.hi) {
		pos[n - 1] = g.hi
		for (let i = n - 2; i >= 0; i--) if (pos[i] > pos[i + 1] - TRACK) pos[i] = pos[i + 1] - TRACK
	}
	if (pos[0] < g.lo) {
		// not enough room: spread evenly (tracks closer than TRACK)
		const s = n > 1 ? (g.hi - g.lo) / (n - 1) : 0
		for (let i = 0; i < n; i++) pos[i] = n > 1 ? g.lo + i * s : (g.lo + g.hi) / 2
	}
	return pos
}

/**
 * Like place, but each track also keeps TRACK away from the pieces of unrelated lines that are level
 * with it in the two neighbour channels (they would overlap there). Null when that does not fit.
 * With `relax`, a piece counts only when it can close a cycle of the order in the channel: the other
 * line also comes level with this unit on the other side (then no order of the vertical pieces keeps
 * both pairs of level pieces apart). The list must then be in the order of the incoming heights.
 */
function placeAvoiding(list: Unit[], g: Gap, relax = false): number[] | null {
	const n = list.length
	let here: Set<RLine> | null = null
	if (relax) {
		here = new Set()
		for (const u of list) for (const m of u.lines) here.add(m.line)
	}
	const obs: number[][] = list.map((u) => {
		const { line: L, k } = u.lines[0]
		let one = ''
		let same = true
		for (const m of u.lines) {
			if (!one) one = m.line.dst
			else if (m.line.dst !== one) same = false
		}
		const ob: number[] = []
		// a mark is related to the unit only when it shares the source, or the one target of all its lines
		for (const m of L.chans[k].left) {
			if (m.src === L.src || (same && m.dst === one)) continue
			if (here) {
				const M = m.line
				if (here.has(M)) continue
				const ex = m.kc === M.ocs.length ? M.ey : M.y[m.kc] ?? M.ty[m.kc]
				if (Math.abs(ex - u.prev) >= TRACK) continue
			}
			ob.push(m.y)
		}
		for (const m of L.chans[k + 1].right) {
			if (m.src === L.src || (same && m.dst === one)) continue
			if (here) {
				const M = m.line
				const en = m.kc === 0 ? M.sy : M.y[m.kc - 1]
				if (en !== undefined && !here.has(M) && Math.abs(en - u.next) >= TRACK) continue
			}
			ob.push(m.y)
		}
		return ob
	})
	const hit = (ob: number[], y: number) => {
		for (const f of ob) if (Math.abs(f - y) < TRACK) return f
		return null
	}
	// first free height at or below y (larger), or at or above y (smaller); each step must move
	const downFrom = (ob: number[], y: number) => {
		for (let f = hit(ob, y); f !== null; f = hit(ob, y)) {
			const nd = f + TRACK
			y = nd > y ? nd : y + 1e-6
		}
		return y
	}
	const upFrom = (ob: number[], y: number) => {
		for (let f = hit(ob, y); f !== null; f = hit(ob, y)) {
			const nu = f - TRACK
			y = nu < y ? nu : y - 1e-6
		}
		return y
	}
	// latest feasible height per unit (from the bottom), then the earliest one that also reaches its
	// wanted height: a placement in order is found whenever one exists
	const late = new Array<number>(n)
	let next = Infinity
	for (let i = n - 1; i >= 0; i--) {
		const y = upFrom(obs[i], Math.min(g.hi, next - TRACK))
		if (y < g.lo) return null
		late[i] = y
		next = y
	}
	const pos: number[] = []
	let last = -Infinity
	for (let i = 0; i < n; i++) {
		const lo = Math.max(g.lo, last + TRACK)
		let y = downFrom(obs[i], Math.max(lo, Math.min(list[i].pref, late[i])))
		if (y > late[i]) y = late[i]
		pos.push(y)
		last = y
	}
	return pos
}

function assignTracks(ocs: OC[]) {
	const sorted = [...ocs].sort((a, b) => a.x - b.x)
	const fixed: { line: RLine; k: number }[] = []
	const list: Unit[] = []
	for (const oc of sorted) {
		for (const g of oc.gaps) {
			if (!g.members.length) continue
			fixed.length = 0
			list.length = 0
			for (const m of g.members) {
				const L = m.line
				if (L.fgi) {
					fixed.push(m)
					continue
				}
				const prev = m.k === 0 ? L.sy : L.y[m.k - 1]
				let u: Unit | undefined
				for (const v of list) if (v.lines[0].line.src === L.src && v.prev === prev) u = v
				if (!u) {
					const next = m.k + 1 < L.ocs.length ? L.ty[m.k + 1] : L.ey
					const ty = L.ty[m.k]
					const pref = clamp(ty, g.lo, g.hi)
					u = { lines: [], prev, pref, next, rank: -1, key: pref }
					list.push(u)
				}
				u.lines.push(m)
			}
			// lanes of the layered order: in rank order, one track per run of lanes from one source
			if (fixed.length) {
				fixed.sort((a, b) => a.line.frank[a.k] - b.line.frank[b.k])
				const lanes: Unit[] = []
				for (const m of fixed) {
					const L = m.line
					const prev = m.k === 0 ? L.sy : L.y[m.k - 1]
					const last = lanes[lanes.length - 1]
					if (last && last.lines[0].line.src === L.src) {
						last.lines.push(m)
						continue
					}
					const next = m.k + 1 < L.ocs.length ? L.ty[m.k + 1] : L.ey
					lanes.push({ lines: [m], prev, pref: 0, next, rank: L.frank[m.k], key: 0 })
				}
				const span = (lanes.length - 1) * TRACK
				const h = Math.min(g.hi - g.lo, g.std)
				const y0 = Math.max(g.lo, g.lo + (h - span) / 2)
				// a lane that comes in level with this gap keeps its height (no jog), else it takes its place in the block
				lanes.forEach((u, i) => {
					u.key = y0 + i * TRACK
					u.pref = u.prev >= g.lo + EDGE && u.prev <= g.hi - EDGE ? u.prev : u.key
				})
				// other lines pass above or below the whole block of lanes, not between them
				const mid = (g.lo + g.hi) / 2
				for (const u of list) u.key = u.pref <= mid ? -1e9 + u.pref : 1e9 + u.pref
				for (const u of lanes) list.push(u)
			}
			list.sort((a, b) => a.key - b.key || a.rank - b.rank || a.prev - b.prev || a.next - b.next)
			const n = list.length
			// keep the tracks off the card edges when the gap has room
			const m = Math.min(EDGE, Math.max(0, (g.hi - g.lo - (n - 1) * TRACK) / 2))
			const inner = m > 0 ? makeGap(g.lo + m, g.hi - m)! : g
			let pos = placeAvoiding(list, inner) ?? (m > 0 ? placeAvoiding(list, g) : null)
			if (!pos) {
				// no room for all of that: keep the order of the incoming heights and keep apart only the
				// pieces that the order in the channels cannot keep apart
				list.sort((a, b) => a.prev - b.prev || a.key - b.key)
				pos = placeAvoiding(list, inner, true) ?? (m > 0 ? placeAvoiding(list, g, true) : null)
				pos ??= place(list, g)
			}
			for (let i = 0; i < n; i++) {
				for (const m of list[i].lines) {
					m.line.y[m.k] = pos[i]
					m.line.chans[m.k + 1].left.push({ y: pos[i], src: m.line.src, dst: m.line.dst, line: m.line, kc: m.k + 1 })
				}
			}
		}
	}
}

interface Group {
	ins: number[]
	outs: number[]
	lo: number
	hi: number
	key: number
	members: { line: RLine; k: number }[]
	pos: number
}

const yIn = (L: RLine, k: number) => (k === 0 ? L.sy : L.y[k - 1])
const yOut = (L: RLine, k: number) => (k === L.ocs.length ? L.ey : L.y[k])

function pushU(a: number[], v: number) {
	for (const o of a) if (Math.abs(o - v) < 0.01) return
	a.push(v)
}

/** Crossings between the lines of G and the lines of H when G lies left of H. */
function crossLeft(G: Group, H: Group): number {
	let c = 0
	for (const g of G.members) {
		const ga = yIn(g.line, g.k)
		const gb = yOut(g.line, g.k)
		const glo = Math.min(ga, gb)
		const ghi = Math.max(ga, gb)
		for (const h of H.members) {
			const ha = yIn(h.line, h.k)
			const hb = yOut(h.line, h.k)
			// right piece of g passes the vertical of h; left piece of h passes the vertical of g
			if (gb > Math.min(ha, hb) + 0.01 && gb < Math.max(ha, hb) - 0.01) c++
			if (ha > glo + 0.01 && ha < ghi - 0.01) c++
		}
	}
	return c
}

/** G must lie left of H: a left piece of G is level with a right piece of H. */
function mustLeft(G: Group, H: Group): boolean {
	for (const a of G.ins) for (const b of H.outs) if (Math.abs(a - b) < TRACK) return true
	return false
}

function assignChannel(ch: Chan) {
	if (!ch.items.length) return
	// trunk keys: card number and height (quarter units); sources even, targets odd
	const count = new Map<number, number>()
	const n0 = ch.items.length
	const sKey = new Float64Array(n0)
	const dKey = new Float64Array(n0)
	for (let i = 0; i < n0; i++) {
		const { line: L, k } = ch.items[i]
		sKey[i] = (L.si * 2) * 1048576 + Math.round(yIn(L, k) * 4) + 524288
		dKey[i] = k === L.ocs.length ? (L.di * 2 + 1) * 1048576 + Math.round(L.ey * 4) + 524288 : -1
		count.set(sKey[i], (count.get(sKey[i]) ?? 0) + 1)
		if (dKey[i] >= 0) count.set(dKey[i], (count.get(dKey[i]) ?? 0) + 1)
	}
	const groups = new Map<number, Group>()
	ch.items.forEach((it, i) => {
		const key = dKey[i] >= 0 && count.get(dKey[i])! > count.get(sKey[i])! ? dKey[i] : sKey[i]
		let G = groups.get(key)
		if (!G) {
			G = { ins: [], outs: [], lo: Infinity, hi: -Infinity, key: 0, members: [], pos: 0 }
			groups.set(key, G)
		}
		const a = yIn(it.line, it.k)
		const b = yOut(it.line, it.k)
		pushU(G.ins, a)
		pushU(G.outs, b)
		G.lo = Math.min(G.lo, a, b)
		G.hi = Math.max(G.hi, a, b)
		G.members.push(it)
	})
	const all = [...groups.values()]
	const V = all.filter((G) => G.hi - G.lo > 0.01)
	ch.flat = all.filter((G) => !(G.hi - G.lo > 0.01))
	ch.groups = V
	const n = V.length
	if (!n) {
		ch.depth = 0
		return
	}
	for (const G of V) {
		let s = 0
		for (const y of G.ins) s += y
		let t = 0
		for (const y of G.outs) t += y
		const a = s / G.ins.length
		const b = t / G.outs.length
		// down-going lines: the later start goes left; up-going: the earlier start goes left
		G.key = b >= a ? -a : a - 1e6
	}
	V.sort((p, q) => p.key - q.key || p.lo - q.lo || p.hi - q.hi)
	// pairwise preferences (flat n x n): w > 0 at i * n + j: i should be left of j
	const conflict = new Uint8Array(n * n)
	const must = new Uint8Array(n * n) // must[i * n + j]: i must lie left of j (C15)
	let anyMust = false
	const w = new Float64Array(n * n)
	for (let i = 0; i < n; i++) {
		for (let j = i + 1; j < n; j++) {
			const A = V[i]
			const B = V[j]
			const ov = Math.min(A.hi, B.hi) - Math.max(A.lo, B.lo)
			if (ov <= -TRACK) continue
			// overlapping ranges need different tracks; ranges that only come close need an order
			if (ov > 0.5) conflict[i * n + j] = conflict[j * n + i] = 1
			const ab = mustLeft(A, B)
			const ba = mustLeft(B, A)
			let d = crossLeft(B, A) - crossLeft(A, B) // > 0: A left is better
			if (ab && !ba) {
				d += 1000
				must[i * n + j] = 1
				anyMust = true
			}
			if (ba && !ab) {
				d -= 1000
				must[j * n + i] = 1
				anyMust = true
			}
			w[i * n + j] = d
			w[j * n + i] = -d
		}
	}
	// linear order (greedy feedback arc set); in and out counts over the groups still in play
	const left: number[] = []
	const right: number[] = []
	const alive = new Uint8Array(n).fill(1)
	const nIn = new Int32Array(n)
	const nOut = new Int32Array(n)
	const sum = new Float64Array(n)
	for (let i = 0; i < n; i++) {
		for (let j = 0; j < n; j++) {
			const v = w[i * n + j]
			if (v > 0) nOut[i]++
			else if (v < 0) nIn[i]++
			sum[i] += v
		}
	}
	const drop = (r: number) => {
		alive[r] = 0
		for (let i = 0; i < n; i++) {
			if (!alive[i]) continue
			const v = w[i * n + r]
			if (v > 0) nOut[i]--
			else if (v < 0) nIn[i]--
			sum[i] -= v
		}
	}
	let remaining = n
	while (remaining > 0) {
		let changed = true
		while (changed) {
			changed = false
			for (let i = 0; i < n; i++) {
				if (!alive[i]) continue
				if (!nIn[i]) {
					left.push(i)
					drop(i)
					remaining--
					changed = true
				} else if (!nOut[i]) {
					right.push(i)
					drop(i)
					remaining--
					changed = true
				}
			}
		}
		if (remaining === 0) break
		let best = -1
		let bestV = -Infinity
		for (let i = 0; i < n; i++) {
			if (alive[i] && sum[i] > bestV) {
				bestV = sum[i]
				best = i
			}
		}
		left.push(best)
		drop(best)
		remaining--
	}
	let order = [...left, ...right.reverse()]
	if (anyMust) {
		// the greedy order can break a must pair to save crossings: keep the greedy order where the must
		// pairs allow it (topological order of the must pairs, earliest greedy rank first)
		const rank = new Int32Array(n)
		order.forEach((i, r) => (rank[i] = r))
		const indeg = new Int32Array(n)
		for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) if (must[i * n + j]) indeg[j]++
		const done = new Uint8Array(n)
		const out: number[] = []
		for (let s = 0; s < n; s++) {
			let pick = -1
			for (let i = 0; i < n; i++) if (!done[i] && !indeg[i] && (pick < 0 || rank[i] < rank[pick])) pick = i
			if (pick < 0) for (let i = 0; i < n; i++) if (!done[i] && (pick < 0 || rank[i] < rank[pick])) pick = i
			done[pick] = 1
			out.push(pick)
			for (let j = 0; j < n; j++) if (must[pick * n + j]) indeg[j]--
		}
		order = out
	}
	// compaction: a group goes right of every earlier group that it should follow, and takes the
	// lowest such track that no earlier conflicting group holds
	let depth = 0
	const used: number[] = []
	for (let oi = 0; oi < n; oi++) {
		const i = order[oi]
		let lb = 0
		used.length = 0
		for (let oj = 0; oj < oi; oj++) {
			const j = order[oj]
			if (conflict[i * n + j]) {
				used.push(V[j].pos)
				if (w[j * n + i] > 0 && V[j].pos + 1 > lb) lb = V[j].pos + 1
			} else if (w[j * n + i] > 0 && V[j].pos > lb) lb = V[j].pos
		}
		let p = lb
		while (used.includes(p)) p++
		V[i].pos = p
		if (p + 1 > depth) depth = p + 1
	}
	ch.depth = depth
}

/** x of every track in a channel (after x0 and x1 are final). */
export function placeChannel(ch: Chan) {
	const center = (ch.x0 + ch.x1) / 2
	for (const G of ch.flat) for (const m of G.members) m.line.x[m.k] = center
	const depth = ch.depth
	const W = ch.x1 - ch.x0
	const s = depth > 1 ? Math.min(10, W / (depth - 1)) : 0
	for (const G of ch.groups) {
		const x = center + (G.pos - (depth - 1) / 2) * s
		for (const m of G.members) m.line.x[m.k] = x
	}
}

/** Route all lines in height: gaps, tracks in the gaps, and the order and `depth` of the tracks in every channel. */
export function routeAll(lines: RLine[], ocs: OC[], chans: Chan[]) {
	// lanes of the layered order first; then the other lines, short ones first, around them
	for (const L of lines) if (L.fgi) chooseGaps(L)
	for (const oc of ocs) {
		for (const g of oc.gaps) {
			if (!g.members.length) continue
			const ms = g.members.slice().sort((a, b) => a.line.frank[a.k] - b.line.frank[b.k])
			let n = 0
			for (let i = 0; i < ms.length; i++) if (!i || ms[i].line.src !== ms[i - 1].line.src) n++
			g.base = n
		}
	}
	const order = lines
		.map((L, i) => [L.ocs.length, i])
		.filter(([, i]) => !lines[i].fgi)
		.sort((a, b) => a[0] - b[0] || a[1] - b[1])
	for (const [, i] of order) chooseGaps(lines[i])
	for (const L of lines) {
		L.chans[0].left.push({ y: L.sy, src: L.src, dst: L.dst, line: L, kc: 0 })
		L.chans[L.ocs.length].right.push({ y: L.ey, src: L.src, dst: L.dst, line: L, kc: L.ocs.length })
	}
	assignTracks(ocs)
	const cardNo = new Map<string, number>()
	const no = (id: string) => {
		let v = cardNo.get(id)
		if (v === undefined) cardNo.set(id, (v = cardNo.size))
		return v
	}
	for (const L of lines) {
		L.si = no(L.src)
		L.di = no(L.dst)
		for (let k = 0; k < L.chans.length; k++) L.chans[k].items.push({ line: L, k })
	}
	for (const ch of chans) assignChannel(ch)
}

export function simplify(points: Pt[]): Pt[] {
	const out: Pt[] = []
	for (const p of points) {
		const q = out[out.length - 1]
		if (q && Math.abs(q[0] - p[0]) < 0.01 && Math.abs(q[1] - p[1]) < 0.01) continue
		out.push(p)
	}
	for (let i = 1; i + 1 < out.length; ) {
		const a = out[i - 1]
		const b = out[i]
		const c = out[i + 1]
		const col = (Math.abs(a[0] - b[0]) < 0.01 && Math.abs(b[0] - c[0]) < 0.01) || (Math.abs(a[1] - b[1]) < 0.01 && Math.abs(b[1] - c[1]) < 0.01)
		if (col) out.splice(i, 1)
		else i++
	}
	return out
}

export function linePoints(L: RLine): Pt[] {
	const pts: Pt[] = [...L.pre, [L.sx, L.sy]]
	const K = L.ocs.length
	for (let k = 0; k <= K; k++) {
		const x = L.x[k]
		pts.push([x, yIn(L, k)], [x, yOut(L, k)])
	}
	pts.push([L.ex, L.ey], ...L.post)
	return simplify(pts)
}
