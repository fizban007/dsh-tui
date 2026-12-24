/**
 * Attribution for merge conflicts in parallel `modify` batches.
 *
 * Every modify worker in one turn joins the same batch. The last sibling to join
 * receives the merge result (and so the conflicts); earlier siblings have already
 * returned `success: true` with their own diff. A conflict therefore belongs to the
 * sibling whose change could not be applied cleanly — the incoming side of the
 * merge — and has to be reported there:
 *
 * - the awaiting last joiner reports its *own* conflicts in its tool result and is
 *   only marked `success: false` for those;
 * - conflicts owned by other siblings (which already reported success) go through
 *   the session notice channel, naming the owner.
 */
const OWNER_TASK_CHARS = 40;

/**
 * A one-line label for the sibling that owns a change: `modify(<task>)`, falling
 * back to the call id when the task is unknown.
 *
 * @param {{ callId?: string, task?: string } | undefined | null} owner
 * @returns {string}
 */
export function ownerLabel(owner) {
  if (owner === undefined || owner === null) return 'modify worker';
  const task = typeof owner.task === 'string' ? owner.task.replace(/\s+/g, ' ').trim() : '';
  if (task.length > 0) {
    return `modify(${task.length > OWNER_TASK_CHARS ? `${task.slice(0, OWNER_TASK_CHARS - 1)}…` : task})`;
  }
  if (typeof owner.callId === 'string' && owner.callId.length > 0) return `modify ${owner.callId}`;
  return 'modify worker';
}

/**
 * Split a batch's conflicts into the ones this worker owns and the ones owned by
 * other siblings.
 *
 * A conflict without an owner — a direct `mergeModifyWorkspaces` call, an older
 * bridge — belongs to the caller, so behaviour without attribution is unchanged.
 *
 * @param {readonly any[] | undefined} conflicts
 * @param {string | undefined} callId the reporting worker's call id (`activeCallId`)
 * @returns {{ own: any[], siblings: any[] }}
 */
export function partitionConflicts(conflicts, callId) {
  const own = [];
  const siblings = [];
  for (const conflict of Array.isArray(conflicts) ? conflicts : []) {
    const owner = conflict?.owner;
    const attributed = owner !== undefined && owner !== null && typeof owner.callId === 'string' && owner.callId.length > 0;
    if (callId === undefined || callId === null || callId.length === 0 || !attributed || owner.callId === callId) {
      own.push(conflict);
    } else {
      siblings.push(conflict);
    }
  }
  return { own, siblings };
}

/**
 * The session notice for conflicts no awaiting worker will report.
 *
 * The awaiting last joiner carries its own conflicts in its tool result; anything
 * owned by another sibling (already returned `success: true`) or settled with no
 * awaiting caller at all (turn end, deadline, dispose) is reported here instead —
 * named, with the owning worker.
 *
 * @param {readonly any[] | undefined} conflicts
 * @param {{ callId?: string } | undefined} lastJoiner the owner awaiting the merge, if any
 * @returns {{ message: string, level: 'warn' } | undefined}
 */
export function conflictNotice(conflicts, lastJoiner) {
  const awaiting = typeof lastJoiner?.callId === 'string' && lastJoiner.callId.length > 0 ? lastJoiner.callId : undefined;
  const orphaned = [];
  for (const conflict of Array.isArray(conflicts) ? conflicts : []) {
    const owner = conflict?.owner;
    const owned = owner !== undefined && owner !== null && typeof owner.callId === 'string' && owner.callId.length > 0;
    if (!owned) {
      // Unattributed: the awaiting joiner treats it as its own and reports it.
      if (awaiting === undefined) orphaned.push(conflict);
      continue;
    }
    if (owner.callId !== awaiting) orphaned.push(conflict);
  }
  if (orphaned.length === 0) return undefined;
  const details = orphaned
    .map(conflict => `${conflict?.rel ?? '?'} — ${conflict?.reason ?? 'conflict'} (owner: ${ownerLabel(conflict?.owner)})`)
    .join('; ');
  return {
    level: 'warn',
    message: `modify batch: ${orphaned.length} merge conflict(s) — ${details}`,
  };
}
