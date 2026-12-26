import { describe, expect, it, vi } from 'vitest'
import { cleanToolOutput, diffCounts, diffLines, diffsFromMeta, parseArgs, toolArgSummary } from '../src/core/tools.js'
import { flareToolArgSummary, flareWorkerResult } from '../src/profiles/flare/tools.js'

describe('tool argument summaries', () => {
  it('summarizes known tools by their salient argument', () => {
    expect(toolArgSummary('bash', '{"command":"echo hello"}')).toBe('echo hello')
    expect(toolArgSummary('read', '{"file_path":"/tmp/a.txt","limit":5}')).toBe('/tmp/a.txt')
    expect(toolArgSummary('grep', '{"pattern":"foo","path":"src"}')).toBe('foo in src')
    expect(toolArgSummary('unknown_tool', '{"thing":"value"}')).toBe('thing: value')
    // Flare's worker tools are summarized by the Flare profile's hook, not the core.
    expect(toolArgSummary('scout', '{"question":"where is x?"}')).toBe('question: where is x?')
  })
  it('lets a profile summarize its own tool names', () => {
    expect(toolArgSummary('scout', '{"question":"where is x?"}', 90, flareToolArgSummary)).toBe('where is x?')
    expect(toolArgSummary('audit', '{"question":"check y"}', 90, flareToolArgSummary)).toBe('check y')
    expect(toolArgSummary('modify', '{"task":"fix z"}', 90, flareToolArgSummary)).toBe('fix z')
    // A Flare worker `grep` lane row reads as pattern + narrowed path (the `.` whole-repo
    // default dropped); the core's own `pattern in path` summary keeps the main thread.
    expect(flareToolArgSummary('grep', { pattern: 'parseArgs', path: 'src/core' })).toBe('parseArgs, src/core')
    expect(flareToolArgSummary('grep', { pattern: 'parseArgs', path: '.' })).toBe('parseArgs')
    expect(flareToolArgSummary('grep', { pattern: '  multi\nline  ' })).toBe('multi line')
    expect(flareToolArgSummary('grep', { pattern: 'parseArgs' })).toBe('parseArgs')
    expect(toolArgSummary('grep', '{"pattern":"parseArgs","path":"src/core"}', 90, flareToolArgSummary)).toBe('parseArgs in src/core')
    // No pattern is no summary at all: the header falls back to the raw arguments.
    expect(flareToolArgSummary('grep', { pattern: '' })).toBeUndefined()
    expect(flareToolArgSummary('grep', { path: 'src' })).toBeUndefined()
    // A name the hook does not own still falls back to the first string argument.
    expect(toolArgSummary('unknown_tool', '{"thing":"value"}', 90, flareToolArgSummary)).toBe('thing: value')
  })
  it('falls back to raw text when arguments are not JSON', () => {
    expect(parseArgs('not json')).toBeUndefined()
    expect(toolArgSummary('bash', 'not json')).toBe('not json')
  })
  it('parseArgs returns undefined for non-object text without attempting JSON.parse (v0.5.6 Phase 1)', () => {
    const parseSpy = vi.spyOn(JSON, 'parse')
    try {
      // Plain prose, an empty string, an array and a bare string literal can never parse to a
      // JSON object: they return undefined without paying for a throw (a full transcript
      // rebuild ran this on every worker step summary).
      expect(parseArgs('plain text summary')).toBeUndefined()
      expect(parseArgs('')).toBeUndefined()
      expect(parseArgs('   ')).toBeUndefined()
      expect(parseArgs('[1,2]')).toBeUndefined()
      expect(parseArgs('"quoted"')).toBeUndefined()
      expect(parseArgs('42')).toBeUndefined()
      expect(parseSpy).not.toHaveBeenCalled()

      // A string that does open with `{` goes through JSON.parse as before: valid objects
      // parse (leading whitespace included) and malformed ones still yield undefined.
      expect(parseArgs('{"a":1}')).toEqual({ a: 1 })
      expect(parseArgs('  {"command":"echo hi"}')).toEqual({ command: 'echo hi' })
      expect(parseArgs('{oops')).toBeUndefined()
      expect(parseSpy).toHaveBeenCalledTimes(3)
    } finally {
      parseSpy.mockRestore()
    }
  })
})

