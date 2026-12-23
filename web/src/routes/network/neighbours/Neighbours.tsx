import { useLayoutEffect, useRef, useState } from 'react';
import { useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import { endpoints } from '@/api/endpoints';
import type { Neighbour, NeighbourObservation, NetworkInterface, NetworkInterfaceList } from '@/api/types';
import { Tag } from '@/components/primitives/Chip';
import { Plate, PlateBody, PlateFoot, PlateHead } from '@/components/primitives/Plate';
import { ContextTable } from '../InterfaceRecord';
import { exactSource } from '../interfaceRecords';
import { SourcePicker } from '../SourcePicker';
import { instant } from '../trafficPair';
import { accessLost, isNumericDestination } from '../useConnectivity';
import styles from '../InterfacePanels.module.css';
import form from '../NetworkProfileEditor.module.css';

const problems = {
  busy: 'Cache reader busy. Try again shortly.',
  conflict: 'Interface identity changed or could not be verified. Observe network again.',
  denied: 'Cache access denied. Restore access before reading again.',
  unsupported: 'This agent or interface cannot verify the physical link for a cache read.',
  unavailable: 'Cache unavailable, incomplete or over the read limit. Try again.',
  stale: 'The inventory no longer matches. Observe network again.',
};

function prerequisite(list: NetworkInterfaceList, source: NetworkInterface) {
  const sweep = list.last_sweep;
  const observation = source.observation;
  if (!source.observed_in_latest_sweep || !observation?.observation_id || observation.freshness !== 'current'
    || sweep?.status !== 'ok' || sweep.scope !== 'inventory' || sweep.freshness !== 'current'
    || sweep.capability !== 'network.observe' || observation.capability !== sweep.capability
    || observation.provider !== sweep.provider || !sweep.agent_instance_id || observation.sweep_id !== sweep.sweep_id) {
    return 'A current complete inventory is required. Use Observe network.';
  }
  if (!source.link?.is_physical || !source.link.device_path || !source.link.ifindex || source.link.ifindex < 1
    || source.identity.basis === 'kernel_name' || !['ethernet', 'wireless', 'wwan'].includes(source.interface_kind)) {
    return 'Requires a physical Ethernet, Wi-Fi or cellular interface with a verified device path.';
  }
  return undefined;
}

function valid(row: Neighbour) {
  return typeof row.address === 'string' && row.address.length <= 45 && isNumericDestination(row.address)
    && (row.link_address === null || (typeof row.link_address === 'string'
      && /^([a-f\d]{2}:){0,31}[a-f\d]{2}$/i.test(row.link_address)))
    && ['NONE', 'INCOMPLETE', 'REACHABLE', 'STALE', 'DELAY', 'PROBE', 'FAILED', 'NOARP', 'PERMANENT', 'UNKNOWN'].includes(row.state)
    && [row.used, row.confirmed, row.updated].every(age =>
      age === null || (Number.isInteger(age) && age >= 0 && age <= 0xffffffff));
}

type Read = { key: string; pending?: boolean; error?: string; data?: NeighbourObservation };

export function Neighbours({ list, blocked }: { list: NetworkInterfaceList; blocked: boolean }) {
  const [params] = useSearchParams();
  const location = useLocation();
  const navigate = useNavigate();
  const source = exactSource(list, params);
  const reason = blocked || !list.host_id ? 'Cache paused · inventory pending or unverified.'
    : !list.interfaces.length ? 'No interface records. Use Observe network.'
    : source && prerequisite(list, source);
  const observation = source?.observation?.observation_id;
  const key = JSON.stringify([list.host_id, list.last_sweep?.agent_instance_id, list.last_sweep?.sweep_id,
    source?.object_id, source?.name, source?.link?.ifindex, source?.link?.device_path, observation, reason]);
  const [read, setRead] = useState<Read>();
  const current = read?.key === key ? read : undefined;
  const request = useRef<AbortController>();

  useLayoutEffect(() => {
    function clear() {
      request.current?.abort();
      request.current = undefined;
      setRead(undefined);
    }
    clear();
    window.addEventListener('offline', clear);
    window.addEventListener('pagehide', clear);
    return () => {
      request.current?.abort();
      window.removeEventListener('offline', clear);
      window.removeEventListener('pagehide', clear);
    };
  }, [key]);

  function choose(id: string) {
    const next = new URLSearchParams(params);
    if (id) next.set('source', id);
    else next.delete('source');
    navigate({ search: next.toString(), hash: location.hash }, {
      state: { ...location.state as object | null, routing: undefined },
    });
  }

  async function observe() {
    if (reason || !source || !observation || current?.pending) return;
    const controller = new AbortController();
    request.current = controller;
    setRead({ key, pending: true });
    try {
      const data = await endpoints.observeNeighbours(source.object_id, { observation_id: observation },
        { signal: controller.signal });
      if (controller.signal.aborted) return;
      if (data.object_id !== source.object_id || data.observation_id !== observation
        || data.host_id !== list.host_id || data.device !== source.name) {
        setRead({ key, error: problems.conflict });
      } else if (data.status === 'observed' && Number.isFinite(instant(data.read_at))
        && Array.isArray(data.rows) && data.rows.length <= 1024 && data.rows.every(valid)) {
        setRead({ key, data });
      } else {
        const error = data.status !== 'observed' && Object.hasOwn(problems, data.status)
          ? problems[data.status] : problems.unavailable;
        setRead({ key, error });
      }
    } catch (error) {
      if (!controller.signal.aborted) setRead({ key, error: accessLost(error) ? problems.denied : problems.unavailable });
    }
  }

  const result = current?.data;
  return <div className={styles.grid}>
    <Plate className={`${styles.inventory} ${form.profile}`} aria-label="Neighbours">
      <PlateHead title="Neighbours" meta="Local kernel cache"
        asOf={result ? `Read started ${new Date(result.read_at).toISOString().slice(0, 19).replace('T', ' ')} UTC` : null}>
        <button type="button" className="btn sm" disabled={!!reason || !source || current?.pending}
          onClick={() => void observe()}>{current?.pending ? 'Reading cache…' : 'Read cache'}</button>
      </PlateHead>
      {!blocked && list.host_id && !!list.interfaces.length &&
        <SourcePicker source={source} list={list} requested={params.has('source')} choose={choose} />}
      {current?.error ? <div role="alert" className={styles.coverage}>{current.error}</div>
        : result?.rows ? <CacheTable rows={result.rows} device={result.device} />
        : <div role="status" className={styles.coverage}>{reason || (current?.pending
          ? 'Reading the selected interface’s cache…' : source ? 'Cache not read.' : 'Choose an interface to read its cache.')}</div>}
      <PlateFoot>
        <code>ip neigh show</code> · Passive only · Up to 1,024 entries / 1 MiB.
        No reachability check. Cache state does not prove presence or ownership. Addresses can be reused.
      </PlateFoot>
    </Plate>
  </div>;
}

function age(value: number | null) {
  return value === null ? 'Unknown' : <code>{value} s</code>;
}

function CacheTable({ rows, device }: { rows: Neighbour[]; device: string }) {
  const [state, setState] = useState('');
  if (!rows.length) return <div role="status" className={styles.coverage}>No entries returned for this interface.</div>;
  const counts = new Map<string, number>();
  for (const row of rows) counts.set(row.address, (counts.get(row.address) ?? 0) + 1);
  const visible = rows.map((row, index) => ({ ...row, index })).filter(row => !state || state === row.state);
  return <>
    <PlateBody tight>
      <div className={form.row}>
        <label className={form.field}>Cache state
          <select value={state} onChange={event => setState(event.target.value)}>
            <option value="">All states</option>
            {Array.from(new Set(rows.map(row => row.state))).sort().map(value => <option key={value}>{value}</option>)}
          </select>
        </label>
      </div>
      <div className={form.note} role="status">{visible.length} of {rows.length} entries · Kernel ages in seconds at read time</div>
    </PlateBody>
    <ContextTable rows={visible} rowKey={row => String(row.index)} caption="Neighbour cache"
      columns={[
        { key: 'address', header: 'Address', render: row => <>
          <code>{row.address}</code> {(counts.get(row.address) ?? 0) > 1 && <Tag>Repeated address</Tag>}
        </> },
        { key: 'link', header: 'Link address', render: row => row.link_address ? <code>{row.link_address}</code> : 'Unknown' },
        { key: 'device', header: 'Device', render: () => <code>{device}</code> },
        { key: 'state', header: 'State', render: row => <Tag>{row.state}</Tag> },
        { key: 'used', header: 'Since use', align: 'right', render: row => age(row.used) },
        { key: 'confirmed', header: 'Since confirmation', align: 'right', render: row => age(row.confirmed) },
        { key: 'updated', header: 'Since update', align: 'right', render: row => age(row.updated) },
      ]} />
  </>;
}
