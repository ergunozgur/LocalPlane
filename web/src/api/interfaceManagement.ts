import { request } from './client';
import type { components } from './schema';
import type { Intent, Run } from './types';

type Schema = components['schemas'];
export const reconcileMtu = 'network.interface.reconcile_mtu';
export type Revision = { mtu?: number; admin_up?: boolean };

type Decision = Schema['OperatorAdoptRequest'] | Schema['OperatorReleaseIntentRequest']
  | Schema['OperatorReviseRequest'] | Schema['OperatorAdoptRuntimeRequest'];
const record = (id: string, body: Decision) =>
  request<Schema['TransitionResult'] | Schema['IntentRevisionResult']>(
    `/network/interfaces/${encodeURIComponent(id)}/operator-intent`, { method: 'POST', body });
const expected = (intent: Intent) => ({
  expected_intent_id: intent.intent_id,
  expected_version: intent.version,
});

export const interfaceManagement = {
  adopt: (id: string, observation_id: string, expected_next_version: number) => record(id, {
    kind: 'adopt', observation_id, expected_next_version, accept_outcomes: true,
  }),
  release: (intent: Intent) => record(intent.object_id, {
    kind: 'release', ...expected(intent), accept_outcomes: true,
  }),
  revise: (intent: Intent, observation_id: string, fields: Revision) => record(intent.object_id, {
    kind: 'revise', ...expected(intent), observation_id, fields, accept_outcomes: true,
  }),
  adoptRuntime: (intent: Intent, observation_id: string) => record(intent.object_id, {
    kind: 'adopt_runtime', ...expected(intent), observation_id, accept_outcomes: true,
  }),
  observePath: () =>
    request<Schema['ManagementPathObservationResult']>('/management-path/observations/refresh', { method: 'POST' }),
  plan: (id: string) => request<Run>('/runs', {
    method: 'POST', body: { operation: { type: reconcileMtu, object_id: id } } satisfies Schema['CreateRunRequest'],
  }),
  keep: (runId: string) => request<Run>(`/runs/${encodeURIComponent(runId)}/guard/keep`, {
    method: 'POST', body: { acknowledge: true } satisfies Schema['KeepGuardedRunRequest'],
  }),
};