describe('diffs', () => {
  it('narrows tool meta to file diffs', () => {
    expect(diffsFromMeta({ diffs: [{ path: '/a', oldText: 'x', newText: 'y' }, { path: 3 }] })).toEqual([{ path: '/a', oldText: 'x', newText: 'y' }])
    expect(diffsFromMeta({})).toBeUndefined()
    expect(diffsFromMeta(null)).toBeUndefined()
  })
  it('marks added, removed and context lines', () => {
    const lines = diffLines('a\nb\nc', 'a\nB\nc')
    expect(lines).toEqual([
      { type: 'ctx', text: 'a' },
      { type: 'del', text: 'b' },
      { type: 'add', text: 'B' },
      { type: 'ctx', text: 'c' },
    ])
    expect(diffCounts(lines)).toEqual({ added: 1, removed: 1 })
  })
  it('treats a null oldText as a new file', () => {
    expect(diffLines(null, 'x\ny')).toEqual([{ type: 'add', text: 'x' }, { type: 'add', text: 'y' }])
  })
  it('collapses long unchanged middles to a gap', () => {
    const oldText = ['top', ...Array.from({ length: 12 }, (_, i) => `same${i}`), 'bottom'].join('\n')
    const newText = oldText.replace('top', 'TOP').replace('bottom', 'BOTTOM')
    const lines = diffLines(oldText, newText)
    expect(lines.some(line => line.text === '…')).toBe(true)
    expect(diffCounts(lines)).toEqual({ added: 2, removed: 2 })
  })
})

describe('cleanToolOutput', () => {
  it('unwraps the fs tools envelope', () => {
    expect(cleanToolOutput('<path>/tmp/a.txt</path>\n<type>file</type>\n<content>\nCreated file\n</content>')).toBe('/tmp/a.txt\nCreated file')
    expect(cleanToolOutput('plain output')).toBe('plain output')
    // A file the tool printed may legitimately contain `<content>`: an XML feed is not a
    // DSH envelope and must come back byte for byte.
    const feed = '<?xml version="1.0"?>\n<feed><entry><content>hi</content></entry></feed>'
    expect(cleanToolOutput(feed)).toBe(feed)
    expect(cleanToolOutput('<content>only a content tag</content>')).toBe('<content>only a content tag</content>')
  })
})

