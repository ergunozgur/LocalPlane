import { StrictMode } from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ClockStatus } from './ClockStatus';
import fixture from './clock.test.json';

const fetchMock = vi.fn<typeof fetch>();
const reply = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });
const observe = () => fireEvent.click(screen.getByRole('button', { name: 'Observe clock' }));

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-01-02T03:04:05Z'));
  vi.stubGlobal('fetch', fetchMock.mockReset());
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('host clock observation', () => {
  it('only posts on demand, using the authenticated boundary with no inputs', async () => {
    const view = render(<StrictMode><ClockStatus /></StrictMode>);
    view.rerender(<StrictMode><ClockStatus /></StrictMode>);
    expect(screen.getByRole('status')).toHaveTextContent('Not observed');
    expect(fetchMock).not.toHaveBeenCalled();
    fetchMock.mockResolvedValueOnce(reply(fixture));
    observe();
    expect(await screen.findByText('Reported unsynchronized')).toBeVisible();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [path, options] = fetchMock.mock.calls[0]!;
    expect(path).toBe('/api/v1/system/clock/observe');
    expect(options).toMatchObject({ method: 'POST', credentials: 'same-origin' });
    expect(options).not.toHaveProperty('body');
    expect(screen.getByText('systemd-timesyncd.service').parentElement).toHaveTextContent('active');
    expect(screen.getByText('2026-01-01 13:00:00+01:00')).toBeVisible();
    expect(screen.getByText('Europe/Paris')).toBeVisible();
    expect(screen.getByText('2026-01-01 12:00:00 UTC')).toBeVisible();
    expect(screen.getByText('2026-01-01 12:00:01 UTC')).toBeVisible();
    expect(screen.getByText('2026-01-02 03:04:05.000Z')).toBeVisible();
    expect(screen.getByText('fr_FR.UTF-8')).toBeVisible();
    expect(screen.getByText('2026-01-01 11:59:59')).toBeVisible();
    expect(screen.getByText('-1.4 ms')).toBeVisible();
    expect(screen.getByText(/1799 s earlier/)).toBeVisible();
    expect(screen.getByText(/Link: 0/)).toHaveTextContent('System: 1 (name match)');
  });

  it('replaces prior evidence with partial chrony and unsupported results, not zero drift', async () => {
    const { clock } = fixture;
    const partial = { ...fixture, status: 'partial', clock: {
      ...clock, local: null, zone: null,
      rtc: { status: 'not_exposed', reading: null, mode: 'LOCAL' },
      sync: {
        can_ntp: true, ntp: false, synchronized: null, kernel: null,
        services: [{ unit: 'chronyd', state: 'active' }], server_named: null,
        timed_out: false, sample_status: 'unavailable', sample: null, timesyncd_lists: [],
      },
    } };
    fetchMock.mockResolvedValueOnce(reply(fixture)).mockResolvedValueOnce(reply(partial))
      .mockResolvedValueOnce(reply({ observed_at: fixture.observed_at, clock: null, status: 'unavailable' }));
    render(<ClockStatus />);
    observe();
    await screen.findByText('-1.4 ms');
    observe();
    expect(await screen.findByText('Sync unknown')).toBeVisible();
    expect(screen.getByRole('status')).toHaveTextContent('Partial snapshot');
    expect(screen.getByText('chronyd.service')).toBeVisible();
    expect(screen.getByText('No rtc0 reading exposed')).toBeVisible();
    expect(screen.getByText('LOCAL')).toBeVisible();
    expect(screen.getByText(/No NTP message available/)).toBeVisible();
    expect(screen.queryByText(/ ms$/)).not.toBeInTheDocument();
    observe();
    expect(await screen.findByText('Unsupported host')).toBeVisible();
    expect(screen.queryByText('chronyd.service')).not.toBeInTheDocument();
  });

  it('distinguishes a missing list, timeout and server alarm from zero and local failure', async () => {
    const { clock } = fixture;
    fetchMock.mockResolvedValueOnce(reply({ ...fixture, status: 'partial', clock: { ...clock, sync: {
      ...clock.sync, timed_out: true, timesyncd_lists: clock.sync.timesyncd_lists.slice(1),
      sample_status: 'server_alarm', sample: null, synchronized: null, kernel: 'ok',
    } } }));
    render(<ClockStatus />);
    observe();
    expect(await screen.findByText('Sync unknown')).toBeVisible();
    expect(screen.getByText(/System: Unknown/)).toHaveTextContent('Link: 0');
    expect(screen.getByText(/local read deadline/)).toBeVisible();
    expect(screen.getByText(/Server reported unsynchronized/)).toBeVisible();
  });

  it.each([{ synchronized: undefined }, { ntp: 'false' }, { services: [null] },
    { timesyncd_lists: [null] }, { sample: {} }, { private: true }])('keeps the dated result on incompatible replies: %j', async (bad) => {
    const { clock } = fixture;
    fetchMock.mockResolvedValueOnce(reply(fixture)).mockResolvedValueOnce(reply({
      ...fixture, clock: { ...clock, sync: { ...clock.sync, ...bad } },
    }));
    render(<ClockStatus />);
    observe();
    await screen.findByText('-1.4 ms');
    observe();
    expect(await screen.findByRole('alert')).toHaveTextContent('Unreadable');
    expect(screen.getByRole('status')).toHaveTextContent('Earlier result');
    expect(screen.getByText('-1.4 ms')).toBeVisible();
  });

  it.each([401, 403])('dates earlier evidence on failure, clears on %i and recovers', async (status) => {
    const { clock } = fixture;
    const updated = { ...fixture, clock: { ...clock, sync: {
      ...clock.sync, synchronized: true, kernel: 'ok',
      sample: { ...clock.sync.sample, server_minus_host_ns: 0 },
    } } };
    fetchMock.mockResolvedValueOnce(reply(fixture))
      .mockResolvedValueOnce(reply({ error: { code: 'failed', message: 'private' } }, 503))
      .mockResolvedValueOnce(reply({}, status)).mockResolvedValueOnce(reply(updated));
    render(<ClockStatus />);
    observe();
    await screen.findByText('-1.4 ms');
    vi.setSystemTime(new Date('2026-01-02T03:05:05Z'));
    observe();
    expect(await screen.findByRole('alert')).toHaveTextContent('observation failed');
    expect(screen.getByRole('status')).toHaveTextContent('Earlier result');
    expect(screen.getByText('2026-01-02 03:04:05.000Z')).toBeVisible();
    expect(screen.queryByText(/private/)).not.toBeInTheDocument();
    observe();
    expect(await screen.findByRole('alert')).toHaveTextContent('Access denied');
    expect(screen.queryByText('-1.4 ms')).not.toBeInTheDocument();
    expect(screen.queryByText('2026-01-02 03:04:05.000Z')).not.toBeInTheDocument();
    observe();
    expect(await screen.findByText('Reported synchronized')).toBeVisible();
    expect(screen.getByText('0 ms')).toBeVisible();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('does not present an unreadable response as a result', async () => {
    fetchMock.mockResolvedValueOnce(reply({}));
    render(<ClockStatus />);
    observe();
    expect(await screen.findByRole('alert')).toHaveTextContent('Unreadable');
    expect(screen.queryByText('Clock snapshot')).not.toBeInTheDocument();
  });

  it('disables overlap and aborts on unmount without restoring a late reply', async () => {
    let finish!: (response: Response) => void;
    fetchMock.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    const view = render(<ClockStatus />);
    observe();
    const button = screen.getByRole('button', { name: 'Observing clock…' });
    expect(button).toBeDisabled();
    fireEvent.click(button);
    view.unmount();
    expect(fetchMock.mock.calls[0]![1]?.signal?.aborted).toBe(true);
    render(<ClockStatus />);
    await act(async () => { finish(reply(fixture)); });
    expect(screen.getByRole('status')).toHaveTextContent('Not observed');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
