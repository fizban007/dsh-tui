import type { PendingQuestion, QuestionAnswer, ThinkingMode } from './controller.js'
import type { Picker } from './chrome.js'
import type { ThemePreference } from '../state/preferences.js'
import type {
  BannerStyle, DensityStyle, FooterStyle, TimelineRailMode, TurnRailStyle,
} from './theme.js'

/**
 * Which view owns the bottom rows of the frame: the active picker or approval modal, the
 * `Ctrl+F` search bar, the `/` command menu, the `@` file menu, the `?` help grid, or the
 * plain footer.
 */
export type BottomPanel = 'picker' | 'search' | 'menu' | 'mention' | 'help' | 'footer'

/**
 * One open picker instance, tagged with the generation that identifies the transition that
 * opened it (Round-4 T02).
 *
 * A picker's selected row must be readable before React repaints: a coalesced key chunk
 * (`↓` + Enter in one stdin write) resolves against the instance the arrow just moved. `gen`
 * identifies the transition — a fresh picker object (an open, a step change, a close) gets a
 * new generation and starts on its own first row, while a move or filter edit carries the
 * current generation through.
 */
export type PickerInstance = Picker & { gen: number }

/**
 * One open `user-question/ask` flow: the pending request, which of its questions is being
 * answered, the answers already collected, and the options ticked so far for a multi-select
 * question (Round-5 U17).
 */
export interface QuestionFlow {
  pending: PendingQuestion
  index: number
  answers: QuestionAnswer[]
  checked: string[]
}

/** The row each composer popup (`/` menu, `@` mention) has selected, readable synchronously. */
export interface PopupChoice {
  menu: number
  mention: number
}

/** The approval modal's selected row, keyed by the approval request it belongs to. */
export interface ApprovalChoice {
  id: string | undefined
  index: number
}

/** The approval modal's `v` inspect view: which request it belongs to, open flag and scroll. */
export interface ApprovalInspect {
  id: string | undefined
  open: boolean
  scroll: number
}

/** The turn the double-Esc picker's second step is confirming, readable synchronously. */
export interface RewindChoice {
  turnsBack: number
  text: string
}

/** `Ctrl+F` transcript search: whether the bar is open, its query and the active match. */
export interface SearchState {
  open: boolean
  query: string
  index: number
}

/** Every live preference value, readable synchronously and persisted through `persistPrefs`. */
export interface UiPrefsState {
  theme: ThemePreference
  thinking: ThinkingMode
  mouse: boolean
  expanded: boolean
  rail: TurnRailStyle
  timelineRail: TimelineRailMode
  banner: BannerStyle
  density: DensityStyle
  footer: FooterStyle
}

/**
 * The one synchronous snapshot of every piece of UI state Ink can drive from coalesced
 * stdin chunks before React re-renders.
 *
 * React paints from this snapshot (`useSyncExternalStore`) and every key, paste, mouse event
 * and async picker callback reads and mutates it synchronously, so a coalesced chunk always
 * sees the previous key's result instead of a stale render closure.
 */
export interface UiStoreState {
  /** The composer draft and its caret. */
  input: string
  cursor: number
  popupChoice: PopupChoice
  historyIndex: number | null
  picker: PickerInstance | undefined
  pickerGen: number
  pendingPickerToken: number | null
  pendingPickerSeq: number
  previewTheme: ThemePreference | undefined
  panel: BottomPanel | undefined
  question: QuestionFlow | undefined
  approvalChoice: ApprovalChoice
  approvalInspect: ApprovalInspect
  rewindChoice: RewindChoice | undefined
  search: SearchState
  prefs: UiPrefsState
}

/** The synchronous store contract: `useSyncExternalStore`-compatible reads and writes. */
export interface UiStore {
  /** The live snapshot, synchronously readable from render and from every handler. */
  get(): UiStoreState
  /**
   * Replace (or derive) the snapshot synchronously and notify subscribers. A returned
   * snapshot that is reference-equal to the previous one notifies no listener.
   */
  set(next: UiStoreState | ((prev: UiStoreState) => UiStoreState)): UiStoreState
  /** Shallow-merge a partial snapshot through {@link set}. */
  patch(partial: Partial<UiStoreState>): UiStoreState
  /**
   * Replace the snapshot without notifying subscribers: a render-time reconciliation
   * (the painted `bottomPanel`, an approval-id reset) behaves like a ref write and must not
   * schedule a render of its own.
   */
  setSilent(next: UiStoreState | ((prev: UiStoreState) => UiStoreState)): UiStoreState
  /** Subscribe to snapshot changes; returns the unsubscribe function. */
  subscribe(listener: () => void): () => void
}

/** Create a synchronous UI store seeded with the mount's initial snapshot. */
export function createUiStore(initial: UiStoreState): UiStore {
  let state = initial
  const listeners = new Set<() => void>()
  const apply = (next: UiStoreState | ((prev: UiStoreState) => UiStoreState)): UiStoreState => {
    const resolved = typeof next === 'function' ? next(state) : next
    if (resolved === state) return state
    state = resolved
    return state
  }
  return {
    get(): UiStoreState {
      return state
    },
    set(next): UiStoreState {
      const previous = state
      const updated = apply(next)
      if (updated === previous) return updated
      for (const listener of [...listeners]) listener()
      return updated
    },
    patch(partial): UiStoreState {
      return this.set(prev => ({ ...prev, ...partial }))
    },
    setSilent(next): UiStoreState {
      return apply(next)
    },
    subscribe(listener): () => void {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  }
}
