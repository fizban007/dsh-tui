import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

/** The shipped `flare` profile template `dst setup` installs as `cordis.patch.yml`. */
const PATCH = readFileSync(new URL('../profiles/flare/cordis.patch.yml', import.meta.url), 'utf8')

describe('flare profile template', () => {
  it('disables the unused pi-ai provider route beside the dead DeepSeek routes', () => {
    // Nothing in the flare profile routes through pi-ai: the `flare` provider owns every
    // model, and leaving `llm-pi-ai` enabled loads `@earendil-works/pi-ai`, `zod` and
    // `@js-temporal/polyfill` on every boot for a dormant provider (v0.6.2 P5).
    expect(PATCH).toMatch(/^- id: llm-pi-ai\n {2}disabled: true$/m)
    expect(PATCH).toMatch(/^- id: llm-deepseek\n {2}disabled: true$/m)
    // The rows the Flare adapter itself needs stay enabled.
    expect(PATCH).toMatch(/^- id: flare-agent\n {2}disabled: false$/m)
    expect(PATCH).toMatch(/^- id: flare-compaction\n {2}disabled: false$/m)
  })

  it('disables the jobs registry and subagent runner so DST control verbs stay off Flare', () => {
    // `tool-jobs` is already disabled on Flare; disabling its `jobs` registry row keeps
    // `dst/jobs` and `dst/job-kill` unadvertised, and disabling `subagent` keeps
    // `dst/subagent-cancel` off the Flare bridge capability surface.
    expect(PATCH).toMatch(/^- id: jobs\n {2}disabled: true$/m)
    expect(PATCH).toMatch(/^- id: subagent\n {2}disabled: true$/m)
    expect(PATCH).toMatch(/^- id: tool-jobs\n {2}disabled: true$/m)
    expect(PATCH).toMatch(/^- id: tool-subagent\n {2}disabled: true$/m)
  })
})
