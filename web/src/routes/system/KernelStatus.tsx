import type { ReactNode } from 'react';
import { fields, useSystemObservation, type SystemReport } from './useSystemObservation';
import { Plate, PlateBody, PlateHead } from '@/components/primitives/Plate';
import { PageHeader } from '../PageHeader';
import { KernelStatusResolution } from './KernelStatusResolution';
import styles from './KernelStatus.module.css';

const keys = [
  'net.ipv4.ip_forward', 'net.ipv6.conf.all.forwarding', 'net.ipv4.conf.all.rp_filter',
  'net.core.rmem_max', 'net.core.somaxconn', 'vm.swappiness', 'vm.overcommit_memory',
  'fs.inotify.max_user_watches', 'fs.file-max', 'kernel.dmesg_restrict', 'kernel.kptr_restrict',
];
const flags = ['ro', 'rw', 'quiet', 'debug', 'nosmp', 'noapic', 'nomodeset', 'rootwait'];
const modules = ['overlay', 'bridge', 'br_netfilter', 'nf_tables', 'wireguard', 'kvm', 'xfs'];
const comparisons = {
  different: 'Differs', match: 'Matches', runtime: 'Runtime only', missing: 'Live value unknown',
  generated: 'Runtime file', ambiguous: 'Uncertain', changed: 'Changed during read', incomplete: 'Sources incomplete',
};
const kinds = {
  exact: 'Assignment', optional: 'Ignore errors', invalid: 'Unsupported value or syntax',
  pattern: 'Possible pattern', exclusion: 'Pattern exclusion',
};
const states = {
  dropin: 'Drop-in', linked: 'Links to /etc/sysctl.conf', legacy: 'Separate loader',
  shadowed: 'Shadowed by same name', masked: 'Masked by /dev/null',
  unreadable: 'Unreadable, unsupported or over limit', limit: 'Scan limit reached',
};
type Report = SystemReport<'kernel'>;
type Facts = Report['kernel'];
type Parameter = Report['rows'][number];
type Origin = Parameter['origins'][number];

const decimal = (n: unknown) => n === null || (typeof n === 'string' && /^(0|[1-9]\d{0,19})$/.test(n));
const counter = (n: number) => Number.isInteger(n) && n >= 0 && n < 2 ** 32;
const path = (s: string) => typeof s === 'string'
  && /^\/(etc\/sysctl\.conf|(etc|run|usr\/local\/lib|usr\/lib|lib)\/sysctl\.d(\/[\w.+-]{1,91}\.conf)?)$/.test(s);

function validSources(sources: Report['sources']) {
  const directories = ['/etc', '/run', '/usr/local/lib', '/usr/lib', '/lib'];
  const seen = new Map<string, number>();
  return sources.every(({ path: file, state }) => {
    if (file === '/etc/sysctl.conf') return ['legacy', 'masked', 'unreadable', 'limit'].includes(state);
    if (file.endsWith('/sysctl.d')) return state === 'unreadable' || state === 'limit';
    const [directory, name] = file.split('/sysctl.d/');
    if (!directory || !name) return false;
    const rank = directories.indexOf(directory);
    const prior = seen.get(name);
    seen.set(name, rank);
    return state !== 'legacy' && (state !== 'linked' || rank === 0)
      && (prior === undefined ? state !== 'shadowed' : state === 'shadowed' && rank > prior);
  });
}

