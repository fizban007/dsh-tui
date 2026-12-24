import { describe, expect, it } from 'vitest'
import { assistantReplyText, fencedCodeBlocks, type CopySourceItem } from '../src/core/copy.js'

const SECOND = 'second reply\n```ts\nconst a = 1\nconst b = 2\n```\nand more'
const THIRD = 'third reply with a fence\n~~~\ncode body\n~~~'

const transcript: CopySourceItem[] = [
  { kind: 'user', text: 'first question' },
  { kind: 'assistant', text: 'first reply' },
  { kind: 'user', text: 'second question' },
  { kind: 'assistant', text: SECOND },
  { kind: 'user', text: 'third question' },
  { kind: 'assistant', text: THIRD },
  { kind: 'notice', text: 'not a reply' },
]

describe('/copy arguments (Wave 1)', () => {
  it('copies the newest reply for no argument or 1', () => {
    for (const args of ['', '  ', '1']) {
      const resolved = assistantReplyText(transcript, args)
      expect(resolved).toEqual({ ok: true, text: THIRD, flash: `Copied ${THIRD.length} characters` })
    }
  })

  it('counts back through the assistant replies for an explicit number', () => {
    expect(assistantReplyText(transcript, '2')).toMatchObject({ ok: true, text: SECOND })
    expect(assistantReplyText(transcript, '3')).toMatchObject({ ok: true, text: 'first reply' })
  })

  it('says clearly when there is no such reply', () => {
    const missing = assistantReplyText(transcript, '4')
    expect(missing.ok).toBe(false)
    if (!missing.ok) {
      expect(missing.notice).toContain('#4')
      expect(missing.notice).toContain('3 replies')
    }
    const none = assistantReplyText([{ kind: 'user', text: 'q' }], '')
    expect(none).toEqual({ ok: false, notice: 'Nothing to copy yet.' })
    const noSecond = assistantReplyText([{ kind: 'assistant', text: 'only' }], '2')
    expect(noSecond.ok).toBe(false)
    if (!noSecond.ok) expect(noSecond.notice).toContain('1 reply')
  })

  it('finds the newest fenced code block, then earlier ones across replies', () => {
    const newest = assistantReplyText(transcript, 'code')
    expect(newest).toEqual({ ok: true, text: 'code body', flash: 'Copied code block (1 line)' })
    const earlier = assistantReplyText(transcript, 'code 2')
    expect(earlier).toEqual({
      ok: true,
      text: 'const a = 1\nconst b = 2',
      flash: 'Copied code block (2 lines)',
    })
  })

  it('reports a missing or absent code block instead of copying nothing', () => {
    const tooMany = assistantReplyText(transcript, 'code 3')
    expect(tooMany.ok).toBe(false)
    if (!tooMany.ok) {
      expect(tooMany.notice).toContain('no code block #3')
      expect(tooMany.notice).toContain('2 blocks')
    }
    const none = assistantReplyText([{ kind: 'assistant', text: 'no fences here' }], 'code')
    expect(none).toEqual({ ok: false, notice: 'No fenced code block in the recent replies.' })
  })

  it('answers with the usage line for anything it does not understand', () => {
    for (const args of ['bogus', '0', '-1', '1.5', 'code x', 'code 0', '2 3', 'code 1 2', 'codex']) {
      const resolved = assistantReplyText(transcript, args)
      expect(resolved).toEqual({ ok: false, notice: 'Usage: /copy [n | code [n]]' })
    }
  })
})

describe('fencedCodeBlocks', () => {
  it('strips the fence lines and keeps the body verbatim', () => {
    expect(fencedCodeBlocks('before\n```js\n  indented();\n\n```\nafter')).toEqual([
      { text: '  indented();\n', lines: 2 },
    ])
    expect(fencedCodeBlocks('~~~\nplain\n~~~')).toEqual([{ text: 'plain', lines: 1 }])
    expect(fencedCodeBlocks('no fence at all')).toEqual([])
  })

  it('collects every block in document order, and an unterminated one while still streaming', () => {
    expect(fencedCodeBlocks('```\none\n```\ntext\n```sh\ntwo\n```')).toEqual([
      { text: 'one', lines: 1 },
      { text: 'two', lines: 1 },
    ])
    expect(fencedCodeBlocks('```\nstill coming')).toEqual([{ text: 'still coming', lines: 1 }])
    // an empty block copies as empty text rather than being dropped
    expect(fencedCodeBlocks('```\n```')).toEqual([{ text: '', lines: 0 }])
  })
})
