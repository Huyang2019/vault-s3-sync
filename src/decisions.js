export function needsVersionChoice(action) {
  return action === 'conflict' || action === 'review';
}

// The preview and executor use the same selection. An empty choice explicitly
// accepts the planned action, including a deletion the user has re-selected.
export function selectedAction(row) {
  if (row.action === 'skip' || row.action === 'excluded') return row.action;
  if (row.action === 'deleteRemote' && row.blocked?.down) return 'skip';
  if (row.action === 'missing') {
    const restore = row.entry ? 'down' : 'up';
    const remove = row.entry ? 'deleteRemote' : 'trashLocal';
    if (row.blocked?.[restore] || (row.choice !== restore && row.choice !== remove)) return 'missing';
  }
  return row.choice || row.action;
}

export function wantsRemoteDelete(row) {
  return selectedAction(row) === 'deleteRemote';
}

export function isRemoval(action) {
  return action === 'deleteRemote' || action === 'move' || action === 'trashLocal';
}

export function isDeleteBatch(rows, limit) {
  // A preview choice must never lower the original batch's protection.
  return rows.filter(row => isRemoval(row.action)).length >= limit;
}

export function executionAction(row, baseline, { manual, batch, batchApproved, deleteMode }) {
  // Choices about the last remaining copy are valid only in a manual preview.
  if (!manual && row.action === 'missing') return 'missing';
  if (!manual && row.action === 'deleteRemote' && row.holdDelete) return 'pendingDelete';
  const action = selectedAction(row);
  if (action === 'trashLocal' && (manual ? batch && !batchApproved : row.manualTrash || batch || baseline.get(row.path)?.pendingTrash)) {
    return 'pendingTrash';
  }
  if (action === 'move' || action === 'deleteRemote') {
    const base = baseline.get(action === 'move' ? row.source : row.path);
    const pending = manual ? batch && !batchApproved :
      deleteMode !== 'scheduled' || batch || base?.pendingDelete || base?.etag === null || base?.renamedTo === null;
    if (pending) return action === 'move' ? 'pendingMove' : 'pendingDelete';
  }
  return action;
}
