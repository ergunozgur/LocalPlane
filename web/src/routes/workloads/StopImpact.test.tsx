import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import type { DockerContainer, DockerContainerList } from '@/api/types';
import { BACKEND, stubBackend, urlOf } from '@/test/backend';
import { WorkloadDetail } from './WorkloadDetail';

const path = '/api/v1/docker/containers';
const list = BACKEND[path] as DockerContainerList;
const sweep = list.last_sweep!;
const base = list.containers[0]!;

function record(digit: string, network_mode: string | null): DockerContainer {
  const id = digit.repeat(64);
  const claim = {
    owner: { provider: 'docker', instance: id, label: base.name, version: sweep.provider_version },
    confidence: 'confirmed', evidence_sources: ['docker.containers'],
  };
  return {
    ...base, object_id: `obj_${digit.repeat(32)}`, container_id: id, short_id: id.slice(0, 12),
    identity: { ...base.identity, value: id },
    observation: { ...base.observation!, observation_id: `obs_${digit}`, sweep_id: sweep.sweep_id,
      provider_version: sweep.provider_version, method: 'unix_socket_http' },
    ownership: { ...base.ownership, reason: 'docker_declares_this_container',
      created_by: { ...claim, relation: 'created_by', reason: 'docker_created_this_container' },
      configured_by: { ...claim, relation: 'configured_by', reason: 'docker_holds_this_container_s_configuration' } },
    network_mode, ports: [], networks: [],
  };
}

const owner = { ...record('a', 'host'), name: 'edge' };
const subject = record('b', `container:${owner.container_id}`);
const detail = `${path}/${subject.object_id}`;
const route = `/workloads/${subject.object_id}`;
const reads = () => vi.mocked(fetch).mock.calls.map(([url]) => urlOf(url));
const assessment = async () => within(await screen.findByRole('tabpanel', { name: 'Lifecycle' }));

function open(selected: DockerContainer | Response, rows: DockerContainer[] = [], initial = `${route}?tab=lifecycle`) {
  stubBackend({
    [detail]: selected,
    [path]: { ...list, containers: rows, count: rows.length, last_sweep: { ...sweep, object_count: rows.length } },
  });
  render(<MemoryRouter initialEntries={[initial]}>
    <Routes><Route path="workloads/:objectId" element={<WorkloadDetail />} /></Routes>
  </MemoryRouter>);
}

afterEach(() => vi.unstubAllGlobals());

it('inspects stop impact from Overview without reads, then follows only the exact stack declaration', async () => {
  const user = userEvent.setup();
  const replacement = { ...record('c', 'bridge'), name: owner.name };
  open(subject, [subject, replacement, owner], route);
  const tab = await screen.findByRole('tab', { name: 'Lifecycle' });
  // The record rail starts its three existing reads after the detail mounts.
  await waitFor(() => expect(reads().sort()).toEqual([detail, '/api/v1/findings', '/api/v1/changes', '/api/v1/runs'].sort()));
  const before = reads();
  await user.click(tab);
  const panel = await assessment();
  expect(panel.getByText('Stop impact unknown')).toBeVisible();
  expect(panel.getByText(subject.container_id)).toBeVisible();
  expect(panel.getByText(subject.observation!.observed_at)).toBeVisible();
  expect(panel.getByText(sweep.sweep_id)).toBeVisible();
  expect(panel.getByText('monitoring')).toBeVisible();
  expect(panel.getAllByText('Docker · confirmed')).toHaveLength(2);
  expect(panel.getByText(/Requests a shared stack/)).toBeVisible();
  expect(panel.getByText(/proxy or VPN/)).toHaveTextContent(/confirmed interface does not identify/);
  expect(panel.getByText(/external clients/)).toBeVisible();
  expect(panel.getByText(/No automatic rollback/)).toHaveTextContent(/separate way back in/);
  expect(panel.getByText(/No start, stop or restart workflow/)).toBeVisible();
  expect(panel.queryByRole('button')).toBeNull();
  expect(panel.getByRole('link', { name: /management path/ })).toHaveAttribute('href', '/network?view=uplinks');
  expect(panel.getByRole('link', { name: /saved labels/ })).toHaveAttribute('href', `${route}?tab=declaration`);
  const stack = panel.getByRole('link', { name: /Network stack/ });
  expect(stack).toHaveAttribute('href', `${route}?tab=networking`);
  expect(reads()).toEqual(before);
  await user.click(stack);
  expect(await screen.findByRole('link', { name: /edge/ })).toHaveAttribute('href', `/workloads/${owner.object_id}?tab=networking`);
  expect(reads().slice(before.length).sort()).toEqual([path, '/api/v1/host']);
  expect(vi.mocked(fetch).mock.calls.every(([, options]) => options?.method === 'GET')).toBe(true);
});

