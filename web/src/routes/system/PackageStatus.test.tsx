import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { refreshAll } from '@/hooks/useResource';
import { PackageStatus } from './PackageStatus';
import report from './package-report.fixture.json';

afterEach(() => vi.unstubAllGlobals());

function click() {
  fireEvent.click(screen.getByRole('button', { name: 'Observe packages' }));
}

function reply(value: unknown = report, status = 200) {
  return new Response(JSON.stringify(value), { status });
}

describe('Local package inspection', () => {
  it('only reads on demand and filters returned identities without another request', async () => {
    const fetch = vi.fn().mockResolvedValueOnce(reply());
    vi.stubGlobal('fetch', fetch);
    const { rerender } = render(<PackageStatus />);
    act(() => refreshAll());
    rerender(<PackageStatus />);
    expect(fetch).not.toHaveBeenCalled();
    click();
    const list = within(await screen.findByRole('list'));
    expect(fetch).toHaveBeenCalledWith('/api/v1/system/packages/observe', expect.objectContaining({
      method: 'POST', credentials: 'same-origin',
    }));
    expect(fetch.mock.calls[0]?.[1]).not.toHaveProperty('body');
    expect(list.getAllByRole('listitem')).toHaveLength(3);
    expect(screen.getByText(/1 newer \(not held\) · 1 held/)).toBeVisible();
    expect(screen.getByText(/Stale · 2d/)).toBeVisible();
    expect(screen.getByText(/No verified advisories/)).toBeVisible();
    expect(screen.getByText(/1d interval/)).toBeVisible();
    expect(screen.getByText('Reboot requested')).toBeVisible();
    const filter = screen.getByRole('combobox');
    fireEvent.change(filter, { target: { value: 'held' } });
    expect(list.getByRole('listitem')).toHaveTextContent('libssl3:amd64');
    expect(list.getByRole('listitem')).toHaveTextContent('3.0.13-0ubuntu3.10');
    fireEvent.change(filter, { target: { value: 'available' } });
    expect(list.getByRole('listitem')).toHaveTextContent('1:8.5.0-2ubuntu10.4');
    fireEvent.change(filter, { target: { value: 'unknown' } });
    expect(list.getByRole('listitem')).toHaveTextContent('libssl3:i386');
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'curl' } });
    expect(screen.getByText(/No matches in the returned rows/)).toBeVisible();
    act(() => refreshAll());
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it.each([401, 403])('dates earlier evidence on failure, clears on %i and recovers', async status => {
    const fetch = vi.fn().mockResolvedValueOnce(reply()).mockResolvedValueOnce(reply({}, 503))
      .mockResolvedValueOnce(reply({}, status)).mockResolvedValueOnce(reply({
        ...report, issues: ['input_limit', 'index_corrupt', 'lz4_unavailable'], truncated: true,
        reboot_marker: 'not_seen',
      }));
    vi.stubGlobal('fetch', fetch);
    render(<PackageStatus />);
    click();
    await screen.findByRole('list');
    click();
    expect(await screen.findByRole('alert')).toHaveTextContent('failed');
    expect(screen.getByText(/Earlier result — not current/)).toHaveTextContent(report.observed_at);
    expect(screen.getByRole('list')).toBeVisible();
    click();
    expect(await screen.findByRole('alert')).toHaveTextContent('Access denied');
    expect(screen.queryByRole('list')).toBeNull();
    expect(screen.queryByText(/Reboot requested/)).toBeNull();
    click();
    expect(await screen.findByText(/Truncated/)).toBeVisible();
    expect(screen.getByText(/Damaged or incomplete/)).toHaveTextContent('LZ4 support unavailable');
    expect(screen.queryByText(/Earlier result/)).toBeNull();
  });

  it('does not turn unsupported, malformed or missing evidence into an all-clear', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(reply({ ...report, rows: [null] }))
      .mockResolvedValueOnce(reply({ ...report, issues: ['index_records'] }))
      .mockResolvedValueOnce(reply({
        ...report, observed_at: '2026-01-04T00:00:00+00:00', status: 'unavailable', issues: ['status'], index_count: 0,
        oldest_index_age_seconds: null, unattended_interval_days: null, upgrade_stamp: null,
        held_count: 0, available_count: 0, installed_count: 0, compared_count: 0, rows: [],
      }))
      .mockResolvedValueOnce(reply({ error: { code: 'unauthorized_peer', message: 'PRIVATE' } }, 502)));
    render(<PackageStatus />);
    click();
    expect(await screen.findByRole('alert')).toHaveTextContent('Unreadable');
    click();
    await screen.findByRole('list');
    click();
    expect(await screen.findByText(/Other package managers/)).toBeVisible();
    expect(screen.getByText(/Age unknown/)).toBeVisible();
    expect(screen.getByText('Reboot requested')).toBeVisible();
    const earlier = screen.getByText(/Earlier inventory — not current/);
    expect(earlier).toHaveTextContent(report.observed_at);
    fireEvent.click(earlier);
    expect(screen.getByText(/Earlier lists: 1 read/)).toHaveTextContent(/Stale · 2d old.*2 of 3 compared/);
    expect(screen.getByText(/Some index records/)).toBeVisible();
    click();
    expect(await screen.findByRole('alert')).toHaveTextContent('agent refused');
    expect(screen.queryByText(/Earlier inventory|Reboot requested|PRIVATE/)).toBeNull();
    expect(screen.queryByRole('list')).toBeNull();
  });

  it('shows no comparisons as unknown even when a list was read', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(reply({
      ...report, compared_count: 0, available_count: 0,
      rows: report.rows.map(row => ({ ...row, comparison: 'unknown', candidate: null, origin: null })),
    })));
    render(<PackageStatus />);
    click();
    expect(await screen.findByText(/Candidates unknown/)).toHaveTextContent('0 of 3 compared');
    expect(screen.queryByText(/0 newer/)).toBeNull();
    expect(screen.getAllByText(/Not compared/)).toHaveLength(3);
  });

  it('prevents duplicate reads and discards late results after navigation', async () => {
    let finish!: (response: Response) => void;
    const fetch = vi.fn().mockReturnValueOnce(new Promise<Response>(resolve => { finish = resolve; }));
    vi.stubGlobal('fetch', fetch);
    const view = render(<PackageStatus />);
    click();
    const button = screen.getByRole('button', { name: 'Reading packages…' });
    expect(button).toBeDisabled();
    fireEvent.click(button);
    view.unmount();
    expect(fetch.mock.calls[0]?.[1].signal.aborted).toBe(true);
    render(<PackageStatus />);
    await act(async () => finish(reply()));
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(screen.getByText('Not yet observed.')).toBeVisible();
  });
});
