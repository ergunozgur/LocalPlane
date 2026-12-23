import { useEffect, useRef, useState } from 'react';
import type { BindCapacity, CgroupLimits, CgroupPressure, DockerContainer, StorageCounters, WorkloadEvidence } from '@/api/types';
import { DataTable } from '@/components/primitives/DataTable';
import { KeyValue, KeyValueList } from '@/components/primitives/KeyValue';
import { Plate, PlateBody, PlateHead } from '@/components/primitives/Plate';
import { Disclosure } from '@/components/semantic/Evidence';
import { availablePercent, displayPath, size } from '@/domain/storage';
import { MountDetail } from '../storage/Storage';
import { evidenceBlocker, readEvidence } from './readEvidence';
import { boundedValue, pressureChanges, trustedPressureTarget, uniqueStall } from './pressureInterval';
import detail from './WorkloadDetail.module.css';
import styles from './WorkloadEvidence.module.css';

type Facts = readonly (readonly [string, string | number | null])[];
type Props = { data: DockerContainer };

function facts(rows: Facts) {
  return <KeyValueList>{rows.map(([label, value]) => (
    <KeyValue key={label} label={label}>
      <span className={styles.exact}>{value ?? 'Unknown'}</span>
    </KeyValue>
  ))}</KeyValueList>;
}

// Key the entire owner (including pending work) to the inventory generation. An
// index identifies a mount only within that record, not across Docker sweeps.
function generation(data: DockerContainer) {
  return JSON.stringify([data.object_id, data.container_id, data.observation?.observation_id,
    data.runtime.started_at, data.runtime.pid, data.runtime.restart_count]);
}

function ExplicitRead({ data, index }: Props & { index?: number }) {
  const action = index === undefined ? 'pressure' : 'capacity';
  const [latest, setLatest] = useState<{ sample: WorkloadEvidence; comparable: boolean }>();
  const sample = latest?.sample;
  const [first, setFirst] = useState<WorkloadEvidence>();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string>();
  const active = useRef<AbortController>();
  useEffect(() => () => active.current?.abort(), []);

  function reset() {
    active.current?.abort();
    active.current = undefined;
    setPending(false);
    setError(undefined);
    setFirst(undefined);
    setLatest(undefined);
  }

  async function observe() {
    if (active.current) return;
    const controller = new AbortController();
    active.current = controller;
    setPending(true);
    setError(undefined);
    try {
      const result = await readEvidence(data, index, controller.signal, sample);
      if (controller.signal.aborted) return;
      if ('sample' in result) {
        setFirst(latest?.comparable && result.comparable ? sample : undefined);
        setLatest(result);
      } else {
        if (result.invalidate) {
          setFirst(undefined);
          setLatest(undefined);
        }
        setError(result.failure);
      }
    } finally {
      if (active.current === controller) {
        active.current = undefined;
        if (!controller.signal.aborted) setPending(false);
      }
    }
  }

  const earlier = pending || Boolean(error);
  return <>
    <button className={detail.resample} type="button" disabled={pending} onClick={() => void observe()}>
      {error ? 'Retry' : sample ? 'Reobserve' : 'Observe'} {action}
    </button>
    {index === undefined && (sample || pending || error) && <>
      {' '}<button className={detail.resample} type="button" onClick={reset}>Reset pressure</button>
    </>}
    <p role="status">{pending ? `Reading ${action}…` : error ?? (first && sample
      ? `Compared reads · ${first.status} → ${sample.status}`
      : sample ? `Latest read · ${sample.status}` : 'Not read')}</p>
    {sample?.pressure && !pending && <p className="note">{latest?.comparable
      ? `The next pressure read compares against ${error ? 'the earlier' : 'this latest'} read. Only the last two stay in this tab.`
      : 'Snapshot only. Comparison requires Web Crypto to verify container identity. Use a secure browser context.'}</p>}
    {first && sample && <PressureComparison first={first} last={sample} earlier={earlier} />}
    {sample && sample.identity && <section key={sample.observation_id}
      className={earlier ? styles.earlier : undefined} aria-label={`${earlier ? 'Earlier' : 'Latest'} ${action} result`}>
      {earlier && <strong>Earlier result · {sample.status}</strong>}
      {first && <h4>Second snapshot · limits and averages</h4>}
      <p>Read finished <time className={styles.exact} dateTime={sample.read_finished_at}>{sample.read_finished_at}</time></p>
      {sample.pressure && <PressureFacts sample={sample.pressure} />}
      {sample.capacity && <CapacityFacts mount={sample.capacity} />}
      <Disclosure summary="Observation and identity">
        {facts([
          ['Read started', sample.read_started_at], ['Read finished', sample.read_finished_at],
          ['Init PID', sample.identity.pid], ['Cgroup', displayPath(sample.identity.cgroup_path)],
          ['Observation', sample.observation_id], ['Method', sample.method], ['Host', sample.host_id],
          ['Object', sample.object_id], ['Container', sample.container_id], ['Inventory', sample.inventory_observation_id],
          ['Boot', sample.identity.boot_id], ['Started', sample.identity.started_at], ['Start ticks', sample.identity.start_ticks],
          ['Engine', sample.identity.engine_id], ['Engine PID', sample.identity.engine_pid],
          ['Engine service', sample.identity.engine_service], ['Invocation', sample.identity.engine_invocation],
          ['PID namespace', sample.identity.pid_namespace], ['Mount namespace', sample.identity.mount_namespace],
          ['Cgroup namespace', sample.identity.cgroup_namespace], ['Observer PID ns', sample.identity.observer_pid_namespace],
          ['Observer mount ns', sample.identity.observer_mount_namespace], ['Observer cgroup ns', sample.identity.observer_cgroup_namespace],
          ['Cgroup mount ID', sample.identity.cgroup_mount_id], ['Root inode', sample.identity.cgroup_root_inode],
          ['Cgroup inode', sample.identity.cgroup_inode],
        ])}
      </Disclosure>
    </section>}
  </>;
}

