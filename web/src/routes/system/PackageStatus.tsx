import { useState, type ReactNode } from 'react';
import { fields, useSystemObservation, type SystemReport } from './useSystemObservation';
import { Plate, PlateBody, PlateFoot, PlateHead } from '@/components/primitives/Plate';
import { PageHeader } from '../PageHeader';
import list from './SystemList.module.css';
import overview from './UnitOverview.module.css';
import styles from './PackageStatus.module.css';

const gaps = {
  status: 'No readable dpkg status. Other package managers are not inspected.',
  status_records: 'Incomplete installs, ambiguous or invalid dpkg records skipped.',
  indexes: 'APT indexes missing or unreadable.',
  index_format: 'Unsupported index format or compression skipped.',
  lz4_unavailable: 'LZ4 support unavailable. Compressed .lz4 lists skipped.',
  index_corrupt: 'Damaged or incomplete compressed lists skipped.',
  index_records: 'Some index records could not be used.',
  input_limit: 'Input limit reached. Counts cover only the scanned subset.',
};

type Report = SystemReport<'packages'>;
type Row = Report['rows'][number];

function timestamp(value: unknown): value is string {
  return typeof value === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\+00:00$/.test(value)
    && Number.isFinite(Date.parse(value));
}

function count(value: unknown, limit: number) {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= limit;
}

function validRow(row: Row) {
  const version = (value: string) => typeof value === 'string' && /^[0-9][a-zA-Z0-9.+:~-]{0,127}$/.test(value);
  return fields(row, 'name', 'architecture', 'installed', 'held', 'candidate', 'origin', 'comparison')
    && typeof row.held === 'boolean'
    && typeof row.name === 'string' && /^[a-z0-9][a-z0-9+.-]{1,127}$/.test(row.name)
    && typeof row.architecture === 'string' && /^[a-z0-9][a-z0-9-]{0,31}$/.test(row.architecture)
    && version(row.installed)
    && (row.origin === null || (typeof row.origin === 'string' && /^[a-z0-9.-]{1,40}\/[a-z0-9.-]{1,24}$/.test(row.origin)))
    && (row.candidate === null ? row.comparison === 'unknown' && row.origin === null
      : version(row.candidate) && ['same', 'older', 'newer'].includes(row.comparison));
}

// Reject incompatible responses instead of rendering absent fields as negative findings.
function readable(report: Report) {
  return fields(report, 'observed_at', 'status', 'issues', 'advisories', 'index_count', 'oldest_index_age_seconds',
    'unattended_interval_days', 'upgrade_stamp', 'reboot_marker', 'installed_count', 'held_count', 'compared_count',
    'available_count', 'truncated', 'rows')
    && timestamp(report.observed_at) && ['unavailable', 'partial'].includes(report.status)
    && report.advisories === 'unknown'
    && Array.isArray(report.issues) && report.issues.length <= 8
    && report.issues.every(issue => typeof issue === 'string' && Object.hasOwn(gaps, issue))
    && count(report.index_count, 48)
    && (report.oldest_index_age_seconds === null || count(report.oldest_index_age_seconds, 253402300799))
    && (report.unattended_interval_days === null || count(report.unattended_interval_days, 999))
    && (report.upgrade_stamp === null || timestamp(report.upgrade_stamp))
    && ['present', 'not_seen', 'unknown'].includes(report.reboot_marker)
    && count(report.installed_count, 20000) && count(report.held_count, report.installed_count)
    && count(report.compared_count, report.index_count ? report.installed_count : 0)
    && count(report.available_count, Math.min(report.compared_count, report.installed_count - report.held_count))
    && (report.status === 'unavailable') === (report.installed_count === 0)
    && report.truncated === (report.installed_count > 256 || report.issues.includes('input_limit'))
    && Array.isArray(report.rows) && report.rows.length === Math.min(report.installed_count, 256)
    && report.rows.every(validRow)
    && new Set(report.rows.map(row => `${row.name}:${row.architecture}`)).size === report.rows.length;
}

function age(seconds: number | null) {
  if (seconds === null) return 'Age unknown';
  if (seconds >= 86400) return `Stale · ${Math.floor(seconds / 86400)}d old`;
  if (seconds >= 3600) return `${Math.floor(seconds / 3600)}h old`;
  return seconds < 60 ? 'Under a minute old' : `${Math.floor(seconds / 60)}m old`;
}

function Evidence({ report }: { report: Report }) {
  const days = report.unattended_interval_days;
  return <Plate aria-label="Update evidence">
    <PlateHead title="Update evidence" />
    <PlateBody>
      <dl className={styles.facts}>
        <div><dt>APT lists</dt><dd>{report.index_count} read · {age(report.oldest_index_age_seconds)}
          <span>Oldest file at observation, not last refresh.</span></dd></div>
        <div><dt>Security</dt><dd>Unknown<span>No verified advisories. Check distribution notices even if no newer version appears.</span></dd></div>
        <div><dt>Unattended</dt><dd>{days === null ? 'Unknown' : days === 0 ? 'Off in fragment' : `${days}d interval in fragment`}
          <span>20auto-upgrades · effective policy and window unknown.</span></dd></div>
        <div><dt>Upgrade stamp</dt><dd>{report.upgrade_stamp ?? 'Unknown'}<span>Not proof of a successful run.</span></dd></div>
        <div><dt>Reboot marker</dt><dd>{report.reboot_marker === 'present'
          ? <strong className={styles.warn}>Reboot requested</strong>
          : report.reboot_marker === 'not_seen' ? 'Not seen' : 'Unknown'}
          <span>/run/reboot-required · restart needs not assessed.</span></dd></div>
      </dl>
    </PlateBody>
  </Plate>;
}

