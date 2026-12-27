import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { compileCacheDir, dshCliVersion, dshProcessEnv, enableCompileCache, resolveCompileCache } from '../src/dsh/spawn.js'
import type { ResolvedProfile } from '../src/types.js'

const BASE_TARGET: ResolvedProfile = { name: 'stub', dshProfile: 'stub', dshHome: '/h', cwd: '/repo', patches: [], env: {} }

describe('V8 compile cache for dst and its dsh children (v0.6.2 Pass 1, P0)', () => {
  it('forwards the shared compile cache directory to the spawned dsh', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-tui-compile-cache-'))
    try {
      const env = dshProcessEnv(BASE_TARGET, { XDG_CACHE_HOME: dir })
      const expected = join(dir, 'dsh-tui', 'v8-compile-cache')
      expect(env.NODE_COMPILE_CACHE).toBe(expected)
      expect(statSync(expected).isDirectory()).toBe(true)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('honours a NODE_COMPILE_CACHE the caller already set', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-tui-compile-cache-'))
    try {
      const configured = join(dir, 'my-compile-cache')
      const env = dshProcessEnv(BASE_TARGET, { XDG_CACHE_HOME: dir, NODE_COMPILE_CACHE: configured })
      expect(env.NODE_COMPILE_CACHE).toBe(configured)
      // The default directory is not created when the caller named one.
      expect(existsSync(join(dir, 'dsh-tui'))).toBe(false)
      expect(resolveCompileCache({ XDG_CACHE_HOME: dir, NODE_COMPILE_CACHE: configured })).toBe(configured)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('respects NODE_DISABLE_COMPILE_CACHE, from the environment or the target', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-tui-compile-cache-'))
    try {
      const disabled = dshProcessEnv(BASE_TARGET, { XDG_CACHE_HOME: dir, NODE_DISABLE_COMPILE_CACHE: '1' })
      expect(disabled.NODE_COMPILE_CACHE).toBeUndefined()
      // Node disables the cache whenever the variable is present at all, even empty.
      const empty = dshProcessEnv(BASE_TARGET, { XDG_CACHE_HOME: dir, NODE_DISABLE_COMPILE_CACHE: '' })
      expect(empty.NODE_COMPILE_CACHE).toBeUndefined()
      const viaTarget = dshProcessEnv(
        { ...BASE_TARGET, env: { NODE_DISABLE_COMPILE_CACHE: '1' } },
        { XDG_CACHE_HOME: dir },
      )
      expect(viaTarget.NODE_COMPILE_CACHE).toBeUndefined()
      expect(resolveCompileCache({ XDG_CACHE_HOME: dir, NODE_DISABLE_COMPILE_CACHE: '1' })).toBeUndefined()
      expect(enableCompileCache({ XDG_CACHE_HOME: dir, NODE_DISABLE_COMPILE_CACHE: '1' })).toBeUndefined()
      expect(existsSync(join(dir, 'dsh-tui'))).toBe(false)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('omits the cache instead of failing when the directory cannot be created', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-tui-compile-cache-'))
    try {
      // A regular file where the cache root's `dsh-tui/` directory must go makes mkdir fail.
      writeFileSync(join(dir, 'dsh-tui'), 'blocking file', 'utf8')
      expect(resolveCompileCache({ XDG_CACHE_HOME: dir })).toBeUndefined()
      const env = dshProcessEnv(BASE_TARGET, { XDG_CACHE_HOME: dir })
      expect(env.NODE_COMPILE_CACHE).toBeUndefined()
      expect(() => enableCompileCache({ XDG_CACHE_HOME: dir })).not.toThrow()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('defaults the cache under ~/.cache when XDG_CACHE_HOME is unset', () => {
    expect(compileCacheDir({ HOME: '/home/someone' })).toBe('/home/someone/.cache/dsh-tui/v8-compile-cache')
    expect(compileCacheDir({ XDG_CACHE_HOME: '/x/cache', HOME: '/home/someone' })).toBe('/x/cache/dsh-tui/v8-compile-cache')
    // A blank XDG_CACHE_HOME falls back to the home cache root.
    expect(compileCacheDir({ XDG_CACHE_HOME: '   ', HOME: '/home/someone' })).toBe('/home/someone/.cache/dsh-tui/v8-compile-cache')
  })
})

describe('dsh CLI version lookup', () => {
  it('reads the installed @deepseek-ai/dsh package version beside the binary', () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-tui-dsh-version-'))
    try {
      const pkg = join(root, 'node_modules', '@deepseek-ai', 'dsh')
      const bin = join(pkg, 'lib', 'bin.js')
      mkdirSync(join(pkg, 'lib'), { recursive: true })
      writeFileSync(join(pkg, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh', version: '0.4.0-rc.1' }))
      writeFileSync(bin, '#!/usr/bin/env node\n')
      expect(dshCliVersion({ DSH_TUI_DSH_BIN: bin })).toBe('0.4.0-rc.1')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('ignores unrelated package metadata and unresolved binaries', () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-tui-dsh-version-'))
    try {
      const bin = join(root, 'wrapper.js')
      writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'my-wrapper', version: '1.2.3' }))
      writeFileSync(bin, '#!/usr/bin/env node\n')
      expect(dshCliVersion({ DSH_TUI_DSH_BIN: bin })).toBeUndefined()
      expect(dshCliVersion({ DSH_TUI_DSH_BIN: join(root, 'missing-dsh') })).toBeUndefined()
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
