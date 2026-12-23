import { afterEach, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, useNavigate } from 'react-router-dom';
import { App } from '@/App';
import { AuthenticationProvider } from '@/auth/AuthProvider';
import { refreshAll } from '@/hooks/useResource';
import { ViewerProvider } from '@/identity/viewer';
import { PreferencesProvider } from '@/preferences/preferences';
import { stubBackend, urlOf } from '@/test/backend';
import finished from '@/test/fixtures/systemd-restart-succeeded.json';
import { RunFinder } from './RunFinder';

afterEach(() => vi.unstubAllGlobals());

const history = '/api/v1/history/runs';
const { host_id, run_id, operation, object_id, object_name, created_at, change_id } = finished;
const attempt = { run_id, operation, object_id, object_name, created_at, change_id,
  state: 'verifying', host_effect: 'written', risk_tier: 'medium' };
const page = (runs: unknown[], total_count = runs.length) => ({ host_id, runs, total_count });
const finder = () => within(screen.getByRole('region', { name: 'Recorded work' }));
function query(input: RequestInfo | URL) {
  const url = typeof input === 'string' || input instanceof URL ? input : input.url;
  return new URL(url, 'http://example.test').searchParams;
}

function Back() {
  const navigate = useNavigate();
  return <button onClick={() => navigate(-1)}>Browser Back</button>;
}

it('finds an older executing Run beyond both recent windows, opens its exact outcome and returns to the filter', { timeout: 20_000 }, async () => {
  const newer = Array.from({ length: 110 }, (_, index) => ({
    ...attempt, host_id, run_id: `later_${index}`, change_id: null, state: 'cancelled', host_effect: 'none',
    created_at: new Date(Date.parse(created_at) + (110 - index) * 60_000).toISOString(),
  }));
  const similar = { ...attempt, run_id: 'similar', object_id: 'replacement', change_id: 'different' };
  stubBackend({
    '/api/v1/runs': { host_id, count: 20, runs: newer.slice(0, 20) },
    '/api/v1/history/changes': { host_id, total_count: 0, changes: [] },
    [`/api/v1/runs/${run_id}`]: finished,
  });
  let state = 'verifying';
  const backend = globalThis.fetch;
  const fetch = vi.fn<typeof globalThis.fetch>((input, init) => {
    if (urlOf(input) !== history) return backend(input, init);
    const params = query(input);
    const rows = [...newer, similar, { ...attempt, state }].filter((row) =>
      !params.has('state') || row.state === params.get('state'));
    return Promise.resolve(Response.json(page(rows.slice(0, Number(params.get('limit'))), rows.length)));
  });
  vi.stubGlobal('fetch', fetch);
  render(
    <ViewerProvider><PreferencesProvider><AuthenticationProvider>
      <MemoryRouter><App /><Back /></MemoryRouter>
    </AuthenticationProvider></PreferencesProvider></ViewerProvider>,
  );
  const recent = within(await screen.findByRole('table', { name: 'Recent runs' }));
  expect(recent.getAllByRole('link')).toHaveLength(6);
  expect(recent.queryByRole('link', { name: new RegExp(run_id) })).toBeNull();
  expect(fetch.mock.calls.filter(([url]) => urlOf(url) === history)).toHaveLength(0);
  fireEvent.click(screen.getByText('Find unfinished runs ›'));
  await screen.findByText(/Showing 100 of 112 stored runs/);
  expect(screen.getByText(/Find unfinished runs/)).toHaveFocus();
  expect(screen.queryByText(run_id)).toBeNull();
  const before = fetch.mock.calls.length;
  const panel = finder();
  fireEvent.click(panel.getByRole('button', { name: 'In progress' }));
  const matches = within(await panel.findByRole('table'));
  expect(fetch.mock.calls.slice(before).map(([url]) => url)).toEqual(
    ['arming', 'applying', 'verifying', 'rolling_back', 'rollback_verifying'].map((s) => `${history}?state=${s}&limit=20`),
  );
  expect(matches.getByText('replacement')).toBeVisible();
  expect(matches.getByText(object_id)).toBeVisible();
  expect(matches.getByText(change_id)).toHaveAttribute('href', `/operations/changes/${change_id}`);
  const selected = matches.getByRole('link', { name: new RegExp(run_id) });
  expect(selected).toHaveAttribute('href', `/operations/runs/${run_id}`);
  state = 'succeeded';
  fireEvent.click(selected);
  expect(await screen.findByText(/Recorded state: succeeded; host effect: written/)).toBeVisible();
  fireEvent.click(screen.getByText('Browser Back'));
  expect(await finder().findByText(/verifying 1 of 1/)).toBeVisible();
  expect(finder().getByRole('button', { name: 'In progress' })).toHaveAttribute('aria-pressed', 'true');
  expect(finder().queryByText(run_id)).toBeNull();
  expect(fetch.mock.calls.filter(([url]) => urlOf(url).startsWith('/api/v1/runs/')).map(([url]) => url))
    .toEqual([`/api/v1/runs/${run_id}`]);
  expect(fetch.mock.calls.every(([, options]) => options?.method === 'GET')).toBe(true);
});

