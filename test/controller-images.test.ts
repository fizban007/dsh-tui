import { describe, expect, it } from 'vitest'
import type { PromptImage } from '../src/core/images.js'
import { SessionController } from '../src/ui/controller.js'
import { FLARE_BRIDGE_METHODS, makeFakeConnection as fakeConnection } from './support/fixtures.js'

const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d])
const IMAGE: PromptImage = {
  id: 1,
  mediaType: 'image/png',
  data: PNG_BYTES.toString('base64'),
  bytes: PNG_BYTES.length,
  label: 'shot.png',
}

const flush = async (): Promise<void> => { await new Promise(resolve => { setImmediate(resolve) }) }
const until = async (ready: () => boolean): Promise<void> => {
  const deadline = Date.now() + 10_000
  while (Date.now() < deadline && !ready()) await flush()
  await flush()
}

describe('SessionController image contentBlocks', () => {
  it('submits text + images in the exact exec wire shape and records badges', async () => {
    const { connection, calls } = fakeConnection()
    const controller = new SessionController(connection)
    const sessionId = controller.getSnapshot().sessionId
    await controller.submit('describe', true, undefined, [IMAGE])
    const queries = calls.filter(call => call[0] === 'session/query').map(call => call[1])
    expect(queries).toEqual([{
      sessionId,
      contentBlocks: [
        { type: 'text', text: 'describe' },
        { type: 'image', data: IMAGE.data, mimeType: 'image/png', name: 'shot.png' },
      ],
    }])
    const user = controller.getSnapshot().items.find(item => item.kind === 'user')
    expect(user).toMatchObject({
      kind: 'user',
      text: 'describe',
      images: [{ id: 1, mediaType: 'image/png', bytes: PNG_BYTES.length, label: 'shot.png' }],
    })
    // The rendered turn carries the concise badge, not a raw base64 payload.
    expect(JSON.stringify(user)).not.toContain(IMAGE.data)
  })

  it('submits an image-only turn with just the image block', async () => {
    const { connection, calls } = fakeConnection()
    const controller = new SessionController(connection)
    const sessionId = controller.getSnapshot().sessionId
    await controller.submit('   ', true, undefined, [IMAGE])
    const queries = calls.filter(call => call[0] === 'session/query').map(call => call[1])
    expect(queries).toEqual([{
      sessionId,
      contentBlocks: [
        { type: 'image', data: IMAGE.data, mimeType: 'image/png', name: 'shot.png' },
      ],
    }])
    const user = controller.getSnapshot().items.find(item => item.kind === 'user')
    expect(user).toMatchObject({
      kind: 'user',
      text: '',
      images: [{ id: 1, mediaType: 'image/png', bytes: PNG_BYTES.length, label: 'shot.png' }],
    })
  })

  it('queues attached images while busy and sends them when the queue drains', async () => {
    const { connection, notify, calls } = fakeConnection()
    const controller = new SessionController(connection)
    const sessionId = controller.getSnapshot().sessionId
    await controller.submit('first')
    notify('session.status', { sessionId, status: 'running' })
    expect(controller.enqueuePrompt('next', [IMAGE])).toBe(true)
    expect(controller.getSnapshot().queuedPrompts).toEqual(['next [Image #1 · shot.png · PNG · 12 B]'])
    await flush()
    expect(calls.filter(call => call[0] === 'session/query')).toHaveLength(1)

    notify('session.event', { sessionId, event: { type: 'turn/end', data: { reason: { kind: 'completed' } } } })
    notify('session.status', { sessionId, status: 'idle' })
    await until(() => calls.filter(call => call[0] === 'session/query').length >= 2)
    const queries = calls.filter(call => call[0] === 'session/query').map(call => call[1])
    expect(queries[1]).toEqual({
      sessionId,
      contentBlocks: [
        { type: 'text', text: 'next' },
        { type: 'image', data: IMAGE.data, mimeType: 'image/png', name: 'shot.png' },
      ],
    })
    expect(controller.getSnapshot().queuedPrompts).toEqual([])
    expect(controller.getSnapshot().items.some(item =>
      item.kind === 'user' && item.text === 'next' && (item.images?.length ?? 0) === 1)).toBe(true)
  })

  it('pops a queued image prompt with its images and clears them on /new', async () => {
    const { connection, notify, calls } = fakeConnection({
      'session/set-config': (params: any) => ({
        selection: { provider: params.provider ?? 'flare', model: params.model ?? 'local-model' },
      }),
    })
    const controller = new SessionController(connection)
    const sessionId = controller.getSnapshot().sessionId
    await controller.submit('first')
    notify('session.status', { sessionId, status: 'running' })
    expect(controller.enqueuePrompt('with image', [IMAGE])).toBe(true)
    const popped = controller.popQueuedPromptEntry()
    expect(popped).toEqual({ text: 'with image', images: [IMAGE] })
    expect(controller.popQueuedPrompt()).toBeUndefined()

    expect(controller.enqueuePrompt('queued image', [IMAGE])).toBe(true)
    expect(controller.getSnapshot().queuedPrompts).toEqual(['queued image [Image #1 · shot.png · PNG · 12 B]'])
    notify('session.event', { sessionId, event: { type: 'turn/end', data: { reason: { kind: 'aborted' } } } })
    notify('session.status', { sessionId, status: 'idle' })
    await controller.newSession()
    expect(controller.getSnapshot().queuedPrompts).toEqual([])
    await flush()
    expect(calls.filter(call => call[0] === 'session/query')).toHaveLength(1)
  })

  it('projects an image-only queued follow-up as its badge while popping the exact entry', async () => {
    const { connection, notify } = fakeConnection()
    const controller = new SessionController(connection)
    const sessionId = controller.getSnapshot().sessionId
    await controller.submit('first')
    notify('session.status', { sessionId, status: 'running' })
    expect(controller.enqueuePrompt('', [IMAGE])).toBe(true)
    expect(controller.getSnapshot().queuedPrompts).toEqual(['[Image #1 · shot.png · PNG · 12 B]'])
    expect(controller.popQueuedPromptEntry()).toEqual({ text: '', images: [IMAGE] })
    expect(controller.getSnapshot().queuedPrompts).toEqual([])
  })

  it('supports images on a steer through the exact contentBlocks shape', async () => {
    const { connection, notify, calls } = fakeConnection({}, {
      methods: [...FLARE_BRIDGE_METHODS, 'session/steer'],
    })
    const controller = new SessionController(connection)
    const sessionId = controller.getSnapshot().sessionId
    await controller.submit('first')
    notify('session.status', { sessionId, status: 'running' })
    await controller.steer('focus on the image', [IMAGE])
    const steer = calls.find(call => call[0] === 'session/steer')
    expect(steer?.[1]).toEqual({
      sessionId,
      contentBlocks: [
        { type: 'text', text: 'focus on the image' },
        { type: 'image', data: IMAGE.data, mimeType: 'image/png', name: 'shot.png' },
      ],
    })
  })

  it('surfaces a server image-block rejection cleanly without crashing', async () => {
    const { connection } = fakeConnection({
      'session/query': () => { throw new Error('image blocks unsupported') },
    })
    const controller = new SessionController(connection)
    await controller.submit('describe', true, undefined, [IMAGE])
    expect(controller.getSnapshot().inFlight).toBe(false)
    expect(controller.getSnapshot().programOutcome).toMatchObject({ state: 'error' })
    expect(controller.getSnapshot().items.some(item =>
      item.kind === 'notice' && item.text.includes('send failed: image blocks unsupported'))).toBe(true)
  })
})
