import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes, useNavigate } from 'react-router-dom';
import { NetworkList } from './NetworkList';
import { InterfaceDetail } from './InterfaceDetail';
import { BACKEND, stubBackend, urlOf } from '@/test/backend';
import type { NetworkInterfaceList } from '@/api/types';
import { refreshAll } from '@/hooks/useResource';

afterEach(() => vi.unstubAllGlobals());

function response(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status });
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void; reject: (reason?: unknown) => void } {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function listWith(interfaces: unknown[], sweepId = 'swp_initial'): NetworkInterfaceList {
  const base = BACKEND['/api/v1/network/interfaces'] as NetworkInterfaceList;
  return {
    ...base,
    count: interfaces.length,
    interfaces: interfaces as NetworkInterfaceList['interfaces'],
    last_sweep: {
      ...(base.last_sweep as NonNullable<NetworkInterfaceList['last_sweep']>),
      sweep_id: sweepId,
      capability: 'network.observe',
      status: 'ok',
      issues: [],
      object_count: interfaces.length,
    },
  };
}

function renderNetwork(): void {
  render(
    <MemoryRouter initialEntries={['/network']}>
      <Routes><Route path="network" element={<NetworkList />} /></Routes>
    </MemoryRouter>,
  );
}

function interfaceReads(fetchMock: ReturnType<typeof vi.fn<typeof fetch>>) {
  return fetchMock.mock.calls.filter(([input, init]) =>
    urlOf(input) === '/api/v1/network/interfaces' && (init?.method ?? 'GET') === 'GET');
}

function observationPosts(fetchMock: ReturnType<typeof vi.fn<typeof fetch>>) {
  return fetchMock.mock.calls.filter(([input, init]) =>
    urlOf(input) === '/api/v1/network/observations/refresh' && init?.method === 'POST');
}

const BACKEND_NETWORK = BACKEND['/api/v1/network/interfaces'] as NetworkInterfaceList;

function interfaceTable() {
  return within(screen.getByRole('table', { name: 'Network interfaces' }));
}

describe('interface panels', () => {
  const base = BACKEND_NETWORK.interfaces[0]!;
  const name = 'veth-very-long-interface-name-for-a-narrow-screen';
  const older = {
    ...base, name, object_id: 'old/port', observed_in_latest_sweep: false,
    management: { ...base.management, state: 'managed' }, reconciliation: 'drifted',
    observation: { ...base.observation!, freshness: 'stale' },
    link: { ...base.link!, admin_up: false, carrier: null, carrier_changes: 0 },
    statistics: { ...base.statistics!, rx_bytes: 0, tx_bytes: null },
  };
  const other = {
    ...base, name, object_id: 'new-port',
    link: { ...base.link!, carrier: false, carrier_changes: null },
    statistics: null,
  };

  it('enters the selected tab and returns to the exact opener after tab changes and Back', async () => {
    const user = userEvent.setup();
    const inventory = listWith([other, older]);
    stubBackend({
      '/api/v1/network/interfaces': inventory,
      '/api/v1/network/interfaces/old%2Fport': older,
    });
    function Detail() {
      const navigate = useNavigate();
      return <><InterfaceDetail /><button onClick={() => navigate(-1)}>Browser Back</button></>;
    }
    render(<MemoryRouter initialEntries={['/network']}>
      <Routes>
        <Route path="/network" element={<NetworkList />} />
        <Route path="/network/:objectId" element={<Detail />} />
      </Routes>
    </MemoryRouter>);
    const opener = { name: 'Open old/port' };
    (await screen.findByRole('link', opener)).focus();
    await user.keyboard('{Enter}');
    expect(await screen.findByRole('tab', { name: 'Overview' })).toHaveFocus();
    await user.keyboard('{ArrowRight}');
    expect(screen.getByRole('tab', { name: 'Configure' })).toHaveFocus();
    inventory.interfaces.reverse();
    await user.click(screen.getByRole('button', { name: 'Browser Back' }));
    expect(await screen.findByRole('link', opener)).toHaveFocus();
    const search = screen.getByRole('searchbox');
    await user.type(search, 'veth');
    act(() => refreshAll());
    await waitFor(() => expect(interfaceReads(vi.mocked(fetch))).toHaveLength(4));
    expect(search).toHaveFocus();
    expect(vi.mocked(fetch).mock.calls.every(([, options]) => options?.method === 'GET')).toBe(true);
  });

  it('keeps the exact Open link focused inside its scrollport when history arrives after Back', async () => {
    const user = userEvent.setup();
    const delayed = deferred<Response>();
    const row = { ...base, name, object_id: 'long/port' };
    const inventory = listWith([row], row.observation!.sweep_id);
    const reading = { object_id: row.object_id, observation_id: row.observation!.observation_id,
      observed_at: row.observation!.observed_at, carrier: true, operstate: 'up',
      comparable_to_previous: true, rx_bytes: 200, tx_bytes: 300 };
    let reads = 0;
    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async input => {
      if (urlOf(input) === '/api/v1/network/traffic' && ++reads === 2) return delayed.promise;
      return urlOf(input) === '/api/v1/network/interfaces' ? response(inventory) : response({}, 404);
    }));
    function Detail() {
      const navigate = useNavigate();
      return <button onClick={() => navigate(-1)}>Back</button>;
    }
    render(<MemoryRouter initialEntries={['/network?q=keep']}>
      <Routes>
        <Route path="/network" element={<NetworkList />} />
        <Route path="/network/:objectId" element={<Detail />} />
      </Routes>
    </MemoryRouter>);
    const opener = { name: 'Open long/port' };
    await user.click(await screen.findByRole('link', opener));
    await user.click(screen.getByRole('button', { name: 'Back' }));
    const restored = await screen.findByRole('link', opener);
    expect(restored).toHaveFocus();
    const port = screen.getByRole('region', { name: 'Scroll Network interfaces' });
    expect(port).toHaveAttribute('tabindex', '0');
    expect(within(port).getByRole('link', { name })).toHaveAttribute('href', '/network/long%2Fport');
    await act(async () => delayed.resolve(response({ host_id: inventory.host_id, limited: false, sweeps: [
      { sweep_id: 'earlier', complete_inventory: true, readings: [{ ...reading, observation_id: 'old',
        observed_at: '2026-08-27T21:46:50Z', rx_bytes: 10, tx_bytes: 20, comparable_to_previous: false }] },
      { sweep_id: row.observation!.sweep_id, complete_inventory: true, readings: [reading] },
    ] })));
    await screen.findByText(/Trends · RX/);
    expect(port).toContainElement(restored);
    expect(restored).toHaveFocus();
    expect(reads).toBe(2);
    expect(screen.getByRole('link', { name: 'Uplinks · failover replay' })).toHaveAttribute('href', '/network?q=keep&view=uplinks');
  });

  it('keeps exact dated link records reachable on a narrow inventory even when the finder excludes one', async () => {
    vi.stubGlobal('innerWidth', 320);
    const user = userEvent.setup();
    stubBackend({ '/api/v1/network/interfaces': listWith([older, other]) });
    render(
      <MemoryRouter initialEntries={['/network']}>
        <Routes>
          <Route path="network" element={<NetworkList />} />
          <Route path="network/new-port" element={<p>New port overview</p>} />
        </Routes>
      </MemoryRouter>,
    );
    const table = await screen.findByRole('table', { name: 'Network interfaces' });
    const card = within(table.closest('section')!);
    const grid = table.closest('section')!.parentElement!;
    expect(Array.from(grid.querySelectorAll(':scope > section h2'), h => h.textContent))
      .toEqual(['Interfaces', 'Addressing summary', 'Link state']);
    expect(grid.querySelector('section section')).toBeNull();
    expect(card.getByRole('link', { name: 'Uplinks ›' })).toHaveAttribute('href', '/network?view=uplinks');
    const designer = screen.getByRole('button', { name: 'Design link profiles' });
    expect(grid).toContainElement(designer);
    expect(table.closest('section')).not.toContainElement(designer);
    designer.focus();
    await user.keyboard('{Enter}');
    expect(designer).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByRole('heading', { name: 'Link settings' }).closest('section')).toBeNull();
    await user.keyboard('{Enter}');
    const calls = vi.mocked(fetch).mock.calls.length;
    await user.selectOptions(screen.getByRole('combobox', { name: 'Inventory membership' }), 'retained');
    const header = card.getByRole('heading', { name: 'Interfaces' }).parentElement!;
    expect(header).toHaveTextContent('all stored records');
    expect(header).toHaveTextContent(/1\s*managed/);
    expect(header).toHaveTextContent(/1\s*observed/);
    expect(header).toHaveTextContent(/0\s*observe-only/);
    expect(card.getByRole('status')).toHaveTextContent('1 of 2 stored');
    expect(interfaceTable().getByRole('link', { name: /veth-.*old\/port/ })).toHaveAttribute('href', '/network/old%2Fport');
    expect(table).toHaveTextContent(name);
    expect(table).not.toHaveTextContent('new-port');
    for (const word of ['healthy', 'managed', 'drifted', 'stale', '1000 Mb/s', 'MTU 1500']) {
      expect(table).toHaveTextContent(word);
    }
    expect(interfaceTable().getByText('0 B').closest('a')).toHaveAttribute('href', '/network/old%2Fport?tab=traffic');
    expect(interfaceTable().getByRole('img', { name: 'TX bytes unknown' })).toBeVisible();
    const links = within(screen.getByRole('table', { name: 'Link state' }));
    const old = within(links.getByRole('row', { name: /old\/port/ }));
    expect(old.getByText('down')).toBeVisible();
    expect(old.getByRole('img', { name: 'Carrier unknown' })).toBeVisible();
    expect(old.getByText('0')).toBeVisible();
    expect(old.getByText('stale')).toBeVisible();
    expect(old.getByText('not seen in latest inventory')).toBeVisible();
    expect(old.getByRole('time')).toHaveAttribute('datetime', older.observation.observed_at);
    expect(links.getByText('no')).toBeVisible();
    expect(links.getByRole('img', { name: 'Carrier change count unknown' })).toBeVisible();
    const target = links.getByRole('link', { name: /new-port/ });
    expect(target).toHaveTextContent(name);
    expect(fetch).toHaveBeenCalledTimes(calls);
    target.focus();
    await user.keyboard('{Enter}');
    expect(screen.getByText('New port overview')).toBeVisible();
  });

  it('does not turn a fallback read time, missing counters or unsafe integers into samples', async () => {
    stubBackend({ '/api/v1/network/interfaces': listWith([{
      ...older, observation: { ...older.observation, freshness: 'never_observed' },
      statistics: { ...older.statistics, rx_bytes: 2 ** 53 },
      link: { ...older.link, carrier_changes: -1 },
    }, { ...other, observation: null, link: null }]) });
    renderNetwork();
    await screen.findByRole('table', { name: 'Network interfaces' });
    expect(interfaceTable().getByText('RX Not exact')).toBeVisible();
    expect(interfaceTable().getByRole('img', { name: 'No traffic counters reported' })).toBeVisible();
    for (const caption of ['Link state', 'Addressing summary']) {
      const panel = within(screen.getByRole('table', { name: caption }));
      expect(panel.queryByRole('time')).toBeNull();
      expect(panel.queryByText('current')).toBeNull();
      expect(panel.getAllByText('Observation time unknown')).toHaveLength(2);
      expect(panel.getByRole('link', { name: /old\/port/ })).toHaveAttribute('href', '/network/old%2Fport');
    }
    expect(within(screen.getByRole('table', { name: 'Link state' })).getByText('Not exact')).toBeVisible();
  });
});

