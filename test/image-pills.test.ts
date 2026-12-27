import { describe, expect, it } from 'vitest'
import {
  DraftUndoStack, restoreStashedAfterSubmit, stashOrSwapDraft,
  type DraftSnapshot,
} from '../src/core/input.js'
import {
  attachedImagesInDraft, deleteBackwardWithComposerPills, deleteBackwardWithImagePills,
  deleteForwardWithComposerPills, deleteForwardWithImagePills, findImagePills, formatImagePill,
  moveWordBackwardWithImagePills, moveWordForwardWithImagePills, nextCursorWithImagePills,
  prevCursorWithImagePills, pruneUnusedImages, segmentTextWithComposerPills, stripImagePills,
} from '../src/core/paste.js'
import {
  buildPromptContentBlocks, formatImageBadge, type InlineImage,
} from '../src/core/images.js'
import { replayEvents } from '../src/core/replay.js'
import { buildLogLines } from '../src/ui/lines.js'
import { PALETTES } from '../src/ui/theme.js'
import { stateWith } from './support/fixtures.js'

const PNG: InlineImage = {
  mediaType: 'image/png',
  data: 'iVBORw0KGgo=',
  bytes: 42 * 1024,
  label: 'shot.png',
}

const OTHER: InlineImage = {
  mediaType: 'image/webp',
  data: 'UklGRg==',
  bytes: 1536,
}

describe('atomic [Image #N] pills', () => {
  it('recognizes exact store-backed tokens and leaves typed lookalikes as text', () => {
    const store = new Map([[1, PNG]])
    expect(formatImagePill(1)).toBe('[Image #1]')
    expect(findImagePills('look [Image #1] here', store)).toEqual([
      { id: 1, start: 5, end: 15, token: '[Image #1]' },
    ])
    expect(findImagePills('literal [Image #9] and [Image #01]', store)).toEqual([])
    expect(findImagePills('[Image #1]', new Map())).toEqual([])
    expect(segmentTextWithComposerPills('a [Image #1] b', new Map(), store)).toEqual([
      { text: 'a ', isPill: false },
      { text: '[Image #1]', isPill: true, kind: 'image', imageId: 1 },
      { text: ' b', isPill: false },
    ])
  })

  it('removes the pill and drops its stored image on Backspace/Delete, forward and backward', () => {
    const backwardStore = new Map([[1, PNG]])
    const value = 'describe [Image #1]'
    const back = deleteBackwardWithImagePills(value, value.length, backwardStore)
    expect(back).toEqual({ value: 'describe ', position: 'describe '.length })
    expect(backwardStore.has(1)).toBe(false)

    const forwardStore = new Map([[1, PNG]])
    const start = value.indexOf('[Image #1]')
    const forward = deleteForwardWithImagePills(value, start, forwardStore)
    expect(forward).toEqual({ value: 'describe ', position: 'describe '.length })
    expect(forwardStore.has(1)).toBe(false)

    const combinedImages = new Map([[1, PNG]])
    const pasteStore = new Map<number, string>()
    const combined = deleteBackwardWithComposerPills('[Image #1]', 10, pasteStore, combinedImages)
    expect(combined).toEqual({ value: '', position: 0 })
    expect(combinedImages.has(1)).toBe(false)
    expect(deleteForwardWithComposerPills('[Image #1]', 0, pasteStore, new Map([[1, PNG]])))
      .toEqual({ value: '', position: 0 })
  })

  it('skips the whole pill on left/right cursor motion', () => {
    const store = new Map([[1, PNG]])
    const value = `a${formatImagePill(1)}b`
    const start = 1
    const end = 1 + formatImagePill(1).length
    expect(prevCursorWithImagePills(value, end, store)).toBe(start)
    expect(nextCursorWithImagePills(value, start, store)).toBe(end)
    expect(prevCursorWithImagePills(value, start, store)).toBe(0)
    expect(nextCursorWithImagePills(value, end, store)).toBe(value.length)
    const sentence = `hello ${formatImagePill(1)} world`
    expect(moveWordBackwardWithImagePills(sentence, sentence.length, store)).toBe('hello '.length + formatImagePill(1).length + 1)
    expect(moveWordBackwardWithImagePills(sentence, 'hello '.length + formatImagePill(1).length, store)).toBe('hello '.length)
    expect(moveWordForwardWithImagePills(sentence, 'hello '.length, store))
      .toBe('hello '.length + formatImagePill(1).length)
  })

  it('strips tokens for submission and prunes images no longer referenced', () => {
    const store = new Map([[1, PNG], [2, OTHER]])
    const draft = `compare ${formatImagePill(1)} and ${formatImagePill(2)}`
    expect(attachedImagesInDraft(draft, store).map(entry => entry.id)).toEqual([1, 2])
    expect(stripImagePills(draft, store).trim()).toBe('compare  and')
    expect(attachedImagesInDraft('nothing', store)).toEqual([])
    pruneUnusedImages(`only ${formatImagePill(2)}`, store)
    expect([...store.keys()]).toEqual([2])
    pruneUnusedImages('', store)
    expect(store.size).toBe(0)
  })
})

