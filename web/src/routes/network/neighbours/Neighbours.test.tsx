import { act, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { endpoints } from '@/api/endpoints';
import type { NeighbourObservation, NetworkInterfaceList } from '@/api/types';
import { BACKEND, stubBackend, urlOf } from '@/test/backend';
import { NetworkList } from '../NetworkList';

const root = '/api/v1/network/interfaces';
const list = BACKEND[root] as NetworkInterfaceList;
const base = list.interfaces[0]!;
const first = { ...base, link: { ...base.link!, device_path: 'usb/1' } };
const second = { ...first, object_id: 'second', name: 'en2', link: { ...first.link, ifindex: 5, device_path: 'usb/2' },
  observation: { ...first.observation!, observation_id: 'obs_2' } };
const path = `${root}/${first.object_id}/neighbours`;
const answer: NeighbourObservation = {
  host_id: list.host_id, object_id: first.object_id, device: first.name,
  observation_id: first.observation!.observation_id, read_at: '2026-08-27T21:47:12Z', status: 'observed',
  rows: [
    { address: '192.0.2.1', link_address: '02:00:00:00:00:01', state: 'STALE', used: 0, confirmed: 72, updated: 9 },
    { address: '192.0.2.1', link_address: '02:00:00:00:00:02', state: 'PERMANENT', used: null, confirmed: null, updated: null },
    { address: '2001:db8::1', link_address: null, state: 'INCOMPLETE', used: null, confirmed: null, updated: 1 },
  ],
};

function open(view = 'neighbours', source = first.object_id) {
  stubBackend({ [root]: { ...list, count: 2, interfaces: [first, second] }, [path]: answer });
  render(<MemoryRouter initialEntries={[`/network?view=${view}&source=${source}&q=keep#saved`]}>
    <NetworkList />
  </MemoryRouter>);
  return () => vi.mocked(fetch).mock.calls.filter(([input]) => urlOf(input).endsWith('/neighbours'));
}

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it('opens from DNS with the exact source, reads once, filters repeated addresses and clears on change', async () => {
  const user = userEvent.setup();
  const calls = open('dns');
  const tab = await screen.findByRole('link', { name: 'Neighbours' });
  tab.focus();
  await user.keyboard('{Enter}');
  expect(tab).toHaveAttribute('aria-current', 'page');
  expect(screen.getByRole('link', { name: 'Routes' })).toHaveAttribute('href', '/network?view=routes&source=obj_if&q=keep#saved');
  expect(screen.getByRole('link', { name: 'Traffic' })).toHaveAttribute('href', '/network?view=traffic&q=keep#saved');
  const picker = screen.getByLabelText('Interface record');
  expect(picker).toHaveValue(first.object_id);
  expect(calls()).toHaveLength(0);
  expect(vi.mocked(fetch).mock.calls.every(([, options]) => options?.method === 'GET')).toBe(true);
  await user.click(screen.getByRole('button', { name: 'Read cache' }));
  expect(calls()).toHaveLength(1);
  const [url, options] = calls()[0]!;
  expect(urlOf(url)).toBe(path);
  expect(options).toMatchObject({ method: 'POST', body: JSON.stringify({ observation_id: 'obs_1' }) });
  const table = within(await screen.findByRole('table', { name: 'Neighbour cache' }));
  expect(screen.getByText('Read started 2026-08-27 21:47:12 UTC')).toBeVisible();
  expect(screen.getByRole('region', { name: 'Scroll Neighbour cache' })).toHaveAttribute('tabindex', '0');
  expect(table.getAllByText('Repeated address')).toHaveLength(2);
  expect(table.getByText('INCOMPLETE')).toBeVisible();
  expect(table.getAllByText('Unknown')).toHaveLength(6);
  expect(table.getByText('STALE').closest('tr')).toHaveTextContent(/0 s72 s9 s/);
  await user.selectOptions(screen.getByLabelText('Cache state'), 'PERMANENT');
  expect(table.queryByText('STALE')).toBeNull();
  expect(table.getByText('02:00:00:00:00:02')).toBeVisible();
  expect(table.getByText('Repeated address')).toBeVisible();
  await user.selectOptions(picker, second.object_id);
  expect(screen.queryByRole('table')).toBeNull();
  expect(picker).toHaveFocus();
  expect(calls()).toHaveLength(1);
});

it('retires a late reply even when returning to the same selection', async () => {
  open();
  let finish!: (data: NeighbourObservation) => void;
  const pending = new Promise<NeighbourObservation>(resolve => { finish = resolve; });
  const read = vi.spyOn(endpoints, 'observeNeighbours').mockReturnValueOnce(pending);
  fireEvent.click(await screen.findByRole('button', { name: 'Read cache' }));
  const picker = screen.getByLabelText('Interface record');
  fireEvent.change(picker, { target: { value: second.object_id } });
  fireEvent.change(picker, { target: { value: first.object_id } });
  expect(read.mock.calls[0]![2]?.signal?.aborted).toBe(true);
  await act(async () => { finish(answer); await pending; });
  expect(screen.queryByText('INCOMPLETE')).toBeNull();
  expect(screen.getByText('Cache not read.')).toBeVisible();
});

it('drops prior data on refusal and rejects mismatched or malformed replies', async () => {
  open();
  const button = await screen.findByRole('button', { name: 'Read cache' });
  fireEvent.click(button);
  await screen.findByRole('table');
  stubBackend({ [path]: new Response(null, { status: 403 }) });
  fireEvent.click(button);
  expect(screen.queryByRole('table')).toBeNull();
  await screen.findByText(/Cache access denied/);
  for (const mismatch of [{ host_id: 'other' }, { observation_id: 'older' }, { device: 'en2' },
    { rows: [{ ...answer.rows![0], updated: -1 }] }, { rows: Array(1025).fill(answer.rows![0]) }]) {
    stubBackend({ [path]: { ...answer, ...mismatch } });
    fireEvent.click(button);
    await screen.findByRole('alert');
    expect(screen.queryByRole('table')).toBeNull();
  }
  stubBackend({ [path]: { ...answer, rows: [] } });
  fireEvent.click(button);
  await screen.findByText(/No entries returned/);
});

it('does not silently select a record from an ambiguous URL', async () => {
  const calls = open('neighbours', 'obj_if&source=second');
  expect(await screen.findByRole('button', { name: 'Read cache' })).toBeDisabled();
  expect(screen.getByText(/Source not uniquely/)).toBeVisible();
  expect(calls()).toHaveLength(0);
});

it('does not offer a read with stale inventory even when the row says current', async () => {
  stubBackend({ [root]: { ...list, interfaces: [first], last_sweep: { ...list.last_sweep, freshness: 'stale' } } });
  render(<MemoryRouter initialEntries={['/network?view=neighbours&source=obj_if']}><NetworkList /></MemoryRouter>);
  expect(await screen.findByRole('button', { name: 'Read cache' })).toBeDisabled();
  expect(screen.getByText(/A current complete inventory/)).toBeVisible();
  expect(vi.mocked(fetch).mock.calls.every(([, init]) => init?.method === 'GET')).toBe(true);
});
