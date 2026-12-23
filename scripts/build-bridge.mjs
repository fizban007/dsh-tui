import { build } from 'esbuild'
import { chmodSync, existsSync } from 'node:fs'

await build({
  entryPoints: ['src/bridge/plugin.ts'],
  outfile: 'dist/dsh-tui-bridge.mjs',
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node24',
  logLevel: 'warning',
})
if (existsSync('dist/cli.js')) chmodSync('dist/cli.js', 0o755)
console.log('built dist/dsh-tui-bridge.mjs')
