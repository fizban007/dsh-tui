/**
 * The module graph of `src/` is acyclic — for runtime imports and for type-only ones.
 *
 * An import cycle is not a style preference here: the renderer (`ui/lines.ts`), the
 * profile seam (`profiles/types.ts`), the profile registry (`profiles/resolve.ts`) and
 * the controller (`ui/controller.ts`) all read each other's types, and before Wave D2
 * the cycles ran straight through the runtime graph (`lines -> resolve -> profiles/* /
 * render -> lines`). A runtime cycle makes module evaluation order decide whether a
 * binding exists yet, which only shows up as an `undefined` at startup; a type-only
 * cycle is the seed of the next runtime one. Both are asserted empty.
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const SRC = fileURLToPath(new URL('../src', import.meta.url))

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name)
    if (statSync(path).isDirectory()) walk(path, out)
    else if (/\.tsx?$/.test(name)) out.push(path)
  }
  return out
}

const FILES = walk(SRC)

/** Blank out comments (and keep string literals intact), so prose about an import is not an edge. */
function stripComments(source: string): string {
  let out = ''
  let index = 0
  while (index < source.length) {
    const ch = source[index]
    const next = source[index + 1]
    if (ch === '/' && next === '/') {
      while (index < source.length && source[index] !== '\n') index += 1
      continue
    }
    if (ch === '/' && next === '*') {
      index += 2
      while (index < source.length && !(source[index] === '*' && source[index + 1] === '/')) {
        if (source[index] === '\n') out += '\n'
        index += 1
      }
      index += 2
      continue
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      const quote = ch
      out += ch
      index += 1
      while (index < source.length) {
        const current = source[index]!
        out += current
        index += 1
        if (current === '\\') {
          if (index < source.length) {
            out += source[index]
            index += 1
          }
          continue
        }
        if (current === quote) break
      }
      continue
    }
    out += ch
    index += 1
  }
  return out
}

/** The source file a relative specifier names (`.js` in the specifier, `.ts`/`.tsx` on disk). */
function targetOf(fromFile: string, specifier: string): string | undefined {
  if (!specifier.startsWith('.')) return undefined
  const base = resolve(dirname(fromFile), specifier.replace(/\.js$/, ''))
  for (const candidate of [base, `${base}.ts`, `${base}.tsx`, join(base, 'index.ts'), join(base, 'index.tsx')]) {
    if (existsSync(candidate) && statSync(candidate).isFile()) return candidate
  }
  return undefined
}

interface Edge {
  to: string
  typeOnly: boolean
}

/** A clause that names types only: `type X`, `{ type A, type B }`, `{ type default as T }`. */
function clauseIsTypeOnly(clause: string): boolean {
  const trimmed = clause.trim()
  if (/^type\b/.test(trimmed)) return true
  if (!trimmed.startsWith('{')) return false
  const names = trimmed.slice(1, -1).split(',').map(part => part.trim()).filter(part => part.length > 0)
  return names.length > 0 && names.every(name => /^type\s/.test(name))
}

/** Every module a file imports or re-exports, with whether only types cross the edge. */
function edgesOf(file: string): Edge[] {
  const source = stripComments(readFileSync(file, 'utf8'))
  const out: Edge[] = []
  const add = (specifier: string, typeOnly: boolean): void => {
    const to = targetOf(file, specifier)
    if (to !== undefined) out.push({ to, typeOnly })
  }
  // `import <clause> from 'x'` / `export <clause> from 'x'`, single or multi-line.
  const withClause = /(?:^|[\n;])\s*(?:import|export)\s+([^;]*?)\bfrom\s*['"]([^'"]+)['"]/g
  for (const match of source.matchAll(withClause)) {
    const clause = match[1] ?? ''
    const specifier = match[2] ?? ''
    add(specifier, clauseIsTypeOnly(clause))
  }
  // Side-effect import: `import './x.js'` always runs at runtime.
  for (const match of source.matchAll(/(?:^|[\n;])\s*import\s*['"]([^'"]+)['"]/g)) add(match[1] ?? '', false)
  // Dynamic import: `await import('./x.js')`.
  for (const match of source.matchAll(/\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g)) add(match[1] ?? '', false)
  return out
}