describe('draft snapshots preserve attached images', () => {
  it('undo restores the image map together with the token text', () => {
    const undo = new DraftUndoStack()
    const base: DraftSnapshot = { value: 'hello', cursor: 5 }
    const withImage: DraftSnapshot = { value: 'hello [Image #1]', cursor: 16, images: new Map([[1, PNG]]) }
    undo.record(base)
    undo.record(withImage)
    expect(undo.referencedValues()).toEqual(['hello', 'hello [Image #1]'])
    const restored = undo.undo()
    expect(restored?.value).toBe('hello [Image #1]')
    expect(restored?.images?.get(1)).toBe(PNG)
    expect(undo.undo()).toEqual({ value: 'hello', cursor: 5 })
  })

  it('stash, swap and auto-restore move images with their text', () => {
    const withImage: DraftSnapshot = { value: 'draft [Image #1]', cursor: 16, images: new Map([[1, PNG]]) }
    const stashed = stashOrSwapDraft(undefined, withImage)
    expect(stashed.action).toBe('stashed')
    expect(stashed.stash?.images?.get(1)).toBe(PNG)
    expect(stashed.draft).toEqual({ value: '', cursor: 0 })

    const textDraft: DraftSnapshot = { value: 'plain', cursor: 5 }
    const swapped = stashOrSwapDraft(stashed.stash, textDraft)
    expect(swapped.action).toBe('swapped')
    expect(swapped.stash).toEqual(textDraft)
    expect(swapped.draft.value).toBe('draft [Image #1]')
    expect(swapped.draft.images?.get(1)).toBe(PNG)
    expect(stashOrSwapDraft(stashed.stash, { value: '', cursor: 0 })).toMatchObject({
      action: 'restored',
      draft: { value: 'draft [Image #1]', cursor: 16 },
    })

    const restored = restoreStashedAfterSubmit(stashed.stash, { value: '', cursor: 0 })
    expect(restored.restored).toBe(true)
    expect(restored.draft.images?.get(1)).toBe(PNG)
    expect(restored.stash).toBeUndefined()
  })
})

describe('image badges, wire content blocks, transcript and replay', () => {
  it('formats compact badges and the exact session/query image block shape', () => {
    expect(formatImageBadge(1, PNG)).toBe('[Image #1 · shot.png · PNG · 42 KB]')
    expect(formatImageBadge(2, { mediaType: 'image/png', bytes: 43008 })).toBe('[Image #2 · PNG · 42 KB]')
    const textAndImage = buildPromptContentBlocks('describe', [{ ...PNG, id: 1 }])
    expect(textAndImage).toEqual([
      { type: 'text', text: 'describe' },
      { type: 'image', data: PNG.data, mimeType: 'image/png', name: 'shot.png' },
    ])
    const imageOnly = buildPromptContentBlocks('', [{ ...PNG, id: 1 }])
    expect(imageOnly).toEqual([
      { type: 'image', data: PNG.data, mimeType: 'image/png', name: 'shot.png' },
    ])
    const unlabeled = buildPromptContentBlocks('', [{ mediaType: 'image/webp', data: 'x', bytes: 10 }])
    expect(unlabeled).toEqual([
      { type: 'image', data: 'x', mimeType: 'image/webp', name: 'clipboard.webp' },
    ])
  })

  it('renders concise image badges in a user turn', () => {
    const state = stateWith([
      { id: 1, kind: 'user', text: 'describe', images: [{ id: 1, mediaType: 'image/png', bytes: 42 * 1024, label: 'shot.png' }] },
    ])
    const text = buildLogLines(state, 80, false, PALETTES.dark)
      .map(line => line.spans.map(span => span.text).join(''))
      .join('\n')
    expect(text).toContain('describe')
    expect(text).toContain('[Image #1 · shot.png · PNG · 42 KB]')

    const imageOnly = buildLogLines(stateWith([
      { id: 1, kind: 'user', text: '', images: [{ id: 1, mediaType: 'image/png', bytes: 42 * 1024 }] },
    ]), 80, false, PALETTES.dark)
      .map(line => line.spans.map(span => span.text).join(''))
      .join('\n')
    expect(imageOnly).toContain('[Image #1 · PNG · 42 KB]')
  })

  it('replays user/message image blocks as image metadata beside text', () => {
    const raw = Buffer.from([1, 2, 3, 4, 5])
    const replayed = replayEvents([
      {
        type: 'user/message',
        data: {
          source: { kind: 'user' },
          content: [
            { type: 'text', text: 'look at this' },
            { type: 'image', mimeType: 'image/png', data: raw.toString('base64'), name: 'shot.png' },
          ],
        },
      },
    ], () => 1)
    const user = replayed.items.find(item => item.kind === 'user')
    expect(user).toMatchObject({ kind: 'user', text: 'look at this' })
    if (user?.kind === 'user') {
      expect(user.images).toEqual([
        { id: 1, mediaType: 'image/png', bytes: raw.length, label: 'shot.png' },
      ])
    }
  })
})
