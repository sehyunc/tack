// A small Markdown renderer (bundled, no network): headings, paragraphs, bullet and numbered
// lists, block quotes, fenced code, rules, and inline bold, italic, code spans and links.
// It builds React elements only, so no raw HTML from the text reaches the page.

import { ReactNode } from 'react'

const INLINE =
	/(`+)([\s\S]*?[^`])\1(?!`)|\*\*([^\s*][\s\S]*?)\*\*|__([^\s_][\s\S]*?)__|\*([^\s*][^*]*?)\*|(?<![\w])_([^\s_][^_]*?)_(?![\w])|\[([^\]]+)\]\(([^)\s]+)\)|(https?:\/\/[^\s<>)\]]+)|\\([\\`*_{}[\]()#+\-.!>|])/g

const safeUrl = (u: string) => /^(https?:|mailto:|#|\/)/i.test(u)

export function inline(text: string, keyBase = 'i'): ReactNode[] {
	const out: ReactNode[] = []
	let last = 0
	let n = 0
	for (const m of text.matchAll(INLINE)) {
		const at = m.index ?? 0
		if (at > last) out.push(text.slice(last, at))
		const key = `${keyBase}${n++}`
		if (m[2] !== undefined) out.push(<code key={key}>{m[2].trim()}</code>)
		else if (m[3] !== undefined || m[4] !== undefined) out.push(<strong key={key}>{inline((m[3] ?? m[4])!, key)}</strong>)
		else if (m[5] !== undefined || m[6] !== undefined) out.push(<em key={key}>{inline((m[5] ?? m[6])!, key)}</em>)
		else if (m[7] !== undefined) {
			if (safeUrl(m[8])) {
				out.push(
					<a key={key} href={m[8]} target="_blank" rel="noreferrer noopener">
						{inline(m[7], key)}
					</a>,
				)
			} else out.push(m[0])
		} else if (m[9] !== undefined) {
			out.push(
				<a key={key} href={m[9]} target="_blank" rel="noreferrer noopener">
					{m[9]}
				</a>,
			)
		} else if (m[10] !== undefined) out.push(m[10])
		last = at + m[0].length
	}
	if (last < text.length) out.push(text.slice(last))
	return out
}

const BULLET = /^(\s*)([-*+])\s+(.*)$/
const NUMBER = /^(\s*)(\d+)[.)]\s+(.*)$/

export function Markdown({ text }: { text: string }) {
	const lines = text.replace(/\r\n?/g, '\n').split('\n')
	const blocks: ReactNode[] = []
	let i = 0
	let k = 0
	const startsBlock = (l: string) =>
		/^\s*(#{1,6}\s|```|>\s?|[-*+]\s|\d+[.)]\s|(-{3,}|\*{3,}|_{3,})\s*$)/.test(l)
	while (i < lines.length) {
		const line = lines[i]
		if (!line.trim()) {
			i++
			continue
		}
		const key = `b${k++}`
		const fence = /^\s*```(.*)$/.exec(line)
		if (fence) {
			const body: string[] = []
			i++
			while (i < lines.length && !/^\s*```\s*$/.test(lines[i])) body.push(lines[i++])
			i++
			blocks.push(
				<pre key={key}>
					<code>{body.join('\n')}</code>
				</pre>,
			)
			continue
		}
		const h = /^\s*(#{1,6})\s+(.*?)\s*#*\s*$/.exec(line)
		if (h) {
			const level = Math.min(h[1].length + 2, 6)
			const Tag = `h${level}` as 'h3'
			blocks.push(<Tag key={key}>{inline(h[2], key)}</Tag>)
			i++
			continue
		}
		if (/^\s*(-{3,}|\*{3,}|_{3,})\s*$/.test(line)) {
			blocks.push(<hr key={key} />)
			i++
			continue
		}
		if (/^\s*>/.test(line)) {
			const body: string[] = []
			while (i < lines.length && /^\s*>/.test(lines[i])) body.push(lines[i++].replace(/^\s*>\s?/, ''))
			blocks.push(<blockquote key={key}>{inline(body.join(' '), key)}</blockquote>)
			continue
		}
		if (BULLET.test(line) || NUMBER.test(line)) {
			const ordered = NUMBER.test(line) && !BULLET.test(line)
			const items: ReactNode[] = []
			while (i < lines.length) {
				const m = (ordered ? NUMBER : BULLET).exec(lines[i])
				if (!m) break
				const depth = Math.min(Math.floor(m[1].replace(/\t/g, '  ').length / 2), 3)
				items.push(
					<li key={`l${i}`} style={depth ? { marginLeft: depth * 16 } : undefined}>
						{inline(m[3], `l${i}`)}
					</li>,
				)
				i++
			}
			blocks.push(ordered ? <ol key={key}>{items}</ol> : <ul key={key}>{items}</ul>)
			continue
		}
		const para: string[] = [line.trim()]
		i++
		while (i < lines.length && lines[i].trim() && !startsBlock(lines[i])) para.push(lines[i++].trim())
		blocks.push(<p key={key}>{inline(para.join(' '), key)}</p>)
	}
	return <div className="vib-md">{blocks}</div>
}