it('reads only a chosen group, separates waiting, plans and recovery, and shows the state bound', async () => {
  const user = userEvent.setup();
  const fetch = vi.fn<typeof globalThis.fetch>((url) => {
    const state = query(url).get('state');
    const preWrite = state === 'preview' || state === 'awaiting_confirmation';
    const row = { ...attempt, state, run_id: 'run ?#%', change_id: preWrite ? null : 'change ?#%',
      host_effect: preWrite ? 'none' : 'write_unknown' };
    if (state === 'guarded') return Promise.resolve(Response.json(page([])));
    if (state === 'preview') return Promise.resolve(Response.json(page(
      Array.from({ length: 20 }, (_, i) => ({ ...row, run_id: `preview_${i}` })), 27)));
    return Promise.resolve(Response.json(page([row])));
  });
  vi.stubGlobal('fetch', fetch);
  render(<MemoryRouter><RunFinder /></MemoryRouter>);
  const fold = finder().getByRole('button', { name: 'Find unfinished runs' });
  fold.focus();
  await user.keyboard('{Enter}');
  expect(fetch).not.toHaveBeenCalled();
  await user.click(finder().getByText('Awaiting confirmation'));
  expect(await finder().findByText('awaiting confirmation')).toBeVisible();
  expect(finder().getByText('not linked')).toBeVisible();
  expect(finder().getByRole('link')).toHaveAttribute('href', '/operations/runs/run%20%3F%23%25');
  await user.click(finder().getByText('Previews'));
  expect(await finder().findByText(/preview 20 of 27.*older runs/)).toBeVisible();
  await user.click(finder().getByText('Guarded'));
  expect(await finder().findByText(/No matches in these records/)).toBeVisible();
  await user.click(finder().getByText('Ended · recovery required'));
  expect(await finder().findByText('host effect unknown')).toBeVisible();
  expect(finder().getByText('change ?#%')).toHaveAttribute('href', '/operations/changes/change%20%3F%23%25');
  expect(finder().getByText(/Actor not recorded/)).toBeVisible();
  await user.click(fold);
  expect(finder().queryByRole('table')).toBeNull();
  expect(fetch.mock.calls.map(([url]) => url)).toEqual(
    ['awaiting_confirmation', 'preview', 'guarded', 'recovery_required'].map((s) => `${history}?state=${s}&limit=20`),
  );
});

it('does not present a partial, inconsistent or denied group as empty or current', async () => {
  const user = userEvent.setup();
  const applying = { ...attempt, state: 'applying' };
  const responses = [
    Response.json({ error: { code: 'unavailable', message: 'Interrupted' } }, { status: 503 }),
    Response.json({ ...page([]), host_id: 'other' }),
    Response.json(page([applying])),
    Response.json(page([attempt])),
    Response.json(page([])),
    Response.json({ error: { code: 'refused', message: 'Access denied' } }, { status: 403 }),
  ];
  vi.stubGlobal('fetch', vi.fn<typeof fetch>((url) => {
    const state = query(url).get('state');
    return Promise.resolve(state === 'verifying' ? responses.shift()! : Response.json(page(state === 'applying' ? [applying] : [])));
  }));
  render(<MemoryRouter><RunFinder /></MemoryRouter>);
  await user.click(finder().getByText(/Find unfinished runs/));
  await user.click(finder().getByText('In progress'));
  for (const reason of ['Interrupted', 'inconsistent host', 'requested state', 'overlapped']) {
    expect(await finder().findByRole('alert')).toHaveTextContent(reason);
    expect(finder().queryByRole('table')).toBeNull();
    expect(finder().queryByText(/No matches/)).toBeNull();
    await user.click(finder().getByText('Read again'));
  }
  expect(await finder().findByRole('table')).toHaveTextContent(run_id);
  await user.click(finder().getByText('Read again'));
  expect(await finder().findByRole('alert')).toHaveTextContent('Access denied');
  expect(finder().queryByText('Read again')).toBeNull();
  expect(finder().queryByRole('table')).toBeNull();
});

it('retains the original snapshot only for a permitted reread and lets a later denial override a fast outage', async () => {
  let outage = false;
  let delayed: Promise<Response> | undefined;
  let deny!: (response: Response) => void;
  vi.stubGlobal('fetch', vi.fn<typeof fetch>((url) => {
    const state = query(url).get('state');
    if (state === 'arming' && outage) return Promise.resolve(new Response(null, { status: 503 }));
    if (state === 'verifying' && delayed) return delayed;
    return Promise.resolve(Response.json(page(state === 'verifying' ? [attempt] : [])));
  }));
  render(<MemoryRouter initialEntries={['/operations?work=execution']}><RunFinder /></MemoryRouter>);
  const panel = finder();
  await panel.findByRole('table');
  const original = panel.getByRole('status').textContent;
  outage = true;
  fireEvent.click(panel.getByText('Read again'));
  expect(await panel.findByRole('alert')).toHaveTextContent('503');
  expect(panel.getByRole('status').textContent).toBe(`Earlier result · ${original}`);
  expect(panel.getByRole('table')).toHaveTextContent(run_id);
  delayed = new Promise((resolve) => { deny = resolve; });
  fireEvent.click(panel.getByText('Read again'));
  await act(async () => deny(new Response(null, { status: 403 })));
  expect(panel.getByRole('alert')).toHaveTextContent('403');
  expect(panel.queryByRole('table')).toBeNull();
  delayed = undefined;
  act(() => refreshAll());
  expect(await panel.findByRole('alert')).toHaveTextContent('503');
  expect(panel.queryByRole('table')).toBeNull();
  expect(panel.queryByText(/Earlier result/)).toBeNull();
});
