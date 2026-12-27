import { build } from 'esbuild'
import { chmodSync, existsSync, rmSync } from 'node:fs'

const common = { bundle: true, format: 'esm', platform: 'node', target: 'node24', logLevel: 'warning' }
await build({ ...common, entryPoints: ['src/bridge/plugin.ts'], outfile: 'dist/dsh-tui-bridge.mjs' })
// Type-only imports from ui/core pull two bridge modules into the tsc program, which emits
// them as dead per-file JS beside the esbuild bundle; remove that output so builds and
// release tarballs ship only dist/dsh-tui-bridge.mjs for the bridge.
rmSync('dist/bridge', { recursive: true, force: true })
if (existsSync('dist/cli.js')) chmodSync('dist/cli.js', 0o755)
console.log('built dist/dsh-tui-bridge.mjs')