function limits(level?: CgroupLimits): Facts {
  return [['CPU quota (µs)', boundedValue(level?.cpu_quota_us)], ['Period (µs)', boundedValue(level?.cpu_period_us)],
    ['Memory high (B)', boundedValue(level?.memory_high)], ['Memory max (B)', boundedValue(level?.memory_max)],
    ['PIDs max', boundedValue(level?.pids_max)]];
}

const resources = { cpu: 'CPU', memory: 'Memory', io: 'I/O' };
const resourceKeys = ['cpu', 'memory', 'io'] as const;

function PressureComparison({ first, last, earlier }: { first: WorkloadEvidence; last: WorkloadEvidence; earlier: boolean }) {
  const { changes, stalls, gauges } = pressureChanges(first.pressure!, last.pressure!);
  return <section className={earlier ? styles.earlier : undefined} aria-label={earlier ? 'Earlier pressure comparison' : 'Pressure comparison'}>
    {earlier && <strong>Earlier comparison · no new result</strong>}
    {[first, last].map((read, i) => <p key={read.observation_id}>
      <strong>{i ? 'Second' : 'First'} · {read.status}</strong>{' '}
      <span className={styles.exact}>{read.read_started_at} → {read.read_finished_at}</span>
      {read.pressure!.gaps.length > 0 && <> · Gaps: {read.pressure!.gaps.join(', ')}</>}
    </p>)}
    <p className="note">Matching init and cgroup at both reads. Read windows do not prove continuity or exact sample times.</p>
    <h4>Counter changes</h4>
    <DataTable caption="Counter changes" rows={changes} rowKey={(row) => row.label} columns={[
      { key: 'name', header: 'Counter', render: (row) => row.label },
      { key: 'change', header: 'Increase', align: 'right', render: (row) => <span className="mono">{row.change}</span> },
    ]} />
    <h4>Stall time added · PSI (µs)</h4>
    <DataTable caption="Stall time added in microseconds" rows={stalls} rowKey={(row) => row.resource} columns={[
      { key: 'name', header: 'Resource', render: (row) => resources[row.resource] },
      { key: 'some', header: 'Some', align: 'right', render: (row) => <span className="mono">{row.some}</span> },
      { key: 'full', header: 'Full', align: 'right', render: (row) => <span className="mono">{row.full}</span> },
    ]} />
    <p className="note">Some: at least one task stalled. Full: all non-idle tasks stalled. The times overlap; don’t add them.</p>
    <h4>Snapshot gauges</h4>
    <DataTable caption="Snapshot gauges" rows={gauges} rowKey={(row) => row.label} columns={[
      { key: 'name', header: 'Gauge', render: (row) => row.label },
      { key: 'first', header: 'First', align: 'right', render: (row) => <span className="mono">{row.first}</span> },
      { key: 'last', header: 'Second', align: 'right', render: (row) => <span className="mono">{row.last}</span> },
    ]} />
    <Disclosure summary="First snapshot · limits, averages and totals">
      {facts([['Observation', first.observation_id]])}
      <PressureFacts sample={first.pressure!} />
    </Disclosure>
  </section>;
}

