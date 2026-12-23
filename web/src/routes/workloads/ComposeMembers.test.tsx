import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes, useNavigate } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import type { DockerContainer, DockerContainerList } from '@/api/types';
import {
  composeEvidence, containerGroupOf, groupContainers, LABEL_CONFIG_FILES, LABEL_CONFIG_HASH,
  LABEL_CONTAINER_NUMBER, LABEL_PROJECT, LABEL_SERVICE, LABEL_WORKING_DIR,
} from '@/domain/workloads';
import { formatTimestamp } from '@/domain/format';
import { BACKEND, stubBackend, urlOf } from '@/test/backend';
import { WorkloadDetail } from './WorkloadDetail';
import { WorkloadList } from './WorkloadList';

afterEach(() => vi.unstubAllGlobals());

const path = '/api/v1/docker/containers';
const list = BACKEND[path] as DockerContainerList;
const sweep = list.last_sweep!;
const base = list.containers[0]!;
const project = 'ops/A+B';
function member(id: string, labels: Record<string, string> = {}): DockerContainer {
  const dockerId = id.repeat(64);
  return {
    ...base, name: `worker-${id}`, object_id: `obj_${id.repeat(32)}`,
    container_id: dockerId, short_id: dockerId.slice(0, 12),
    identity: { ...base.identity, value: dockerId },
    observation: { ...base.observation!, sweep_id: sweep.sweep_id },
    labels: {
      [LABEL_PROJECT]: project, [LABEL_SERVICE]: 'api.main', [LABEL_CONTAINER_NUMBER]: '1',
      [LABEL_CONFIG_FILES]: '/a/compose.yml', [LABEL_WORKING_DIR]: '/a',
      [LABEL_CONFIG_HASH]: `private-${id}`, 'io.localplane.note': 'private-note', ...labels,
    },
  };
}

function Back() {
  const navigate = useNavigate();
  return <button onClick={() => navigate(-1)}>Browser Back</button>;
}

it('inspects competing origins, opens the exact retained namesake and restores the filtered project via Back', async () => {
  const operator = userEvent.setup();
  const current = member('b');
  const retained = {
    ...member('a', { [LABEL_CONFIG_FILES]: '/old/compose.yml', [LABEL_WORKING_DIR]: '/old' }),
    name: current.name, observed_in_latest_sweep: false,
    observation: { ...base.observation!, observed_at: '2026-07-14T05:30:00Z', freshness: 'stale' as const },
  };
  const other = member('c', { [LABEL_PROJECT]: 'ops/a+b' });
  const containers = [current, retained, other];
  stubBackend({
    [path]: { ...list, containers, count: 3, last_sweep: { ...sweep, object_count: 2 } },
    [`${path}/${retained.object_id}`]: retained,
  });
  render(<MemoryRouter initialEntries={['/workloads?keep=1']}>
    <Routes>
      <Route path="workloads" element={<WorkloadList />} />
      <Route path="workloads/:objectId" element={<WorkloadDetail />} />
    </Routes>
    <Back />
  </MemoryRouter>);
  const inspect = await screen.findByRole('link', { name: `Inspect members of ${project}` });
  expect(inspect).toHaveAttribute('href', '/workloads?keep=1&group=ops%2FA%2BB');
  const before = vi.mocked(fetch).mock.calls.length;
  inspect.focus();
  await operator.keyboard('{Enter}');
  expect(await screen.findByText('Project membership')).toBeInTheDocument();
  expect(screen.getByText('Showing Compose project')).toHaveFocus();
  expect(vi.mocked(fetch)).toHaveBeenCalledTimes(before);
  expect(screen.queryByText(other.name)).not.toBeInTheDocument();
  expect(screen.getAllByText(/2 distinct stored · 1 tied to latest inventory · different stored labels, not confirmed in one inventory/)).toHaveLength(2);
  expect(screen.getAllByText('Same name, distinct object IDs')).toHaveLength(2);
  expect(document.body).not.toHaveTextContent(/private-|compose\.yml|replaced|removed/i);
  const row = (c: DockerContainer) => screen.getByRole('group', { name: `${c.name} · ${c.object_id}` });
  expect(row(current)).toHaveTextContent('seen in latest inventory');
  expect(row(current)).toHaveTextContent('Config files #2 · Working directory #2');
  expect(row(current)).toHaveTextContent(current.container_id);
  expect(row(retained)).toHaveTextContent('not seen in latest inventory');
  expect(row(retained)).toHaveTextContent('Config files #1 · Working directory #1');
  expect(row(retained)).toHaveTextContent('Service api.main · Replica 1');
  expect(row(retained)).toHaveTextContent(formatTimestamp(retained.observation.observed_at)!);
  expect(row(retained)).toHaveTextContent(retained.container_id);
  const link = within(row(retained)).getByRole('link');
  expect(link).toHaveAttribute('href', `/workloads/${retained.object_id}`);
  await operator.click(link);
  await screen.findByText(/Compose labels place this container/);
  expect(vi.mocked(fetch).mock.calls.map(([url]) => urlOf(url))).toContain(`${path}/${retained.object_id}`);
  await operator.click(screen.getByRole('button', { name: 'Browser Back' }));
  await screen.findByText('Project membership');
  expect(row(retained)).toBeInTheDocument();
  expect(screen.getByRole('link', { name: 'Show all groups' })).toHaveAttribute('href', '/workloads?keep=1');
  expect(screen.getByRole('button', { name: 'Compare saved inventories' })).toBeEnabled();
});

