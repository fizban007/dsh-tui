import { build } from 'esbuild'
import { chmodSync, existsSync } from 'node:fs'

const common = { bundle: true, format: 'esm', platform: 'node', target: 'node24', logLevel: 'warning' }
await Promise.all([
  build({ ...common, entryPoints: ['src/bridge/plugin.ts'], outfile: 'dist/dsh-tui-bridge.mjs' }),
  build({ ...common, entryPoints: ['src/progress/plugin.ts'], outfile: 'dist/dsh-tui-progress.mjs' }),
])
if (existsSync('dist/cli.js')) chmodSync('dist/cli.js', 0o755)
console.log('built dist/dsh-tui-bridge.mjs and dist/dsh-tui-progress.mjs')
