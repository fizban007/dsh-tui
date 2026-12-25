/**
 * Wall-clock budgets for performance-regression tests.
 *
 * Local runs keep the tight budget, so a millisecond-scale regression fails immediately.
 * Shared CI runners (few vCPUs, one process per test file) add scheduling noise that trips
 * a millisecond-scale budget with no regression behind it, so `CI=true` (GitHub Actions,
 * `CI=1`) widens only the wall-clock ceiling. Every structural assertion next to a budget —
 * row counts, memo stats, cached-vs-uncached equality, `cold / 2` ratios — is unchanged and
 * still fails under either budget when the bounded-work invariant breaks.
 */

/** Whether the run is on a shared CI runner (`CI=true` or `CI=1`; `CI=false`/unset is local). */
export const CI_RUN = process.env.CI === 'true' || process.env.CI === '1'

/** The budget to assert against: `localMs` on a developer machine, `ciMs` under CI. */
export function ciBudget(localMs: number, ciMs: number): number {
  return CI_RUN ? ciMs : localMs
}
