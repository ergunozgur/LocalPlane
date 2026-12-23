import { act, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import fixture from '@/test/fixtures/system-kernel.json';
import { KernelStatus } from './KernelStatus';
import { SystemList } from './SystemList';

function reply(body: unknown = fixture, status = 200) {
  return new Response(JSON.stringify(body), { status });
}

function observe() {
  fireEvent.click(screen.getByRole('button', { name: 'Observe kernel' }));
}

afterEach(() => vi.unstubAllGlobals());

it('opens Kernel from System and compares both outcomes and checks by keyboard without another request', async () => {
  const user = userEvent.setup();
  const fetch = vi.fn<typeof window.fetch>(async (_, init) =>
    init?.method === 'POST' ? reply() : reply({ hostname: 'example' }));
  vi.stubGlobal('fetch', fetch);
  render(<MemoryRouter initialEntries={['/system?view=clock']}><SystemList /></MemoryRouter>);
  screen.getByRole('link', { name: 'Kernel' }).focus();
  await user.keyboard('{Enter}');
  expect(screen.getByRole('link', { name: 'Kernel' })).toHaveAttribute('aria-current', 'page');
  await user.click(screen.getByRole('button', { name: 'Observe kernel' }));
  const toggle = await screen.findByRole('button', { name: /Compare resolutions for net.ipv4.ip_forward/ });
  expect(screen.getAllByRole('button', { name: /Compare resolutions/ })).toHaveLength(1);
  expect(fetch.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1);
  const requests = fetch.mock.calls.length;
  toggle.focus();
  await user.keyboard('{Enter}');
  expect(toggle).toHaveAttribute('aria-expanded', 'true');
  const table = within(screen.getByRole('table', { name: /net.ipv4.ip_forward/ }));
  expect(table.getAllByRole('cell').map(cell => cell.textContent).slice(0, 4))
    .toEqual(['0 → 1', '0 → 0', '1 → 1', '1 → 0']);
  expect(table.getByText(/No live change now.*reload or boot/)).toBeVisible();
  expect(table.getByText(/Live change now, if accepted/)).toBeVisible();
  expect(within(toggle.closest('li')!).getByText('Selected · /usr/lib/sysctl.d/50-network.conf:1')).toBeVisible();
  expect(screen.getByText(/Disabling forwarding/)).toBeVisible();
  expect(table.getByText(/resets other IPv4 settings to host defaults/)).toBeVisible();
  expect(screen.getByText(/IPv4 reset also occurs on reload if live ip_forward changes/)).toBeVisible();
  expect(screen.getByText(/host and workload routing.*unknown/)).toBeVisible();
  expect(screen.queryByRole('radio', { checked: true })).toBeNull();
  await user.tab();
  expect(table.getByRole('radio', { name: 'Adopt running value' })).toHaveFocus();
  await user.keyboard(' ');
  expect(screen.getByText(/After adoption/)).toHaveTextContent(/change to 1 and live to stay at 1/);
  await user.keyboard('{ArrowRight}');
  expect(table.getByRole('radio', { name: 'Reconcile to declaration' })).toBeChecked();
  expect(screen.getByText(/After reconciliation/)).toHaveTextContent(/change to 0.*stay at 0.*Observe kernel.*selected source/);
  await user.keyboard('{Escape}');
  expect(toggle).toHaveFocus();
  expect(screen.queryByRole('table')).toBeNull();
  await user.keyboard(' ');
  expect(screen.queryByRole('radio', { checked: true })).toBeNull();
  expect(fetch).toHaveBeenCalledTimes(requests);
});

it('explains router defaults when reconciling IPv4 forwarding from off to on', async () => {
  const rows = fixture.rows.map(row => row.key === 'net.ipv4.ip_forward'
    ? { ...row, live: '0', origins: row.origins.slice(0, 1) } : row);
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(reply({ ...fixture, rows })));
  render(<KernelStatus />);
  observe();
  fireEvent.click(await screen.findByRole('button', { name: /Compare resolutions/ }));
  expect(screen.getByText(/Enabling forwarding/)).toBeVisible();
  expect(screen.getByText(/resets other IPv4 settings to router defaults/)).toBeVisible();
});

it('keeps IPv6 separate from the IPv4 reset and preserves exact scalar and legacy evidence', async () => {
  const rows = fixture.rows.map(row => {
    if (row.key === 'net.ipv6.conf.all.forwarding') return {
      ...row, live: '0', comparison: 'different',
      origins: [{ path: '/etc/sysctl.d/10-base.conf', line: 5, kind: 'exact', value: '1' }],
    };
    if (row.key === 'fs.file-max') return {
      ...row, comparison: 'different',
      origins: [
        { path: '/etc/sysctl.d/10-base.conf', line: 6, kind: 'exact', value: '9223372036854775806' },
        { path: '/etc/sysctl.conf', line: 2, kind: 'exact', value: '9223372036854775806' },
      ],
    };
    return row;
  });
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(reply({ ...fixture, rows })));
  render(<KernelStatus />);
  observe();
  fireEvent.click(await screen.findByRole('button', { name: /Compare resolutions for net.ipv6/ }));
  expect(screen.getByText(/Enabling forwarding/)).toBeVisible();
  expect(screen.queryByText(/reset/i)).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: /Compare resolutions for fs.file-max/ }));
  const file = within(screen.getByText('fs.file-max').closest('li')!);
  expect(file.getByText(/Selected ·/)).toHaveTextContent('/etc/sysctl.d/10-base.conf:6');
  expect(file.getByText(/disagree after adoption/)).toBeVisible();
  expect(file.getByText('9223372036854775806 → 9223372036854775807')).toBeVisible();
  expect(file.getByText('9223372036854775807 → 9223372036854775806')).toBeVisible();
  expect(file.queryByText(/forwarding/i)).toBeNull();
});