it('separates targeted labels, incomplete reads and missing roles from inventory ID coverage', async () => {
  const targeted = { ...member('a', { [LABEL_SERVICE]: 'unknown' }), observation: base.observation };
  const clipped = `${'x'.repeat(512)}…`;
  const uncertain = {
    ...member('b', {
      [LABEL_CONFIG_FILES]: clipped, [LABEL_WORKING_DIR]: ' ', [LABEL_SERVICE]: '',
      [LABEL_CONTAINER_NUMBER]: '',
    }),
    observation: base.observation, observed_in_latest_sweep: false,
  };
  stubBackend({ [path]: {
    ...list, containers: [targeted, uncertain], count: 2,
    last_sweep: { ...sweep, status: 'partial', freshness: 'stale', issues: [
      { source: 'docker', code: 'inspect_failed', message: 'Inspection denied', detail: {} },
    ] },
  } });
  render(<MemoryRouter initialEntries={['/workloads?group=ops%2FA%2BB']}><WorkloadList /></MemoryRouter>);
  await screen.findByText('Project membership');
  expect(screen.getByText('Inspection denied', { exact: false })).toBeInTheDocument();
  expect(screen.getByText(/0 stored project labels tied to the latest inventory/)).toBeInTheDocument();
  expect(screen.getAllByText('Labels from another sweep')).toHaveLength(2);
  expect(screen.getByText('seen in latest inventory')).toBeInTheDocument();
  expect(screen.queryByText(/competing labels/)).not.toBeInTheDocument();
  const row = screen.getByRole('group', { name: `${uncertain.name} · ${uncertain.object_id}` });
  expect(row).toHaveTextContent('not seen in latest inventory');
  expect(row).toHaveTextContent('Service label missing · Replica unknown');
  expect(screen.getByRole('group', { name: `${targeted.name} · ${targeted.object_id}` }))
    .toHaveTextContent('Service unknown · Replica 1');
  expect(row).toHaveTextContent('Config files truncated · Working directory missing');
});

it('keeps targeted observations with no inventory separate from membership evidence', async () => {
  const record = { ...member('a'), observed_in_latest_sweep: null };
  stubBackend({ [path]: { ...list, last_sweep: null, containers: [record] } });
  render(<MemoryRouter initialEntries={['/workloads?group=ops%2FA%2BB']}><WorkloadList /></MemoryRouter>);
  await screen.findByText('Project membership');
  const row = screen.getByRole('group', { name: `${record.name} · ${record.object_id}` });
  expect(row).toHaveTextContent('membership unknown');
  expect(row).toHaveTextContent('No inventory to compare');
  expect(row).toHaveTextContent('Service api.main');
  expect(row).toHaveTextContent(formatTimestamp(record.observation!.observed_at)!);
});

