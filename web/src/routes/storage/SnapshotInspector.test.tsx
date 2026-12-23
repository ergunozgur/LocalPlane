import { act, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Link, MemoryRouter } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { request } from '@/api/client';
import { endpoints } from '@/api/endpoints';
import { AuthenticationProvider, useAuthentication } from '@/auth/AuthProvider';
import { refreshAll } from '@/hooks/useResource';
import { Storage } from './Storage';
import { compareDestination, inventoryLimit } from './destinationPaths';
import { comparePath, readSnapshots } from './snapshots';

const first = {
  id: 'a'.repeat(64), hostname: 'db-A', time: '2026-02-28T10:00:00Z',
  paths: ['/etc', '/data'], excludes: ['*.cache'],
  summary: { backup_start: '2026-02-28T21:59:59.999999999Z', backup_end: '2026-03-01T00:00:00+02:00' },
};
const second = { id: 'a'.repeat(63) + 'b', hostname: 'db-a', time: first.time };
const encode = (row: unknown) => JSON.stringify([row]);

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function Shell() {
  const { logout } = useAuthentication();
  return <><Link to="/storage">Storage</Link><button onClick={() => void logout()}>Logout</button><Storage /></>;
}

async function open(clock = false) {
  vi.spyOn(endpoints, 'session').mockResolvedValue({
    authenticated: true, mechanism: 'session', expires_at: new Date(Date.now() + 60_000).toISOString(),
  });
  render(<MemoryRouter initialEntries={['/storage']}><AuthenticationProvider><Shell /></AuthenticationProvider></MemoryRouter>);
  const trigger = await screen.findByRole('button', { name: 'Inspect backup snapshots' });
  expect(screen.queryByRole('textbox')).toBeNull();
  if (clock) {
    vi.useFakeTimers();
    fireEvent.click(trigger);
  } else {
    trigger.focus();
    await userEvent.keyboard('{Enter}');
  }
  return trigger;
}

const pasteBox = () => screen.getByLabelText(/Paste snapshot JSON/);
const proposed = () => screen.getByLabelText(/Compare a proposed/);

function previewDestination() {
  fireEvent.change(pasteBox(), { target: { value: encode(first) } });
  fireEvent.change(proposed(), { target: { value: '/data' } });
  fireEvent.click(screen.getByRole('button', { name: 'Check restore destination' }));
  fireEvent.change(screen.getByLabelText(/Destination alias/), { target: { value: 'preview-host' } });
  fireEvent.change(screen.getByLabelText(/Proposed target root/), { target: { value: '/stage' } });
  fireEvent.change(screen.getByLabelText(/Restic overwrite policy/), { target: { value: 'never' } });
  fireEvent.click(screen.getByRole('button', { name: 'Compare paths' }));
  expect(screen.getByText('/stage/data')).toBeVisible();
}

function expectCleared() {
  expect(screen.queryByDisplayValue('preview-host')).toBeNull();
  expect(screen.queryByText('/stage/data')).toBeNull();
  expect(screen.queryByRole('region', { name: 'Restore destination' })).toBeNull();
}