function memory(value: string | null | undefined) {
  if (value === 'max') return 'No local limit';
  return size(boundedValue(value) ?? undefined);
}

function PressureFacts({ sample }: { sample: CgroupPressure }) {
  const leaf = sample.limits[0];
  const quota = boundedValue(leaf?.cpu_quota_us);
  const period = boundedValue(leaf?.cpu_period_us);
  const ancestors = sample.limits.slice(1);
  return <>
    <h4>Stall time · PSI some · 10 s average</h4>
    <dl className={styles.summary} aria-label="PSI some avg10">
      {resourceKeys.map((resource) => {
        const stall = uniqueStall(sample, resource, 'some');
        return <div key={resource}><dt>{resources[resource]}</dt><dd>{stall ? `${stall.avg10}%` : 'Unknown'}</dd></div>;
      })}
    </dl>
    <p className="note">Time with at least one stalled task in the init cgroup.</p>
    {facts([['Memory in use', memory(sample.memory_current)], ['High threshold', memory(leaf?.memory_high)],
      ['Memory limit', memory(leaf?.memory_max)], ['CPU quota', quota === 'max' ? 'No local limit'
        : quota && period ? `${quota} µs per ${period} µs` : null],
      ['PIDs in use', boundedValue(sample.pids_current)], ['PID limit', leaf?.pids_max === 'max' ? 'No local limit' : boundedValue(leaf?.pids_max)]])}
    {sample.gaps.length > 0 && <p>Missing evidence: {sample.gaps.join(', ')}</p>}
    <h4>Ancestor limits · {sample.reached_visible_root ? 'all visible non-root ancestors inspected' : 'partial ancestry'}</h4>
    <p className="note">“max” applies only at that level. Ancestors can still limit use.</p>
    {ancestors.length > 0 && <Disclosure summary="Limits by level" count={ancestors.length}>
      {ancestors.map((level, i) => <section key={i}>
        <h4 className={styles.exact}>{displayPath(level.path)}</h4>{facts(limits(level))}
      </section>)}
    </Disclosure>}
    <Disclosure summary="All PSI windows and totals">
    <p className="note">Full means all non-idle tasks stalled. Totals are cumulative.</p>
    {resourceKeys.map((resource) => (
      <div className={styles.stalls} key={resource}>
        {(['some', 'full'] as const).map((scope) => {
          const stall = uniqueStall(sample, resource, scope);
          return <div key={scope}>
            <strong>{resources[resource]} · {scope}</strong>
            {stall ? facts([['10 s', `${stall.avg10}%`], ['60 s', `${stall.avg60}%`],
              ['300 s', `${stall.avg300}%`], ['Total', boundedValue(stall.total_us) ? `${stall.total_us} µs` : null]]) : <p>Unknown</p>}
          </div>;
        })}
      </div>
    ))}
    </Disclosure>
    <Disclosure summary="Exact limits, CPU counters and local events">
    {facts([['Controllers', sample.controllers ? sample.controllers.join(', ') || 'None reported' : null],
      ['Memory (B)', boundedValue(sample.memory_current)], ['PIDs', boundedValue(sample.pids_current)], ...limits(leaf)])}
    <p className="note">Counters are cumulative, not new events during this read.</p>
    {facts([['CPU usage (µs)', boundedValue(sample.cpu_usage_us)], ['Periods', boundedValue(sample.cpu_periods)],
      ['Throttling events', boundedValue(sample.cpu_throttled_periods)], ['Throttled (µs)', boundedValue(sample.cpu_throttled_us)],
      ['Memory high', boundedValue(sample.memory_high_events)], ['Memory max', boundedValue(sample.memory_max_events)],
      ['OOM', boundedValue(sample.oom_events)], ['OOM kills', boundedValue(sample.oom_kill_events)],
      ['PIDs max', boundedValue(sample.pids_max_events)]])}
    </Disclosure>
  </>;
}