it('explains a clipped project without turning its prefix into a breadcrumb or group filter', async () => {
  const operator = userEvent.setup();
  const clipped = `${'x'.repeat(512)}…`;
  const record = member('d', { [LABEL_PROJECT]: clipped });
  stubBackend({ [path]: { ...list, containers: [record] }, [`${path}/${record.object_id}`]: record });
  render(<MemoryRouter initialEntries={['/workloads']}><Routes>
    <Route path="workloads" element={<WorkloadList />} />
    <Route path="workloads/:objectId" element={<WorkloadDetail />} />
  </Routes></MemoryRouter>);
  await screen.findByText('Compose project label truncated');
  await operator.click(screen.getByRole('link', { name: /worker-d/ }));
  await operator.click(await screen.findByRole('tab', { name: 'Labels' }));
  expect(screen.getByText('Truncated · value hidden')).toBeVisible();
  expect(document.body.innerHTML).not.toContain(clipped);
  expect(document.querySelector('a[href*="group="]')).toBeNull();
  expect(screen.queryByText('Project membership')).not.toBeInTheDocument();
});

it('does not turn replicas, service hashes or a partial sweep into competing project labels', () => {
  const records = [
    member('a'), member('b', { [LABEL_CONTAINER_NUMBER]: '2' }),
    member('c', { [LABEL_SERVICE]: 'db' }),
  ];
  const evidence = composeEvidence(records, { ...sweep, status: 'partial' });
  expect(evidence.files.count).toBe(1);
  expect(evidence.directories.count).toBe(1);
  expect(groupContainers(records)[0]?.configHash).toBeNull();
});

it('scopes competing labels to the latest inventory only when both origins were recorded there', async () => {
  const containers = [member('a'), member('b', {
    [LABEL_SERVICE]: 'db', [LABEL_CONFIG_FILES]: '/other.yml',
  })];
  stubBackend({ [path]: { ...list, containers, count: 2, last_sweep: { ...sweep, object_count: 2 } } });
  render(<MemoryRouter initialEntries={['/workloads?group=ops%2FA%2BB']}><WorkloadList /></MemoryRouter>);
  await screen.findByText('Project membership');
  expect(screen.getByText('Config files', { selector: 'b' }).parentElement)
    .toHaveTextContent('2 distinct stored · 2 tied to latest inventory · competing labels in latest inventory');
  expect(screen.getByText('Working directory', { selector: 'b' }).parentElement)
    .toHaveTextContent('1 distinct stored · 1 tied to latest inventory');
});

it('compares exact independent labels, never picking a first origin or grouping clipped project prefixes', () => {
  const records = [
    member('a'), member('b', { [LABEL_CONFIG_FILES]: '/b.yml,/a/compose.yml' }),
    member('c', { [LABEL_WORKING_DIR]: '/elsewhere' }),
  ];
  for (const order of [records, [...records].reverse()]) {
    const [group] = groupContainers(order);
    expect(group).toMatchObject({ configFile: null, workingDir: null });
    const evidence = composeEvidence(group!.containers, sweep);
    expect(evidence.files.latest).toBe(2);
    expect(evidence.directories.latest).toBe(2);
  }
  const clipped = `${'x'.repeat(512)}…`;
  const groups = groupContainers(['a', 'b'].map(id => member(id, { [LABEL_PROJECT]: clipped })));
  expect(groups.map(g => g.origin)).toEqual(['standalone', 'standalone']);
});

it('treats blank project labels consistently in groups and detail breadcrumbs', () => {
  for (const project of ['', '   ']) {
    const record = member('d', { [LABEL_PROJECT]: project });
    const expected = { name: record.name, origin: 'standalone' };
    expect(groupContainers([record])[0]).toMatchObject(expected);
    expect(containerGroupOf(record)).toMatchObject(expected);
  }
});
