import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { WorkloadRuntime } from './WorkloadRuntime';
import { WorkloadDetail } from './WorkloadDetail';
import { BACKEND, stubBackend } from '@/test/backend';
import type { DockerContainer, DockerContainerList, Sweep } from '@/api/types';

const baseList = BACKEND['/api/v1/docker/containers'] as DockerContainerList;
const baseContainer = BACKEND['/api/v1/docker/containers/obj_ct'] as DockerContainer;
const baseSweep = baseList.last_sweep as Sweep;

afterEach(() => {
  vi.unstubAllGlobals();
});

function makeSweep(
  status: Sweep['status'],
  issues: Sweep['issues'] = [],
): Sweep {
  return { ...baseSweep, scope: 'inventory', status, issues };
}

function renderRuntime(sweep: Sweep | null, containers: DockerContainer[] = []): void {
  const list: DockerContainerList = {
    ...baseList,
    last_sweep: sweep,
    count: containers.length,
    containers,
  };
  stubBackend({
    '/api/v1/docker/containers': list,
    ...Object.fromEntries(containers.map((c) => [`/api/v1/docker/containers/${encodeURIComponent(c.object_id)}`, c])),
  });
  render(
    <MemoryRouter initialEntries={['/workloads/runtime']}>
      <Routes>
        <Route path="/workloads/runtime" element={<WorkloadRuntime />} />
        <Route path="/workloads/:objectId" element={<WorkloadDetail />} />
      </Routes>
    </MemoryRouter>,
  );
}

function runtimeRow(name: string): HTMLElement {
  return within(screen.getByRole('table', { name: 'Runtimes' }))
    .getByText(name, { selector: 'span' })
    .closest('tr') as HTMLElement;
}

describe('WorkloadRuntime inventory evidence', () => {
  it('keeps empty groups unknown when there is no inventory sweep', async () => {
    renderRuntime(null);

    await screen.findByText('docker compose');
    expect(screen.getByText('No stored containers')).toBeInTheDocument();
    expect(screen.getByText('No completed container inventory is recorded')).toBeInTheDocument();
    for (const name of ['docker compose', 'docker']) {
      expect(within(runtimeRow(name)).getByText('unknown')).toBeInTheDocument();
      expect(within(runtimeRow(name)).getByText(/inventory completeness is unknown/i)).toBeInTheDocument();
    }
    expect(within(runtimeRow('podman')).getByText(/not detected by this build/i)).toBeInTheDocument();
  });

  it('does not describe the no-sweep state as empty when containers were returned', async () => {
    renderRuntime(null, [baseContainer]);

    await screen.findByText('docker compose');
    expect(screen.getByText('No completed container inventory is recorded')).toBeInTheDocument();
    expect(screen.getByText('Runtime-group assessment is limited to the containers returned in this read.')).toBeInTheDocument();
    expect(within(runtimeRow('docker compose')).getByText('yes')).toBeInTheDocument();
    expect(within(runtimeRow('docker compose')).getByText(/1 project, from compose labels on the containers/i)).toBeInTheDocument();
    expect(screen.queryByText('No runtime groups were returned.')).not.toBeInTheDocument();
  });

  it.each([
    ['failed', makeSweep('failed')],
    ['partial', makeSweep('partial', [{
      source: 'docker.containers',
      code: 'partial_read',
      message: 'some containers unreadable',
      detail: {},
    }])],
  ] as const)('shows sweep caveat and unknown empty-group status for a %s inventory', async (_status, sweep) => {
    renderRuntime(sweep);

    await screen.findByText('docker compose');
    expect(screen.getByText('Observation was not complete')).toBeInTheDocument();
    expect(within(runtimeRow('docker compose')).getByText('unknown')).toBeInTheDocument();
    expect(within(runtimeRow('docker')).getByText('unknown')).toBeInTheDocument();
  });

  it('describes zero groups only as none observed in a complete inventory', async () => {
    renderRuntime(makeSweep('ok'));

    await screen.findByText('docker compose');
    expect(within(runtimeRow('docker compose')).getByText('none observed')).toBeInTheDocument();
    expect(within(runtimeRow('docker')).getByText('none observed')).toBeInTheDocument();
    expect(screen.queryByText(/^no$/)).not.toBeInTheDocument();
  });

  it('preserves positive provider evidence in a partial inventory', async () => {
    const composeContainer: DockerContainer = {
      ...baseContainer,
      labels: { ...baseContainer.labels, 'com.docker.compose.project': 'observed-project' },
    };
    renderRuntime(makeSweep('partial'), [composeContainer]);

    await screen.findByText('docker compose');
    expect(screen.getByText('Observation was not complete')).toBeInTheDocument();
    expect(within(runtimeRow('docker compose')).getByText('yes')).toBeInTheDocument();
    expect(within(runtimeRow('docker compose')).getByText('1 project, from compose labels on the containers')).toBeInTheDocument();
    expect(within(runtimeRow('docker')).getByText('unknown')).toBeInTheDocument();
    expect(screen.getByText('grafana/grafana-oss:latest')).toBeInTheDocument();
  });
});