it('checks a mapped destination offline, discards edited comparisons and clears the draft with its scope', async () => {
  const user = userEvent.setup();
  const fetch = vi.fn();
  vi.stubGlobal('fetch', fetch);
  const store = vi.spyOn(window.Storage.prototype, 'setItem');
  await open();
  fireEvent.change(pasteBox(), { target: { value: JSON.stringify([first, { ...second, paths: first.paths }]) } });
  await user.click(screen.getByRole('radio', { name: first.id }));
  const toggle = () => screen.getByRole('button', { name: 'Check restore destination' });
  const edit = (name: RegExp, value: string) => fireEvent.change(screen.getByLabelText(name), { target: { value } });
  const compare = () => fireEvent.click(screen.getByRole('button', { name: 'Compare paths' }));
  const mapped = () => screen.queryByText('Mapped path');
  const alias = /Destination alias/;
  const target = /Proposed target root/;
  const entries = /Known destination paths/;
  const policy = /Restic overwrite policy/;
  await user.click(toggle());
  edit(/Compare a proposed/, '/database');
  expect(screen.queryByLabelText(alias)).toBeNull();
  edit(/Compare a proposed/, '/data/group');
  edit(alias, 'other-mount');
  edit(target, '/stage');
  edit(entries, '/stage/data/group\n/stage/data/group2\n/else/group');
  compare();
  expect(screen.getByRole('alert')).toHaveTextContent(/Choose.*policy/);
  edit(policy, 'never');
  compare();
  expect(screen.getByText('Target root · other-mount')).toBeVisible();
  expect(screen.getByText('Mapped path').nextElementSibling).toHaveTextContent('/stage/data/group');
  expect(screen.getByText(/1 of 3 supplied paths/)).toBeVisible();
  expect(screen.getAllByText('Outside mapped scope')).toHaveLength(2);
  expect(screen.getByText(/skips existing files/)).toBeVisible();
  for (const [value, hint] of [
    ['always', /defaults to overwriting/], ['if-newer', /modification times/], ['if-changed', /evidence of changes/],
  ] as const) {
    edit(policy, value);
    expect(mapped()).toBeNull();
    compare();
    expect(screen.getByText(hint)).toBeVisible();
  }
  edit(target, '/alternate');
  expect(mapped()).toBeNull();
  compare();
  expect(screen.getByText(/0 of 3 supplied paths/)).toHaveTextContent(/Conflicts cannot be ruled out/);
  edit(entries, '/valid\n/../private');
  expect(mapped()).toBeNull();
  compare();
  expect(screen.getByRole('alert')).toHaveTextContent('Entry 2');
  expect(screen.getByRole('alert')).not.toHaveTextContent('private');
  edit(entries, '/'.repeat(inventoryLimit + 1));
  expect(screen.getByLabelText(entries)).toHaveValue('');
  compare();
  expect(mapped()).toBeNull();
  edit(entries, '/alternate');
  compare();
  edit(alias, 'another-mount');
  expect(mapped()).toBeNull();
  expect(screen.getByLabelText(entries)).toHaveValue('');
  compare();
  expect(screen.getByText(/No destination entries/)).toHaveTextContent(/unknown/);
  edit(/Compare a proposed/, '/data');
  expect(mapped()).toBeNull();
  expect(screen.getByLabelText(alias)).toHaveValue('');
  edit(alias, 'forget-me');
  await user.click(screen.getByRole('button', { name: 'Close and clear destination' }));
  await user.click(toggle());
  expect(screen.getByLabelText(alias)).toHaveValue('');
  edit(alias, 'new-mount');
  edit(target, '/');
  edit(policy, 'never');
  edit(entries, '/data');
  compare();
  expect(mapped()).toBeVisible();
  expect(screen.getByText(/Target \/ preserves/)).toHaveTextContent(/live data/);
  expect(screen.getByText(/alias does not verify/)).toBeVisible();
  await user.click(screen.getByRole('radio', { name: second.id }));
  expectCleared();
  expect(mapped()).toBeNull();
  expect(proposed()).toHaveValue('');
  expect(screen.queryByDisplayValue('new-mount')).toBeNull();
  expect(fetch).not.toHaveBeenCalled();
  expect(store).not.toHaveBeenCalled();
});

it('preserves the full source hierarchy and compares only whole case-sensitive path components', () => {
  expect(compareDestination('/data/item', ['/data'], '/stage',
    '/stage\n/stage/data/item\n/stage/data/item/a\n/stage/data/item2\n/stage/else/item\n/stage/Data/item\n'))
    .toMatchObject({
      mapped: '/stage/data/item', overlaps: 3,
      rows: ['ancestor', 'same', 'inside', 'outside', 'outside', 'outside'].map(relation => ({ relation })),
    });
  expect(compareDestination('/', ['/'], '/', '/\n/x')).toMatchObject({ mapped: '/', overlaps: 2 });
  expect(compareDestination('/', ['/'], '/out', '/outside\n/out/x')).toMatchObject({ mapped: '/out', overlaps: 1 });
  expect(compareDestination('/x', ['/'], '/', '/\n/x\n/xy')).toMatchObject({ mapped: '/x', overlaps: 2 });
});

it('rejects unsupported syntax, missing scope and ambiguous or oversized lists without partial results', () => {
  for (const path of ['relative', '/a/../b', '/a/.', '//a', '/a/', '/a/*', '/a\\b', '/x\u202e', '/x%2fy',
    '/x\0', '/ x', '/x\t', '/<script>', '/x -> /y', `/${'x'.repeat(256)}`]) {
    expect(compareDestination(path, ['/'], '/', '')).toMatch(/source path/);
    expect(compareDestination('/', ['/'], path, '')).toMatch(/target root/);
    expect(compareDestination('/', ['/'], '/', `/valid\n${path}`)).toMatch(/Entry 2/);
  }
  expect(compareDestination('/db', [], '/', '')).toMatch(/source path/);
  expect(compareDestination('/db2', ['/db'], '/', '')).toMatch(/source path/);
  expect(compareDestination('/db', ['/'], `/${'t'.repeat(253)}`, '')).toMatch(/Mapped path exceeds/);
  expect(compareDestination('/db', ['/'], '/', '/x\n/x')).toMatch(/duplicate/);
  expect(compareDestination('/db', ['/'], '/', '/x\n\n/y')).toMatch(/Entry 2/);
  expect(compareDestination('/db', ['/'], '/', '/x\n'.repeat(17))).toMatch(/16/);
});