it('keeps a retained host-mode record separate from a same-name replacement with a different owner claim', async () => {
  const replacement = record('d', 'bridge');
  const retained = { ...subject, network_mode: 'host', observed_in_latest_sweep: false,
    ownership: { ...subject.ownership, configured_by: replacement.ownership.configured_by! },
    observation: { ...subject.observation!, sweep_id: 'older', freshness: 'stale' as const,
      fidelity: 'partial', gaps: ['ports'] } };
  open(retained, [replacement]);
  const panel = await assessment();
  expect(panel.getByText(/Host networking needs no published ports/)).toBeVisible();
  expect(panel.getByText(/No published ports recorded/)).toHaveTextContent(/does not rule out/);
  expect(panel.getByText('not seen in latest inventory')).toBeVisible();
  expect(panel.getByText(/stale at read/)).toBeVisible();
  expect(panel.getByText('older')).toBeVisible();
  expect(panel.getByText('ports')).toBeVisible();
  expect(panel.getByText('Configured by').nextElementSibling).toHaveTextContent('Unknown');
  expect(panel.getByText(subject.container_id)).toBeVisible();
  expect(panel.queryByText(replacement.container_id)).toBeNull();
  expect(panel.getByRole('link', { name: /Network stack/ })).toHaveAttribute('href', `${route}?tab=networking`);
  expect(reads()).not.toContain(path);
});

it.each(['missing', 'ambiguous'])('keeps the %s stack unresolved in Networking', async problem => {
  const rows = problem === 'missing' ? [subject] : [subject, owner, { ...owner, object_id: record('e', null).object_id }];
  const user = userEvent.setup();
  open(subject, rows);
  const panel = await assessment();
  expect(panel.getByText(/Requests a shared stack/)).toBeVisible();
  expect(panel.queryByRole('link', { name: /edge/ })).toBeNull();
  await user.click(panel.getByRole('link', { name: /Network stack/ }));
  expect(await screen.findByText(problem === 'missing' ? /Full ID not found/ : /Target ambiguous/)).toBeVisible();
  expect(screen.queryByRole('link', { name: /edge/ })).toBeNull();
});

it('does not present a substituted response timestamp as the observation date', async () => {
  const fallback = '2026-09-01T04:05:06Z';
  open({ ...subject, observation: { ...subject.observation!, observed_at: fallback,
    freshness: 'never_observed', age_seconds: null } });
  const panel = await assessment();
  expect(panel.getByText('Observation time unknown')).toBeVisible();
  expect(panel.queryByText(fallback)).toBeNull();
  expect(panel.getByText(subject.observation!.observation_id)).toBeVisible();
});

it('keeps missing observation, mode, owner and uncertain identity explicit', async () => {
  open({ ...subject, observation: null, observed_in_latest_sweep: null, network_mode: null,
    identity: { ...subject.identity, confidence: 'low' }, labels: {},
    ownership: { ...base.ownership, state: 'unknown', reason: 'no_observation' } });
  const panel = await assessment();
  expect(panel.getByText(/Identity uncertain/)).toBeVisible();
  expect(panel.getByText(/no dated evidence/)).toBeVisible();
  expect(panel.getByText('membership unknown')).toBeVisible();
  expect(panel.getByText(/Network stack unknown/)).toBeVisible();
  expect(panel.getByText('no observation')).toBeVisible();
  expect(panel.queryByText(/No published ports recorded/)).toBeNull();
});

it('treats a service stack request as a declaration, not a peer identity', async () => {
  open({ ...subject, network_mode: 'service:gateway' });
  const panel = await assessment();
  expect(panel.getByText('service:gateway')).toBeVisible();
  expect(panel.getByText(/A name alone cannot identify/)).toBeVisible();
  expect(panel.getByText('Stop impact unknown')).toBeVisible();
  expect(reads()).not.toContain(path);
});

it('shows a recorded binding without inferring access', async () => {
  open({ ...subject, network_mode: 'bridge', ports: base.ports });
  const panel = await assessment();
  expect(panel.getByText('0.0.0.0:3000 → 3000/tcp')).toBeVisible();
  expect(panel.getByText('Stop impact unknown')).toBeVisible();
  expect(reads()).not.toContain(path);
});

it('shows a denied detail read instead of an assessment', async () => {
  open(new Response(JSON.stringify({ error: { code: 'permission_denied', message: 'Denied', detail: {} } }), { status: 403 }));
  expect(await screen.findByRole('alert')).toHaveTextContent('HTTP 403');
  expect(screen.queryByText('Stop impact unknown')).toBeNull();
  expect(reads()).toEqual([detail]);
});
