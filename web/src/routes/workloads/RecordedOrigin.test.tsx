import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import type { DockerContainer, DockerContainerList } from '@/api/types';
import { formatTimestamp } from '@/domain/format';
import { LABEL_CONFIG_FILES, LABEL_PROJECT, LABEL_SERVICE, LABEL_WORKING_DIR } from '@/domain/workloads';
import { BACKEND, stubBackend, urlOf } from '@/test/backend';
import { WorkloadDetail } from './WorkloadDetail';
import { WorkloadList } from './WorkloadList';

const path = '/api/v1/docker/containers';
const list = BACKEND[path] as DockerContainerList;
const base = list.containers[0]!;
const source = 'org.opencontainers.image.source';
const revision = 'org.opencontainers.image.revision';
const privateUrl = 'https://reader:canary@example.invalid/repo?secret=hidden#ref';
const reads = () => vi.mocked(fetch).mock.calls.map(([url]) => urlOf(url));

afterEach(() => vi.unstubAllGlobals());

function open(record: DockerContainer | Response) {
  stubBackend({ [`${path}/${base.object_id}`]: record });
  render(<MemoryRouter initialEntries={[`/workloads/${base.object_id}?tab=declaration`]}>
    <Routes><Route path="workloads/:objectId" element={<WorkloadDetail />} /></Routes>
  </MemoryRouter>);
}

it('traces a retained project member through Lifecycle without borrowing the namesake’s tag target', async () => {
  const user = userEvent.setup();
  const retained = {
    ...base, observed_in_latest_sweep: false,
    observation: { ...base.observation!, freshness: 'stale', fidelity: 'partial', gaps: ['state'] },
    image: { ...base.image, image_id: `sha256:${'a'.repeat(64)}` },
    labels: { ...base.labels, [source]: privateUrl, [revision]: 'b'.repeat(40), description: 'private-note' },
  };
  const id = 'c'.repeat(64);
  const current = {
    ...base, container_id: id, short_id: id.slice(0, 12), object_id: `obj_${id.slice(0, 32)}`,
    identity: { ...base.identity, value: id },
    image: { ...base.image, image_id: `sha256:${'d'.repeat(64)}` },
    labels: { ...base.labels, [revision]: 'e'.repeat(40) },
  };
  stubBackend({
    [path]: { ...list, containers: [current, retained], count: 2 },
    [`${path}/${retained.object_id}`]: retained,
  });
  render(<MemoryRouter initialEntries={['/workloads?group=monitoring']}>
    <Routes>
      <Route path="workloads" element={<WorkloadList />} />
      <Route path="workloads/:objectId" element={<WorkloadDetail />} />
    </Routes>
  </MemoryRouter>);
  const row = await screen.findByRole('group', { name: `${retained.name} · ${retained.object_id}` });
  await user.click(within(row).getByRole('link'));
  await user.click(await screen.findByRole('tab', { name: 'Lifecycle' }));
  const before = reads();
  await user.click(screen.getByRole('link', { name: 'Inspect saved labels' }));
  const panel = await screen.findByRole('tabpanel', { name: 'Declaration' });
  expect(reads()).toEqual(before);
  for (const fact of [
    retained.object_id, retained.container_id, retained.image.reference!, retained.image.image_id,
    'Tags can move', 'monitoring', 'grafana', base.labels[LABEL_CONFIG_FILES]!, 'abc123',
    retained.labels[revision], 'HTTPS · address hidden', 'OCI labels on the container', 'override image labels',
    'not the deployment source', '3 dropped', 'not seen in latest inventory', 'stale',
    formatTimestamp(retained.observation.observed_at)!, 'partial observation · gaps reported: 1',
  ]) expect(panel).toHaveTextContent(fact);
  for (const other of [id, current.image.image_id, current.labels[revision]]) expect(panel).not.toHaveTextContent(other);
  expect(document.body.innerHTML).not.toMatch(/canary|example\.invalid|secret=|private-note/);
  expect(within(panel).queryByRole('link')).toBeNull();
  expect(screen.getByRole('link', { name: 'monitoring' })).toHaveAttribute('href', '/workloads?group=monitoring');
});

it('keeps URL-shaped project and image data out of the list and links on the way to Labels', async () => {
  const user = userEvent.setup();
  const container = { ...base, image: { ...base.image, reference: privateUrl },
    labels: { [LABEL_PROJECT]: privateUrl, 'org.opencontainers.image.url': privateUrl } };
  stubBackend({ [path]: { ...list, containers: [container], count: 1 }, [`${path}/${base.object_id}`]: container });
  render(<MemoryRouter initialEntries={['/workloads']}><Routes>
    <Route path="workloads" element={<WorkloadList />} />
    <Route path="workloads/:objectId" element={<WorkloadDetail />} />
  </Routes></MemoryRouter>);
  const inspect = await screen.findByRole('button', { name: 'Inspect members' });
  expect(document.body.innerHTML).not.toMatch(/canary|example\.invalid|secret=|group=/);
  await user.click(inspect);
  const row = screen.getByRole('group', { name: `${base.name} · ${base.object_id}` });
  expect(row).toHaveTextContent('Reference hidden');
  await user.click(within(row).getByRole('link'));
  await user.click(await screen.findByRole('tab', { name: 'Labels' }));
  expect(screen.getByText(/omits full source addresses/)).toBeVisible();
  expect(screen.getByText('Source').nextElementSibling).toHaveTextContent('Not recorded');
  expect(document.body.innerHTML).not.toMatch(/canary|example\.invalid|secret=|group=/);
});

