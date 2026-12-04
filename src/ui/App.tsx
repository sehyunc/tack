import { useEffect, useSyncExternalStore } from 'react'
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
import { PhoneApp, lastBoard, saveLastBoard } from './phone/PhoneApp'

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

/** Phone layout: no tool bar (one finger pans, two fingers zoom). */
const phoneComponents: TLComponents = {
	Toolbar: null,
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
	NavigationPanel: null,
	ZoomMenu: null,
	Minimap: null,
	MenuPanel: null,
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
async function fitOnce(phone = false) {
	const editor = getEditor()
	const b = boardAtom.get()
	if (fitted || !editor || !b) return
	fitted = true
	await settle()
	// Phone: start at readable cards, on the work in progress (else the first open ticket); desktop: fit the board.
	const focus = phone
		? (b.tickets.find((t) => t.status === 'in_progress' || t.status === 'in_review') ??
			b.tickets.find((t) => t.status === 'needs_human') ??
			b.tickets.find((t) => t.status !== 'done'))
		: undefined
	if (focus) await vibApi.zoomToTicket(focus.id, 0.5)
	else fitFrames()
}

/** Phone layout below 768 px viewport width. */
const PHONE_QUERY = '(max-width: 767.98px)'
const phoneMql = typeof window !== 'undefined' ? window.matchMedia(PHONE_QUERY) : null
function subscribePhone(cb: () => void) {
	phoneMql?.addEventListener('change', cb)
	return () => phoneMql?.removeEventListener('change', cb)
}
export function isPhone() {
	return phoneMql?.matches ?? false
}
function usePhone() {
	return useSyncExternalStore(subscribePhone, isPhone)
}

function boardIdFromPath(): string | null {
	const m = /^\/b\/([a-z0-9-]+)\/?$/.exec(location.pathname)
	return m ? m[1] : null
}

const licenseKey = document.querySelector('meta[name="tldraw-license-key"]')?.getAttribute('content') || undefined

/** The tldraw canvas with the board shapes. On the phone it is read-only and starts with the hand tool. */
export function BoardCanvas({ phone }: { phone: boolean }) {
	const onMount = (editor: Editor) => {
		setEditor(editor)
		installGuards(editor)
		editor.updateInstanceState({ isGridMode: false })
		if (phone) editor.setCurrentTool('hand')
		applyLayout()
		void fitOnce(phone)
		return () => {
			setEditor(null)
			// A canvas that mounts again (the viewport crossed 768 px) fits again.
			fitted = false
		}
	}
	return (
		<Tldraw
			licenseKey={licenseKey}
			cameraOptions={cameraOptions}
			shapeUtils={shapeUtils}
			components={phone ? phoneComponents : components}
			assetUrls={assetUrls}
			onMount={onMount}
		/>
	)
}

export function App() {
	const phone = usePhone()
	useBoardFeed()
	return phone ? <PhoneApp /> : <DesktopApp />
}

/** Load the board of the URL and follow live changes (SSE). */
function useBoardFeed() {
	useEffect(() => {
		let es: EventSource | null = null
		let cancelled = false
		;(async () => {
			let id = boardIdFromPath()
			if (!id) {
				const list = (await (await fetch('/api/boards')).json()) as { id: string }[]
				if (!list.length) return
				// "/" shows the first board; on the phone, the board of the last visit when it still exists.
				const last = isPhone() ? lastBoard() : null
				id = last && list.some((b) => b.id === last) ? last : list[0].id
				history.replaceState(history.state, '', `/b/${id}${location.hash}`)
			}
			if (cancelled) return
			if (isPhone()) saveLastBoard(id)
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
				void fitOnce(isPhone())
			})
		})()
		return () => {
			cancelled = true
			es?.close()
		}
	}, [])
}

function DesktopApp() {
	const board = useValue('board', () => boardAtom.get(), [])
	const toast = useValue('toast', () => toastAtom.get(), [])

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
				<BoardCanvas phone={false} />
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
