/**
 * progress-updates — Freehand's "Progress updates" block for raw dsh profile boots.
 *
 * The `dsh-tui` launcher no longer installs a progress preset; this profile
 * plugin owns the section for both TUI sessions and direct
 * `dsh --profile dsh-tui` boots (section name `dsh-tui:progress`, order 3200).
 *
 * A plain .mjs outside the profile's package deps, inserted by absolute path
 * from profiles/dsh-tui/cordis.patch.yml (the active ~/.dsh/profiles/dsh-tui
 * entry is a symlink to that directory).
 */

export const name = 'progress-updates'
export const inject = ['systemPrompt']

export const PROGRESS_SECTION = `## Progress updates
Before your first tool call, state in one sentence what you are about to do. While working, give short updates at
key moments: when you find something, change direction, or hit a blocker. Brief is good; silent is not. One sentence
per update is almost always enough. Use the person's language.
Share useful findings, decisions and next steps, not your internal deliberation. Group related operations into one
update rather than narrating each tool call. Do not invent progress or repeat an update when nothing has changed.
Before a lengthy operation, briefly say what you are doing and why. If work remains, include your update with the
next tool call in the same response: a reply without a tool call ends your turn. Finish with the result, not a promise
to keep working.`

export const SECTION_NAME = 'dsh-tui:progress'

export function apply(ctx, config = {}) {
  const text = typeof config?.text === 'string' && config.text.trim().length > 0
    ? config.text
    : PROGRESS_SECTION
  const order = typeof config?.order === 'number' && Number.isFinite(config.order) ? config.order : 3200
  ctx.systemPrompt.section({
    name: SECTION_NAME,
    order,
    text,
    ...(config?.interpolate === false ? { interpolate: false } : {}),
  })
}
