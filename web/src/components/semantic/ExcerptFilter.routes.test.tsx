import { fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { AuthenticationProvider } from '@/auth/AuthProvider';
import { UnitDetail } from '@/routes/system/UnitDetail';
import { WorkloadDetail } from '@/routes/workloads/WorkloadDetail';
import { stubBackend } from '@/test/backend';

afterEach(() => vi.unstubAllGlobals());

const time = '2026-08-27T21:47:01Z';
const message = 'lost connection';
const logs = {
  object_id: 'obj_ct', container_id: 'abc123def4567890'.repeat(4), source: 'docker.container.logs', read_at: time,
  requested_lines: 50, truncated: false, line_limit: 2000, byte_limit: 1048576, line_count: 1,
  lines: [{ timestamp: time, stream: 'stderr', message }],
};

it('binds even the first log reply to the selected record, not the first responding container', async () => {
  const url = '/api/v1/docker/containers/obj_ct/logs';
  stubBackend({ [url]: logs });
  render(<MemoryRouter initialEntries={['/workloads/obj_ct?tab=logs']}>
    <Routes><Route path="/workloads/:objectId" element={<WorkloadDetail />} /></Routes>
  </MemoryRouter>);
  await screen.findByText('Read recent logs');
  for (const mismatch of [{ container_id: 'b'.repeat(64) }, { container_id: 'b'.repeat(64) }, { object_id: 'obj_other' }]) {
    vi.mocked(fetch).mockResolvedValueOnce(Response.json({ ...logs, ...mismatch }));
    fireEvent.click(screen.getByText(/^(Read recent logs|Read again)$/));
    expect(await screen.findByRole('alert')).toHaveTextContent('did not match');
    expect(screen.queryByText(message)).toBeNull();
    expect(screen.queryByLabelText('Filter messages')).toBeNull();
  }
  fireEvent.click(screen.getByText('Read again'));
  expect(await screen.findByText(message)).toBeVisible();
  expect(screen.getByLabelText('Filter messages')).toHaveValue('');
});

it.each([
  {
    path: '/system/obj_unit', tab: 'Journal', read: 'Acknowledge and read journal',
    url: '/api/v1/systemd/units/obj_unit/journal',
    result: {
      object_id: 'obj_unit', canonical_id: 'ModemManager.service', status: 'ok', retrieved_at: time,
      since: '2026-08-27T21:32:01Z', boot_id: 'boot', truncated: false, coverage: 'complete', gaps: [],
      entries: [{ timestamp: time, priority: '3', message, boot_id: 'boot', invocation_id: null }],
    },
  },
  {
    path: '/workloads/obj_ct', tab: 'Logs', read: 'Read recent logs',
    url: '/api/v1/docker/containers/obj_ct/logs',
    result: logs,
  },
])('$tab: filters a requested excerpt inside the actual route, then clears on session loss', async ({ path, tab, read, url, result }) => {
  stubBackend({ [url]: result });
  render(<MemoryRouter initialEntries={[path]}>
    <AuthenticationProvider>
      <Routes>
        <Route path="/system/:objectId" element={<UnitDetail />} />
        <Route path="/workloads/:objectId" element={<WorkloadDetail />} />
      </Routes>
    </AuthenticationProvider>
  </MemoryRouter>);
  const posts = () => vi.mocked(fetch).mock.calls.filter(([, options]) => options?.method === 'POST');
  fireEvent.click(await screen.findByRole('tab', { name: tab }));
  const trigger = await screen.findByRole('button', { name: read });
  expect(posts()).toHaveLength(0);
  fireEvent.click(trigger);
  await screen.findByText(message);
  const requests = vi.mocked(fetch).mock.calls.length;
  const filter = screen.getByRole('textbox', { name: 'Filter messages' });
  fireEvent.change(filter, { target: { value: 'absent' } });
  expect(screen.getByText(/0 of 1 shown/)).toBeVisible();
  fireEvent.click(screen.getByText('Clear filters'));
  expect(screen.getByText(message)).toBeVisible();
  fireEvent.change(filter, { target: { value: 'lost' } });
  expect(fetch).toHaveBeenCalledTimes(requests);
  expect(posts()).toHaveLength(1);
  expect(posts()[0]?.[0]).toBe(tab === 'Logs' ? `${url}?tail=50` : url);
  expect(posts()[0]?.[1]?.body).toBe(tab === 'Logs' ? undefined : JSON.stringify({ acknowledge_sensitive: true }));
  vi.mocked(fetch).mockResolvedValueOnce(new Response(null, { status: 401 }));
  fireEvent.click(screen.getByRole('button', { name: tab === 'Logs' ? 'Read again' : read }));
  await screen.findByText(/Your session ended/);
  expect(screen.queryByText(message)).toBeNull();
  expect(screen.queryByDisplayValue('lost')).toBeNull();
  expect(posts()).toHaveLength(2);
});