it('inspects exact records without requests or persistent writes and drops stale evidence', async () => {
  const user = userEvent.setup();
  const fetch = vi.fn();
  vi.stubGlobal('fetch', fetch);
  const store = vi.spyOn(window.Storage.prototype, 'setItem');
  const trigger = await open();
  await user.click(pasteBox());
  await user.paste(JSON.stringify([
    { ...first, username: 'private-value', tags: ['private-tag'], command: 'private-command' }, second,
  ]));
  expect(pasteBox()).toHaveValue('');
  expect(document.body).not.toHaveTextContent(/private-/);
  const table = within(screen.getByRole('table'));
  expect(table.getByText('db-A')).toBeVisible();
  expect(table.getByText('db-a')).toBeVisible();
  expect(screen.queryByLabelText(/Compare a proposed/)).toBeNull();
  await user.click(table.getByRole('radio', { name: first.id }));
  expect(screen.getByRole('columnheader', { name: 'Snapshot time' })).toBeVisible();
  expect(screen.getByText(first.summary.backup_start)).toBeVisible();
  expect(screen.getByText(first.summary.backup_end)).toBeVisible();
  expect(screen.getByText('<1 s')).toBeVisible();
  expect(screen.getByText('*.cache')).toBeVisible();
  fireEvent.change(proposed(), { target: { value: '/data/a.cache' } });
  expect(screen.getByText('Below a recorded root.')).toBeVisible();
  expect(screen.getByText(/Exclusions are not evaluated/)).toHaveTextContent(/does not prove/);
  await user.click(table.getByRole('radio', { name: second.id }));
  expect(proposed()).toHaveValue('');
  expect(screen.getByText(/no paths supplied/)).toBeVisible();
  expect(screen.getByText(/no backup_end/)).toBeVisible();
  expect(screen.getByText(/needs both backup times/)).toBeVisible();
  expect(screen.getByText('Unknown — not supplied.')).toBeVisible();
  expect(screen.queryByText('*.cache')).toBeNull();
  await user.click(pasteBox());
  await user.paste('invalid private-value');
  expect(screen.getByRole('alert')).toHaveTextContent('Invalid JSON');
  expect(document.body).not.toHaveTextContent('private-value');
  expect(screen.queryByRole('table')).toBeNull();
  await user.paste(encode({ ...first, excludes: [] }));
  expect(proposed()).toBeVisible();
  expect(screen.getByText('Empty list supplied.')).toBeVisible();
  await user.click(trigger);
  await user.click(trigger);
  expect(screen.queryByRole('table')).toBeNull();
  expect(pasteBox()).toHaveValue('');
  expect(fetch).not.toHaveBeenCalled();
  expect(store).not.toHaveBeenCalled();
});