it('marks clipped labels without linking a project prefix or exposing sensitive fields', async () => {
  const clipped = `${'🧭'.repeat(512)}…`;
  open({
    ...base, labels: {
      [LABEL_PROJECT]: clipped, [LABEL_SERVICE]: 'api', [LABEL_CONFIG_FILES]: privateUrl,
      [LABEL_WORKING_DIR]: '/opt/$(private-command)', [source]: clipped, [revision]: privateUrl,
      'org.opencontainers.image.url': privateUrl,
    },
    observation: { ...base.observation!, age_seconds: null, freshness: 'never_observed' },
    image: { reference: privateUrl, image_id: null },
  });
  const panel = within(await screen.findByRole('tabpanel', { name: 'Labels' }));
  expect(panel.getAllByText('Truncated · value hidden')).toHaveLength(2);
  expect(panel.getByText('Revision').nextElementSibling).toHaveTextContent('Recorded · value hidden');
  expect(panel.getByText('Service').nextElementSibling).toHaveTextContent('api');
  expect(panel.getByText('Time unknown')).toBeVisible();
  expect(panel.getByText('Freshness').nextElementSibling).toHaveTextContent('unknown');
  expect(panel.queryByText('never observed')).toBeNull();
  expect(document.body.innerHTML).not.toMatch(/🧭|group=|canary|example\.invalid|secret=|private-command/);
});

it('keeps a pinned registry reference distinct from the Engine ID and withholds unsafe labels across tabs', async () => {
  const user = userEvent.setup();
  const reference = `registry.example:5000/api@sha256:${'d'.repeat(64)}`;
  open({
    ...base, image: { reference, image_id: `sha256:${'f'.repeat(64)}` },
    labels: {
      [LABEL_PROJECT]: privateUrl, [LABEL_SERVICE]: 'api\u202Ecanary',
      [source]: 'https://github.com/private-org/private-app?secret=value',
    },
  });
  const panel = await screen.findByRole('tabpanel', { name: 'Labels' });
  expect(panel).toHaveTextContent(reference);
  expect(panel).toHaveTextContent(`sha256:${'f'.repeat(64)}`);
  expect(panel).toHaveTextContent('GitHub · address hidden');
  expect(document.body.innerHTML).not.toMatch(/canary|private-org|secret=|group=/);
  await user.click(screen.getByRole('tab', { name: 'Lifecycle' }));
  expect(screen.getByRole('link', { name: 'Inspect saved labels' })).toBeVisible();
  expect(document.body.innerHTML).not.toMatch(/canary|private-org|secret=|group=/);
});

it('keeps an unattributed declaration and absent image ID unknown even with a tag', async () => {
  open({ ...base, labels: {}, image: { ...base.image, image_id: null } });
  const panel = within(await screen.findByRole('tabpanel', { name: 'Labels' }));
  expect(panel.getByText('Declaration unknown')).toBeVisible();
  expect(panel.getByText(base.image.reference!)).toBeVisible();
  for (const field of ['Engine image ID', 'Source', 'Revision', 'Project']) {
    expect(panel.getByText(field).nextElementSibling).toHaveTextContent('Not recorded');
  }
});

it.each([
  { record: { ...base, observation: null }, reason: 'No container observation' },
  { record: { ...base, identity: { ...base.identity, value: 'f'.repeat(64) } }, reason: 'matching full Docker ID' },
])('does not attribute software without evidence: $reason', async ({ record, reason }) => {
  open(record);
  const panel = await screen.findByRole('tabpanel');
  expect(panel).toHaveTextContent(reason);
  expect(panel).not.toHaveTextContent(/Config hash|Software origin|Engine image ID/);
  expect(screen.queryByRole('link', { name: 'monitoring' })).toBeNull();
});

it('keeps a denied read distinct from missing labels', async () => {
  open(new Response(JSON.stringify({ error: { code: 'permission_denied', message: 'Denied', detail: {} } }), { status: 403 }));
  expect(await screen.findByRole('alert')).toHaveTextContent('HTTP 403');
  expect(screen.queryByText('Recorded origin')).toBeNull();
  expect(reads()).toEqual([`${path}/${base.object_id}`]);
});