function Coverage({ report }: { report: Report }) {
  return <>
    {report.status === 'unavailable' ? 'Package inventory unavailable' : <>
      Partial · {report.compared_count} of {report.installed_count} compared in scanned lists
      {' · '}{report.compared_count ? `${report.available_count} newer (not held)` : 'Candidates unknown'}
      {' · '}{report.held_count} held
    </>}
    {report.issues.length > 0 && <div>{report.issues.map(issue => gaps[issue]).join(' ')}</div>}
  </>;
}

function Inventory({ report }: { report: Report }) {
  const [filter, setFilter] = useState('');
  const [query, setQuery] = useState('');
  const needle = query.trim().toLowerCase();
  const rows = report.rows.filter(row =>
    (!filter || (filter === 'held' ? row.held : filter === 'available' ? !row.held && row.comparison === 'newer'
      : row.comparison === 'unknown'))
    && [`${row.name}:${row.architecture}`, row.installed, row.candidate, row.origin]
      .some(value => value?.toLowerCase().includes(needle)));
  return <Plate aria-label="Installed packages">
    <PlateHead title="Installed packages" />
    <PlateBody>
      <div className={list.filters}>
        <input type="search" className={`${list.input} ${list.search}`} aria-label="Filter returned packages"
          placeholder="Package, architecture, version or origin" value={query} onChange={event => setQuery(event.target.value)} />
        <select className={list.select} aria-label="Package state" value={filter} onChange={event => setFilter(event.target.value)}>
          <option value="">All returned</option>
          <option value="available">Newer · not held</option>
          <option value="held">Held</option>
          <option value="unknown">No candidate evidence</option>
        </select>
      </div>
      <div role="status">{rows.length} of {report.rows.length} returned · {report.installed_count} installed observed
        {report.truncated && <strong className={styles.warn}> · Truncated</strong>}</div>
      Highest candidate in scanned lists only. Sources may be disabled or missing. Verify APT policy, pins, phasing and dependencies separately.
    </PlateBody>
    <div className={overview.overview}>
      <div className={overview.head} aria-hidden="true">
        <span>Package</span><span>Installed</span><span>List candidate</span><span>Origin hint</span><span>In sample</span>
      </div>
      {rows.length ? <ol className={overview.list} aria-label="Returned packages">
        {rows.map(row => <li key={`${row.name}:${row.architecture}`}>
          <dl className={overview.row}>
            <div><dt>Package</dt><dd className="mono">{row.name}:{row.architecture}</dd></div>
            <div><dt>Installed</dt><dd className="mono">{row.installed}</dd></div>
            <div><dt>List candidate</dt><dd className="mono">{row.candidate ?? 'Unknown'}</dd></div>
            <div><dt>Origin hint</dt><dd>{row.origin ?? (row.candidate ? 'Multiple' : 'Unknown')}</dd></div>
            <div><dt>In sample</dt><dd>{row.held && <strong className={styles.warn}>Held · </strong>}
              {({ newer: 'Newer', older: 'Older', same: 'Same', unknown: 'Not compared' })[row.comparison]}</dd></div>
          </dl>
        </li>)}
      </ol> : <PlateBody>No matches in the returned rows. Try a different filter.</PlateBody>}
    </div>
    <PlateFoot source="dpkg status · APT list suite/component hints are unverified, not security classifications." />
  </Plate>;
}

export function PackageStatus({ navigation }: { navigation?: ReactNode }) {
  const [inventory, setInventory] = useState<Report>();
  const { sample, pending: busy, error: failure, observe } = useSystemObservation('packages', readable, next => {
    if (next?.status !== 'unavailable') setInventory(next);
  });
  const report = sample?.report;

  return <>
    <PageHeader title="Packages" annotation="Local host · reads cached package data only. No repository refresh or installation.">
      <button type="button" className="btn" disabled={busy} onClick={() => void observe()}>
        {busy ? 'Reading packages…' : 'Observe packages'}
      </button>
    </PageHeader>
    {navigation}
    {failure && <p role="alert">{failure}</p>}
    <div role="status" className={styles.summary}>
      {!report ? (busy ? 'Reading local metadata…' : !failure && 'Not yet observed.') : <>
        <strong>{busy || failure ? 'Earlier result — not current' : 'Observed'} · {report.observed_at}</strong>
        {' · '}<Coverage report={report} />
      </>}
    </div>
    {report && <div className={styles.layout}>
      <Evidence report={report} />
      {inventory && (inventory === report ? <Inventory report={inventory} /> :
        <details>
          <summary>Earlier inventory — not current · {inventory.observed_at}</summary>
          <div className={styles.summary}>
            Earlier lists: {inventory.index_count} read · {age(inventory.oldest_index_age_seconds)} at observation
            {' · '}<Coverage report={inventory} />
          </div>
          <Inventory report={inventory} />
        </details>)}
    </div>}
  </>;
}
