/**
 * Live compaction threshold bounds and validation shared by the Flare compaction engine,
 * the Flare provider service and the bridge/UI boundary.
 *
 * The threshold is the fraction of the model's context window at which Flare's
 * schema-constrained context-anchor compaction runs. Flare-code's default is 0.85; the
 * live control accepts [0.50, 0.95] and rejects everything else fail-closed.
 */

/** Lowest accepted automatic compaction threshold (fraction of context window). */
export const MIN_COMPACTION_THRESHOLD = 0.50;
/** Highest accepted automatic compaction threshold (fraction of context window). */
export const MAX_COMPACTION_THRESHOLD = 0.95;
/** Flare-code's default compaction threshold. */
export const DEFAULT_COMPACTION_THRESHOLD = 0.85;

/**
 * Validate one compaction threshold ratio strictly: a finite number in
 * [0.50, 0.95]. Throws a clear error naming the range for every invalid input.
 *
 * @param {unknown} ratio
 * @returns {number}
 */
export function validateCompactionThreshold(ratio) {
  if (typeof ratio !== 'number' || !Number.isFinite(ratio)) {
    throw new RangeError(
      `compaction threshold must be a finite number in the 0.50–0.95 range (got ${JSON.stringify(ratio)})`,
    );
  }
  if (ratio < MIN_COMPACTION_THRESHOLD || ratio > MAX_COMPACTION_THRESHOLD) {
    throw new RangeError(
      `compaction threshold must be in the 0.50–0.95 range (got ${ratio})`,
    );
  }
  return ratio;
}
