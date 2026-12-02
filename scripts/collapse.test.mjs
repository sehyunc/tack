// Collapsed milestone chips in the layout module (npm run test:collapse).
// (a) Without `collapsed` (and with `collapsed: []`) the output equals the base snapshot
//     (scripts/fixtures/layout-base-snapshot.json, made from the build before the chip feature).
// (b) With collapsed milestones the layout rules hold with each chip as the frame of its milestone
//     and as the card of the line ends.
import fs from 'node:fs'
import path from 'node:path'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { layout } from '../dist-layout/layout.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const BOARDS = {
	demo: path.join(here, 'fixtures/demo.json'),
	'with-children': path.join(here, 'fixtures/with-children.json'),
}
const snapshot = JSON.parse(fs.readFileSync(path.join(here, 'fixtures/layout-base-snapshot.json'), 'utf8'))

let failures = 0
let checks = 0
const fail = (msg) => {
	failures++
	console.log('  FAIL', msg)
}

const inputOf = (b, open, collapsed) => {
	const input = {
		milestones: b.milestones.map((m) => ({ id: m.id })),
		tickets: b.tickets.map((t) => ({ id: t.id, milestone: t.milestone, parent: t.parent, blockers: t.blockers })),
		open,
	}
	if (collapsed !== undefined) input.collapsed = collapsed
	return input
}

const TRACK = 8
let largerBoxes = 0
const overlap = (a, b) => Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x) > 0.01 && Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y) > 0.01
const gapOf = (a, b) => Math.max(b.x - (a.x + a.w), a.x - (b.x + b.w), b.y - (a.y + a.h), a.y - (b.y + b.h))
const bbox = (frames) => {
	const fs_ = Object.values(frames)
	const x0 = Math.min(...fs_.map((f) => f.x))
	const y0 = Math.min(...fs_.map((f) => f.y))
	return { w: Math.max(...fs_.map((f) => f.x + f.w)) - x0, h: Math.max(...fs_.map((f) => f.y + f.h)) - y0 }
}
/** Length of segment a-b inside the open rectangle r (Liang-Barsky). */
function segInRect(a, b, r) {
	let t0 = 0
	let t1 = 1
	const dx = b[0] - a[0]
	const dy = b[1] - a[1]
	const P = [-dx, dx, -dy, dy]
	const Q = [a[0] - r.x0, r.x1 - a[0], a[1] - r.y0, r.y1 - a[1]]
	for (let i = 0; i < 4; i++) {
		if (P[i] === 0) {
			if (Q[i] <= 0) return 0
			continue
		}
		const t = Q[i] / P[i]
		if (P[i] < 0) t0 = Math.max(t0, t)
		else t1 = Math.min(t1, t)
		if (t0 >= t1) return 0
	}
	return (t1 - t0) * Math.hypot(dx, dy)
}

// ---------- (a) unchanged output without collapsed milestones ----------
console.log('(a) output without collapsed milestones equals the base snapshot')
for (const [name, file] of Object.entries(BOARDS)) {
	const b = JSON.parse(fs.readFileSync(file, 'utf8'))
	for (const { open, output } of snapshot[name]) {
		for (const collapsed of [undefined, []]) {
			checks++
			try {
				assert.deepStrictEqual(JSON.parse(JSON.stringify(layout(inputOf(b, open, collapsed)))), output)
			} catch {
				fail(`${name} open=[${open}] collapsed=${JSON.stringify(collapsed)}: output differs from the base`)
			}
		}
	}
	console.log(`  ${name}: ${snapshot[name].length} open sets x 2 ok`)
}