describe('local interface finder', () => {
  const base = BACKEND_NETWORK.interfaces[0]!;
  const address = base.addresses![0]!;
  const latest = {
    ...base, name: 'veth42', object_id: 'obj_a73b', interface_kind: 'veth',
    addresses: [
      { ...address, address: '192.0.2.10' },
      { ...address, address: '192.0.2.1' },
      { ...address, family: 'inet6', address: '2001:db8:42::7', prefix_length: 64 },
    ],
  };
  const retained = {
    ...latest, object_id: 'obj_99ee', observed_in_latest_sweep: false,
    identity: { ...base.identity, value: '02:00:00:00:00:34' },
    link: { ...base.link!, mac_address: '02:00:00:00:00:34', ifindex: 7 },
    observation: { ...base.observation!, sweep_id: 'swp_previous', freshness: 'stale', age_seconds: 900 },
    addresses: [{ ...address, address: '198.51.100.8' }],
  };
  const missing = {
    ...base, name: 'br-app', object_id: 'obj_83df', interface_kind: 'bridge',
    observed_in_latest_sweep: null, addresses: null, link: null, observation: null,
  };
  const empty = { ...latest, name: 'tap0', object_id: 'obj_f0ad', interface_kind: 'tun', addresses: [] };
  const inventory = listWith([retained, latest, missing, empty], 'swp_1');
  inventory.last_sweep = { ...inventory.last_sweep!, status: 'partial', object_count: 2 };

  async function openFinder() {
    stubBackend({ '/api/v1/network/interfaces': inventory });
    renderNetwork();
    return screen.findByRole('searchbox', { name: 'Find interfaces' });
  }

  it('keeps duplicate names in order with stable destinations, independent membership and freshness', async () => {
    const user = userEvent.setup();
    const input = await openFinder();
    const scope = screen.getByRole('combobox', { name: 'Inventory membership' });
    const calls = vi.mocked(fetch).mock.calls.length;
    await user.type(input, ' ETH4 ');
    const links = interfaceTable().getAllByRole('link', { name: /veth42/ });
    expect(links.map((link) => link.getAttribute('href'))).toEqual(['/network/obj_99ee', '/network/obj_a73b']);
    expect(links[0]).toHaveTextContent('obj_99ee');
    expect(links[1]).toHaveTextContent('obj_a73b');
    await user.selectOptions(scope, 'retained');
    expect(interfaceTable().getByText('stale')).toBeInTheDocument();
    expect(interfaceTable().getByText('not seen in latest inventory')).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('1 of 4 stored');
    expect(screen.getByText('Observation was not complete')).toBeInTheDocument();
    expect(screen.getByText('4 stored addresses')).toBeInTheDocument();
    expect(screen.getByText('latest-sighted')).toHaveTextContent('2 latest-sighted');
    await user.selectOptions(scope, 'latest');
    expect(interfaceTable().getByText('obj_a73b')).toBeInTheDocument();
    expect(interfaceTable().queryByText('stale')).not.toBeInTheDocument();
    await user.selectOptions(scope, 'unknown');
    expect(screen.getByText('No matching interfaces')).toBeInTheDocument();
    await user.clear(input);
    expect(interfaceTable().getByRole('link', { name: 'br-app' })).toBeInTheDocument();
    expect(interfaceTable().getByText('membership unknown')).toBeInTheDocument();
    expect(fetch).toHaveBeenCalledTimes(calls);
  });

  it('explains partial and exact collapsed address hits beside the link, keeping the full summary', async () => {
    vi.stubGlobal('innerWidth', 320); // DOM reachability only; jsdom does not measure layout.
    const input = await openFinder();
    const search = (value: string) => fireEvent.change(input, { target: { value } });
    for (const value of ['DB8:42', '::7/6', '/64']) {
      search(value);
      const link = interfaceTable().getByRole('link', { name: /veth42/ });
      expect(link.closest('td')).toHaveTextContent('Address · 2001:db8:42::7/64');
      expect(interfaceTable().getByText('192.0.2.10/24 +2')).toBeInTheDocument();
      expect(screen.getByRole('status')).toHaveTextContent('1 of 4 stored');
    }
    search('192.0.2.1');
    expect(interfaceTable().getByText('Address · 192.0.2.1/24 · 2 matches')).toBeInTheDocument();
    search('198.51.100.8/24');
    expect(interfaceTable().getByText('Address · 198.51.100.8/24')).toBeInTheDocument();
    expect(interfaceTable().getByText('stale')).toBeInTheDocument();
    search('OBJ_83');
    expect(interfaceTable().getByText('obj_83df')).toBeInTheDocument();
    expect(interfaceTable().getByRole('img', { name: 'no address source was available' })).toBeInTheDocument();
    search('tun');
    expect(interfaceTable().getByText('Kind · tun')).toBeInTheDocument();
    expect(interfaceTable().getByText('none')).toBeInTheDocument();
    search('.*');
    expect(screen.getByText('No matching interfaces')).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('0 of 4 stored · Addresses unknown for 1 in scope');
    expect(within(screen.getByRole('table', { name: 'Addressing summary' })).getByText('2001:db8:42::7/64')).toBeInTheDocument();
  });

  it('clears both filters with Escape or the keyboard button, restores focus and never fetches', async () => {
    const user = userEvent.setup();
    const input = await openFinder();
    const scope = screen.getByRole('combobox', { name: 'Inventory membership' });
    const clear = screen.getByRole('button', { name: 'Clear filters' });
    const calls = vi.mocked(fetch).mock.calls.length;
    await user.selectOptions(scope, 'latest');
    await user.type(input, 'not-here{Escape}');
    expect(input).toHaveFocus();
    expect(input).toHaveValue('');
    expect(scope).toHaveValue('');
    expect(clear).toBeDisabled();
    await user.keyboard('obj_99ee');
    await user.tab();
    expect(scope).toHaveFocus();
    await user.tab();
    expect(clear).toHaveFocus();
    await user.keyboard('{Enter}');
    expect(input).toHaveFocus();
    expect(screen.getByRole('status')).toHaveTextContent('4 of 4 stored');
    expect(fetch).toHaveBeenCalledTimes(calls);
  });

  it('reapplies the latest input and scope to new evidence without resetting or refetching', async () => {
    const reread = deferred<Response>();
    let reads = 0;
    const fetchMock = vi.fn<typeof fetch>((input) => {
      const path = urlOf(input);
      if (path === '/api/v1/network/interfaces') {
        return ++reads === 1 ? Promise.resolve(response(inventory)) : reread.promise;
      }
      return Promise.resolve(response(BACKEND[path]));
    });
    vi.stubGlobal('fetch', fetchMock);
    renderNetwork();
    const input = await screen.findByRole('searchbox');
    fireEvent.change(input, { target: { value: 'db8' } });
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'latest' } });
    act(() => refreshAll());
    await waitFor(() => expect(reads).toBe(2));
    expect(interfaceTable().getByText('Address · 2001:db8:42::7/64')).toBeInTheDocument();
    fireEvent.change(input, { target: { value: '198.51.' } });
    expect(screen.getByText('No matching interfaces')).toBeInTheDocument();
    await act(async () => reread.resolve(response(listWith([retained, { ...latest,
      addresses: [{ ...address, address: '198.51.100.9' }],
    }]))));
    expect(input).toHaveValue('198.51.');
    expect(interfaceTable().getByText('Address · 198.51.100.9/24')).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('1 of 2 stored');
    expect(interfaceReads(fetchMock)).toHaveLength(2);
    expect(observationPosts(fetchMock)).toHaveLength(0);
  });

  it('does not present an empty inventory as a failed match', async () => {
    stubBackend({ '/api/v1/network/interfaces': { ...listWith([]), last_sweep: null } });
    renderNetwork();
    fireEvent.change(await screen.findByRole('searchbox'), { target: { value: 'veth' } });
    expect(screen.getByText('No stored interfaces')).toBeInTheDocument();
    expect(screen.getByText(/nothing has read interfaces/)).toBeInTheDocument();
    expect(screen.queryByText('No matching interfaces')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Observe network' })).toBeEnabled();
  });

  it('keeps unswept records reachable by keyboard even after a search with no results', async () => {
    const user = userEvent.setup();
    stubBackend({ '/api/v1/network/interfaces': { ...listWith([missing]), last_sweep: null } });
    render(
      <MemoryRouter initialEntries={['/network']}>
        <Routes>
          <Route path="network" element={<NetworkList />} />
          <Route path="network/obj_83df" element={<p>Bridge detail</p>} />
        </Routes>
      </MemoryRouter>,
    );
    const input = await screen.findByRole('searchbox');
    await user.type(input, 'no-hit');
    expect(screen.getByText('No matching interfaces')).toBeInTheDocument();
    expect(screen.getByText(/No inventory sweep recorded/)).toBeInTheDocument();
    await user.keyboard('{Escape}br-app');
    await user.tab();
    await user.tab();
    await user.tab();
    expect(screen.getByRole('region', { name: 'Scroll Network interfaces' })).toHaveFocus();
    await user.tab();
    expect(interfaceTable().getByRole('link', { name: 'br-app' })).toHaveFocus();
    await user.keyboard('{Enter}');
    expect(screen.getByText('Bridge detail')).toBeInTheDocument();
  });
});