it('invalidates choices during a read, after failure and on a same-second replacement or incomplete scan', async () => {
  let finish!: (response: Response) => void;
  const pending = new Promise<Response>(resolve => { finish = resolve; });
  const incomplete = { ...fixture, coverage: 'incomplete', rows: fixture.rows.map(row => ({ ...row, comparison: 'incomplete' })) };
  vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(reply()).mockReturnValueOnce(pending)
    .mockResolvedValueOnce(reply()).mockResolvedValueOnce(reply()).mockResolvedValueOnce(reply(incomplete)));
  render(<KernelStatus />);
  const compare = { name: /Compare resolutions/ };
  observe();
  fireEvent.click(await screen.findByRole('button', compare));
  fireEvent.click(screen.getByRole('radio', { name: 'Adopt running value' }));
  observe();
  expect(screen.getByText(/Earlier difference/)).toBeVisible();
  expect(screen.queryByRole('table')).toBeNull();
  expect(screen.queryByRole('button', compare)).toBeNull();
  await act(async () => finish(reply({}, 503)));
  await screen.findByRole('alert');
  expect(screen.queryByRole('button', compare)).toBeNull();
  observe();
  fireEvent.click(await screen.findByRole('button', compare));
  expect(screen.queryByRole('radio', { checked: true })).toBeNull();
  fireEvent.click(screen.getByRole('radio', { name: 'Reconcile to declaration' }));
  observe();
  expect(await screen.findByRole('button', compare)).toHaveAttribute('aria-expanded', 'false');
  expect(screen.queryByRole('table')).toBeNull();
  observe();
  await screen.findByText(/Comparison withheld/);
  expect(screen.queryByRole('button', compare)).toBeNull();
});

it('reads only on demand through the authenticated helper and explains competing evidence', async () => {
  const fetch = vi.fn().mockResolvedValue(reply());
  vi.stubGlobal('fetch', fetch);
  const view = render(<KernelStatus />);
  view.rerender(<KernelStatus />);
  fireEvent.popState(window);
  expect(screen.getByText(/Not observed/)).toBeVisible();
  expect(fetch).not.toHaveBeenCalled();
  observe();
  expect(await screen.findByText('6.8.0-17-generic')).toBeVisible();
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(fetch.mock.calls[0]?.[0]).toBe('/api/v1/system/kernel/observe');
  const init = fetch.mock.calls[0]?.[1] as RequestInit;
  expect(init.method).toBe('POST');
  expect(init.body).toBeUndefined();
  expect(init.credentials).toBe('same-origin');
  expect(screen.getByText('2026-03-02 04:05:06 UTC')).toBeVisible();
  expect(screen.getByText('1 differs · 9 not compared')).toBeVisible();
  const first = within(screen.getAllByRole('listitem')[0]!);
  expect(first.getByText('net.ipv4.ip_forward')).toBeVisible();
  expect(first.getByText('Differs')).toBeVisible();
  expect(first.getByText(/Forwarding can affect/)).toBeVisible();
  fireEvent.click(first.getByText(/Conflicting declarations/));
  expect(first.getByText('/etc/sysctl.d/10-base.conf:2')).toBeVisible();
  expect(first.getByText(/· selected/)).toHaveTextContent('/usr/lib/sysctl.d/50-network.conf:1');
  fireEvent.click(screen.getByText(/Source order and masks/));
  expect(screen.getByText(/Masked by/)).toBeVisible();
  expect(screen.getAllByText(/Shadowed by/)).toHaveLength(2);
  expect(screen.getByText('9223372036854775807')).toBeVisible();
  expect(screen.getByText(/Taint persists/)).toBeVisible();
  expect(screen.getByText(/256 bits/)).toBeVisible();
  expect(screen.getByText(/2 loaded/)).toBeVisible();
  expect(screen.getByText(/ro · quiet/)).toBeVisible();
  expect(screen.getByText('Live value unknown')).toBeVisible();
  expect(screen.getByText('Runtime file')).toBeVisible();
  expect(screen.getAllByText('Uncertain')).toHaveLength(2);
  expect(fetch).toHaveBeenCalledTimes(1);
});

