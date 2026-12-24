/**
 * Tracked overlay workspaces for the flare test suite.
 *
 * Every `OverlayWorkspace` owns a `/tmp/dsh-flare-ws-*` tree, so it has to be disposed
 * whether its test passes or throws. `makeWorkspace(repo, options)` returns a real
 * `OverlayWorkspace` and registers it here; the `afterEach` hook below disposes whatever is
 * still open at the end of each test — the `finally` a test can forget to write.
 */
import { afterEach } from 'node:test';
import { OverlayWorkspace } from '../../src/workspaces.js';

/** Workspaces created by the running test that have not been disposed yet. */
const open = new Set();

/**
 * An `OverlayWorkspace` that is disposed after the test even when it fails.
 * @param {string} repoRoot
 * @param {{ readOnly?: boolean }} [options]
 * @returns {OverlayWorkspace}
 */
export function makeWorkspace(repoRoot, options) {
  const workspace = new OverlayWorkspace(repoRoot, options);
  open.add(workspace);
  return workspace;
}

/**
 * A stand-in for the batch's `onModifyResult` callback.
 *
 * `runWorker` hands a modify worktree to `onModifyResult` and stops disposing it itself:
 * the batch owns the workspace and releases it once the merge has run. A test fake that
 * stands in for the batch therefore has to release the worktree too, or every modify test
 * leaks a `/tmp/dsh-flare-ws-*` tree.
 * @template T
 * @param {T | ((workspace: any, diff: any, success: boolean) => T)} result
 * @returns {(workspace: any, diff: any, success: boolean) => Promise<T>}
 */
export function releasing(result) {
  return async (workspace, diff, success) => {
    await workspace.dispose().catch(() => {});
    return typeof result === 'function' ? result(workspace, diff, success) : result;
  };
}

afterEach(async () => {
  const workspaces = [...open];
  open.clear();
  for (const workspace of workspaces) await workspace.dispose().catch(() => {});
});
