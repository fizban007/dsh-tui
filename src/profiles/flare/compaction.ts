/**
 * Flare `/compaction`: read or set the live Flare compaction threshold (context-window
 * fraction, `0.50`–`0.95`). The profile owns the command and its argument parsing; the
 * bridge's capability-gated `flare/set-compaction-threshold` verb validates and applies
 * the ratio to the mounted `flare-compaction` engine.
 */
import type { ProfileController } from '../types.js'

export const COMPACTION_THRESHOLD_MIN = 0.50
export const COMPACTION_THRESHOLD_MAX = 0.95
export const COMPACTION_THRESHOLD_RANGE = '0.50–0.95'

/** A `/compaction` argument problem the user can fix (reported as a notice). */
export class CompactionThresholdUsageError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'CompactionThresholdUsageError'
  }
}

function formatPercent(ratio: number): string {
  const percent = ratio * 100
  if (Number.isInteger(percent)) return `${percent}%`
  return `${Number(percent.toFixed(1))}%`
}

function formatRatio(ratio: number): string {
  return Number.isInteger(ratio * 100) ? ratio.toFixed(2) : String(Number(ratio.toFixed(3)))
}

/** Human summary for a threshold ratio (`Compaction threshold: 85% (0.85) · range 0.50–0.95`). */
export function describeCompactionThreshold(ratio: number): string {
  return `Compaction threshold: ${formatPercent(ratio)} (${formatRatio(ratio)}) · range ${COMPACTION_THRESHOLD_RANGE}`
}

/**
 * Parse one `/compaction` argument: a ratio (`0.75`) or a percentage (`75%`), validated
 * strictly against `0.50`–`0.95`. Throws {@link CompactionThresholdUsageError} with a
 * clear range error otherwise.
 */
export function parseCompactionThresholdArg(raw: string): number {
  const trimmed = raw.trim()
  if (trimmed.length === 0) {
    throw new CompactionThresholdUsageError('Usage: /compaction [0.50-0.95 | 50%-95%]')
  }
  const match = /^([+-]?(?:\d+(?:\.\d+)?|\.\d+))(%?)$/.exec(trimmed)
  if (match === null) {
    throw new CompactionThresholdUsageError(
      `invalid compaction threshold ${JSON.stringify(raw)} (use 0.50–0.95 or 50%–95%)`,
    )
  }
  const numeric = Number(match[1])
  const ratio = match[2] === '%' ? numeric / 100 : numeric
  if (!Number.isFinite(ratio) || ratio < COMPACTION_THRESHOLD_MIN || ratio > COMPACTION_THRESHOLD_MAX) {
    throw new CompactionThresholdUsageError(
      `compaction threshold must be in the ${COMPACTION_THRESHOLD_RANGE} range (50%-95%; got ${JSON.stringify(raw)})`,
    )
  }
  return ratio
}

function readThreshold(result: unknown): number | undefined {
  if (result === null || typeof result !== 'object') return undefined
  const threshold = (result as { threshold?: unknown }).threshold
  return typeof threshold === 'number' && Number.isFinite(threshold) ? threshold : undefined
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Dispatch `/compaction`:
 * - no argument: read the current threshold and report it;
 * - a ratio (`0.75`) or percentage (`75%`): validate, call
 *   `flare/set-compaction-threshold`, and confirm the applied threshold.
 */
export async function runCompactionCommand(controller: ProfileController, args: string): Promise<void> {
  const host = controller.profileHost
  if (host === undefined || typeof host.request !== 'function') {
    host?.addNotice('compaction needs the flare provider and bridge in this profile', 'warn')
    return
  }
  const trimmed = args.trim()
  if (trimmed.length === 0) {
    try {
      const result = await host.request('flare/set-compaction-threshold', {}) as { threshold?: unknown } | undefined
      const threshold = readThreshold(result)
      if (threshold === undefined) throw new Error('the bridge returned no compaction threshold')
      host.addNotice(describeCompactionThreshold(threshold), 'dim')
    } catch (error) {
      host.addNotice(`compaction threshold failed: ${errorMessage(error)}`, 'err')
    }
    return
  }
  let ratio: number
  try {
    ratio = parseCompactionThresholdArg(trimmed)
  } catch (error) {
    host.addNotice(errorMessage(error), 'err')
    return
  }
  try {
    const result = await host.request('flare/set-compaction-threshold', { threshold: ratio }) as { threshold?: unknown } | undefined
    const applied = readThreshold(result) ?? ratio
    host.addNotice(
      `Compaction threshold set: ${formatPercent(applied)} (${formatRatio(applied)}) · range ${COMPACTION_THRESHOLD_RANGE}`,
      'dim',
    )
  } catch (error) {
    host.addNotice(`compaction threshold failed: ${errorMessage(error)}`, 'err')
  }
}
