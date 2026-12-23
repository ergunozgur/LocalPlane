import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { App } from '@/App';
import { ViewerProvider } from '@/identity/viewer';
import { PreferencesProvider } from '@/preferences/preferences';
import { AuthenticationProvider } from '@/auth/AuthProvider';
import { BACKEND, stubBackend as stubApp, urlOf } from '@/test/backend';
import { refreshAll } from '@/hooks/useResource';
import run from '@/test/fixtures/systemd-run.json';

afterEach(() => vi.unstubAllGlobals());

const runs = '/api/v1/history/runs';
const changes = '/api/v1/history/changes';
const change = {
  change_id: 'chg_1', run_id: 'run_1', object_id: 'obj_if', object_name: 'eth0',
  operation: 'network.interface.reconcile_mtu', created_at: '2026-08-27T21:50:00Z',
  mutation_outcome: 'write_unknown', verification_outcome: 'observation_unavailable',
  result: 'recovery_required', recovery_state: 'unresolved', risk_tier: 'high',
};
const attempt = { ...change, state: 'recovery_required', host_effect: 'write_unknown' };
const changePage = { host_id: 'host_1', total_count: 1, changes: [change] };
const runPage = { host_id: 'host_1', total_count: 1, runs: [attempt] };

function stubBackend(overrides: Record<string, unknown> = {}) {
  stubApp({
    [runs]: { host_id: 'host_1', total_count: 0, runs: [] },
    [changes]: changePage,
    ...overrides,
  });
}

function chip(group: string, name: RegExp) {
  return within(screen.getByRole('group', { name: group })).getByRole('button', { name });
}

function Address(): JSX.Element {
  const { pathname, search, hash } = useLocation();
  return <span data-testid="address">{pathname}{search}{hash}</span>;
}

function renderAt(path: string): void {
  render(
    <ViewerProvider>
      <PreferencesProvider>
        <AuthenticationProvider>
          <MemoryRouter initialEntries={[path]}>
            <App />
            <Address />
          </MemoryRouter>
        </AuthenticationProvider>
      </PreferencesProvider>
    </ViewerProvider>,
  );
}