it('clears for each Storage refusal, including a lost 401 body while another read remains refused', async () => {
  const user = userEvent.setup();
  const lost = new Response('', { status: 401 });
  vi.spyOn(lost, 'text').mockRejectedValue(new Error('Body lost'));
  vi.stubGlobal('fetch', vi.fn()
    .mockResolvedValueOnce(new Response('', { status: 403 }))
    .mockResolvedValueOnce(lost));
  await open();
  previewDestination();
  await user.click(screen.getByRole('button', { name: 'Find Docker consumers' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('HTTP 403');
  expectCleared();
  expect(screen.queryByRole('table')).toBeNull();
  previewDestination();
  await user.click(screen.getByRole('button', { name: 'Observe filesystems' }));
  expect(await screen.findByLabelText('Master credential')).toBeVisible();
  expectCleared();
  expect(screen.queryByRole('table')).toBeNull();
  expect(screen.queryByLabelText(/Paste snapshot JSON/)).toBeNull();
});

it('drops private evidence on an unrelated 401 before the body fails and stays empty after login', async () => {
  const user = userEvent.setup();
  const denied = new Response(null, { status: 401 });
  let loseBody!: () => void;
  vi.spyOn(denied, 'text').mockImplementation(() => new Promise((_, reject) => {
    loseBody = () => reject(new Error('body lost'));
  }));
  vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(denied));
  await open();
  fireEvent.change(pasteBox(), { target: { value: encode(first) } });
  fireEvent.change(proposed(), { target: { value: '/data/private' } });
  expect(screen.getByRole('radio', { name: first.id })).toBeChecked();

  const pending = request('/management-path');
  const login = await screen.findByLabelText('Master credential');
  expect(screen.queryByRole('table')).toBeNull();
  expect(screen.queryByLabelText(/Compare a proposed/)).toBeNull();
  expect(document.body).not.toHaveTextContent(first.id);
  loseBody();
  await expect(pending).rejects.toMatchObject({ kind: 'unreachable', status: 401 });

  vi.spyOn(endpoints, 'login').mockResolvedValue(await endpoints.session());
  await user.type(login, 'fixture');
  await user.click(screen.getByRole('button', { name: 'Sign in' }));
  await user.click(await screen.findByRole('button', { name: 'Inspect backup snapshots' }));
  expect(pasteBox()).toHaveValue('');
  expect(screen.queryByRole('table')).toBeNull();
});

it('forgets supplied records on navigation, refresh, page departure and session loss', async () => {
  vi.spyOn(endpoints, 'logout').mockResolvedValue(undefined);
  await open();
  for (const clear of [
    () => fireEvent.click(screen.getByText('Storage', { selector: 'a' })),
    () => act(() => refreshAll()),
    () => fireEvent(window, new Event('pagehide')),
    () => fireEvent.click(screen.getByText('Logout')),
  ]) {
    previewDestination();
    await act(async () => { clear(); });
    expectCleared();
    expect(screen.queryByRole('table')).toBeNull();
    expect(screen.queryByLabelText(/Compare a proposed/)).toBeNull();
  }
});

it('clears at the reported session expiry without a new read', async () => {
  await open(true);
  fireEvent.change(pasteBox(), { target: { value: encode(first) } });
  expect(proposed()).toBeVisible();
  act(() => { vi.advanceTimersByTime(60_100); });
  expect(screen.getByText(/Session expiry reached/)).toBeVisible();
  expect(screen.queryByRole('table')).toBeNull();
});

it('derives duration only from the declared backup interval, never the snapshot time', () => {
  const backup_start = '2026-02-28T11:00:00Z';
  const backup_end = '2026-02-28T11:05:00Z';
  expect(readSnapshots(encode({ ...first, summary: { backup_start, backup_end } })))
    .toMatchObject([{ time: first.time, start: backup_start, end: backup_end, duration: '300 s' }]);
  for (const summary of [{ backup_start }, { backup_end }]) {
    expect(readSnapshots(encode({ ...first, summary }))).toMatchObject([{ duration: null }]);
  }
});

it('rejects ambiguous identity, shape and unsafe fields without reflecting values or partial rows', () => {
  for (const change of [
    { id: '12345678' }, { hostname: 'db\u202e1' }, { paths: ['/data/../etc'] }, { paths: null },
    { paths: ['/var//lib'] }, { paths: Array<string>(33).fill('/etc') }, { excludes: ['*.log\n'] },
    { excludes: 'private-value' }, { summary: [] }, { time: '2026-02-29T12:00:00Z' },
    { time: '2026-01-01T24:00:00Z' }, { time: '2026-01-01T10:00:00' },
    { summary: { backup_start: 'invalid' } },
    { summary: { ...first.summary, backup_end: '2026-02-28T22:59:59.999999998+01:00' } },
  ]) {
    const result = readSnapshots(JSON.stringify([second, { ...first, ...change }]));
    expect(result).toMatch(/^Snapshot 2:/);
    expect(result).not.toContain('private-value');
  }
  expect(readSnapshots(JSON.stringify([first, { ...second, id: first.id }]))).toMatch(/Duplicate/);
  expect(readSnapshots(encode(first).replace('"id":', '"\\u0069d":"private-value","id":'))).toMatch(/duplicate JSON/);
  expect(readSnapshots(encode(first).replace('"backup_end":', '"backup_end":null,"backup_end":'))).toMatch(/duplicate JSON/);
  expect(readSnapshots('[]')).toMatch(/No snapshots supplied/);
  expect(readSnapshots('{}')).toMatch(/array/);
  expect(readSnapshots(encode({ ...first, tags: ['é'.repeat(65536)] }))).toMatch(/128 KiB/);
  expect(readSnapshots(JSON.stringify(Array<unknown>(51).fill(first)))).toMatch(/50 snapshots/);
});

it('compares literal path components, not prefixes, aliases, globs or missing scope', () => {
  expect(comparePath('/data', ['/data'])).toMatch(/Exact/);
  expect(comparePath('/data/db', ['/'])).toMatch(/Below/);
  expect(comparePath('/data2', ['/data'])).toMatch(/Outside/);
  expect(comparePath('/Data', ['/data'])).toMatch(/Outside/);
  expect(comparePath('/etc', [])).toMatch(/Cannot compare/);
  for (const path of ['relative', '/db/../data', '/db/.', '//db', '/db/', '/db/*', '/db\n']) {
    expect(comparePath(path, ['/'])).toMatch(/absolute Linux path/);
  }
});