/** One concrete cycle per strongly connected component (plain DFS; the graph is small). */
function findCycles(graph: Map<string, string[]>): string[][] {
  const state = new Map<string, 1 | 2>()
  const stack: string[] = []
  const cycles: string[][] = []
  const visit = (node: string): void => {
    state.set(node, 1)
    stack.push(node)
    for (const next of graph.get(node) ?? []) {
      if (!graph.has(next)) continue
      if (state.get(next) === 1) cycles.push([...stack.slice(stack.indexOf(next)), next])
      else if (!state.has(next)) visit(next)
    }
    stack.pop()
    state.set(node, 2)
  }
  for (const node of graph.keys()) if (!state.has(node)) visit(node)
  return cycles
}

function graphFor(includeTypes: boolean): Map<string, string[]> {
  const graph = new Map<string, string[]>()
  for (const file of FILES) {
    const edges = edgesOf(file)
      .filter(edge => includeTypes || !edge.typeOnly)
      .map(edge => relative(SRC, edge.to))
    graph.set(relative(SRC, file), [...new Set(edges)].sort())
  }
  return graph
}

describe('import graph of src/ is acyclic (Wave D2)', () => {
  it('scans the whole source tree', () => {
    // A scan that silently walked nothing would pass every assertion below.
    const names = FILES.map(file => relative(SRC, file))
    expect(names).toContain('ui/lines.ts')
    expect(names).toContain('profiles/types.ts')
    expect(names).toContain('profiles/resolve.ts')
    expect(names).toContain('core/session.ts')
    expect(FILES.length).toBeGreaterThan(30)
    // Sanity-check the scanner itself on a file whose imports are known.
    const lines = edgesOf(join(SRC, 'ui/lines.ts')).map(edge => relative(SRC, edge.to))
    expect(lines).toContain('ui/text.ts')
    expect(lines).toContain('profiles/types.ts')
    expect(lines).not.toContain('profiles/resolve.ts')
    expect(edgesOf(join(SRC, 'ui/text.ts'))).toEqual([])
  })

  it('has no runtime import cycles', () => {
    const cycles = findCycles(graphFor(false))
    expect(cycles.map(cycle => cycle.join(' -> '))).toEqual([])
  })

  it('has no module-level cycles, type-only edges included', () => {
    const cycles = findCycles(graphFor(true))
    expect(cycles.map(cycle => cycle.join(' -> '))).toEqual([])
  })

  it('keeps the UI graph bottomed out at text.ts', () => {
    const graph = graphFor(true)
    // The primitives module imports nothing at all; the markdown grammar and the
    // highlighter sit on top of it and reach nothing else in the UI.
    expect(graph.get('ui/text.ts')).toEqual([])
    expect(graph.get('ui/markdown.ts')).toEqual(['ui/highlight.ts', 'ui/text.ts'])
    expect(graph.get('ui/highlight.ts')).toEqual(['ui/text.ts'])
    // The core renderers never import the controller or the profile registry: the
    // controller resolves the profile once and hands it down, and a bare state gets the
    // empty profile instead of a name-based lookup.
    for (const file of ['ui/lines.ts', 'ui/chrome.ts']) {
      const deps = graph.get(file) ?? []
      expect(deps, `${file} must not import the controller`).not.toContain('ui/controller.ts')
      expect(deps, `${file} must not import the profile registry`).not.toContain('profiles/resolve.ts')
      expect(deps.filter(dep => dep.startsWith('profiles/')), `${file} profile imports`).toEqual(['profiles/types.ts'])
    }
    // The profile seam imports types only and reaches no runtime UI module.
    expect(graph.get('profiles/types.ts')).toEqual(['core/commands.ts', 'core/session.ts', 'ui/text.ts', 'ui/theme.ts'])
  })
})