// The request helper decodes JSON but does not check the response shape. Reject a
// broken response before displaying comparisons.
function readable(report: Report): boolean {
  const k = report.kernel;
  return fields(report, 'observed_at', 'status', 'kernel', 'coverage', 'sources', 'rows')
    && fields(k, 'release', 'build', 'boot_flags', 'modules', 'entropy_bits', 'taint', 'reboot_marker')
    && typeof report.observed_at === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\+00:00$/.test(report.observed_at)
    && Number.isFinite(Date.parse(report.observed_at))
    && ['complete', 'partial', 'unavailable'].includes(report.status)
    && ['complete', 'incomplete', 'changed'].includes(report.coverage)
    && (k.release === null || (typeof k.release === 'string' && /^[0-9][\w.+~-]{0,63}$/.test(k.release)))
    && (k.build === null || (typeof k.build === 'string' && /^#[\w.+~:/(), -]{1,63}$/.test(k.build)))
    && (k.boot_flags === null || (Array.isArray(k.boot_flags) && k.boot_flags.length <= flags.length
      && k.boot_flags.every(flag => flags.includes(flag))))
    && (k.modules === null || (fields(k.modules, 'count', 'selected')
      && counter(k.modules.count) && k.modules.count <= 262144 && Array.isArray(k.modules.selected)
      && k.modules.selected.length <= modules.length && k.modules.selected.length <= k.modules.count
      && k.modules.selected.every(name => modules.includes(name))))
    && (k.entropy_bits === null || counter(k.entropy_bits)) && (k.taint === null || counter(k.taint))
    && ['present', 'not_seen', 'unknown'].includes(k.reboot_marker)
    && Array.isArray(report.sources) && report.sources.length <= 102
    && report.sources.every(source => fields(source, 'path', 'state')
      && path(source.path) && typeof source.state === 'string' && Object.hasOwn(states, source.state))
    && new Set(report.sources.map(s => s.path)).size === report.sources.length
    && validSources(report.sources)
    && (report.coverage !== 'complete' || !report.sources.some(s => ['unreadable', 'limit'].includes(s.state)))
    && Array.isArray(report.rows) && report.rows.length === keys.length
    && new Set(report.rows.map(row => row.key)).size === keys.length
    && report.rows.every(row => fields(row, 'key', 'live', 'origins', 'comparison') && keys.includes(row.key) && decimal(row.live)
      && typeof row.comparison === 'string' && Object.hasOwn(comparisons, row.comparison)
      && Array.isArray(row.origins) && row.origins.length <= 16
      && row.origins.every((o: Origin) => fields(o, 'path', 'line', 'kind', 'value')
        && path(o.path) && counter(o.line) && o.line > 0 && o.line <= 65536
        && typeof o.kind === 'string' && Object.hasOwn(kinds, o.kind) && decimal(o.value))
      && consistent(row, report));
}

function winner(row: Parameter) {
  return row.origins.filter(o => o.path !== '/etc/sysctl.conf').at(-1);
}

function consistent(row: Parameter, report: Report) {
  const { comparison } = row;
  if (report.status === 'complete' && !['match', 'different', 'runtime'].includes(comparison)) return false;
  if (report.coverage === 'changed' && comparison !== 'changed') return false;
  if (report.coverage === 'incomplete' && !['changed', 'incomplete'].includes(comparison)) return false;
  if (report.coverage === 'complete' && comparison === 'incomplete') return false;
  if (!['changed', 'incomplete'].includes(comparison)) {
    if ((row.live === null) !== (comparison === 'missing')) return false;
    if (row.live !== null && (row.origins.length === 0) !== (comparison === 'runtime')) return false;
  }
  // ASCII basenames, not locale order. The legacy file is separate and listed last.
  const name = (o: Origin) => o.path === '/etc/sysctl.conf' ? '~' : o.path.split('/').at(-1)!;
  if (row.origins.some((o, index) => {
    const previous = row.origins[index - 1];
    return previous && (name(previous) > name(o) || (name(previous) === name(o) && previous.line >= o.line));
  })) return false;
  if (row.comparison !== 'match' && row.comparison !== 'different') return true;
  const last = winner(row);
  return report.coverage === 'complete' && row.live !== null && last !== undefined
    && !last.path.startsWith('/run/') && row.origins.at(-1)?.value === last.value
    && row.origins.every(o => o.kind === 'exact' && o.value !== null && !o.path.startsWith('/lib/')
      && report.sources.some(s => s.path === o.path && ['dropin', 'linked', 'legacy'].includes(s.state)))
    && (row.live === last.value) === (row.comparison === 'match');
}

function ParameterRow({ row, sources, earlier }: {
  row: Parameter; sources: Report['sources']; earlier: boolean;
}) {
  const comparable = row.comparison === 'match' || row.comparison === 'different';
  const selected = comparable ? winner(row) : undefined;
  const conflict = new Set(row.origins.map(o => o.value).filter(v => v !== null)).size > 1;
  return <li className={styles.row}>
    <div className={styles.label}>
      <strong className="mono">{row.key}</strong>
      <span className={row.comparison === 'different' ? styles.difference : 'dim'}>{comparisons[row.comparison]}</span>
    </div>
    <dl className={styles.pair}>
      <div><dt>Live</dt><dd className="mono">{row.live ?? 'Unknown'}</dd></div>
      <div><dt>Declared</dt><dd className="mono">{selected?.value ?? (row.comparison === 'runtime' ? 'Not found' : 'Unresolved')}</dd></div>
    </dl>
    {selected && <div className={styles.source}>
      Selected · {selected.path}:{selected.line}
      {sources.find(s => s.path === selected.path)?.state === 'linked' && ' · links to /etc/sysctl.conf'}
    </div>}
    {row.origins.length > 0 && <details>
      <summary>{conflict ? 'Conflicting declarations' : 'Source evidence'} · {row.origins.length}</summary>
      {row.origins.map(o => <div key={`${o.path}:${o.line}`}>
        <span className="mono">{o.path}:{o.line}</span> · {kinds[o.kind]}
        {o.value !== null && <span className="mono"> = {o.value}</span>}
        {o === selected && ' · selected'}
        {o.path === '/etc/sysctl.conf' && ' · loader unknown'}
        {o.path.startsWith('/run/') && ' · may be generated'}
        {o.path.startsWith('/lib/') && ' · loader-dependent'}
      </div>)}
    </details>}
    {row.comparison === 'different' && selected?.value != null && row.live !== null && (
      earlier ? <p>Earlier difference. Observe kernel again before comparing resolutions.</p>
        : <KernelStatusResolution row={row} live={row.live} declared={selected.value} />
    )}
    {row.comparison === 'ambiguous' && <p>Check the loader and assignment syntax before comparing.</p>}
    {row.comparison === 'generated' && <p>The last drop-in is temporary and may be generated.</p>}
    {row.comparison === 'missing' && <p>Check whether this key exists and is readable in the agent’s namespace.</p>}
    {row.comparison === 'changed' && <p>Read again once the sources and live values settle.</p>}
  </li>;
}

function Parameters({ report, earlier }: { report: Report; earlier: boolean }) {
  const count = report.rows.filter(row => row.comparison === 'different').length;
  const unresolved = report.rows.filter(row => !['match', 'different'].includes(row.comparison)).length;
  const rows = [...report.rows].sort((a, b) => Number(b.comparison === 'different') - Number(a.comparison === 'different'));
  return <Plate aria-label="Sysctl comparison" tone={count ? 'warn' : undefined}>
    <PlateHead title="Runtime parameters" meta={`${count} ${count === 1 ? 'differs' : 'differ'} · ${unresolved} not compared`} />
    <PlateBody>
      <p>Live <span className="mono">/proc/sys</span> values against files in systemd sysctl.d order.
        The actual loader and runtime writers are unknown. No declaration does not prove a default.</p>
      {report.coverage !== 'complete' && <p><strong>Comparison withheld.</strong> {report.coverage === 'changed'
        ? 'Sources changed during the read. Observe again.'
        : 'Check unreadable files and scan limits below, then observe again.'}</p>}
      <details>
        <summary>Source order and masks · {report.sources.length}</summary>
        <p>Same name: /etc wins over /run, then /usr/local/lib, then /usr/lib. A mask blocks only lower copies of that filename.
          Remaining files sort by filename across directories; the last exact assignment wins in this comparison.</p>
        <p>Separate /lib files, patterns, exclusions or conflicting /etc/sysctl.conf values can depend on the loader.
          Files cannot prove which settings were applied or who changed them.</p>
        {report.sources.length === 0 && <p>No source files found in the scan.</p>}
        {report.sources.map(s => <div key={s.path}><span className="mono">{s.path}</span> · {states[s.state]}</div>)}
      </details>
    </PlateBody>
    <ol className={styles.list}>{rows.map(row =>
      <ParameterRow key={row.key} row={row} sources={report.sources} earlier={earlier} />)}</ol>
  </Plate>;
}

function Kernel({ facts: k }: { facts: Facts }) {
  return <Plate aria-label="Running kernel">
    <PlateHead title="Kernel & boot" meta="Agent view" />
    <PlateBody>
      <dl className={styles.facts}>
        <dt>Release</dt><dd className="mono">{k.release ?? 'Unknown'}</dd>
        <dt>Build</dt><dd className="mono">{k.build ?? 'Unknown'}</dd>
        <dt>Boot flags</dt><dd>{k.boot_flags === null ? 'Unknown' : k.boot_flags.join(' · ') || 'None observed from list'}
          <span>Selected flags only, not their effects.</span></dd>
        <dt>Modules</dt><dd>{k.modules ? `${k.modules.count} loaded` : 'Unknown'}
          {k.modules && <span>Selected: {k.modules.selected.join(', ') || 'none listed'}</span>}</dd>
        <dt>Entropy</dt><dd>{k.entropy_bits === null ? 'Unknown' : `${k.entropy_bits} bits`}</dd>
        <dt>Taint mask</dt><dd>{k.taint ?? 'Unknown'}
          {k.taint !== null && k.taint !== 0 && <span>Taint persists after its cause is removed.
            Check kernel diagnostics for this boot.</span>}</dd>
        <dt>Reboot marker</dt><dd>{k.reboot_marker === 'present' ? 'Present' : k.reboot_marker === 'not_seen' ? 'Not seen' : 'Unknown'}
          <span>Marker only. Neither the cause nor the need for a reboot is verified.</span></dd>
      </dl>
      <p className={styles.source}>/proc/sys/kernel · /proc/cmdline · /proc/modules · /run/reboot-required</p>
    </PlateBody>
  </Plate>;
}

export function KernelStatus({ navigation }: { navigation?: ReactNode }) {
  const { sample, pending, error, observe } = useSystemObservation('kernel', readable);
  const report = sample?.report;

  return <div className={styles.view}>
    <PageHeader title="Kernel & sysctl" annotation="Local host · read-only snapshot in the agent’s namespaces.">
      <button type="button" className="btn" disabled={pending} onClick={() => void observe()}>
        {pending ? 'Observing kernel…' : 'Observe kernel'}
      </button>
    </PageHeader>
    {navigation}
    {error && <p role="alert">{error}</p>}
    <div role="status" className={styles.status}>
      {pending && 'Reading kernel and declarations… '}
      {!pending && !report && !error && 'Not observed. Read the running kernel and compare selected sysctls.'}
      {report && <>
        <strong>{pending || error ? 'Earlier result — not current' : 'Snapshot'}</strong>
        {' · '}<time dateTime={report.observed_at} className="mono">{report.observed_at.slice(0, 19).replace('T', ' ')} UTC</time>
        {' · '}{report.status}
        {report.status === 'unavailable' && '. No usable evidence. Check agent access and observe again.'}
      </>}
    </div>
    {report && report.status !== 'unavailable' && <div className={styles.grid}>
      <Parameters report={report} earlier={pending || !!error} />
      <Kernel facts={report.kernel} />
    </div>}
  </div>;
}
