import { useEffect } from 'react'
import {
	DefaultToolbar,
	Editor,
	HandToolbarItem,
	SelectToolbarItem,
	TLComponents,
	Tldraw,
	useValue,
} from 'tldraw'
import { getAssetUrlsByImport } from '@tldraw/assets/imports.vite'
import { Board } from '../shared/model'
import { CardShapeUtil, EdgeShapeUtil, MilestoneShapeUtil } from './shapes'
import { applyLayout, fitFrames, installGuards, settle, vibApi } from './actions'
import { boardAtom, collapsedAtom, contextOpenAtom, getEditor, loadCollapsed, pointerInCanvasAtom, setEditor, toastAtom } from './state'
import { LeftRail } from './LeftRail'
import { RightRail } from './RightRail'

const shapeUtils = [CardShapeUtil, MilestoneShapeUtil, EdgeShapeUtil]
const assetUrls = getAssetUrlsByImport()
// Default steps plus lower ones, so a large board still fits in the canvas.
const cameraOptions = { zoomSteps: [0.02, 0.05, 0.1, 0.25, 0.5, 1, 2, 4, 8] }

function Toolbar() {
	return (
		<DefaultToolbar>
			<SelectToolbarItem />
			<HandToolbarItem />
		</DefaultToolbar>
	)
}

const components: TLComponents = {
	Toolbar,
	MainMenu: null,
	PageMenu: null,
	StylePanel: null,
	ActionsMenu: null,
	QuickActions: null,
	HelpMenu: null,
	DebugMenu: null,
	DebugPanel: null,
	SharePanel: null,
	ContextMenu: null,
	KeyboardShortcutsDialog: null,
	HelperButtons: null,
}

declare global {
	interface Window {
		__vib: typeof vibApi
	}
}
window.__vib = vibApi

let fitted = false
async function fitOnce() {
	const editor = getEditor()
	if (fitted || !editor || !boardAtom.get()) return
	fitted = true
	await settle()
	fitFrames()
}

function boardIdFromPath(): string | null {
	const m = /^\/b\/([a-z0-9-]+)\/?$/.exec(location.pathname)
	return m ? m[1] : null
}

const licenseKey = document.querySelector('meta[name="tldraw-license-key"]')?.getAttribute('content') || undefined

export function App() {
	const board = useValue('board', () => boardAtom.get(), [])
	const toast = useValue('toast', () => toastAtom.get(), [])

	// Load the board and follow live changes (SSE).
	useEffect(() => {
		let es: EventSource | null = null
		let cancelled = false
		;(async () => {
			let id = boardIdFromPath()
			if (!id) {
				const list = (await (await fetch('/api/boards')).json()) as { id: string }[]
				if (!list.length) return
				id = list[0].id
				history.replaceState(null, '', `/b/${id}`)
			}
			if (cancelled) return
			es = new EventSource(`/api/boards/${id}/events`)
			let first = true
			es.addEventListener('board', (ev) => {
				const b = JSON.parse((ev as MessageEvent).data) as Board
				if (first) {
					// Collapsed milestones of this board from the last visit (default: none).
					first = false
					const ms = new Set(b.milestones.map((m) => m.id))
					collapsedAtom.set(new Set(loadCollapsed(b.id).filter((m) => ms.has(m))))
				}
				boardAtom.set(b)
				applyLayout()
				void fitOnce()
			})
		})()
		return () => {
			cancelled = true
			es?.close()
		}
	}, [])

	// Escape outside the canvas also clears the selection (B3).
	useEffect(() => {
		const onKey = (e: KeyboardEvent) => {
			if (e.key !== 'Escape') return
			if (contextOpenAtom.get()) {
				contextOpenAtom.set(null)
				return
			}
			getEditor()?.selectNone()
		}
		window.addEventListener('keydown', onKey)
		return () => window.removeEventListener('keydown', onKey)
	}, [])

	useEffect(() => {
		document.title = board ? `tack · ${board.name}` : 'tack'
	}, [board?.name])

	const onMount = (editor: Editor) => {
		setEditor(editor)
		installGuards(editor)
		editor.updateInstanceState({ isGridMode: false })
		applyLayout()
		void fitOnce()
		return () => setEditor(null)
	}

	return (
		<div className="vib-app">
			<LeftRail />
			<main
				className="vib-canvas"
				onPointerEnter={() => pointerInCanvasAtom.set(true)}
				onPointerMove={() => {
					if (!pointerInCanvasAtom.get()) pointerInCanvasAtom.set(true)
				}}
				onPointerLeave={() => pointerInCanvasAtom.set(false)}
			>
				<div className="vib-topbar">
					<svg className="vib-topbar__icon" width="16" height="16" viewBox="0 0 16 16" aria-hidden>
						<rect x="2" y="3" width="12" height="10" rx="2" fill="none" stroke="currentColor" strokeWidth="1.4" />
						<path d="M6 3v10" stroke="currentColor" strokeWidth="1.4" />
					</svg>
					<span className="vib-topbar__name">{board?.name ?? '…'}</span>
					<span className="vib-topbar__meta">{board ? `${board.tickets.length} issues` : ''}</span>
					<span className="vib-topbar__saved">
						<span className="vib-dot vib-dot--sm" style={{ background: '#c7c7cc' }} /> Saved
					</span>
					<svg className="vib-topbar__icon" width="16" height="16" viewBox="-1 -1 16 16" aria-hidden>
						<circle cx="7" cy="3" r="1.2" fill="currentColor" />
						<circle cx="7" cy="7" r="1.2" fill="currentColor" />
						<circle cx="7" cy="11" r="1.2" fill="currentColor" />
					</svg>
				</div>
				<div className="vib-topright">
					<span className="vib-avatar vib-avatar--lg">S</span>
					<button
						className="vib-copylink"
						onClick={() => void navigator.clipboard?.writeText(location.href).catch(() => undefined)}
					>
						Copy link
					</button>
				</div>
				<Tldraw licenseKey={licenseKey} cameraOptions={cameraOptions} shapeUtils={shapeUtils} components={components} assetUrls={assetUrls} onMount={onMount} />
				{toast && (
					<div className={`vib-toast vib-toast--${toast.kind}`} role="status" data-testid="toast">
						{toast.text}
					</div>
				)}
			</main>
			<RightRail />
		</div>
	)
}