export function PressurePanel({ data }: Props) {
  const blocker = evidenceBlocker(data);
  return <Plate className={styles.panel}>
    <PlateHead title="Pressure and limits" level={3} meta="Linux · cgroup v2" />
    <PlateBody>
      <p>Observe twice to compare the init process’s cgroup. Docker usage is sampled separately.</p>
      {blocker ? <p>{blocker}</p> : trustedPressureTarget(data) ? <ExplicitRead key={generation(data)} data={data} /> : <p>Refresh Docker inventory before reading pressure.</p>}
    </PlateBody>
  </Plate>;
}

function Available({ counters, bytes = false }: { counters: StorageCounters | null; bytes?: boolean }) {
  const percent = availablePercent(counters);
  return <div>
    <dt>{bytes ? 'Bytes' : 'Inodes'} available</dt>
    <dd>{!counters ? 'Unknown' : <>
      {bytes ? size(counters.available) : BigInt(counters.available).toLocaleString()}
      <span className={styles.ratio}>{percent === null ? 'Ratio unknown'
        : percent === 0 && counters.available !== '0' ? '<0.01%' : `${percent.toFixed(2)}%`}</span>
      {counters.available === '0' && <strong className={styles.exhausted}>No usable {bytes ? 'bytes' : 'inodes'}</strong>}
    </>}</dd>
  </div>;
}

function CapacityFacts({ mount }: { mount: BindCapacity }) {
  const [expanded, setExpanded] = useState(false);
  return <>
    <h4>Shared filesystem · {mount.filesystem} · {mount.device}</h4>
    <p className={styles.exact}>{displayPath(mount.destination)}</p>
    <dl className={styles.summary} aria-label="Shared capacity">
      <Available counters={mount.bytes} bytes />
      <Available counters={mount.inodes} />
    </dl>
    <p>At read time, the visible destination mount matched this filesystem by kernel device identity. Path resolution and exact bind-source identity were not verified.</p>
    <p className="note">Not atomic. Mounts can change between checks. This is shared space, not container use, quota or write access. Do not add capacities across binds.</p>
    <button className={detail.resample} type="button" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
      {expanded ? 'Hide' : 'Show'} Storage evidence
    </button>
    {expanded && <>
      {facts([['Target mount ID', mount.target_mount_id], ['Target access', mount.target_read_only ? 'Read-only' : 'Read-write']])}
      <MountDetail mount={mount} />
    </>}
  </>;
}

function BindSelection({ data }: Props) {
  const [index, select] = useState<number>();
  const binds = data.mounts.flatMap((mount, i) => mount.type === 'bind' && mount.destination
    ? [{ destination: mount.destination, i }] : []);
  const selected = index === undefined ? undefined : data.mounts[index];
  if (!binds.length) return <p>No bind destination reported. Capacity is unknown for other mount types.</p>;
  if (!data.observation) return <p>Refresh Docker inventory before selecting a bind.</p>;
  return <>
    <p>Only binds of filesystem roots can be verified. Docker’s source path is informational.</p>
    <label className={styles.selector}>Bind destination
      <select value={index ?? ''} autoComplete="off" onChange={(event) => select(event.target.value === '' ? undefined : Number(event.target.value))}>
        <option value="">Select a bind</option>
        {binds.map(({ destination, i }) => <option value={i} key={i}>#{i + 1} · {displayPath(destination)}</option>)}
      </select>
    </label>
    {index !== undefined && selected?.destination && <>
      {facts([['Selected bind', displayPath(selected.destination)], ['Docker source', selected.source === null ? null : displayPath(selected.source)]])}
      <ExplicitRead key={index} data={data} index={index} />
    </>}
  </>;
}

export function CapacityPanel(props: Props) {
  const blocker = evidenceBlocker(props.data);
  return <Plate className={styles.panel}>
    <PlateHead title="Shared capacity" level={3} meta="ext4 / XFS · one bind per read" />
    <PlateBody>
      {blocker ? <p>{blocker}</p> : <BindSelection key={generation(props.data)} {...props} />}
    </PlateBody>
  </Plate>;
}
