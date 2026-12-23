import { fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import type { ConnectivityRoute, NetworkInterfaceList } from '@/api/types';
import { BACKEND, stubBackend } from '@/test/backend';
import { CONNECTIVITY, CONNECTIVITY_EVIDENCE } from '@/test/connectivity';
import { NetworkList } from '../NetworkList';
import { metricRows, parseMetric } from './metrics';

afterEach(() => { vi.unstubAllGlobals(); });

const root = '/api/v1/network/interfaces';
const list = BACKEND[root] as NetworkInterfaceList;
const stored = `${root}/obj_if/connectivity`;
const evidence = { ...CONNECTIVITY_EVIDENCE, host_id: list.host_id, agent_instance_id: list.last_sweep!.agent_instance_id };
const route: ConnectivityRoute = { family: 'ipv4', destination: 'default', table: 'main', metric: 10 };
const routes: ConnectivityRoute[] = [
  { ...route, nexthops: [{ interface: 'eth8' }] },
  { ...route, metric: 20, nexthops: [{ interface: 'cell8' }, { interface: 'wifi8' }] },
  { ...route, table: '100' },
  { ...route, family: 'ipv6', destination: '::/0' },
  { ...route, table: null },
  { ...route, metric: null },
];
const report = {
  ...CONNECTIVITY, rules: { ...CONNECTIVITY.rules, evidence },
  routes: { evidence: { ...evidence, completeness: 'partial', freshness: 'stale', gaps: ['missing fields'] }, value: routes },
};

it('orders only reported numbers within the same family and table, including non-minimum ties', () => {
  const rows = metricRows([...routes, { ...route, metric: 30 }, { ...route, metric: 40 }], new Map([[6, '20']]));
  expect(rows.map(r => r.after?.rank)).toEqual([1, 2, 1, 1, undefined, undefined, 2, 4]);
  expect(rows.filter(r => r.before?.tied)).toHaveLength(0);
  expect(rows.filter(r => r.after?.tied).map(r => r.index)).toEqual([1, 6]);
  expect(rows.filter(r => r.changed).map(r => r.index)).toEqual([6]);
  expect(rows[6]?.route.metric).toBe(30);
});

it('keeps literal zero and the upper bound; invalid edits pause only their own group', () => {
  for (const bad of ['', ' ', '-1', '+1', '00', '2.5', '0x1', '3e2', '1 ', '4294967296', '12345678901']) {
    expect(parseMetric(bad)).toBeNull();
  }
  const ipv6: ConnectivityRoute = { ...route, family: 'ipv6', metric: 512 };
  const rows = metricRows([...routes, ipv6], new Map([[1, '-1'], [2, '4294967295'], [3, '0']]));
  expect(rows[0]?.after).toBeNull();
  expect(rows[1]).toMatchObject({ invalid: true, changed: false, before: { rank: 2 }, after: null });
  expect(rows[2]?.after?.rank).toBe(1);
  expect(rows[3]).toMatchObject({ text: '0', changed: true, after: { rank: 1 } });
  expect(rows[6]?.after?.rank).toBe(2);
  expect(metricRows([{ ...route, metric: 0 }], new Map())[0]?.changed).toBe(false);
});

const preview = () => screen.findByRole('button', { name: 'Preview metrics' });
const first = () => screen.getByLabelText('IPv4 table main, row 1 draft metric');
const change = (field: HTMLElement, value: string) => fireEvent.change(field, { target: { value } });

async function open() {
  stubBackend({ [stored]: report });
  render(<MemoryRouter initialEntries={['/network?view=uplinks&source=obj_if']}><NetworkList /></MemoryRouter>);
  await userEvent.click(await preview());
  return vi.mocked(fetch);
}

it('previews multiple defaults on a partial report, repairs a tie and discards without requests', async () => {
  const calls = await open();
  const count = calls.mock.calls.length;
  expect(screen.getByText(/partial · stale/, { selector: 'p' })).toHaveTextContent('missing fields');
  expect(screen.getByText(/literal installed metrics/)).toHaveTextContent('IPv6 0 can become 1024');
  expect(screen.getByText(/metered costs/)).toHaveTextContent('No protected uplink change');
  const table = within(screen.getByRole('table', { name: 'Default path order' }));
  expect(table.getByText('Table unknown')).toBeInTheDocument();
  expect(table.getByText('Metric unknown')).toBeInTheDocument();
  expect(table.getAllByRole('textbox')).toHaveLength(4);
  const ledger = within(screen.getByRole('table', { name: 'IPv4 installed defaults' }));
  expect(screen.getByRole('region', { name: 'Scroll IPv4 installed defaults' }).tabIndex).toBe(0);
  expect(ledger.queryByRole('textbox')).toBeNull();
  change(first(), '20');
  expect(table.getByText('#1 → #1 tied')).toBeInTheDocument();
  expect(table.getByText('#2 → #1 tied')).toBeInTheDocument();
  expect(within(ledger.getByRole('row', { name: /eth8/ })).getByText('10')).toBeInTheDocument();
  const second = screen.getByLabelText('IPv4 table main, row 2 draft metric');
  change(second, '');
  expect(second).toHaveAttribute('aria-invalid', 'true');
  expect(table.getAllByText(/→ Paused/)).toHaveLength(2);
  change(second, '0');
  expect(table.getByText('#1 → #2')).toBeInTheDocument();
  expect(table.getByText('#2 → #1')).toBeInTheDocument();
  expect(table.getAllByText('Changed')).toHaveLength(2);
  expect(screen.getByText(/2 changed · 2 not compared/)).toBeInTheDocument();
  await userEvent.click(screen.getByRole('button', { name: 'Discard preview' }));
  expect(table.queryByRole('textbox')).toBeNull();
  await userEvent.click(await preview());
  expect(first()).toHaveValue('10');
  expect(calls).toHaveBeenCalledTimes(count);
});

it('retires drafts on a replacement at the same record, refusal and recovery', async () => {
  const calls = await open();
  const reread = screen.getByRole('button', { name: 'Re-read stored routes' });
  change(first(), '901');
  const replaced = { ...report, routes: { ...report.routes, value: [{ ...route, metric: 66 }] } };
  calls.mockResolvedValueOnce(new Response(JSON.stringify(replaced)));
  fireEvent.click(reread);
  await within(screen.getByRole('table', { name: 'Default path order' })).findByText('66');
  expect(screen.queryByDisplayValue('901')).toBeNull();
  await userEvent.click(await preview());
  expect(first()).toHaveValue('66');
  change(first(), '902');
  calls.mockResolvedValueOnce(new Response(null, { status: 403 }));
  fireEvent.click(reread);
  expect(await screen.findByRole('alert')).toHaveTextContent('HTTP 403');
  expect(screen.queryByDisplayValue('902')).toBeNull();
  expect(screen.queryByText('66')).toBeNull();
  fireEvent.click(reread);
  await userEvent.click(await preview());
  expect(first()).toHaveValue('10');
});

it('does not compare a draft against a second source or restore it on return', async () => {
  const other = { ...list.interfaces[0]!, object_id: 'other', name: 'other' };
  stubBackend({ [root]: { ...list, interfaces: [...list.interfaces, other] }, [stored]: report,
    [`${root}/other/connectivity`]: { ...report, object_id: 'other' } });
  render(<MemoryRouter initialEntries={['/network?view=uplinks&source=obj_if']}><NetworkList /></MemoryRouter>);
  const source = await screen.findByLabelText('Read stored routes from');
  await userEvent.click(await preview());
  change(first(), '50');
  for (const id of ['other', 'obj_if']) {
    await userEvent.selectOptions(source, id);
    await userEvent.click(await preview());
    expect(first()).toHaveValue('10');
    expect(screen.queryByText(/differ from the snapshot/)).toBeNull();
  }
});

it('preserves the first stored comparison through a transient error reading another source', async () => {
  const other = { ...list.interfaces[0]!, object_id: 'other', name: 'other' };
  stubBackend({ [root]: { ...list, interfaces: [...list.interfaces, other] }, [stored]: report,
    [`${root}/other/connectivity`]: { ...report, object_id: 'other', routes: { ...report.routes, value: [route] } } });
  render(<MemoryRouter initialEntries={['/network?view=uplinks&source=obj_if']}><NetworkList /></MemoryRouter>);
  await userEvent.click(await preview());
  change(first(), '900');
  vi.mocked(fetch).mockResolvedValueOnce(new Response(null, { status: 500 }));
  await userEvent.selectOptions(screen.getByLabelText('Read stored routes from'), 'other');
  expect(await screen.findByRole('alert')).toHaveTextContent('HTTP 500');
  expect(screen.queryByDisplayValue('900')).toBeNull();
  const reread = screen.getByRole('button', { name: 'Re-read stored routes' });
  fireEvent.click(reread);
  expect(await screen.findByText(/differ from the snapshot/)).toHaveTextContent('obj_if');
  vi.mocked(fetch).mockResolvedValueOnce(new Response(null, { status: 403 }));
  fireEvent.click(reread);
  expect(await screen.findByRole('alert')).toHaveTextContent('HTTP 403');
  fireEvent.click(reread);
  await preview();
  expect(screen.queryByText(/differ from the snapshot/)).toBeNull();
});

it('invalidates an open preview on lookup access loss without initiating another read', async () => {
  const calls = await open();
  const count = calls.mock.calls.length;
  change(first(), '901');
  change(await screen.findByLabelText('Numeric IPv4 or IPv6 destination'), '192.0.2.1');
  calls.mockResolvedValueOnce(new Response(null, { status: 403 }));
  fireEvent.click(screen.getByRole('button', { name: 'Look up route' }));
  await screen.findByText(/Route lookup refused/);
  expect(screen.queryByDisplayValue('901')).toBeNull();
  expect(screen.getByText(/Re-read stored routes to compare/)).toBeInTheDocument();
  expect(calls).toHaveBeenCalledTimes(count + 1);
});