describe('stored image consumers', () => {
  const first = {
    ...baseContainer, name: 'worker', object_id: 'obj_a', container_id: 'container-a',
    image: { reference: 'repo/one:1', image_id: 'sha256:a' },
  };
  const second = {
    ...first, object_id: 'obj_b', container_id: 'container-b',
    image: { reference: 'repo/one:1', image_id: 'sha256:b' },
    runtime: { ...first.runtime, state: 'running', running: true },
  };
  const retained: DockerContainer = {
    ...first, object_id: 'obj_old', container_id: 'container-old',
    image: { ...first.image, reference: 'repo/other:1' },
    observed_in_latest_sweep: false,
    observation: { ...first.observation!, freshness: 'stale' },
  };
  const unresolved = {
    ...first, object_id: 'obj_unknown', container_id: 'container-unknown',
    image: { ...first.image, image_id: null },
    observed_in_latest_sweep: null, observation: null,
    runtime: { ...first.runtime, state: null, running: null },
  };

  it.each([false, true])('keeps reference, evidence and links with each record (reverse: %s)', async (reverse) => {
    const records = [first, second, retained, unresolved];
    renderRuntime(makeSweep('ok'), reverse ? records.reverse() : records);
    const table = await screen.findByRole('table', { name: /Images in use by stored container record/ });
    expect(screen.getByText('2 known IDs · 1 record without ID')).toBeInTheDocument();
    expect(within(table).getByRole('columnheader', { name: 'Engine image ID' })).toBeInTheDocument();
    const rows = within(table).getAllByRole('row').slice(1);
    expect(rows).toHaveLength(3);
    expect(within(rows[0]!).getByText('sha256:a')).toBeInTheDocument();
    expect(within(rows[0]!).getByText('2 containers')).toBeInTheDocument();
    expect(within(rows[1]!).getByText('sha256:b')).toBeInTheDocument();
    expect(within(rows[2]!).getByText('Not reported')).toBeInTheDocument();
    expect(within(table).getAllByRole('link').map((link) => link.getAttribute('href'))).toEqual([
      '/workloads/obj_a', '/workloads/obj_old', '/workloads/obj_b', '/workloads/obj_unknown',
    ]);
    const consumers = within(rows[0]!).getAllByRole('listitem');
    expect(consumers[0]).toHaveTextContent('repo/one:1');
    expect(consumers[1]).toHaveTextContent('repo/other:1');
    expect(consumers[1]).toHaveTextContent('not seen in latest inventory · observation: stale · recorded state: exited');
    expect(rows[1]).toHaveTextContent('seen in latest inventory · observation: current · recorded state: running');
    expect(rows[2]).toHaveTextContent('membership unknown · observation: unknown · recorded state: unknown');
    expect(rows[2]).toHaveTextContent('repo/one:1');

    const link = within(rows[1]!).getByRole('link', { name: 'worker container-b' });
    link.focus();
    await userEvent.setup().keyboard('{Enter}');
    const label = await screen.findByText('Engine image ID', { selector: 'dt' });
    expect(label.nextElementSibling).toHaveTextContent('sha256:b');
    expect(screen.getByText('Image reference').nextElementSibling).toHaveTextContent('repo/one:1');
    expect(screen.getByText('obj_b')).toBeInTheDocument();
  });

  it('keeps a known ID without a reference and separates sweep freshness from record freshness', async () => {
    renderRuntime({ ...makeSweep('failed'), freshness: 'stale' }, [
      { ...first, observed_in_latest_sweep: false, image: { ...first.image, reference: null } },
    ]);
    const table = await screen.findByRole('table', { name: /Images in use/ });
    expect(screen.getByText('Latest inventory: failed · stale')).toBeInTheDocument();
    expect(table).toHaveTextContent('not seen in latest inventory · observation: current');
    expect(table).toHaveTextContent('sha256:a');
    expect(table).toHaveTextContent('Reference not reported');
    expect(within(table).getByRole('link', { name: 'worker container-a' })).toHaveAttribute('href', '/workloads/obj_a');
  });

  it('distinguishes zero known IDs from no records', async () => {
    renderRuntime(null, [
      unresolved,
      { ...unresolved, object_id: 'obj_empty', container_id: 'empty', image: { reference: null, image_id: null } },
    ]);
    const table = await screen.findByRole('table', { name: /Images in use/ });
    expect(screen.getByText('No inventory recorded')).toBeInTheDocument();
    expect(screen.getByText(/Records without an ID are listed separately/)).toBeInTheDocument();
    expect(screen.getByText('0 known IDs · 2 records without ID')).toBeInTheDocument();
    expect(within(table).getAllByText('Not reported')).toHaveLength(2);
    expect(within(table).getByText('Reference not reported')).toBeInTheDocument();
    expect(within(table).getByRole('link', { name: 'worker empty' })).toHaveAttribute('href', '/workloads/obj_empty');
  });
});