describe('open by exact ID', () => {
  it.each([
    ['Run', 'run_Older%20?#', run, run.operation],
    ['Change', 'chg_Archive42', BACKEND['/api/v1/changes/chg_1'], 'network.interface.reconcile_mtu'],
    ['Finding', 'own_Earlier+é', BACKEND['/api/v1/findings/find_1'], 'Earlier conflict'],
  ] as const)('opens a stored %s absent from the lists only on Enter', async (kind, id, fixture, heading) => {
    const user = userEvent.setup();
    const path = `/${kind.toLowerCase()}s/${encodeURIComponent(id)}`;
    stubBackend({
      [`/api/v1${path}`]: {
        ...(fixture as object), [`${kind.toLowerCase()}_id`]: id, summary: heading,
      },
      '/api/v1/runs/run_1': { ...run, run_id: 'run_1' },
    });
    renderAt('/operations');
    await screen.findByText('No runs');
    const fetch = vi.mocked(globalThis.fetch);
    const before = fetch.mock.calls.length;
    await user.selectOptions(screen.getByLabelText('Record type'), kind);
    await user.tab();
    expect(screen.getByLabelText('Exact record ID')).toHaveFocus();
    await user.keyboard(id);
    expect(fetch).toHaveBeenCalledTimes(before);
    expect(screen.getByTestId('address')).toHaveTextContent(/^\/operations$/);
    await user.keyboard('{Enter}');
    expect(await screen.findByRole('heading', { name: heading })).toBeVisible();
    expect(screen.getByTestId('address').textContent).toBe(`/operations${path}`);
    expect(fetch.mock.calls.some(([url]) => url === `/api/v1${path}`)).toBe(true);
    expect(fetch.mock.calls.every(([, options]) => options?.method === 'GET')).toBe(true);
  });

  it('keeps filters while editing and refuses ambiguous input without reading or navigating', async () => {
    const user = userEvent.setup();
    stubBackend();
    renderAt('/operations');
    const changes = await screen.findByRole('group', { name: 'Change result' });
    await user.click(within(changes).getByRole('button', { name: /^failed/ }));
    await screen.findByText(/matching changes/);
    const before = vi.mocked(fetch).mock.calls.length;
    const input = screen.getByLabelText('Exact record ID');
    const open = screen.getByRole('button', { name: 'Open record' });
    await user.type(input, 'run_Old');
    expect(open).toBeDisabled();
    await user.selectOptions(screen.getByLabelText('Record type'), 'Change');
    for (const id of ['', ' ', ' id', 'id ', '.', '..', '../runs', 'x\\y', 'https://example.test', '\ud800', 'a%2Fb', 'x%2fy']) {
      fireEvent.change(input, { target: { value: id } });
      expect(open).toBeDisabled();
      fireEvent.submit(screen.getByRole('form', { name: 'Open by exact ID' }));
    }
    expect(input).toHaveAccessibleDescription(/%2F/);
    fireEvent.change(input, { target: { value: 'recovery-holds' } });
    expect(open).toBeDisabled();
    expect(input).toHaveAccessibleDescription(/holds list/);
    await user.clear(input);
    await user.type(input, 'chg_Original');
    await user.paste('one\ntwo');
    expect(input).toHaveValue('chg_Original');
    expect(open).toBeDisabled();
    expect(input).toHaveAccessibleDescription(/line breaks/);
    await user.clear(input);
    await user.paste('chg_Older');
    expect(open).toBeEnabled();
    expect(within(changes).getByRole('button', { name: 'failed' })).toHaveAttribute('aria-pressed', 'true');
    expect(fetch).toHaveBeenCalledTimes(before);
    expect(screen.getByTestId('address')).toHaveTextContent(/^\/operations$/);
  });

  it('allows lookup after list failure and shows a missing record in the selected domain without fallback', async () => {
    const user = userEvent.setup();
    stubBackend({
      '/api/v1/runs/chg_1': new Response(JSON.stringify({ error: { code: 'run_not_found', message: 'No such run' } }), { status: 404 }),
    });
    const backend = globalThis.fetch;
    vi.stubGlobal('fetch', vi.fn<typeof fetch>((input, init) =>
      input === `${runs}?limit=100`
        ? Promise.resolve(new Response(JSON.stringify({ error: { code: 'unavailable', message: 'List unavailable' } }), { status: 503 }))
        : backend(input, init),
    ));
    renderAt('/operations');
    await screen.findByText('List unavailable');
    await user.selectOptions(screen.getByLabelText('Record type'), 'Run');
    await user.type(screen.getByLabelText('Exact record ID'), 'chg_1');
    await user.click(screen.getByRole('button', { name: 'Open record' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('run_not_found');
    expect(screen.getByTestId('address').textContent).toBe('/operations/runs/chg_1');
    expect(vi.mocked(fetch).mock.calls.some(([url]) => url === '/api/v1/changes/chg_1')).toBe(false);
    expect(vi.mocked(fetch).mock.calls.every(([, options]) => options?.method === 'GET')).toBe(true);
  });
});

describe('filter chips', () => {
  it('shows every result value and its count without opening anything', async () => {
    stubBackend();
    renderAt('/operations');

    const bar = await screen.findByRole('group', { name: 'Change result' });
    for (const label of ['All', 'in flight', 'succeeded', 'failed', 'rolled back', 'recovery required']) {
      expect(within(bar).getByRole('button', { name: new RegExp(label) })).toBeInTheDocument();
    }
    // The fixture holds one change, in `recovery_required`.
    expect(await within(bar).findByRole('button', { name: /recovery required\s*1/ })).toBeInTheDocument();
  });

  it('drops the counts once a filter is on, rather than showing stale ones', async () => {
    stubBackend();
    renderAt('/operations');

    const bar = await screen.findByRole('group', { name: 'Change result' });
    fireEvent.click(within(bar).getByRole('button', { name: /^failed/ }));

    expect(await screen.findByText(/Showing 1 of 1 matching changes/)).toBeInTheDocument();
    expect(within(bar).getByRole('button', { name: 'All' })).toHaveTextContent(/^All$/);
  });
});

describe('columns', () => {
  it('names the operation’s own domain, taken from its typed name', async () => {
    stubBackend();
    renderAt('/operations');
    // `network.interface.reconcile_mtu` is in the `network` domain because the backend
    // named it that way — nothing is inferred from the target object.
    expect((await screen.findAllByText('network')).length).toBeGreaterThan(0);
  });

  it('does not infer the current session into summary rows without attribution', async () => {
    stubBackend();
    renderAt('/operations');
    expect((await screen.findAllByText('not recorded')).length).toBeGreaterThan(0);
  });

  it('links exact counterparts and lists published risk without any detail read', async () => {
    const row = { ...attempt, run_id: 'run %?#', change_id: 'change +?#' };
    stubBackend({
      [runs]: { ...runPage, runs: [row] },
      [changes]: { ...changePage, changes: [{ ...row, risk_tier: null }] },
    });
    renderAt('/operations');
    const runTable = within(await screen.findByRole('table', { name: 'Runs' }));
    const changeTable = within(await screen.findByRole('table', { name: 'Changes' }));
    expect(screen.getAllByRole('columnheader', { name: 'Published risk' })).toHaveLength(2);
    expect(runTable.getByText('high')).toBeVisible();
    expect(changeTable.getByText('unknown')).toBeVisible();
    for (const table of [runTable, changeTable]) {
      expect(table.getAllByRole('link').map((link) => link.getAttribute('href'))).toEqual(
        expect.arrayContaining(['/operations/runs/run%20%25%3F%23', '/operations/changes/change%20%2B%3F%23']),
      );
    }
    expect(changeTable.getByText('write unknown')).toBeVisible();
    expect(changeTable.getByText('observation unavailable')).toBeVisible();
    expect(changeTable.getByText('unresolved')).toBeVisible();
    expect(vi.mocked(fetch).mock.calls.filter(([url]) => /\/(runs|changes)\//.test(urlOf(url))
      && !urlOf(url).includes('recovery-holds'))).toHaveLength(0);
  });
});

describe('stored attempts', () => {
  it('does not turn a missing risk or an interrupted rollback into a low risk or cancellation', async () => {
    stubBackend({
      [runs]: { ...runPage, total_count: 2, runs: [
        { ...attempt, risk_tier: undefined, state: 'rollback_verifying' },
        { ...attempt, run_id: 'r2', risk_tier: 'obsolete', state: 'rolled_back' },
      ] },
      [changes]: { ...changePage, changes: [{ ...change, run_id: null, risk_tier: null, recovery_state: 'resolved' }] },
    });
    renderAt('/operations');
    const table = within(await screen.findByRole('table', { name: 'Runs' }));
    expect(table.getAllByText('unknown')).toHaveLength(2);
    expect(table.getByText('verifying rollback')).toBeVisible();
    expect(table.getByText('rolled back')).toBeVisible();
    expect(table.queryByText('cancelled')).toBeNull();
    const other = within(await screen.findByRole('table', { name: 'Changes' }));
    expect(other.getByText('resolved')).toBeVisible();
    expect(other.getByText('recovery required')).toBeVisible();
    expect(other.getByText('not linked')).toBeVisible();
    expect(other.getAllByRole('link')).toHaveLength(1);
  });

  it('keeps the working list when the other response lacks an authoritative count', async () => {
    stubBackend({ [runs]: { host_id: 'host_1', runs: [] } });
    renderAt('/operations');
    expect(await screen.findByRole('alert')).toHaveTextContent('Incomplete operation history');
    expect(screen.queryByText('No runs')).toBeNull();
    expect(await screen.findByRole('table', { name: 'Changes' })).toBeVisible();
  });

  it('retains the last good page for incomplete refreshes but not a denial', async () => {
    stubBackend({ [runs]: runPage });
    const backend = globalThis.fetch;
    let response: Response | undefined;
    vi.stubGlobal('fetch', vi.fn<typeof fetch>((url, init) =>
      urlOf(url) === runs && response ? Promise.resolve(response) : backend(url, init),
    ));
    renderAt('/operations');
    const original = await screen.findByText(/Host host_1 · Read .*Showing 1 of 1 stored runs/);
    const text = original.textContent;
    response = new Response(JSON.stringify({ host_id: 'host_1', runs: [] }));
    act(() => refreshAll());
    await screen.findByText(/Earlier result/);
    expect(screen.getByText(/stored runs/).textContent).toContain(text);
    expect(screen.getByRole('table', { name: 'Runs' })).toHaveTextContent('obj_if');
    response = new Response(JSON.stringify({ host_id: 'host_1', total_count: 7, runs: [] }));
    fireEvent.click(screen.getByRole('button', { name: 'Read runs again' }));
    await screen.findByText(/Incomplete operation history/);
    expect(screen.queryByText('No runs')).toBeNull();
    expect(screen.queryByText(/Showing 0 of 7/)).toBeNull();
    response = new Response('denied', { status: 403 });
    fireEvent.click(screen.getByRole('button', { name: 'Read runs again' }));
    await screen.findByText('HTTP 403');
    expect(screen.queryByRole('table', { name: 'Runs' })).toBeNull();
    expect(screen.queryByText(/Earlier result/)).toBeNull();
    response = new Response('unavailable', { status: 503 });
    act(() => refreshAll());
    expect(screen.queryByRole('table', { name: 'Runs' })).toBeNull();
    await screen.findByText('HTTP 503');
    expect(screen.queryByRole('table', { name: 'Runs' })).toBeNull();
    expect(screen.queryByText(/Earlier result/)).toBeNull();
    response = undefined;
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByRole('table', { name: 'Runs' })).toHaveTextContent('obj_if');
  });

  it('ignores a superseded same-filter read when refresh completes first', async () => {
    stubBackend({ [runs]: runPage });
    const backend = globalThis.fetch;
    let first = true;
    let reply!: (response: Response) => void;
    vi.stubGlobal('fetch', vi.fn<typeof fetch>((url, init) => {
      if (first && urlOf(url) === runs) {
        first = false;
        return new Promise((resolve) => { reply = resolve; });
      }
      return backend(url, init);
    }));
    renderAt('/operations');
    await screen.findByText('Reading runs…');
    act(() => refreshAll());
    await screen.findByRole('table', { name: 'Runs' });
    await act(async () => reply(new Response(JSON.stringify({ ...runPage, total_count: 0, runs: [] }))));
    expect(screen.getByRole('table', { name: 'Runs' })).toHaveTextContent('eth0');
    expect(screen.queryByText('No runs')).toBeNull();
  });

  it('combines shared filters with separate outcomes and keeps them through the detail back link', async () => {
    const user = userEvent.setup();
    stubBackend({ [runs]: runPage, '/api/v1/runs/run_1': { ...run, run_id: 'run_1' } });
    renderAt('/operations');
    await screen.findByText(/Stored LocalPlane attempts/);
    await user.click(chip('Domain', /^Network$/));
    const high = chip('Published risk', /^High$/);
    high.focus();
    await user.keyboard('{Enter}');
    await user.click(chip('Run state', /^recovery required/));
    await user.click(chip('Change result', /^recovery required/));
    await user.selectOptions(screen.getByLabelText('Host write'), 'write_unknown');
    await user.selectOptions(screen.getByLabelText('Verification'), 'observation_unavailable');
    await user.selectOptions(screen.getByLabelText('Recovery'), 'unresolved');
    const requests = () => vi.mocked(fetch).mock.calls.map(([url]) => url);
    const runUrl = `${runs}?domain=network&risk=high&state=recovery_required&limit=100`;
    const changeUrl = `${changes}?domain=network&risk=high&result=recovery_required&mutation=write_unknown&verification=observation_unavailable&recovery=unresolved&limit=100`;
    expect(requests().filter((url) => url === runUrl)).toHaveLength(1);
    expect(requests()).toContain(changeUrl);
    const table = await screen.findByRole('table', { name: 'Changes' });
    await user.click(within(table).getByRole('link', { name: change.operation }));
    await user.click(await screen.findByRole('link', { name: /‹ Operations/ }));
    await screen.findByText(/matching changes/);
    expect(requests().filter((url) => url === changeUrl)).toHaveLength(2);
    expect(requests().filter((url) => url === runUrl)).toHaveLength(2);
    expect(chip('Published risk', /^High$/)).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByLabelText('Recovery')).toHaveValue('unresolved');
    await user.click(screen.getByRole('button', { name: 'Clear filters' }));
    await screen.findByText(/stored changes/);
    expect(screen.getByLabelText('Recovery')).toHaveValue('');
    expect(chip('Domain', /All domains/)).toHaveAttribute('aria-pressed', 'true');
  });

  it('suppresses incomplete chip counts and distinguishes no matches from no records', async () => {
    stubBackend({ [runs]: { ...runPage, total_count: 123 }, [changes]: { ...changePage, total_count: 0, changes: [] } });
    renderAt('/operations');
    await screen.findByText(/Showing 1 of 123 stored runs.*newest first/);
    expect(chip('Run state', /^All$/)).toBeVisible();
    await screen.findByText('No changes');
    fireEvent.click(chip('Change result', /^rolled back/));
    await screen.findByText('No matching changes');
    expect(vi.mocked(fetch).mock.calls.some(([url]) => url === `${changes}?result=rolled_back&limit=100`)).toBe(true);
    expect(chip('Run state', /cancelled/)).toHaveAttribute('aria-pressed', 'false');
  });

  it('isolates a failed read, retries it and ignores late replies even without transport cancellation', async () => {
    stubBackend({ [runs]: runPage });
    const backend = globalThis.fetch;
    let reply!: (response: Response) => void;
    let fail = true;
    vi.stubGlobal('fetch', vi.fn<typeof fetch>((url, init) => {
      if (url === `${runs}?risk=low&limit=100`) return new Promise((resolve) => { reply = resolve; });
      if (url === `${changes}?risk=high&limit=100` && fail) {
        return Promise.resolve(new Response('unavailable', { status: 503 }));
      }
      return backend(url, init);
    }));
    renderAt('/operations');
    await screen.findByRole('table', { name: 'Runs' });
    fireEvent.click(chip('Published risk', /Low/));
    expect(screen.queryByRole('table', { name: 'Runs' })).toBeNull();
    fireEvent.click(chip('Published risk', /High/));
    await screen.findByRole('alert');
    expect(screen.queryByRole('table', { name: 'Changes' })).toBeNull();
    expect(await screen.findByRole('table', { name: 'Runs' })).toHaveTextContent('high');
    await act(async () => reply(new Response(JSON.stringify({
      ...runPage, runs: [{ ...attempt, object_name: 'late result', risk_tier: 'low' }],
    }))));
    expect(screen.queryByText('late result')).toBeNull();
    fail = false;
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await screen.findByRole('table', { name: 'Changes' });
    fail = true;
    act(() => refreshAll());
    await screen.findByText(/Earlier result/);
    expect(screen.getByRole('table', { name: 'Changes' })).toHaveTextContent('eth0');
    fireEvent.click(chip('Published risk', /Unknown/));
    expect(screen.queryByText(/Earlier result/)).toBeNull();
  });
});