describe('flare worker results', () => {
  it('parses scout summaries, pins, and images', () => {
    const raw = [
      'success: true',
      'Summary: data.txt has 2 lines.',
      '',
      'Extra detail with a blank line.',
      '',
      'Pins (verbatim from disk):',
      '',
      '--- data.txt:1-2 (exact lines) ---',
      'L1: one',
      'L2: two',
      '',
      '--- src/a.ts:4-4 ---',
      'L4: four',
      '',
      'Image pins (attached visually in order from disk):',
      '[image 1] img.png (image/png, 10x20, 2.0 KiB) — layout',
      '',
      '[dropped 1 invalid/out-of-repo pin reference(s)]',
    ].join('\n')
    const result = flareWorkerResult('scout', raw)
    expect(result).toBeDefined()
    expect(result?.success).toBe(true)
    expect(result?.summary).toBe('data.txt has 2 lines.\n\nExtra detail with a blank line.')
    expect(result?.pins).toHaveLength(2)
    expect(result?.pins[0]).toMatchObject({ path: 'data.txt', start: 1, end: 2, note: 'exact lines', snippet: 'L1: one\nL2: two' })
    expect(result?.pins[1]?.snippet).toBe('L4: four')
    expect(result?.droppedPins).toBe(1)
    expect(result?.imagePins).toEqual(['[image 1] img.png (image/png, 10x20, 2.0 KiB) — layout'])
  })
  it('parses modify failures and unified diffs with totals', () => {
    const failure = flareWorkerResult('modify', 'success: false\nSummary: worker error: boom\n\n[worker reported failure; 0 file changes were applied to the repository]')
    expect(failure).toMatchObject({ success: false, summary: 'worker error: boom', added: 0, removed: 0 })
    const diff = flareWorkerResult('modify', [
      'success: true',
      'Summary: Created the file.',
      '',
      'Changed files (1, +2 -1): live-mod.txt (+2 -1)',
      '```diff',
      '--- a/live-mod.txt',
      '+++ b/live-mod.txt',
      '@@ -1 +1,2 @@',
      '-old',
      '+new',
      '+extra',
      '```',
    ].join('\n'))
    expect(diff?.files).toEqual([{ path: 'live-mod.txt', added: 2, removed: 1 }])
    expect(diff?.added).toBe(2)
    expect(diff?.removed).toBe(1)
    expect(diff?.diff).toContain('+new')
    expect(diff?.diffTruncated).toBe(false)
    expect(diff?.noChanges).toBe(false)
  })
  it('parses merge conflicts with their preserved candidate files', () => {
    const result = flareWorkerResult('modify', [
      'success: false',
      'Summary: Edited the asset.',
      '',
      'Changed files (1, +1 -1): logo.png (+1 -1)',
      '```diff',
      '--- a/logo.png',
      '+++ b/logo.png',
      '@@ -1 +1 @@',
      '-old',
      '+new',
      '```',
      '',
      "Conflicts (2) — this worker's change was merged with sibling modify workers and did not apply cleanly:",
      '- logo.png — binary conflict — kept ours in place, no markers written; candidates: logo.png.base, logo.png.theirs',
      '- lines.txt — 1 merge conflict(s) — conflict markers written',
    ].join('\n'))
    expect(result?.success).toBe(false)
    expect(result?.summary).toBe('Edited the asset.')
    expect(result?.conflicts).toEqual([
      { path: 'logo.png', reason: 'binary conflict — kept ours in place, no markers written', candidates: ['logo.png.base', 'logo.png.theirs'] },
      { path: 'lines.txt', reason: '1 merge conflict(s) — conflict markers written', candidates: [] },
    ])
    expect(result?.files).toEqual([{ path: 'logo.png', added: 1, removed: 1 }])
  })
  it('parses sibling conflicts with their owning worker and keeps own conflicts apart', () => {
    const siblingOnly = flareWorkerResult('modify', [
      'success: true',
      'Summary: Edited the second file.',
      '',
      'Changed files (1, +1 -0): b.txt (+1 -0)',
      '',
      "Sibling conflicts (1) — other modify workers in this batch did not merge cleanly (this worker's own change applied):",
      '- lines.txt — 1 merge conflict(s) — conflict markers written (owner: modify(First edit))',
    ].join('\n'))
    expect(siblingOnly?.success).toBe(true)
    expect(siblingOnly?.summary).toBe('Edited the second file.')
    expect(siblingOnly?.conflicts).toEqual([])
    expect(siblingOnly?.siblingConflicts).toEqual([
      { path: 'lines.txt', reason: '1 merge conflict(s) — conflict markers written', candidates: [], owner: 'modify(First edit)' },
    ])

    // Both blocks: the own block stops at the sibling block instead of swallowing it.
    const both = flareWorkerResult('modify', [
      'success: false',
      'Summary: Edited both files.',
      '',
      "Conflicts (1) — this worker's change was merged with sibling modify workers and did not apply cleanly:",
      '- a.txt — 1 merge conflict(s) — conflict markers written',
      '',
      "Sibling conflicts (1) — other modify workers in this batch did not merge cleanly (this worker's own change applied):",
      '- logo.png — binary conflict — kept ours in place, no markers written; candidates: logo.png.base, logo.png.theirs (owner: modify(Second edit))',
    ].join('\n'))
    expect(both?.success).toBe(false)
    expect(both?.conflicts).toEqual([
      { path: 'a.txt', reason: '1 merge conflict(s) — conflict markers written', candidates: [] },
    ])
    expect(both?.siblingConflicts).toEqual([
      {
        path: 'logo.png',
        reason: 'binary conflict — kept ours in place, no markers written',
        candidates: ['logo.png.base', 'logo.png.theirs'],
        owner: 'modify(Second edit)',
      },
    ])
  })
  it('ignores other tools and unrecognized output', () => {
    expect(flareWorkerResult('read', 'success: true\nSummary: x')).toBeUndefined()
    expect(flareWorkerResult('scout', 'plain output')).toBeUndefined()
    expect(flareWorkerResult('modify', 'success: true\nSummary: ok\n\nDiff: (no repository changes)')?.noChanges).toBe(true)
  })
})