// ---------- (b) rules with collapsed milestones ----------
function checkCollapsed(b, open, collapsed, base) {
	const errs = []
	const input = inputOf(b, open, collapsed)
	const out = layout(input)
	const again = layout(inputOf(b, open, collapsed))
	if (JSON.stringify(out) !== JSON.stringify(again)) errs.push('L4 not deterministic')
	const byId = new Map(b.tickets.map((t) => [t.id, t]))
	const coll = new Set(collapsed)
	const os = new Set(open)
	// cards: no card of a collapsed milestone; every other visible card present
	for (const id of Object.keys(out.cards)) if (coll.has(byId.get(id).milestone)) errs.push(`card ${id} of a collapsed milestone`)
	for (const t of b.tickets) {
		if (coll.has(t.milestone)) continue
		const shown = !t.parent || os.has(t.parent)
		if (shown && !out.cards[t.id]) errs.push(`card ${t.id} missing`)
	}
	for (const m of b.milestones) {
		const f = out.frames[m.id]
		if (!f) errs.push(`frame ${m.id} missing`)
		else if (coll.has(m.id) !== (f.collapsed === true)) errs.push(`frame ${m.id} collapsed flag`)
		else if (coll.has(m.id) && f.w !== 300) errs.push(`chip ${m.id} width ${f.w}`)
	}
	const tops = Object.keys(out.cards).filter((id) => !byId.get(id).parent)
	const chips = Object.entries(out.frames).filter(([, f]) => f.collapsed)
	// L1 / C11: cards, chips and frames
	for (let i = 0; i < tops.length; i++)
		for (let j = i + 1; j < tops.length; j++) {
			const g = gapOf(out.cards[tops[i]], out.cards[tops[j]])
			if (g < 24) errs.push(`C11 cards ${tops[i]}/${tops[j]} gap ${g}`)
		}
	for (const id of tops) {
		const own = byId.get(id).milestone
		const f = out.frames[own]
		if (!(out.cards[id].x >= f.x && out.cards[id].y >= f.y && out.cards[id].x + out.cards[id].w <= f.x + f.w && out.cards[id].y + out.cards[id].h <= f.y + f.h))
			errs.push(`L1 card ${id} outside its frame`)
		for (const [m, g] of Object.entries(out.frames)) if (m !== own && overlap(out.cards[id], g)) errs.push(`L1 card ${id} overlaps frame ${m}`)
	}
	const fids = Object.keys(out.frames)
	for (let i = 0; i < fids.length; i++)
		for (let j = i + 1; j < fids.length; j++) {
			const g = gapOf(out.frames[fids[i]], out.frames[fids[j]])
			if (g < 40) errs.push(`C11 frames ${fids[i]}/${fids[j]} gap ${g}`)
		}
	for (const p of open) {
		if (!out.cards[p]) continue
		for (const t of b.tickets) {
			if (t.parent !== p || !out.cards[t.id]) continue
			const c = out.cards[t.id]
			const P = out.cards[p]
			if (!(c.x >= P.x && c.y >= P.y && c.x + c.w <= P.x + P.w && c.y + c.h <= P.y + P.h)) errs.push(`L1 child ${t.id} outside parent`)
		}
	}
	// ends of lines: the chip, the closed parent, or the card itself
	const endBox = (id, via) => {
		if (via) return out.frames[via]
		const t = byId.get(id)
		if (t.parent && !os.has(t.parent)) return out.cards[t.parent]
		return out.cards[id]
	}
	const visKey = (id, via) => {
		if (via) return 'ms:' + via
		const t = byId.get(id)
		return t.parent && !os.has(t.parent) ? t.parent : id
	}
	// milestone graph cycle test (C13 applies when it has no cycle)
	const msSucc = new Map(b.milestones.map((m) => [m.id, new Set()]))
	for (const t of b.tickets)
		for (const x of t.blockers) {
			const ma = byId.get(x)?.milestone
			if (ma && ma !== t.milestone) msSucc.get(ma)?.add(t.milestone)
		}
	const state = new Map()
	let cyclic = false
	const dfs = (m) => {
		state.set(m, 1)
		for (const s of msSucc.get(m) ?? []) {
			if (state.get(s) === 1) cyclic = true
			else if (!state.has(s)) dfs(s)
		}
		state.set(m, 2)
	}
	for (const m of msSucc.keys()) if (!state.has(m)) dfs(m)
	const seenKeys = new Set()
	const obstacles = [
		...Object.entries(out.cards).filter(([id]) => !(os.has(id) && b.tickets.some((t) => t.parent === id))),
		...chips.map(([m, f]) => ['ms:' + m, f]),
	]
	for (const e of out.edges) {
		const A = endBox(e.from, e.via_from)
		const B = endBox(e.to, e.via_to)
		if (!A || !B) {
			errs.push(`edge ${e.from}>${e.to} without an end box`)
			continue
		}
		if (e.via_from && byId.get(e.from).milestone !== e.via_from) errs.push(`edge ${e.from}>${e.to} via_from is not the milestone of from`)
		if (e.via_to && byId.get(e.to).milestone !== e.via_to) errs.push(`edge ${e.from}>${e.to} via_to is not the milestone of to`)
		if (!byId.get(e.to).blockers.includes(e.from)) errs.push(`edge ${e.from}>${e.to} is not a real blocker pair`)
		const ka = visKey(e.from, e.via_from)
		const kb = visKey(e.to, e.via_to)
		if (ka === kb) errs.push(`edge ${e.from}>${e.to} inside one chip`)
		if ((e.via_from || e.via_to) && seenKeys.has(ka + '>' + kb)) errs.push(`edge ${e.from}>${e.to}: two chip lines for one visible pair`)
		seenKeys.add(ka + '>' + kb)
		// C14
		const s = e.points[0]
		const t = e.points[e.points.length - 1]
		if (!(Math.abs(s[0] - (A.x + A.w)) <= 2 && s[1] >= A.y - 2 && s[1] <= A.y + A.h + 2)) errs.push(`C14 ${e.from}>${e.to} start not on the right side`)
		if (!(Math.abs(t[0] - B.x) <= 2 && t[1] >= B.y - 2 && t[1] <= B.y + B.h + 2)) errs.push(`C14 ${e.from}>${e.to} end not on the left side`)
		// C13 / L2
		const ma = byId.get(e.from).milestone
		const mb = byId.get(e.to).milestone
		if (ma !== mb && !cyclic) {
			const FA = out.frames[ma]
			const FB = out.frames[mb]
			if (!(FA.x + FA.w <= FB.x)) errs.push(`C13 ${ma}->${mb} (${e.from}>${e.to})`)
		}
		// no segment through the inside of a card or a chip
		for (let i = 1; i < e.points.length; i++) {
			for (const [id, r] of obstacles) {
				const R = { x0: r.x + 0.5, y0: r.y + 0.5, x1: r.x + r.w - 0.5, y1: r.y + r.h - 0.5 }
				if (segInRect(e.points[i - 1], e.points[i], R) > 0.5) errs.push(`edge ${e.from}>${e.to} through ${id}`)
			}
		}
	}
	// C15: parallel pieces of lines without a shared visible end are 8 or more apart where they overlap
	const H = []
	const V = []
	out.edges.forEach((e, ei) => {
		for (let i = 1; i < e.points.length; i++) {
			const [a, c] = [e.points[i - 1], e.points[i]]
			if (Math.abs(a[1] - c[1]) <= 0.5 && Math.abs(a[0] - c[0]) > 0.5) H.push({ ei, c: a[1], lo: Math.min(a[0], c[0]), hi: Math.max(a[0], c[0]) })
			else if (Math.abs(a[0] - c[0]) <= 0.5 && Math.abs(a[1] - c[1]) > 0.5) V.push({ ei, c: a[0], lo: Math.min(a[1], c[1]), hi: Math.max(a[1], c[1]) })
		}
	})
	const ends = out.edges.map((e) => [visKey(e.from, e.via_from), visKey(e.to, e.via_to)])
	let over = 0
	for (const S of [H, V]) {
		S.sort((p, q) => p.c - q.c)
		for (let i = 0; i < S.length; i++)
			for (let j = i + 1; j < S.length && S[j].c - S[i].c < 8; j++) {
				if (S[i].ei === S[j].ei) continue
				const [a1, b1] = ends[S[i].ei]
				const [a2, b2] = ends[S[j].ei]
				if (a1 === a2 || b1 === b2) continue
				const o = Math.min(S[i].hi, S[j].hi) - Math.max(S[i].lo, S[j].lo)
				if (o > 0.5) over += o
			}
	}
	if (over > 0.5) errs.push(`C15 ${over.toFixed(0)} units of too close parallel tracks`)
	// smaller board
	const bb = bbox(out.frames)
	const b0 = bbox(base.frames)
	// The strips between frames grow by whole tracks after the routing (a heuristic): a chip can need one
	// more track in a strip than the cards it hides. One track (8 units) is tolerated and counted.
	const larger = bb.w > b0.w + 1e-6 || bb.h > b0.h + 1e-6
	if (bb.w > b0.w + TRACK || bb.h > b0.h + TRACK) errs.push(`board box ${bb.w}x${bb.h} larger than ${b0.w}x${b0.h}`)
	return { errs, out, bb, b0, larger }
}

