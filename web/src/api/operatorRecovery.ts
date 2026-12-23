import { request } from './client';
import type { Change, ProfileInspection, ProfileInspectRequest, ProfileReleaseRequest } from './types';

export const profileOperation = 'network.profile.ipv4_static';

export function inspectProfile(change: Change, signal: AbortSignal) {
  const body: ProfileInspectRequest = { expected_recovery_reason: change.recovery.reason! };
  return request<ProfileInspection>(`/changes/${encodeURIComponent(change.change_id)}/recovery/profile-inspect`, {
    method: 'POST', signal, body, headers: { 'If-Recovery-Revision': String(change.recovery.revision) },
  });
}

export function releaseProfile(change: Change, token: string) {
  const body: ProfileReleaseRequest = {
    expected_recovery_reason: change.recovery.reason!, review_token: token, accept_outcomes: true,
  };
  return request<Change>(`/changes/${encodeURIComponent(change.change_id)}/recovery/profile-release`, {
    method: 'POST', body, headers: { 'If-Recovery-Revision': String(change.recovery.revision) },
  });
}

type Decision = { action: 'retry' } | { action: 'release'; note: string };

// Only called from the reviewed Change. No command, target or simulated statement.
export function operatorRecovery(change: Change, decision: Decision) {
  const { revision, reason } = change.recovery;
  return request<Change>(`/changes/${encodeURIComponent(change.change_id)}/recovery/operator-${decision.action}`, {
    method: 'POST',
    headers: { 'If-Recovery-Revision': String(revision) },
    body: {
      expected_recovery_reason: reason,
      accept_outcomes: true,
      ...(decision.action === 'release' && decision.note ? { note: decision.note } : {}),
    },
  });
}
