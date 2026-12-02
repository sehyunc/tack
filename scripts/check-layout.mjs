// Check layout rules L1-L5 on a board file, with and without open parents.
// Usage: node scripts/check-layout.mjs <board.json> [more.json ...]
import fs from 'node:fs'
import { layout } from '../dist-layout/layout.mjs'

const overlap = (a, b) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h
const inside = (a, f) => a.x >= f.x && a.y >= f.y && a.x + a.w <= f.x + f.w && a.y + a.h <= f.y + f.h

function check(board, open) {
	const input = {
		milestones: board.milestones.map((m) => ({ id: m.id })),
		tickets: board.tickets.map((t) => ({ id: t.id, milestone: t.milestone, parent: t.parent, blockers: t.blockers })),
		open,
	}
	const t0 = performance.now()
	const out = layout(input)
	const ms = performance.now() - t0
	const errs = []
	const byId = new Map(board.tickets.map((t) => [t.id, t]))
	const tops = Object.keys(out.cards).filter((id) => !byId.get(id).parent)
	for (let i = 0; i < tops.length; i++)
		for (let j = i + 1; j < tops.length; j++)
			if (overlap(out.cards[tops[i]], out.cards[tops[j]])) errs.push(`L1 overlap ${tops[i]} ${tops[j]}`)
	for (const id of tops) if (!inside(out.cards[id], out.frames[byId.get(id).milestone])) errs.push(`L1 outside frame ${id}`)
	const kids = Object.keys(out.cards).filter((id) => byId.get(id).parent)
	for (const k of kids) if (!inside(out.cards[k], out.cards[byId.get(k).parent])) errs.push(`L1 child outside ${k}`)
	for (let i = 0; i < kids.length; i++)
		for (let j = i + 1; j < kids.length; j++) if (overlap(out.cards[kids[i]], out.cards[kids[j]])) errs.push(`L1 child overlap`)
	const fids = Object.keys(out.frames)
	for (let i = 0; i < fids.length; i++)
		for (let j = i + 1; j < fids.length; j++) if (overlap(out.frames[fids[i]], out.frames[fids[j]])) errs.push(`L1 frame overlap ${fids[i]} ${fids[j]}`)
	const top = (id) => byId.get(id).parent ?? id
	const msEdges = new Set()
	for (const t of board.tickets)
		for (const b of t.blockers) {
			const A = top(b)
			const B = top(t.id)
			if (A === B) continue
			const ma = byId.get(A).milestone
			const mb = byId.get(B).milestone
			if (ma === mb) {
				const a = out.cards[A]
				const bb = out.cards[B]
				if (!(a.x + a.w <= bb.x)) errs.push(`L2 ${A}->${B}`)
			} else msEdges.add(`${ma}>${mb}`)
		}
	for (const e of msEdges) {
		const [ma, mb] = e.split('>')
		if (!(out.frames[ma].x < out.frames[mb].x)) errs.push(`L3 ${ma}->${mb} (if acyclic)`)
	}
	const again = layout(input)
	if (JSON.stringify(again) !== JSON.stringify(out)) errs.push('L4 not deterministic')
	return { out, errs, ms }
}

for (const file of process.argv.slice(2)) {
	const board = JSON.parse(fs.readFileSync(file, 'utf8'))
	const parents = [...new Set(board.tickets.filter((t) => t.parent).map((t) => t.parent))]
	const base = check(board, [])
	console.log(file, 'closed:', base.errs.length ? base.errs : 'ok', `${base.ms.toFixed(2)} ms`)
	for (const p of parents) {
		const r = check(board, [p])
		const pm = board.tickets.find((t) => t.id === p).milestone
		// L5: other frames keep size and column order.
		for (const [m, f] of Object.entries(base.out.frames)) {
			if (m === pm) continue
			const g = r.out.frames[m]
			if (g.w !== f.w || g.h !== f.h) r.errs.push(`L5 frame size ${m}`)
		}
		const order = (out, m) =>
			board.tickets
				.filter((t) => t.milestone === m && !t.parent)
				.map((t) => [t.id, out.cards[t.id]])
				.sort((a, b) => a[1].x - b[1].x || a[1].y - b[1].y)
				.map((x) => x[0])
				.join(',')
		for (const m of Object.keys(base.out.frames)) if (m !== pm && order(base.out, m) !== order(r.out, m)) r.errs.push(`L5 order ${m}`)
		console.log(`  open ${p}:`, r.errs.length ? r.errs : 'ok')
	}
	const all = check(board, parents)
	console.log('  all open:', all.errs.length ? all.errs : 'ok')
}