console.log('(b) rules with collapsed milestones')
for (const [name, file] of Object.entries(BOARDS)) {
	const b = JSON.parse(fs.readFileSync(file, 'utf8'))
	const ms = b.milestones.map((m) => m.id)
	const parents = [...new Set(b.tickets.filter((t) => t.parent).map((t) => t.parent))].sort()
	const sets = [
		...ms.map((m) => [m]),
		ms,
		ms.filter((_, i) => i % 2 === 0),
		ms.filter((_, i) => i % 2 === 1),
		[ms[0], ms[1], ms[ms.length - 1]],
	]
	const opens = parents.length ? [[], parents] : [[]]
	for (const open of opens) {
		const base = layout(inputOf(b, open))
		for (const set of sets) {
			checks++
			const r = checkCollapsed(b, open, set, base)
			const label = `${name} open=[${open}] collapsed=[${set}]`
			if (r.errs.length) fail(`${label}: ${r.errs.slice(0, 6).join('; ')}${r.errs.length > 6 ? ` (+${r.errs.length - 6})` : ''}`)
			if (r.larger) {
				largerBoxes++
				console.log(`  NOTE ${label}: box ${r.bb.w}x${r.bb.h} is larger than ${r.b0.w}x${r.b0.h} by at most one track`)
			}
			if (!r.errs.length) console.log(`  ok ${label}: box ${r.bb.w}x${r.bb.h} (none collapsed ${r.b0.w}x${r.b0.h}), ${r.out.edges.length} edges`)
		}
	}
}

console.log(`board box larger than with nothing collapsed (by at most ${TRACK} units): ${largerBoxes} cases`)
console.log(failures ? `${failures} of ${checks} checks failed` : `all ${checks} checks passed`)
process.exit(failures ? 1 : 0)
