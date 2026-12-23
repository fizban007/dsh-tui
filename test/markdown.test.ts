import { describe, expect, it } from 'vitest'
import { parseInline } from '../src/ui/markdown.js'

describe('parseInline', () => {
  it('splits bold and inline code spans', () => {
    expect(parseInline('a **b** c `d` e')).toEqual([
      { text: 'a ' },
      { text: 'b', bold: true },
      { text: ' c ' },
      { text: 'd', code: true },
      { text: ' e' },
    ])
  })
  it('returns one plain segment when there is no markup', () => {
    expect(parseInline('plain text')).toEqual([{ text: 'plain text' }])
  })
})