describe('explicit network observation', () => {
  it.each(['pending', 'failed'] as const)('reports no retained records with a cold %s first GET and recovers with GET only', async (initial) => {
    const first = deferred<Response>();
    const post = deferred<Response>();
    let reads = 0;
    let recover = false;
    const fetchMock = vi.fn<typeof fetch>((input) => {
      const path = urlOf(input);
      if (path === '/api/v1/network/observations/refresh') return post.promise;
      if (path === '/api/v1/network/interfaces') {
        reads += 1;
        if (reads === 1 && initial === 'pending') return first.promise;
        return Promise.resolve(recover ? response(listWith([BACKEND_NETWORK.interfaces[0]]))
          : response({ error: { code: 'store_busy', message: 'store busy', detail: {} } }, 503));
      }
      return Promise.resolve(response(BACKEND[path] ?? {}));
    });
    vi.stubGlobal('fetch', fetchMock);
    renderNetwork();
    if (initial === 'failed') await screen.findByText('Stored interface records could not be re-read');
    fireEvent.click(await screen.findByRole('button', { name: 'Observe network' }));
    expect(screen.getByText(/No stored records are currently visible/)).toBeInTheDocument();
    expect(screen.queryByText(/prior stored records remain visible|last visible records remain on screen/i)).not.toBeInTheDocument();
    await act(async () => post.resolve(response({ error: { code: 'unavailable', message: 'failed', detail: {} } }, 503)));
    await screen.findByText('Network observation request failed');
    await screen.findByText('Stored interface records could not be re-read');
    expect(screen.queryByText(/prior stored records remain visible|last visible records remain on screen/i)).not.toBeInTheDocument();
    recover = true;
    fireEvent.click(screen.getByRole('button', { name: 'Re-read stored records' }));
    await waitFor(() => expect(interfaceTable().getByRole('link', { name: 'enx020000000012' })).toBeInTheDocument());
    expect(observationPosts(fetchMock)).toHaveLength(1);
    expect(fetchMock.mock.calls.filter(([, init]) => (init?.method ?? 'GET') !== 'GET')).toHaveLength(1);
  });

  it('exposes returned provider failure when the stored reread fails and retries only GET', async () => {
    let reads = 0;
    const fetchMock = vi.fn<typeof fetch>((input) => {
      const path = urlOf(input);
      if (path === '/api/v1/network/observations/refresh') return Promise.resolve(response({
        sweep_id: 'swp_provider', status: 'partial', object_count: 1, observation_count: 1, issues: [],
        providers: [{ provider: 'networkmanager', source: 'networkmanager.devices', status: 'failed', reason: 'dbus_timeout', version: '1' }],
      }));
      if (path === '/api/v1/network/interfaces') {
        reads += 1;
        return Promise.resolve(reads === 2
          ? response({ error: { code: 'store_busy', message: 'store busy', detail: {} } }, 503)
          : response(listWith([BACKEND_NETWORK.interfaces[0]], 'swp_provider')));
      }
      return Promise.resolve(response(BACKEND[path] ?? {}));
    });
    vi.stubGlobal('fetch', fetchMock);
    renderNetwork();
    await screen.findByRole('table', { name: 'Network interfaces' });
    fireEvent.click(screen.getByRole('button', { name: 'Observe network' }));
    await screen.findByText('Network responded, but stored records could not be re-read');
    const details = screen.getByText('Provider results (1)').closest('details') as HTMLElement;
    expect(within(details).getByText('networkmanager')).toBeInTheDocument();
    expect(within(details).getByText('failed')).toBeInTheDocument();
    expect(within(details).getByText(/dbus_timeout/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Re-read stored records' }));
    await screen.findByText('Network observation completed with gaps');
    expect(observationPosts(fetchMock)).toHaveLength(1);
    expect(fetchMock.mock.calls.filter(([, init]) => (init?.method ?? 'GET') !== 'GET')).toHaveLength(1);
  });
  it.each([
    ['null issue', { issues: [null] }],
    ['null provider', { issues: [], providers: [null] }],
    ['bad reason', { issues: [], providers: [{ provider: 'network', source: 'netlink', status: 'ok', reason: {} }] }],
    ['bad status', { issues: [], providers: [{ provider: 'network', source: 'netlink', status: null, reason: null }] }],
  ])('keeps stored network data for malformed %s and rereads with GET only', async (_name, fields) => {
    const before = listWith([BACKEND_NETWORK.interfaces[0]], 'swp_before');
    const fetchMock = vi.fn<typeof fetch>((input) => {
      const path = urlOf(input);
      if (path === '/api/v1/network/observations/refresh') return Promise.resolve(response({
        host_id: 'host_1', sweep_id: 'swp_new', status: 'ok', object_count: 1, observation_count: 1, missing: [], ...fields,
      }));
      return Promise.resolve(response(path === '/api/v1/network/interfaces' ? before : BACKEND[path] ?? {}));
    });
    vi.stubGlobal('fetch', fetchMock);
    renderNetwork();
    await screen.findByRole('table', { name: 'Network interfaces' });
    fireEvent.click(screen.getByRole('button', { name: 'Observe network' }));
    await screen.findByText('Network observation outcome is uncertain');
    expect(interfaceTable().getByRole('link', { name: 'enx020000000012' })).toBeInTheDocument();
    await waitFor(() => expect(interfaceReads(fetchMock).length).toBeGreaterThan(1));
    expect(observationPosts(fetchMock)).toHaveLength(1);
    expect(fetchMock.mock.calls.filter(([, init]) => (init?.method ?? 'GET') !== 'GET')).toHaveLength(1);
  });
  it('shows the observe button before any stored read and issues one POST on click', async () => {
    const before = listWith([BACKEND_NETWORK.interfaces[0]], 'swp_before');
    const fetchMock = vi.fn<typeof fetch>((input, init) => {
      const path = urlOf(input);
      const method = init?.method ?? 'GET';
      if (path === '/api/v1/network/observations/refresh' && method === 'POST') {
        return Promise.resolve(response({ host_id: 'host_1', sweep_id: 'swp_observed', status: 'ok', object_count: 1, observation_count: 1, missing: [], issues: [] }));
      }
      if (path === '/api/v1/network/interfaces') {
        return Promise.resolve(response(before));
      }
      const body = BACKEND[path];
      if (body !== undefined) return Promise.resolve(response(body));
      return Promise.resolve(response({ error: { code: 'not_found', message: `${method} missing`, detail: {} } }, 404));
    });
    vi.stubGlobal('fetch', fetchMock);
    renderNetwork();

    const button = await screen.findByRole('button', { name: 'Observe network' });
    fireEvent.click(button);
    fireEvent.click(button);

    await screen.findByText('Network observation completed');
    expect(observationPosts(fetchMock)).toHaveLength(1);
    expect(interfaceReads(fetchMock).length).toBeGreaterThanOrEqual(1);
  });

  it('keeps the observe button accessible on an empty initial list', async () => {
    const fetchMock = vi.fn<typeof fetch>((input, init) => {
      const path = urlOf(input);
      const method = init?.method ?? 'GET';
      if (path === '/api/v1/network/observations/refresh' && method === 'POST') {
        return Promise.resolve(response({ host_id: 'host_1', sweep_id: 'swp_empty', status: 'ok', object_count: 0, observation_count: 0, missing: [], issues: [] }));
      }
      if (path === '/api/v1/network/interfaces') {
        return Promise.resolve(response(listWith([], 'swp_empty')));
      }
      const body = BACKEND[path];
      if (body !== undefined) return Promise.resolve(response(body));
      return Promise.resolve(response({ error: { code: 'not_found', message: `${method} missing`, detail: {} } }, 404));
    });
    vi.stubGlobal('fetch', fetchMock);
    renderNetwork();

    const button = await screen.findByRole('button', { name: 'Observe network' });
    fireEvent.click(button);
    await screen.findByText('Network observation completed');
    expect(observationPosts(fetchMock)).toHaveLength(1);
  });

  it('reports provider failure status separately from a lost request', async () => {
    const fetchMock = vi.fn<typeof fetch>((input, init) => {
      const path = urlOf(input);
      const method = init?.method ?? 'GET';
      if (path === '/api/v1/network/observations/refresh' && method === 'POST') {
        return Promise.resolve(response({ host_id: 'host_1', sweep_id: 'swp_failed', status: 'failed', object_count: 0, observation_count: 0, missing: [], issues: [{ source: 'network.observe', code: 'rtnetlink_error', message: 'rtnetlink returned error', detail: {} }] }));
      }
      if (path === '/api/v1/network/interfaces') {
        return Promise.resolve(response(listWith([], 'swp_before')));
      }
      const body = BACKEND[path];
      if (body !== undefined) return Promise.resolve(response(body));
      return Promise.resolve(response({ error: { code: 'not_found', message: `${method} missing`, detail: {} } }, 404));
    });
    vi.stubGlobal('fetch', fetchMock);
    renderNetwork();

    fireEvent.click(await screen.findByRole('button', { name: 'Observe network' }));
    expect(await screen.findByText('Network observation reported provider failure')).toBeInTheDocument();
    expect(screen.getByText(/rtnetlink returned error/)).toBeInTheDocument();
  });

  it('uses console-wide re-read as GET-only and never starts a provider observation', async () => {
    const before = listWith([BACKEND_NETWORK.interfaces[0]], 'swp_before');
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response(before)));
    renderNetwork();

    await screen.findByRole('button', { name: 'Observe network' });
    act(() => refreshAll());
    await waitFor(() => expect(interfaceTable().getByRole('link', { name: 'enx020000000012' })).toBeInTheDocument());
    expect(observationPosts(vi.mocked(fetch))).toHaveLength(0);
  });

  it('keeps the observe button accessible when the initial GET fails', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(response({ error: { code: 'store_busy', message: 'store busy', detail: {} } }, 503)),
    );
    renderNetwork();
    expect(await screen.findByRole('button', { name: 'Observe network' })).toBeInTheDocument();
  });

  it('retains prior records and their age when the POST fails', async () => {
    const before = listWith([BACKEND_NETWORK.interfaces[0]], 'swp_before');
    const fetchMock = vi.fn<typeof fetch>((input, init) => {
      const path = urlOf(input);
      const method = init?.method ?? 'GET';
      if (path === '/api/v1/network/observations/refresh' && method === 'POST') {
        return Promise.resolve(response({ error: { code: 'agent_unavailable', message: 'Agent unavailable', detail: {} } }, 503));
      }
      if (path === '/api/v1/network/interfaces') {
        return Promise.resolve(response(before));
      }
      const body = BACKEND[path];
      if (body !== undefined) return Promise.resolve(response(body));
      return Promise.resolve(response({ error: { code: 'not_found', message: `${method} missing`, detail: {} } }, 404));
    });
    vi.stubGlobal('fetch', fetchMock);
    renderNetwork();

    await screen.findByRole('table', { name: 'Network interfaces' });
    expect(interfaceTable().getByRole('link', { name: 'enx020000000012' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Observe network' }));
    expect(await screen.findByText(/Network observation request failed/)).toBeInTheDocument();
    expect(interfaceTable().getByRole('link', { name: 'enx020000000012' })).toBeInTheDocument();
    expect(observationPosts(fetchMock)).toHaveLength(1);
  });

  it('reports a partial provider response without claiming completion', async () => {
    const fetchMock = vi.fn<typeof fetch>((input, init) => {
      const path = urlOf(input);
      const method = init?.method ?? 'GET';
      if (path === '/api/v1/network/observations/refresh' && method === 'POST') {
        return Promise.resolve(response({ host_id: 'host_1', sweep_id: 'swp_partial', status: 'partial', object_count: 1, observation_count: 1, missing: [], issues: [{ source: 'network.observe', code: 'rtnetlink_error', message: 'rtnetlink returned error', detail: {} }], agent_instance_id: 'agent_1' }));
      }
      if (path === '/api/v1/network/interfaces') {
        return Promise.resolve(response(listWith([BACKEND_NETWORK.interfaces[0]], 'swp_partial')));
      }
      const body = BACKEND[path];
      if (body !== undefined) return Promise.resolve(response(body));
      return Promise.resolve(response({ error: { code: 'not_found', message: `${method} missing`, detail: {} } }, 404));
    });
    vi.stubGlobal('fetch', fetchMock);
    renderNetwork();

    fireEvent.click(await screen.findByRole('button', { name: 'Observe network' }));
    expect(await screen.findByText('Network observation completed with gaps')).toBeInTheDocument();
    expect(screen.getByText(/rtnetlink returned error/)).toBeInTheDocument();
  });

  it('reports a recognised provider failure separately from a lost request', async () => {
    const fetchMock = vi.fn<typeof fetch>((input, init) => {
      const path = urlOf(input);
      const method = init?.method ?? 'GET';
      if (path === '/api/v1/network/observations/refresh' && method === 'POST') {
        return Promise.resolve(response({ host_id: 'host_1', sweep_id: 'swp_failed', status: 'failed', object_count: 0, observation_count: 0, missing: [], issues: [{ source: 'network.observe', code: 'rtnetlink_error', message: 'rtnetlink returned error', detail: {} }], agent_instance_id: 'agent_1' }));
      }
      if (path === '/api/v1/network/interfaces') {
        return Promise.resolve(response(listWith([], 'swp_before')));
      }
      const body = BACKEND[path];
      if (body !== undefined) return Promise.resolve(response(body));
      return Promise.resolve(response({ error: { code: 'not_found', message: `${method} missing`, detail: {} } }, 404));
    });
    vi.stubGlobal('fetch', fetchMock);
    renderNetwork();

    fireEvent.click(await screen.findByRole('button', { name: 'Observe network' }));
    expect(await screen.findByText('Network observation reported provider failure')).toBeInTheDocument();
    expect(screen.getByText(/rtnetlink returned error/)).toBeInTheDocument();
  });

  it('treats a transport failure as uncertain and keeps prior records', async () => {
    const before = listWith([BACKEND_NETWORK.interfaces[0]], 'swp_before');
    const fetchMock = vi.fn<typeof fetch>((input, init) => {
      const path = urlOf(input);
      const method = init?.method ?? 'GET';
      if (path === '/api/v1/network/observations/refresh' && method === 'POST') {
        return Promise.reject(new Error('network disconnected'));
      }
      if (path === '/api/v1/network/interfaces') {
        return Promise.resolve(response(before));
      }
      const body = BACKEND[path];
      if (body !== undefined) return Promise.resolve(response(body));
      return Promise.resolve(response({ error: { code: 'not_found', message: `${method} missing`, detail: {} } }, 404));
    });
    vi.stubGlobal('fetch', fetchMock);
    renderNetwork();

    await screen.findByRole('table', { name: 'Network interfaces' });
    expect(interfaceTable().getByRole('link', { name: 'enx020000000012' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Observe network' }));
    expect(await screen.findByText('Network observation outcome is uncertain')).toBeInTheDocument();
    expect(interfaceTable().getByRole('link', { name: 'enx020000000012' })).toBeInTheDocument();
  });

  it('treats a malformed response as uncertain', async () => {
    const fetchMock = vi.fn<typeof fetch>((input, init) => {
      const path = urlOf(input);
      const method = init?.method ?? 'GET';
      if (path === '/api/v1/network/observations/refresh' && method === 'POST') {
        return Promise.resolve(response({ acknowledged: true }));
      }
      if (path === '/api/v1/network/interfaces') {
        return Promise.resolve(response(listWith([BACKEND_NETWORK.interfaces[0]], 'swp_before')));
      }
      const body = BACKEND[path];
      if (body !== undefined) return Promise.resolve(response(body));
      return Promise.resolve(response({ error: { code: 'not_found', message: `${method} missing`, detail: {} } }, 404));
    });
    vi.stubGlobal('fetch', fetchMock);
    renderNetwork();

    fireEvent.click(await screen.findByRole('button', { name: 'Observe network' }));
    expect(await screen.findByText('Network observation outcome is uncertain')).toBeInTheDocument();
  });

  it('recovers from a successful POST with a failed stored read by re-reading stored records only', async () => {
    const fresh = listWith([{ ...BACKEND_NETWORK.interfaces[0], name: 'fresh-if' }], 'swp_fresh');
    let getCall = 0;
    const fetchMock = vi.fn<typeof fetch>((input, init) => {
      const path = urlOf(input);
      const method = init?.method ?? 'GET';
      if (path === '/api/v1/network/observations/refresh' && method === 'POST') {
        return Promise.resolve(response({ host_id: 'host_1', sweep_id: 'swp_fresh', status: 'ok', object_count: 1, observation_count: 1, missing: [], issues: [], agent_instance_id: 'agent_1' }));
      }
      if (path === '/api/v1/network/interfaces') {
        getCall += 1;
        if (getCall === 2) {
          return Promise.resolve(response({ error: { code: 'store_busy', message: 'store busy', detail: {} } }, 503));
        }
        return Promise.resolve(response(getCall === 1 ? listWith([BACKEND_NETWORK.interfaces[0]], 'swp_before') : fresh));
      }
      const body = BACKEND[path];
      if (body !== undefined) return Promise.resolve(response(body));
      return Promise.resolve(response({ error: { code: 'not_found', message: `${method} missing`, detail: {} } }, 404));
    });
    vi.stubGlobal('fetch', fetchMock);
    renderNetwork();

    fireEvent.click(await screen.findByRole('button', { name: 'Observe network' }));
    expect(await screen.findByText(/Network responded, but stored records could not be re-read/)).toBeInTheDocument();
    expect(observationPosts(fetchMock)).toHaveLength(1);

    fireEvent.click(screen.getByRole('button', { name: 'Re-read stored records' }));
    await waitFor(() => expect(interfaceTable().getByRole('link', { name: 'fresh-if' })).toBeInTheDocument());
    expect(observationPosts(fetchMock)).toHaveLength(1);
  });

  it('recovers from a global GET after a successful POST with a failed stored read', async () => {
    const fresh = listWith([{ ...BACKEND_NETWORK.interfaces[0], name: 'global-if' }], 'swp_fresh');
    let getCall = 0;
    const fetchMock = vi.fn<typeof fetch>((input, init) => {
      const path = urlOf(input);
      const method = init?.method ?? 'GET';
      if (path === '/api/v1/network/observations/refresh' && method === 'POST') {
        return Promise.resolve(response({ host_id: 'host_1', sweep_id: 'swp_fresh', status: 'ok', object_count: 1, observation_count: 1, missing: [], issues: [], agent_instance_id: 'agent_1' }));
      }
      if (path === '/api/v1/network/interfaces') {
        getCall += 1;
        if (getCall === 2) {
          return Promise.resolve(response({ error: { code: 'store_busy', message: 'store busy', detail: {} } }, 503));
        }
        return Promise.resolve(response(getCall === 1 ? listWith([BACKEND_NETWORK.interfaces[0]], 'swp_before') : fresh));
      }
      const body = BACKEND[path];
      if (body !== undefined) return Promise.resolve(response(body));
      return Promise.resolve(response({ error: { code: 'not_found', message: `${method} missing`, detail: {} } }, 404));
    });
    vi.stubGlobal('fetch', fetchMock);
    renderNetwork();

    fireEvent.click(await screen.findByRole('button', { name: 'Observe network' }));
    expect(await screen.findByText(/Network responded, but stored records could not be re-read/)).toBeInTheDocument();

    act(() => refreshAll());
    await waitFor(() => expect(interfaceTable().getByRole('link', { name: 'global-if' })).toBeInTheDocument());
    expect(observationPosts(fetchMock)).toHaveLength(1);
  });

  it('keeps a newer global stored GET when the earlier POST fails late', async () => {
    const initial = listWith([{ ...BACKEND_NETWORK.interfaces[0], name: 'initial-if' }], 'swp_initial');
    const global = listWith([{ ...BACKEND_NETWORK.interfaces[0], name: 'global-if' }], 'swp_global');
    const post = deferred<Response>();
    let listCall = 0;
    const fetchMock = vi.fn<typeof fetch>((input, init) => {
      const path = urlOf(input);
      const method = init?.method ?? 'GET';
      if (path === '/api/v1/network/observations/refresh' && method === 'POST') {
        return post.promise;
      }
      if (path === '/api/v1/network/interfaces') {
        listCall += 1;
        if (listCall === 1) return Promise.resolve(response(initial));
        return Promise.resolve(response(global));
      }
      const body = BACKEND[path];
      if (body !== undefined) return Promise.resolve(response(body));
      return Promise.resolve(response({ error: { code: 'not_found', message: `${method} missing`, detail: {} } }, 404));
    });
    vi.stubGlobal('fetch', fetchMock);
    renderNetwork();

    await screen.findByRole('table', { name: 'Network interfaces' });
    expect(interfaceTable().getByRole('link', { name: 'initial-if' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Observe network' }));

    act(() => refreshAll());
    await waitFor(() => expect(interfaceTable().getByRole('link', { name: 'global-if' })).toBeInTheDocument());

    await act(async () =>
      post.resolve(response({ error: { code: 'agent_unavailable', message: 'Agent unavailable', detail: {} } }, 503))
    );

    expect(await screen.findByText(/Network observation request failed/)).toBeInTheDocument();
    expect(interfaceTable().getByRole('link', { name: 'global-if' })).toBeInTheDocument();
    expect(interfaceTable().queryByRole('link', { name: 'initial-if' })).not.toBeInTheDocument();
  });

  it('reports a sweep mismatch explicitly', async () => {
    const fetchMock = vi.fn<typeof fetch>((input, init) => {
      const path = urlOf(input);
      const method = init?.method ?? 'GET';
      if (path === '/api/v1/network/observations/refresh' && method === 'POST') {
        return Promise.resolve(response({ host_id: 'host_1', sweep_id: 'swp_returned', status: 'ok', object_count: 1, observation_count: 1, missing: [], issues: [], agent_instance_id: 'agent_1' }));
      }
      if (path === '/api/v1/network/interfaces') {
        return Promise.resolve(response(listWith([BACKEND_NETWORK.interfaces[0]], 'swp_stored')));
      }
      const body = BACKEND[path];
      if (body !== undefined) return Promise.resolve(response(body));
      return Promise.resolve(response({ error: { code: 'not_found', message: `${method} missing`, detail: {} } }, 404));
    });
    vi.stubGlobal('fetch', fetchMock);
    renderNetwork();

    fireEvent.click(await screen.findByRole('button', { name: 'Observe network' }));
    expect(await screen.findByText('Network observation completed')).toBeInTheDocument();
    expect(screen.getByText(/latest sweep differs from this returned response/i)).toBeInTheDocument();
  });

  it('keeps a newer global GET when an earlier retry fails late, without an unhandled rejection', async () => {
    const reads = [deferred<Response>(), deferred<Response>(), deferred<Response>()];
    let listCall = 0;
    const unhandled = vi.fn();
    window.addEventListener('unhandledrejection', unhandled);
    const fetchMock = vi.fn<typeof fetch>((input) => {
      if (urlOf(input) === '/api/v1/network/interfaces') {
        listCall += 1;
        return reads[listCall - 1]!.promise;
      }
      return Promise.resolve(response(BACKEND[urlOf(input)]));
    });
    vi.stubGlobal('fetch', fetchMock);
    renderNetwork();
    await act(async () => reads[0]!.resolve(response(listWith([{ ...BACKEND_NETWORK.interfaces[0], name: 'initial-if' }], 'swp_initial'))));
    await screen.findByRole('table', { name: 'Network interfaces' });
    expect(interfaceTable().getByRole('link', { name: 'initial-if' })).toBeInTheDocument();

    act(() => refreshAll());
    await waitFor(() => expect(interfaceReads(fetchMock)).toHaveLength(2));
    act(() => refreshAll());
    await waitFor(() => expect(interfaceReads(fetchMock)).toHaveLength(3));
    await act(async () => reads[2]!.resolve(response(listWith([{ ...BACKEND_NETWORK.interfaces[0], name: 'newer-if' }], 'swp_newer'))));
    await waitFor(() => expect(interfaceTable().getByRole('link', { name: 'newer-if' })).toBeInTheDocument());
    await act(async () => reads[1]!.reject(new Error('late stale read failure')));
    expect(interfaceTable().getByRole('link', { name: 'newer-if' })).toBeInTheDocument();
    expect(observationPosts(fetchMock)).toHaveLength(0);
    expect(unhandled).not.toHaveBeenCalled();
    window.removeEventListener('unhandledrejection', unhandled);
  });

  it('shows provider results when the network observation succeeded but an ownership provider failed', async () => {
    const fetchMock = vi.fn<typeof fetch>((input, init) => {
      const path = urlOf(input);
      const method = init?.method ?? 'GET';
      if (path === '/api/v1/network/observations/refresh' && method === 'POST') {
        return Promise.resolve(response({
          host_id: 'host_1',
          sweep_id: 'swp_provider_mixed',
          status: 'ok',
          object_count: 1,
          observation_count: 1,
          missing: [],
          issues: [{ source: 'networkmanager.devices', code: 'dbus_timeout', message: 'NetworkManager did not answer', detail: {} }],
          providers: [
            { provider: 'kernel', source: 'kernel.interface', status: 'ok', reason: null, version: '1' },
            { provider: 'networkmanager', source: 'networkmanager.devices', status: 'failed', reason: 'dbus_timeout', version: '1' },
          ],
        }));
      }
      if (path === '/api/v1/network/interfaces') {
        return Promise.resolve(response(listWith([BACKEND_NETWORK.interfaces[0]], 'swp_provider_mixed')));
      }
      const body = BACKEND[path];
      if (body !== undefined) return Promise.resolve(response(body));
      return Promise.resolve(response({ error: { code: 'not_found', message: `${method} missing`, detail: {} } }, 404));
    });
    vi.stubGlobal('fetch', fetchMock);
    renderNetwork();

    fireEvent.click(await screen.findByRole('button', { name: 'Observe network' }));
    expect(await screen.findByText(/Network observation completed/)).toBeInTheDocument();
    expect(screen.getByText(/NetworkManager did not answer/)).toBeInTheDocument();
    expect(screen.getByText(/2 ownership providers consulted/)).toBeInTheDocument();
    const providerDetails = screen.getByText(/Provider results/).closest('details') as HTMLElement;
    expect(within(providerDetails).getByText('networkmanager')).toBeInTheDocument();
    expect(within(providerDetails).getByText('failed')).toBeInTheDocument();
  });
});
