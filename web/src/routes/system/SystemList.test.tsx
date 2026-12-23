/**
 * SystemList URL-driven type filtering.
 *
 * The unit-type dropdown is now the visible face of the `type` query parameter. These tests
 * assert that direct URL entry, section links, dropdown changes, history navigation, and
 * local search all agree, without issuing another unit-inventory request.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import {
  MemoryRouter,
  Route,
  Routes,
  useLocation,
  useNavigate,
} from 'react-router-dom';
import { SystemList } from './SystemList';
import { BACKEND, stubBackend, urlOf } from '@/test/backend';
import { refreshAll } from '@/hooks/useResource';
import type { SystemdTimerFacts, SystemdUnit, SystemdUnitList } from '@/api/types';

afterEach(() => vi.unstubAllGlobals());

function unitTemplate(): SystemdUnit {
  const list = BACKEND['/api/v1/systemd/units'] as SystemdUnitList;
  return list.units[0] as SystemdUnit;
}

function unitOf(
  unitType: string,
  objectId: string,
  canonicalId: string,
): SystemdUnit {
  return { ...unitTemplate(), object_id: objectId, canonical_id: canonicalId, unit_type: unitType };
}

const MIXED_LIST: SystemdUnitList = {
  ...(BACKEND['/api/v1/systemd/units'] as SystemdUnitList),
  count: 6,
  units: [
    unitOf('service', 'obj_svc', 'ModemManager.service'),
    unitOf('socket', 'obj_sock', 'cups.socket'),
    unitOf('timer', 'obj_timer', 'fstrim.timer'),
    unitOf('target', 'obj_target', 'network.target'),
    unitOf('mount', 'obj_mount', 'boot-efi.mount'),
    unitOf('path', 'obj_path', 'cups.path'),
  ],
};

function AddressProbe(): JSX.Element {
  const location = useLocation();
  return <span data-testid="address">{`${location.pathname}${location.search}`}</span>;
}

function renderAt(path: string, overrides: Record<string, unknown> = {}): ReturnType<typeof render> {
  stubBackend({ '/api/v1/systemd/units': MIXED_LIST, ...overrides });
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="system" element={<SystemList />} />
        <Route path="system/:id" element={null} />
      </Routes>
      <AddressProbe />
    </MemoryRouter>,
  );
}

it('separates reported failures by latest, retained and unknown membership', async () => {
  renderAt('/system', { '/api/v1/systemd/units': {
    ...MIXED_LIST,
    count: 3,
    units: [true, false, null].map((membership, index) => ({
      ...unitOf('service', `failure-${index}`, `failure-${index}.service`),
      active_state: 'failed',
      observed_in_latest_sweep: membership,
    })),
  } });
  const exactChip = (text: string) => screen.findByText((_content, element) =>
    element?.tagName === 'SPAN' && element.textContent === text);
  expect(await exactChip('1 latest-sighted reported failed')).toBeInTheDocument();
  expect(await exactChip('1 retained historical failure')).toBeInTheDocument();
  expect(await exactChip('1 reported failed, membership unknown')).toBeInTheDocument();
});

function typeSelect(): HTMLSelectElement {
  return screen.getByRole('combobox', { name: /unit type/i });
}

function expectRow(name: string): void {
  expect(screen.getByRole('link', { name })).toBeInTheDocument();
}

function expectNoRow(name: string): void {
  expect(screen.queryByRole('link', { name })).not.toBeInTheDocument();
}

function sectionLink(name: string): HTMLElement {
  // Tabs also render a count, so match the label at the start of the accessible name.
  return screen.getByRole('link', { name: new RegExp(`^${name}`) });
}

describe('URL-driven unit type', () => {
  it('shows only services and sets the dropdown at /system?type=service', async () => {
    renderAt('/system?type=service');

    await waitFor(() => expectRow('ModemManager.service'));
    expectNoRow('cups.socket');
    expect(typeSelect()).toHaveValue('service');
  });

  it('shows all loaded types at /system', async () => {
    renderAt('/system');

    await waitFor(() => expectRow('ModemManager.service'));
    expectRow('cups.socket');
    expectRow('fstrim.timer');
    expect(typeSelect()).toHaveValue('');
  });

  it.each([
    ['service', 'ModemManager.service'],
    ['socket', 'cups.socket'],
    ['timer', 'fstrim.timer'],
    ['target', 'network.target'],
    ['mount', 'boot-efi.mount'],
    ['path', 'cups.path'],
  ])('recognizes ?type=%s', async (type, canonicalId) => {
    renderAt(`/system?type=${type}`);

    await waitFor(() => expectRow(canonicalId));
    for (const other of MIXED_LIST.units.filter((u) => u.unit_type !== type)) {
      expectNoRow(other.canonical_id);
    }
    expect(typeSelect()).toHaveValue(type);
  });

  it.each([
    ['missing type', '/system'],
    ['empty type', '/system?type='],
    ['invalid type', '/system?type=notatype'],
  ])('treats %s as all types', async (_label, path) => {
    renderAt(path);
    await waitFor(() => expectRow('ModemManager.service'));
    expectRow('cups.socket');
    expect(typeSelect()).toHaveValue('');
  });

  it('uses the first value for repeated type parameters', async () => {
    renderAt('/system?type=socket&type=service');

    await waitFor(() => expectRow('cups.socket'));
    expectNoRow('ModemManager.service');
    expect(typeSelect()).toHaveValue('socket');
  });
});

describe('section links and current state', () => {
  it('marks Units current by default and Services not current', async () => {
    renderAt('/system');
    await waitFor(() => expectRow('ModemManager.service'));

    expect(sectionLink('Units')).toHaveAttribute('aria-current', 'page');
    expect(sectionLink('Services')).not.toHaveAttribute('aria-current');
  });

  it('marks Services current for service type and Units not current', async () => {
    renderAt('/system?type=service');
    await waitFor(() => expectRow('ModemManager.service'));

    expect(sectionLink('Services')).toHaveAttribute('aria-current', 'page');
    expect(sectionLink('Units')).not.toHaveAttribute('aria-current');
  });

  it('follows the Services link to the service filter', async () => {
    const user = userEvent.setup();
    renderAt('/system');
    await waitFor(() => expectRow('ModemManager.service'));

    await user.click(sectionLink('Services'));
    await waitFor(() =>
      expect(screen.getByTestId('address')).toHaveTextContent('/system?type=service'),
    );
    expectNoRow('cups.socket');
    expect(typeSelect()).toHaveValue('service');
    expect(sectionLink('Services')).toHaveAttribute('aria-current', 'page');
    expect(sectionLink('Units')).not.toHaveAttribute('aria-current');
  });

  it('follows the Units link back to all types', async () => {
    const user = userEvent.setup();
    renderAt('/system?type=service');
    await waitFor(() => expectRow('ModemManager.service'));

    await user.click(sectionLink('Units'));
    await waitFor(() => expect(screen.getByTestId('address').textContent).toBe('/system'));
    expectRow('cups.socket');
    expect(typeSelect()).toHaveValue('');
    expect(sectionLink('Units')).toHaveAttribute('aria-current', 'page');
    expect(sectionLink('Services')).not.toHaveAttribute('aria-current');
  });
});

describe('dropdown changes', () => {
  it('updates the URL and rows when a type is selected', async () => {
    const user = userEvent.setup();
    renderAt('/system');
    await waitFor(() => expectRow('ModemManager.service'));

    await user.selectOptions(typeSelect(), 'socket');
    await waitFor(() =>
      expect(screen.getByTestId('address')).toHaveTextContent('/system?type=socket'),
    );
    expectRow('cups.socket');
    expectNoRow('ModemManager.service');
  });

  it('preserves unrelated query parameters', async () => {
    const user = userEvent.setup();
    renderAt('/system?keep=this');
    await waitFor(() => expectRow('ModemManager.service'));

    await user.selectOptions(typeSelect(), 'timer');
    await waitFor(() =>
      expect(screen.getByTestId('address')).toHaveTextContent('/system?keep=this&type=timer'),
    );
  });

  it('removes the type parameter when All types is selected', async () => {
    const user = userEvent.setup();
    renderAt('/system?type=service&keep=this');
    await waitFor(() => expectRow('ModemManager.service'));

    await user.selectOptions(typeSelect(), '');
    await waitFor(() =>
      expect(screen.getByTestId('address')).toHaveTextContent('/system?keep=this'),
    );
  });
});

describe('history navigation', () => {
  it('restores type and rows via Back and Forward', async () => {
    const user = userEvent.setup();

    function HistoryHarness(): JSX.Element {
      const navigate = useNavigate();
      const location = useLocation();
      return (
        <>
          <SystemList />
          <button type="button" onClick={() => navigate(-1)}>
            Back
          </button>
          <button type="button" onClick={() => navigate(1)}>
            Forward
          </button>
          <span data-testid="address">{`${location.pathname}${location.search}`}</span>
        </>
      );
    }

    stubBackend({ '/api/v1/systemd/units': MIXED_LIST });
    render(
      <MemoryRouter initialEntries={['/system']}>
        <Routes>
          <Route path="system" element={<HistoryHarness />} />
        </Routes>
      </MemoryRouter>,
    );

    await waitFor(() => expectRow('ModemManager.service'));
    await user.selectOptions(typeSelect(), 'service');
    await waitFor(() =>
      expect(screen.getByTestId('address')).toHaveTextContent('/system?type=service'),
    );
    expectNoRow('cups.socket');

    await user.click(screen.getByRole('button', { name: 'Back' }));
    await waitFor(() => expect(screen.getByTestId('address').textContent).toBe('/system'));
    expectRow('cups.socket');

    await user.click(screen.getByRole('button', { name: 'Forward' }));
    await waitFor(() =>
      expect(screen.getByTestId('address')).toHaveTextContent('/system?type=service'),
    );
    expectNoRow('cups.socket');
  });
});

describe('local filter intersection', () => {
  it('intersects search text with the selected type', async () => {
    const user = userEvent.setup();
    renderAt('/system?type=service');
    await waitFor(() => expectRow('ModemManager.service'));

    await user.type(screen.getByRole('searchbox'), 'cups');
    await waitFor(() => expect(screen.queryByRole('link', { name: 'ModemManager.service' })).not.toBeInTheDocument());
    expect(screen.getByText(/No unit matches/i)).toBeInTheDocument();

    await user.clear(screen.getByRole('searchbox'));
    await user.type(screen.getByRole('searchbox'), 'modem');
    await waitFor(() => expectRow('ModemManager.service'));
  });

  it('intersects active-state filter with the selected type', async () => {
    const user = userEvent.setup();
    renderAt('/system?type=service');
    await waitFor(() => expectRow('ModemManager.service'));

    await user.selectOptions(screen.getByRole('combobox', { name: /active state/i }), 'inactive');
    await waitFor(() =>
      expect(screen.queryByRole('link', { name: 'ModemManager.service' })).not.toBeInTheDocument(),
    );
    expect(screen.getByText(/No unit matches/i)).toBeInTheDocument();
  });
});

describe('inventory read behavior', () => {
  it('does not fetch the unit list again when the type changes', async () => {
    const user = userEvent.setup();
    renderAt('/system');
    await waitFor(() => expectRow('ModemManager.service'));

    const before = vi.mocked(fetch).mock.calls.filter(
      ([input]) => urlOf(input).includes('/systemd/units'),
    ).length;

    await user.selectOptions(typeSelect(), 'service');
    await waitFor(() =>
      expect(screen.getByTestId('address')).toHaveTextContent('/system?type=service'),
    );

    const after = vi.mocked(fetch).mock.calls.filter(
      ([input]) => urlOf(input).includes('/systemd/units'),
    ).length;
    expect(after).toBe(before);
  });
});

describe('degraded capability', () => {
  it('still surfaces the capability notice while filtering by type', async () => {
    const degraded: SystemdUnitList = {
      ...MIXED_LIST,
      capability: {
        capability: 'systemd.units.observe',
        version: 1,
        status: 'degraded',
        mutating: false,
        summary: '',
        reason: 'partial read',
        detail: {},
        discovered_at: '2026-08-27T21:46:40Z',
      },
    };
    renderAt('/system?type=service', { '/api/v1/systemd/units': degraded });
    await waitFor(() => expect(screen.getByText(/not fully available/i)).toBeInTheDocument());
    expect(screen.getByText(/partial read/i)).toBeInTheDocument();
    expectRow('ModemManager.service');
  });
});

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

function unitListWith(units: SystemdUnit[], sweepId = 'swp_initial'): SystemdUnitList {
  const base = BACKEND['/api/v1/systemd/units'] as SystemdUnitList;
  return {
    ...base,
    count: units.length,
    units,
    last_sweep: {
      ...(base.last_sweep as NonNullable<SystemdUnitList['last_sweep']>),
      sweep_id: sweepId,
      capability: 'systemd.units.observe',
      status: 'ok',
      issues: [],
      object_count: units.length,
    },
  };
}

function renderSystem(): void {
  render(
    <MemoryRouter initialEntries={['/system']}>
      <Routes><Route path="system" element={<SystemList />} /></Routes>
    </MemoryRouter>,
  );
}

function unitReads(fetchMock: ReturnType<typeof vi.fn<typeof fetch>>) {
  return fetchMock.mock.calls.filter(([input, init]) =>
    urlOf(input) === '/api/v1/systemd/units' && (init?.method ?? 'GET') === 'GET');
}

function observationPosts(fetchMock: ReturnType<typeof vi.fn<typeof fetch>>) {
  return fetchMock.mock.calls.filter(([input, init]) =>
    urlOf(input) === '/api/v1/systemd/observations/refresh' && init?.method === 'POST');
}

describe('stored socket overview', () => {
  const target = unitOf('service', 'obj_worker', 'worker.service');
  const trigger = {
    kind: 'Triggers', group: 'activation', target_unit: target.canonical_id,
    resolution: 'resolved', estate_state: 'current', canonical_target: null,
    target_object_id: target.object_id, source: 'systemd.dbus',
  };
  const path = `/run/${'local-'.repeat(35)}queue.sock`;
  const facts = {
    listen: [
      { kind: 'Stream', address: path },
      { kind: 'Datagram', address: '[2001:db8::1]:4000' },
      { kind: 'Stream', address: '[2001:db8::1]:4000' },
    ],
    accept: false, accepted: 0, connections: 0, refused: 0, result: 'success',
    trigger_limit_interval_usec: null, trigger_limit_burst: null,
  };

  function socket(name: string, changes: Partial<SystemdUnit> = {}): SystemdUnit {
    return {
      ...unitOf('socket', `obj_${name}`, `${name}.socket`), service: null,
      description: 'Queue transport', sub_state: 'listening',
      relationships: [trigger], socket: facts, ...changes,
    };
  }

  function show(units: SystemdUnit[], stale = false) {
    const list = unitListWith(units, 'swp_1');
    if (stale) list.last_sweep = { ...list.last_sweep!, freshness: 'stale' };
    renderAt('/system?type=socket', { '/api/v1/systemd/units': list });
    return screen.findByRole('list', { name: 'System sockets' });
  }

  function row(name: string) {
    return screen.getByRole('link', { name: `${name}.socket` }).closest('li')!;
  }

  it('searches stored pairs only in Sockets and follows the exact trigger by keyboard without new reads', async () => {
    const user = userEvent.setup();
    const units = [socket('alpha'), socket('beta', { socket: null, active_state: 'inactive' }), target];
    renderAt('/system', { '/api/v1/systemd/units': unitListWith(units, 'swp_1') });
    await screen.findByRole('link', { name: 'alpha.socket' });
    const reads = vi.mocked(fetch).mock.calls.length;
    await user.type(screen.getByRole('searchbox'), '4000');
    expectNoRow('alpha.socket');
    sectionLink('Sockets').focus();
    await user.keyboard('{Enter}');
    expect(sectionLink('Sockets')).toHaveAttribute('aria-current', 'page');
    expect(sectionLink('Units')).not.toHaveAttribute('aria-current');
    expect(typeSelect()).toHaveValue('socket');
    expectNoRow('beta.socket');
    const alpha = row('alpha');
    expect(alpha).toHaveTextContent(`Stream ${path}`);
    expect(alpha).toHaveTextContent('Datagram [2001:db8::1]:4000');
    expect(alpha).toHaveTextContent('Stream [2001:db8::1]:4000');
    expect(alpha).toHaveTextContent('2026-08-27 21:47:01');
    expect(alpha).toHaveTextContent('Latest inventory');
    expect(alpha).not.toHaveTextContent('success');
    const search = screen.getByRole('searchbox', { name: /listener/ });
    for (const query of ['QUEUE.SOCK', 'datagram', 'alpha', 'transport']) {
      await user.clear(search);
      await user.type(search, query);
      expectRow('alpha.socket');
    }
    expectRow('beta.socket');
    await user.selectOptions(screen.getByRole('combobox', { name: 'Active state' }), 'active');
    expectNoRow('beta.socket');
    expect(vi.mocked(fetch)).toHaveBeenCalledTimes(reads);
    expect(observationPosts(vi.mocked(fetch))).toHaveLength(0);
    await user.tab();
    expect(screen.getByRole('link', { name: 'alpha.socket' })).toHaveFocus();
    await user.tab();
    expect(screen.getByRole('link', { name: 'worker.service' })).toHaveFocus();
    await user.keyboard('{Enter}');
    expect(screen.getByTestId('address')).toHaveTextContent('/system/obj_worker');
  });

  it('distinguishes missing and empty lists and does not invent a target from the socket name', async () => {
    await show([
      socket('worker', { socket: null, relationships: [] }),
      socket('empty', { socket: { ...facts, listen: [] }, relationships: [{ ...trigger, kind: 'TriggeredBy' }] }),
      socket('partial', { socket: { ...facts, listen: [{ kind: '', address: '@abstract' }] },
        observation: { ...unitTemplate().observation!, fidelity: 'partial', gaps: ['socket.Result'] } }),
      socket('missing', { socket: { ...facts, listen: null }, observation: null }),
      target,
    ]);
    expect(within(row('worker')).getAllByText('Unknown')).toHaveLength(2);
    expect(row('worker')).toHaveTextContent('socket facts unavailable');
    expect(row('empty')).toHaveTextContent('No entries recorded');
    expect(row('empty')).not.toHaveTextContent('worker.service');
    expect(row('partial')).toHaveTextContent('Unknown kind @abstract');
    expect(row('partial')).toHaveTextContent('partial facts');
    expect(row('missing')).toHaveTextContent('Time unknown');
    expect(row('missing')).toHaveTextContent('Observation unknown');
  });

  it('links a resolved alias only when the name uniquely belongs to that canonical ID', async () => {
    const via = (name: string) => socket(name, { relationships: [{
      ...trigger, target_unit: `${name}.service`, canonical_target: target.canonical_id,
    }] });
    await show([
      via('alias'), via('shared'), via('missing'),
      { ...target, names: [target.canonical_id, 'alias.service', 'shared.service'] },
      { ...unitOf('service', 'obj_other', 'other.service'), names: ['other.service', 'shared.service'] },
    ]);
    expect(screen.getByRole('link', { name: target.canonical_id })).toHaveAttribute('href', '/system/obj_worker');
    expect(row('alias')).toHaveTextContent('Via alias.service');
    expect(row('shared')).toHaveTextContent('Match unverified');
    expect(row('missing')).toHaveTextContent('Match unverified');
  });

  it('keeps multiple, conflicting, historical and self references out of target links', async () => {
    await show([
      socket('multi', { relationships: [trigger, { ...trigger, target_unit: 'other.service' }] }),
      socket('alias', { relationships: [{ ...trigger, canonical_target: 'other.service' }] }),
      socket('wrong', { relationships: [{ ...trigger, target_object_id: 'obj_other' }] }),
      socket('past', { relationships: [{ ...trigger, estate_state: 'not_observed', resolution: 'referenced' }] }),
      socket('self', { relationships: [{ ...trigger, target_unit: 'self.socket', target_object_id: 'obj_self' }] }),
      target, unitOf('service', 'obj_other', 'other.service'),
    ]);
    expect(row('multi')).toHaveTextContent('Multiple targets recorded');
    expect(row('multi')).toHaveTextContent('other.service');
    expect(row('past')).toHaveTextContent('Not observed');
    expect(row('alias')).toHaveTextContent('Match unverified');
    expectNoRow('worker.service');
    expectNoRow('other.service');
    expect(within(row('self')).getAllByRole('link')).toHaveLength(1);
  });

  it.each([
    { targets: [target, unitOf('service', 'another', target.canonical_id)] },
    { targets: [target, unitOf('service', target.object_id, 'other.service')] },
    { targets: [{ ...target, observed_in_latest_sweep: false }] },
    { targets: [{ ...target, observation: { ...target.observation!, freshness: 'stale' as const } }] },
    { targets: [] },
  ])('does not join an absent, ambiguous or non-current target %#', async ({ targets }) => {
    await show([socket('source'), ...targets]);
    expectNoRow('worker.service');
    expect(row('source')).toHaveTextContent('worker.service');
  });

  it('keeps listener text but withholds links for stale, retained, unknown and targeted facts', async () => {
    const observation = unitTemplate().observation!;
    await show([
      socket('old', { observation: { ...observation, freshness: 'stale' } }),
      socket('retained', { observed_in_latest_sweep: false }),
      socket('unknown', { observed_in_latest_sweep: null }),
      socket('different', { observation: { ...observation, sweep_id: 'other' } }),
      target,
    ]);
    expect(row('old')).toHaveTextContent('stale facts');
    expect(row('retained')).toHaveTextContent(path);
    expect(row('retained')).toHaveTextContent('Retained · not seen');
    expect(row('unknown')).toHaveTextContent('Membership unknown');
    expect(row('different')).toHaveTextContent('Different observation');
    expectNoRow('worker.service');
  });

  it('does not promote a fresh row over stale inventory', async () => {
    await show([socket('source'), target], true);
    expect(row('source')).toHaveTextContent('Stale inventory');
    expectNoRow('worker.service');
  });
});

describe('stored timer overview', () => {
  const morning = Date.parse('2099-04-02T06:30:00Z') * 1000;
  const target = unitOf('service', 'obj_clean', 'clean.service');
  const trigger = {
    kind: 'Triggers', group: 'activation', target_unit: target.canonical_id,
    resolution: 'resolved', estate_state: 'current', canonical_target: null,
    target_object_id: target.object_id, source: 'systemd.dbus',
  };

  function timer(name: string, facts: Partial<SystemdTimerFacts> = {}): SystemdUnit {
    return {
      ...unitOf('timer', `obj_${name}`, `${name}.timer`),
      description: `Run ${name}`, service: null, sub_state: 'waiting',
      relationships: [trigger],
      timer: {
        unit: target.canonical_id, next_elapse_usec_realtime: morning,
        last_trigger_usec: Date.parse('2025-03-01T22:15:44Z') * 1000,
        next_elapse_usec_monotonic: null, last_trigger_usec_monotonic: null,
        persistent: null, randomized_delay_usec: null, fixed_random_delay: null,
        accuracy_usec: null, result: 'success', ...facts,
      },
    };
  }

  function show(units: SystemdUnit[], overrides: Partial<SystemdUnitList> = {}) {
    renderAt('/system?type=timer', {
      '/api/v1/systemd/units': { ...unitListWith(units, 'swp_1'), ...overrides },
    });
  }

  function row(name: string) {
    return screen.getByRole('link', { name: `${name}.timer` }).closest('li')!;
  }

  function timerRows() {
    return within(screen.getByRole('list', { name: /System timers/ })).getAllByRole('listitem');
  }

  it('surfaces a failed target alongside an active timer without reading service detail or logs', async () => {
    show([timer('nightly'), {
      ...target, active_state: 'failed', sub_state: 'failed',
      observation: { ...target.observation!, observation_id: 'obs_clean' },
      service: { ...target.service!, result: 'exit-code' },
    }]);
    await screen.findByRole('link', { name: 'nightly.timer' });
    expect(row('nightly')).toHaveTextContent('active');
    expect(row('nightly')).toHaveTextContent('failed');
    expect(row('nightly')).toHaveTextContent('result: exit-code');
    expect(within(row('nightly')).getByRole('link', { name: 'clean.service' }))
      .toHaveAttribute('href', '/system/obj_clean?fromTimer=obj_nightly');
    expect(vi.mocked(fetch).mock.calls.some(([input]) => urlOf(input).includes('/units/'))).toBe(false);
  });

  it('follows a uniquely owned alias to the canonical target', async () => {
    const alias = 'also-clean.service';
    const aliased = { ...timer('alias', { unit: alias }), relationships: [
      { ...trigger, target_unit: alias, canonical_target: target.canonical_id },
    ] };
    show([aliased, { ...target, names: [alias] }, {
      ...target, canonical_id: 'retired.service', object_id: 'old', names: [alias],
      observed_in_latest_sweep: false, observation: { ...target.observation!, sweep_id: 'old_sweep' },
    }]);
    expect(await screen.findByRole('link', { name: target.canonical_id }))
      .toHaveAttribute('href', '/system/obj_clean?fromTimer=obj_alias');
  });

  it('shows a missing unit file separately from an inactive target and its reported result', async () => {
    show([timer('missing'), {
      ...target, load_state: 'not-found', active_state: 'inactive', sub_state: 'dead',
      service: { ...target.service!, type: 'oneshot', result: 'success' },
    }]);
    await screen.findByRole('link', { name: 'missing.timer' });
    expect(row('missing')).toHaveTextContent('not found');
    expect(row('missing')).toHaveTextContent('inactive');
    expect(row('missing')).toHaveTextContent('result: success');
  });

  it.each(['alias', 'object ID'])('suppresses results when another unit claims the target %s', async (conflict) => {
    show([timer('alias'), target, {
      ...target, canonical_id: 'other.service', object_id: conflict === 'alias' ? 'other' : target.object_id,
      names: conflict === 'alias' ? [target.canonical_id] : null,
    }]);
    await screen.findByRole('link', { name: 'alias.timer' });
    expect(row('alias')).toHaveTextContent('identity ambiguous');
    expect(row('alias')).not.toHaveTextContent('result:');
    expect(within(row('alias')).getAllByRole('link')).toHaveLength(1);
  });

  it('opens the timer filter by keyboard, orders wall times and follows only the matching target', async () => {
    const user = userEvent.setup();
    const list = unitListWith([
      timer('later', { next_elapse_usec_realtime: morning + 3_600_000_000, unit: 'missing.service' }),
      unitOf('service', 'obj_similar', 'cleaner.service'), target,
      timer('first'), { ...timer('off'), active_state: 'inactive' },
    ], 'swp_1');
    renderAt('/system', { '/api/v1/systemd/units': list });
    await screen.findByRole('link', { name: 'cleaner.service' });
    const reads = vi.mocked(fetch).mock.calls.length;
    sectionLink('Timers').focus();
    await user.keyboard('{Enter}');
    expect(typeSelect()).toHaveValue('timer');
    expect(sectionLink('Timers')).toHaveAttribute('aria-current', 'page');
    expect(sectionLink('Units')).not.toHaveAttribute('aria-current');
    expect(screen.getByText('Next known at read: 2')).toBeVisible();
    expect(timerRows()).toEqual([row('first'), row('later'), row('off')]);
    expect(row('first')).toHaveTextContent('2099-04-02 06:30:00');
    expect(row('first')).toHaveTextContent('2025-03-01 22:15:44');
    expect(row('first')).not.toHaveTextContent('success');
    expect(row('later')).toHaveTextContent('missing.service');
    expect(row('off')).toHaveTextContent('Snapshot only');
    expectNoRow('cleaner.service');
    await user.selectOptions(screen.getByRole('combobox', { name: 'Active state' }), 'active');
    expectNoRow('off.timer');
    await user.type(screen.getByRole('searchbox'), 'run first');
    expectNoRow('later.timer');
    expect(row('first')).toHaveTextContent('Run first');
    expect(screen.getByText('Next known at read: 1')).toBeVisible();
    expect(vi.mocked(fetch)).toHaveBeenCalledTimes(reads);
    const link = screen.getByRole('link', { name: 'first.timer' });
    expect(link).toHaveAttribute('href', '/system/obj_first');
    link.focus();
    await user.tab();
    expect(screen.getByRole('link', { name: 'clean.service' })).toHaveFocus();
    await user.keyboard('{Enter}');
    expect(screen.getByTestId('address')).toHaveTextContent('/system/obj_clean');
  });

  it('keeps missing, sentinel and monotonic-only times distinct from real wall clocks', async () => {
    const infinity = Number('18446744073709551615');
    show([
      { ...timer('empty'), timer: null, relationships: [] },
      timer('invalid', { next_elapse_usec_realtime: infinity, last_trigger_usec: -1,
        next_elapse_usec_monotonic: infinity, last_trigger_usec_monotonic: 0 }),
      timer('mono', { next_elapse_usec_realtime: 0, last_trigger_usec: null,
        next_elapse_usec_monotonic: morning, last_trigger_usec_monotonic: 12345 }),
      timer('past', { next_elapse_usec_realtime: Date.parse('2024-01-03T11:00:00Z') * 1000 }),
    ]);
    expect(await screen.findByText('Next known at read: 0')).toBeVisible();
    expect(within(row('empty')).getByRole('img', { name: 'Target unit unknown' })).toBeVisible();
    expect(within(row('invalid')).getAllByText('Unknown')).toHaveLength(2);
    expect(within(row('mono')).getAllByText('Monotonic only')).toHaveLength(2);
    expect(row('past')).toHaveTextContent('2024-01-03 11:00:00');
    expect(row('past')).toHaveTextContent('Past at read');
    expect(screen.getByRole('list', { name: /System timers/ })).not.toHaveTextContent(/1970|2099|Invalid Date|never fired/);
  });

  it('separates active latest sightings from stale, retained, ambiguous and targeted observations', async () => {
    const observation = unitTemplate().observation!;
    const units = [
      { ...timer('old'), observation: { ...observation, freshness: 'stale' as const } },
      { ...timer('retained'), observed_in_latest_sweep: false },
      { ...timer('ambiguous'), observed_in_latest_sweep: null },
      { ...timer('targeted'), observation: { ...observation, sweep_id: 'targeted' } },
      { ...timer('unknown'), observation: null },
      { ...timer('state'), active_state: null },
      { ...timer('seen', { next_elapse_usec_realtime: morning + 1000 }),
        observation: { ...observation, fidelity: 'partial', gaps: ['timer.Result'] } },
      target,
    ];
    show(units, { last_sweep: { ...unitListWith(units, 'swp_1').last_sweep!, status: 'partial' } });
    expect(await screen.findByText('Next known at read: 1')).toBeVisible();
    expect(timerRows()[0]).toBe(row('seen'));
    expect(row('seen')).toHaveTextContent('partial facts');
    expect(row('old')).toHaveTextContent('stale');
    expect(row('retained')).toHaveTextContent('Retained');
    expect(row('ambiguous')).toHaveTextContent('Membership unknown');
    expect(row('targeted')).toHaveTextContent('Different observation');
    expect(row('unknown')).toHaveTextContent('Observation unknown');
    expect(screen.getAllByText('Snapshot only')).toHaveLength(6);
    // Unknown runtime state does not erase an independently resolved relationship.
    expect(screen.getAllByRole('link', { name: 'clean.service' }).map((link) => link.closest('li')))
      .toEqual([row('seen'), row('state')]);
  });

  it.each(['stale', 'never_observed', null] as const)('does not promote current rows over %s inventory', async (freshness) => {
    const units = [timer('active'), target];
    show(units, { last_sweep: freshness ? { ...unitListWith(units, 'swp_1').last_sweep!, freshness } : null });
    expect(await screen.findByText('Next known at read: 0')).toBeVisible();
    expect(row('active')).toHaveTextContent('Snapshot only');
    expectNoRow('clean.service');
  });

  it('preserves microseconds at inventory completion when the browser clock lags', async () => {
    const units = [
      timer('elapsed', { next_elapse_usec_realtime: morning + 500 }),
      timer('next', { next_elapse_usec_realtime: morning + 901 }),
    ];
    show(units, {
      last_sweep: { ...unitListWith(units, 'swp_1').last_sweep!, completed_at: '2099-04-02T06:30:00.000900Z' },
    });
    expect(await screen.findByText('Next known at read: 1')).toBeVisible();
    expect(row('elapsed')).toHaveTextContent('Past at read');
    expect(timerRows()[0]).toBe(row('next'));
  });

  it('keeps an unambiguous reported activation name when timer facts are missing', async () => {
    show([
      { ...timer('partial'), timer: null },
      { ...timer('multiple', { unit: null }), relationships: [trigger, { ...trigger, target_unit: 'other.service' }] },
      target,
    ]);
    expect(await screen.findByText('clean.service')).toBeVisible();
    expect(row('partial')).toHaveTextContent('timer facts unavailable');
    expect(row('partial')).toHaveTextContent('Match unverified');
    expectNoRow('clean.service');
    expect(within(row('multiple')).getByRole('img', { name: 'Target unit unknown' })).toBeVisible();
  });

  it('keeps conflicting, historical and merely similar targets as text', async () => {
    show([
      { ...timer('conflict'), relationships: [trigger, { ...trigger, target_object_id: 'other' }] },
      { ...timer('history'), relationships: [{ ...trigger, resolution: 'referenced', estate_state: 'not_observed' }] },
      timer('similar', { unit: 'Clean.service' }),
      { ...timer('wrong'), relationships: [{ ...trigger, target_object_id: 'other' }] },
      target,
    ]);
    await screen.findByText('Next known at read: 4');
    expect(screen.getAllByText('clean.service')).toHaveLength(3);
    expect(row('history')).toHaveTextContent('Not observed');
    expectNoRow('clean.service');
    expectNoRow('Clean.service');
  });

  it('does not link a duplicated canonical name, even if only one object ID matches', async () => {
    show([timer('duplicate'), target, { ...target, object_id: 'other' }]);
    expect(await screen.findByText('clean.service')).toBeVisible();
    expectNoRow('clean.service');
  });

  it('keeps labels beside each value and long identifiers intact for the stacked layout', async () => {
    const name = 'weekly-backup@' + 'tenant-'.repeat(20);
    const unit = `${name}.service`;
    show([{ ...timer(name, { unit, next_elapse_usec_realtime: null }), active_state: 'inactive' }]);
    await screen.findByText('Next known at read: 0');
    const item = row(name);
    expect(item).toHaveTextContent('inactive');
    expect(within(item).getByText(unit)).toBeVisible();
    expect(Array.from(item.querySelectorAll('dt'), (dt) => dt.textContent)).toEqual([
      'Timer', 'Next (UTC)', 'Last trigger (UTC)', 'Target unit', 'Observation',
    ]);
    expect(item.querySelectorAll('dt + dd')).toHaveLength(5);
  });

  it('retains the earlier snapshot on failed reread and updates from stored records without a second POST', async () => {
    const before = unitListWith([timer('before')], 'swp_1');
    const after = unitListWith([timer('after', { next_elapse_usec_realtime: null })], 'swp_2');
    let reads = 0;
    const fetchMock = vi.fn<typeof fetch>(async (input) => {
      const path = urlOf(input);
      if (path === '/api/v1/systemd/observations/refresh') {
        return response({ sweep_id: 'swp_2', status: 'ok', unit_count: 1, issues: [], provider_version: '1' });
      }
      if (path === '/api/v1/systemd/units') {
        reads++;
        if (reads === 2) return response({ error: { code: 'busy', message: 'busy', detail: {} } }, 503);
        return response(reads === 1 ? before : after);
      }
      return response(BACKEND[path]);
    });
    vi.stubGlobal('fetch', fetchMock);
    render(<MemoryRouter initialEntries={['/system?type=timer']}><SystemList /></MemoryRouter>);
    await screen.findByText('Next known at read: 1');
    fireEvent.click(screen.getByRole('button', { name: 'Observe units' }));
    await screen.findByText(/responded, but stored records could not be re-read/);
    expectRow('before.timer');
    expect(screen.getByText(/prior stored records remain visible/)).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Re-read stored records' }));
    await screen.findByText('Next known at read: 0');
    expectRow('after.timer');
    expectNoRow('before.timer');
    expect(unitReads(fetchMock)).toHaveLength(3);
    expect(observationPosts(fetchMock)).toHaveLength(1);
  });
});

describe('explicit systemd observation', () => {
  it.each(['pending', 'failed'] as const)('reports no retained records with a cold %s first GET and recovers with GET only', async (initial) => {
    const first = deferred<Response>();
    const post = deferred<Response>();
    let reads = 0;
    let recover = false;
    const fetchMock = vi.fn<typeof fetch>((input) => {
      const path = urlOf(input);
      if (path === '/api/v1/systemd/observations/refresh') return post.promise;
      if (path === '/api/v1/systemd/units') {
        reads += 1;
        if (reads === 1 && initial === 'pending') return first.promise;
        return Promise.resolve(recover ? response(unitListWith([unitOf('service', 'obj_svc', 'sshd.service')]))
          : response({ error: { code: 'store_busy', message: 'store busy', detail: {} } }, 503));
      }
      return Promise.resolve(response(BACKEND[path] ?? {}));
    });
    vi.stubGlobal('fetch', fetchMock);
    renderSystem();
    if (initial === 'failed') await screen.findByText('Stored unit records could not be re-read');
    fireEvent.click(await screen.findByRole('button', { name: 'Observe units' }));
    expect(screen.getByText(/No stored records are currently visible/)).toBeInTheDocument();
    expect(screen.queryByText(/prior stored records remain visible|last visible records remain on screen/i)).not.toBeInTheDocument();
    await act(async () => post.resolve(response({ error: { code: 'unavailable', message: 'failed', detail: {} } }, 503)));
    await screen.findByText('Systemd units observation request failed');
    await screen.findByText('Stored unit records could not be re-read');
    expect(screen.queryByText(/prior stored records remain visible|last visible records remain on screen/i)).not.toBeInTheDocument();
    recover = true;
    fireEvent.click(screen.getByRole('button', { name: 'Re-read stored records' }));
    await screen.findByRole('link', { name: 'sshd.service' });
    expect(observationPosts(fetchMock)).toHaveLength(1);
    expect(fetchMock.mock.calls.filter(([, init]) => (init?.method ?? 'GET') !== 'GET')).toHaveLength(1);
  });
  it('treats a malformed nested issue as uncertain while retaining systemd rows', async () => {
    const fetchMock = vi.fn<typeof fetch>((input) => {
      const path = urlOf(input);
      if (path === '/api/v1/systemd/observations/refresh') return Promise.resolve(response({
        host_id: 'host_1', sweep_id: 'swp_obs', status: 'ok', unit_count: 1, issues: [null], provider_version: '1', listed_count: 1, selected_count: 1, inventory_limit: null, inventory_complete: true, truncated: false, cap_reached: false, inventory_method: 'list', agent_unit_resolution: null,
      }));
      return Promise.resolve(response(path === '/api/v1/systemd/units'
        ? unitListWith([unitOf('service', 'obj_svc', 'sshd.service')], 'swp_before')
        : BACKEND[path] ?? {}));
    });
    vi.stubGlobal('fetch', fetchMock);
    renderSystem();
    await screen.findByRole('link', { name: 'sshd.service' });
    fireEvent.click(screen.getByRole('button', { name: 'Observe units' }));
    await screen.findByText('Systemd units observation outcome is uncertain');
    expect(screen.getByRole('link', { name: 'sshd.service' })).toBeInTheDocument();
    await waitFor(() => expect(unitReads(fetchMock).length).toBeGreaterThan(1));
    expect(observationPosts(fetchMock)).toHaveLength(1);
  });
  it('issues one POST on click and guards rapid activation', async () => {
    const baseUnits = [unitOf('service', 'obj_svc', 'sshd.service')];
    const fetchMock = vi.fn<typeof fetch>((input, init) => {
      const path = urlOf(input);
      const method = init?.method ?? 'GET';
      if (path === '/api/v1/systemd/observations/refresh' && method === 'POST') {
        return Promise.resolve(response({ host_id: 'host_1', sweep_id: 'swp_obs', status: 'ok', unit_count: 1, issues: [], provider_version: '1', listed_count: 1, selected_count: 1, inventory_limit: null, inventory_complete: true, truncated: false, cap_reached: false, inventory_method: 'list', agent_unit_resolution: null }));
      }
      if (path === '/api/v1/systemd/units') {
        return Promise.resolve(response(unitListWith(baseUnits, 'swp_obs')));
      }
      const body = BACKEND[path];
      if (body !== undefined) return Promise.resolve(response(body));
      return Promise.resolve(response({ error: { code: 'not_found', message: `${method} missing`, detail: {} } }, 404));
    });
    vi.stubGlobal('fetch', fetchMock);
    renderSystem();

    const button = await screen.findByRole('button', { name: 'Observe units' });
    fireEvent.click(button);
    fireEvent.click(button);

    await screen.findByText('Systemd units observation completed');
    expect(observationPosts(fetchMock)).toHaveLength(1);
    expect(unitReads(fetchMock).length).toBeGreaterThanOrEqual(1);
  });

  it('keeps the observe button accessible when the initial list is empty', async () => {
    const fetchMock = vi.fn<typeof fetch>((input, init) => {
      const path = urlOf(input);
      const method = init?.method ?? 'GET';
      if (path === '/api/v1/systemd/observations/refresh' && method === 'POST') {
        return Promise.resolve(response({ host_id: 'host_1', sweep_id: 'swp_empty', status: 'ok', unit_count: 0, issues: [], provider_version: '1', listed_count: 0, selected_count: 0, inventory_limit: null, inventory_complete: true, truncated: false, cap_reached: false, inventory_method: 'list', agent_unit_resolution: null }));
      }
      if (path === '/api/v1/systemd/units') {
        return Promise.resolve(response(unitListWith([], 'swp_empty')));
      }
      const body = BACKEND[path];
      if (body !== undefined) return Promise.resolve(response(body));
      return Promise.resolve(response({ error: { code: 'not_found', message: `${method} missing`, detail: {} } }, 404));
    });
    vi.stubGlobal('fetch', fetchMock);
    renderSystem();

    const button = await screen.findByRole('button', { name: 'Observe units' });
    fireEvent.click(button);
    await screen.findByText('Systemd units observation completed');
    expect(observationPosts(fetchMock)).toHaveLength(1);
  });

  it('reports provider failure status separately from a lost request', async () => {
    const fetchMock = vi.fn<typeof fetch>((input, init) => {
      const path = urlOf(input);
      const method = init?.method ?? 'GET';
      if (path === '/api/v1/systemd/observations/refresh' && method === 'POST') {
        return Promise.resolve(response({ host_id: 'host_1', sweep_id: 'swp_fail', status: 'failed', unit_count: 0, issues: [{ source: 'systemd.units.observe', code: 'dbus_error', message: 'D-Bus returned an error', detail: {} }], provider_version: '1', listed_count: null, selected_count: null, inventory_limit: null, inventory_complete: null, truncated: null, cap_reached: null, inventory_method: null, agent_unit_resolution: null }));
      }
      if (path === '/api/v1/systemd/units') {
        return Promise.resolve(response(unitListWith([], 'swp_before')));
      }
      const body = BACKEND[path];
      if (body !== undefined) return Promise.resolve(response(body));
      return Promise.resolve(response({ error: { code: 'not_found', message: `${method} missing`, detail: {} } }, 404));
    });
    vi.stubGlobal('fetch', fetchMock);
    renderSystem();

    fireEvent.click(await screen.findByRole('button', { name: 'Observe units' }));
    expect(await screen.findByText('Systemd units observation reported provider failure')).toBeInTheDocument();
    expect(screen.getByText(/D-Bus returned an error/)).toBeInTheDocument();
  });

  it('uses console-wide re-read as GET-only and never starts a provider observation', async () => {
    const baseUnits = [unitOf('service', 'obj_svc', 'sshd.service')];
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response(unitListWith(baseUnits, 'swp_before'))));
    renderSystem();

    await screen.findByRole('button', { name: 'Observe units' });
    act(() => refreshAll());
    await waitFor(() => expect(screen.getByRole('link', { name: 'sshd.service' })).toBeInTheDocument());
    expect(observationPosts(vi.mocked(fetch))).toHaveLength(0);
  });

  it('retains prior data when the POST fails and shows the error as uncertain', async () => {
    const baseUnits = [unitOf('service', 'obj_svc', 'sshd.service')];
    const fetchMock = vi.fn<typeof fetch>((input, init) => {
      const path = urlOf(input);
      const method = init?.method ?? 'GET';
      if (path === '/api/v1/systemd/observations/refresh' && method === 'POST') {
        return Promise.resolve(response({ error: { code: 'agent_unavailable', message: 'Agent unavailable', detail: {} } }, 503));
      }
      if (path === '/api/v1/systemd/units') {
        return Promise.resolve(response(unitListWith(baseUnits, 'swp_before')));
      }
      const body = BACKEND[path];
      if (body !== undefined) return Promise.resolve(response(body));
      return Promise.resolve(response({ error: { code: 'not_found', message: `${method} missing`, detail: {} } }, 404));
    });
    vi.stubGlobal('fetch', fetchMock);
    renderSystem();

    await screen.findByRole('link', { name: 'sshd.service' });
    fireEvent.click(screen.getByRole('button', { name: 'Observe units' }));
    expect(await screen.findByText(/Agent unavailable/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'sshd.service' })).toBeInTheDocument();
  });

  it('keeps a newer global stored GET when the POST fails late', async () => {
    const baseUnits = [unitOf('service', 'obj_initial', 'initial.service')];
    const newer = [unitOf('service', 'obj_global', 'global.service')];
    const post = deferred<Response>();
    let listCall = 0;
    const fetchMock = vi.fn<typeof fetch>((input, init) => {
      const path = urlOf(input);
      const method = init?.method ?? 'GET';
      if (path === '/api/v1/systemd/observations/refresh' && method === 'POST') {
        return post.promise;
      }
      if (path === '/api/v1/systemd/units') {
        listCall += 1;
        if (listCall === 1) return Promise.resolve(response(unitListWith(baseUnits, 'swp_initial')));
        return Promise.resolve(response(unitListWith(newer, 'swp_global')));
      }
      const body = BACKEND[path];
      if (body !== undefined) return Promise.resolve(response(body));
      return Promise.resolve(response({ error: { code: 'not_found', message: `${method} missing`, detail: {} } }, 404));
    });
    vi.stubGlobal('fetch', fetchMock);
    renderSystem();

    await screen.findByRole('link', { name: 'initial.service' });
    fireEvent.click(screen.getByRole('button', { name: 'Observe units' }));

    // Global re-read arrives while the POST is still pending; the newer stored GET wins.
    act(() => refreshAll());
    await screen.findByRole('link', { name: 'global.service' });

    await act(async () =>
      post.resolve(response({ error: { code: 'agent_unavailable', message: 'Agent unavailable', detail: {} } }, 503))
    );

    expect(await screen.findByText(/Agent unavailable/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'global.service' })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'initial.service' })).not.toBeInTheDocument();
  });

  it('recovers from a successful POST with a failed stored read by re-reading stored records only', async () => {
    const fresh = [unitOf('service', 'obj_fresh', 'fresh.service')];
    let getCall = 0;
    const fetchMock = vi.fn<typeof fetch>((input, init) => {
      const path = urlOf(input);
      const method = init?.method ?? 'GET';
      if (path === '/api/v1/systemd/observations/refresh' && method === 'POST') {
        return Promise.resolve(response({ host_id: 'host_1', sweep_id: 'swp_fresh', status: 'ok', unit_count: 1, issues: [], provider_version: '1', listed_count: 1, selected_count: 1, inventory_limit: null, inventory_complete: true, truncated: false, cap_reached: false, inventory_method: 'list', agent_unit_resolution: null }));
      }
      if (path === '/api/v1/systemd/units') {
        getCall += 1;
        if (getCall === 2) {
          return Promise.resolve(response({ error: { code: 'store_busy', message: 'store busy', detail: {} } }, 503));
        }
        return Promise.resolve(response(getCall === 1 ? unitListWith([unitOf('service', 'obj_before', 'before.service')], 'swp_before') : unitListWith(fresh, 'swp_fresh')));
      }
      const body = BACKEND[path];
      if (body !== undefined) return Promise.resolve(response(body));
      return Promise.resolve(response({ error: { code: 'not_found', message: `${method} missing`, detail: {} } }, 404));
    });
    vi.stubGlobal('fetch', fetchMock);
    renderSystem();

    fireEvent.click(await screen.findByRole('button', { name: 'Observe units' }));
    expect(await screen.findByText(/responded, but stored records could not be re-read/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Re-read stored records' }));
    expect(await screen.findByRole('link', { name: 'fresh.service' })).toBeInTheDocument();
    expect(observationPosts(fetchMock)).toHaveLength(1);
  });

  it('recovers from a global GET after a successful POST with a failed stored read', async () => {
    const fresh = [unitOf('service', 'obj_fresh', 'global.service')];
    let getCall = 0;
    const fetchMock = vi.fn<typeof fetch>((input, init) => {
      const path = urlOf(input);
      const method = init?.method ?? 'GET';
      if (path === '/api/v1/systemd/observations/refresh' && method === 'POST') {
        return Promise.resolve(response({ host_id: 'host_1', sweep_id: 'swp_fresh', status: 'ok', unit_count: 1, issues: [], provider_version: '1', listed_count: 1, selected_count: 1, inventory_limit: null, inventory_complete: true, truncated: false, cap_reached: false, inventory_method: 'list', agent_unit_resolution: null }));
      }
      if (path === '/api/v1/systemd/units') {
        getCall += 1;
        if (getCall === 2) {
          return Promise.resolve(response({ error: { code: 'store_busy', message: 'store busy', detail: {} } }, 503));
        }
        return Promise.resolve(response(getCall === 1 ? unitListWith([unitOf('service', 'obj_before', 'before.service')], 'swp_before') : unitListWith(fresh, 'swp_fresh')));
      }
      const body = BACKEND[path];
      if (body !== undefined) return Promise.resolve(response(body));
      return Promise.resolve(response({ error: { code: 'not_found', message: `${method} missing`, detail: {} } }, 404));
    });
    vi.stubGlobal('fetch', fetchMock);
    renderSystem();

    fireEvent.click(await screen.findByRole('button', { name: 'Observe units' }));
    expect(await screen.findByText(/responded, but stored records could not be re-read/)).toBeInTheDocument();

    act(() => refreshAll());
    expect(await screen.findByRole('link', { name: 'global.service' })).toBeInTheDocument();
    expect(observationPosts(fetchMock)).toHaveLength(1);
  });

  it('reports a sweep mismatch explicitly', async () => {
    const fetchMock = vi.fn<typeof fetch>((input, init) => {
      const path = urlOf(input);
      const method = init?.method ?? 'GET';
      if (path === '/api/v1/systemd/observations/refresh' && method === 'POST') {
        return Promise.resolve(response({ host_id: 'host_1', sweep_id: 'swp_returned', status: 'ok', unit_count: 1, issues: [], provider_version: '1', listed_count: 1, selected_count: 1, inventory_limit: null, inventory_complete: true, truncated: false, cap_reached: false, inventory_method: 'list', agent_unit_resolution: null }));
      }
      if (path === '/api/v1/systemd/units') {
        return Promise.resolve(response(unitListWith([unitOf('service', 'obj_svc', 'sshd.service')], 'swp_stored')));
      }
      const body = BACKEND[path];
      if (body !== undefined) return Promise.resolve(response(body));
      return Promise.resolve(response({ error: { code: 'not_found', message: `${method} missing`, detail: {} } }, 404));
    });
    vi.stubGlobal('fetch', fetchMock);
    renderSystem();

    fireEvent.click(await screen.findByRole('button', { name: 'Observe units' }));
    expect(await screen.findByText('Systemd units observation completed')).toBeInTheDocument();
    expect(screen.getByText(/latest sweep differs from this returned response/i)).toBeInTheDocument();
  });
});