it.each([401, 403])('dates earlier evidence on failure, then clears on %i', async status => {
  vi.stubGlobal('fetch', vi.fn()
    .mockResolvedValueOnce(reply())
    .mockResolvedValueOnce(reply({ error: { code: 'offline', message: 'PRIVATE' } }, 503))
    .mockResolvedValueOnce(reply({}, status)));
  render(<KernelStatus />);
  observe();
  await screen.findByText('Differs');
  observe();
  expect(await screen.findByRole('alert')).toHaveTextContent(/observation failed/);
  expect(screen.queryByText(/PRIVATE/)).not.toBeInTheDocument();
  expect(screen.getByRole('status')).toHaveTextContent(/Earlier result.*2026-03-02 04:05:06 UTC/);
  expect(screen.getByText('Differs')).toBeVisible();
  observe();
  await screen.findByText(/Access denied/);
  expect(screen.queryByText('Differs')).not.toBeInTheDocument();
  expect(screen.queryByText(/2026-03-02/)).not.toBeInTheDocument();
});

it('rejects malformed evidence, recovers and replaces stale comparisons on changes', async () => {
  const changed = {
    ...fixture, coverage: 'changed', observed_at: '2026-03-02T04:07:08+00:00',
    rows: fixture.rows.map(row => ({ ...row, comparison: 'changed' })),
  };
  vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(reply())
    .mockResolvedValueOnce(reply({ ...fixture, kernel: { ...fixture.kernel, boot_flags: ['PRIVATE'] } }))
    .mockResolvedValueOnce(reply(changed)));
  render(<KernelStatus />);
  observe();
  await screen.findByText('Differs');
  observe();
  await screen.findByRole('alert');
  expect(screen.getByText('Differs')).toBeVisible();
  expect(screen.queryByText(/PRIVATE/)).not.toBeInTheDocument();
  observe();
  await screen.findByText(/Comparison withheld/);
  expect(screen.getByText(/04:07:08 UTC/)).toBeVisible();
  expect(screen.queryByRole('button', { name: /Compare resolutions/ })).toBeNull();
  expect(screen.queryByText('Differs')).not.toBeInTheDocument();
  expect(screen.queryByRole('alert')).not.toBeInTheDocument();
});

it('shows unavailable without inventing a comparison', async () => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(reply({
    ...fixture, status: 'unavailable', sources: [],
    kernel: { release: null, build: null, taint: null, entropy_bits: null, modules: null,
      boot_flags: null, reboot_marker: 'unknown' },
    rows: fixture.rows.map(row => ({ ...row, live: null, comparison: 'missing', origins: [] })),
  })));
  render(<KernelStatus />);
  observe();
  await screen.findByText(/No usable evidence/);
  expect(screen.queryByRole('list')).not.toBeInTheDocument();
});

it('retains the dated snapshot if precedence or runtime-only evidence is contradictory', async () => {
  const first = fixture.rows[0]!;
  const reordered = { ...first, comparison: 'match', origins: [...first.origins].reverse() };
  const timestamp = '#1 SMP PREEMPT_DYNAMIC Thu, 05 Sep 2024 10:52:50 +0000';
  const initial = { ...fixture, kernel: { ...fixture.kernel, build: timestamp } };
  const masked = [...fixture.sources];
  masked.splice(4, 0, { path: '/etc/sysctl.d/50-network.conf', state: 'masked' });
  vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(reply(initial))
    .mockResolvedValueOnce(reply({ ...fixture, rows: [reordered, ...fixture.rows.slice(1)] }))
    .mockResolvedValueOnce(reply({ ...fixture, sources: masked }))
    .mockResolvedValueOnce(reply({ ...fixture, rows: [{ ...first, comparison: 'runtime' }, ...fixture.rows.slice(1)] })));
  render(<KernelStatus />);
  observe();
  await screen.findByText(timestamp);
  for (let i = 0; i < 3; i++) {
    observe();
    expect(await screen.findByRole('alert')).toHaveTextContent(/Unreadable/);
    expect(screen.getByRole('status')).toHaveTextContent(/Earlier result.*04:05:06 UTC/);
    expect(screen.getByText('Differs')).toBeVisible();
    expect(screen.queryByRole('button', { name: /Compare resolutions/ })).toBeNull();
  }
});

it('prevents duplicates, aborts on departure and ignores late completion after remount', async () => {
  let finish!: (value: Response) => void;
  const fetch = vi.fn().mockReturnValue(new Promise<Response>(resolve => { finish = resolve; }));
  vi.stubGlobal('fetch', fetch);
  const view = render(<KernelStatus />);
  observe();
  const button = screen.getByRole('button', { name: 'Observing kernel…' });
  expect(button).toBeDisabled();
  fireEvent.click(button);
  expect(fetch).toHaveBeenCalledTimes(1);
  view.unmount();
  expect(fetch.mock.calls[0]?.[1].signal.aborted).toBe(true);
  render(<KernelStatus />);
  await act(async () => finish(reply()));
  expect(screen.getByText(/Not observed/)).toBeVisible();
  expect(fetch).toHaveBeenCalledTimes(1);
});
