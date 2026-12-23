import { useEffect, useState } from 'react';
import { flushSync } from 'react-dom';
import { useLocation } from 'react-router-dom';
import { useAuthentication } from '@/auth/AuthProvider';
import { Plate, PlateBody, PlateHead } from '@/components/primitives/Plate';
import { useRefreshVersion } from '@/hooks/useResource';
import { RestoreDestination } from './RestoreDestination';
import { comparePath, readSnapshots, type Snapshot } from './snapshots';
import styles from './Storage.module.css';
import local from './SnapshotInspector.module.css';

// The authenticated shell unmounts on logout or detected session loss.
// Also forget evidence on same-route navigation, host refresh and page cache entry.
export function SnapshotInspector() {
  const { session } = useAuthentication();
  const location = useLocation();
  const refresh = useRefreshVersion();
  const [generation, reset] = useState(0);
  const expiry = session.expires_at === null ? Infinity : Date.parse(session.expires_at);
  useEffect(() => {
    const clear = () => flushSync(() => reset(n => n + 1));
    window.addEventListener('pagehide', clear);
    const timer = Number.isFinite(expiry) && expiry > Date.now()
      ? window.setTimeout(clear, Math.min(expiry - Date.now() + 1, 2 ** 31 - 1)) : undefined;
    return () => {
      window.removeEventListener('pagehide', clear);
      window.clearTimeout(timer);
    };
  }, [expiry, generation]);
  return <Plate aria-label="Backup snapshots" className={local.panel}>
    <PlateHead title="Backup snapshots" meta="offline · supplied evidence only" />
    {expiry > Date.now()
      ? <Paste key={`${location.key}:${refresh}:${generation}:${expiry}`} />
      : <PlateBody>Session expiry reached or unknown. Sign in again to inspect snapshots.</PlateBody>}
  </Plate>;
}

function Paste() {
  const [result, setResult] = useState<Snapshot[] | string>();
  const [revision, setRevision] = useState(0);
  function inspect(json: string) {
    setResult(readSnapshots(json));
    setRevision(n => n + 1);
  }
  return <>
    <PlateBody className={local.fields ?? ''}>
      <div>Paste a sanitized <code>restic snapshots --json</code> array · 128 KiB / 50 snapshots max.
        No upload, repository or file access. Nothing saved or linked to this host.</div>
      <div>Remove secrets, usernames, tags and sensitive names from all fields first. Host, paths and patterns will be visible.</div>
      <details>
        <summary>How to prepare the list</summary>
        Use ungrouped output from one repository. Keep the full <code>id</code>, <code>hostname</code> and <code>time</code>;
        include <code>paths</code>, <code>excludes</code>, <code>summary.backup_start</code> and <code>summary.backup_end</code> when available.
        Use zone-qualified RFC 3339 times. Keep hostnames distinct (letters, digits, dot, underscore or hyphen).
        Supply up to 32 roots and 32 patterns, each at most 256 characters.
        Use absolute paths with simple ASCII names (letters, digits, <code>._+@-</code>), no empty, dot or parent segments.
        Patterns may also use <code>*?![]</code>. Omit unsupported lists rather than changing the scope.
      </details>
      <label>Paste snapshot JSON to inspect or replace
        <textarea rows={2} autoComplete="off" autoCorrect="off" spellCheck={false} value=""
          placeholder="Paste here — the input clears immediately"
          onPaste={event => {
            event.preventDefault();
            inspect(event.clipboardData.getData('text/plain'));
          }}
          onChange={event => inspect(event.currentTarget.value)}
          onDrop={event => event.preventDefault()} />
      </label>
      {typeof result === 'string' && <div role="alert">{result}</div>}
    </PlateBody>
    {Array.isArray(result) && <Results key={revision} rows={result} />}
  </>;
}

function Results({ rows }: { rows: Snapshot[] }) {
  const [selected, select] = useState(rows.length === 1 ? rows[0] : undefined);
  return <>
    <div className={local.list} role="region" aria-label="Supplied snapshots" tabIndex={0}>
      <table className={styles.table}>
        <caption role="status">{rows.length} supplied · Select by full ID</caption>
        <thead><tr><th>Snapshot</th><th>Declared host</th><th>Snapshot time</th></tr></thead>
        <tbody>{rows.map(row => <tr key={row.id} className={row === selected ? local.selected : undefined}>
          <td><label>
            <input type="radio" name="snapshot" checked={row === selected} onChange={() => select(row)} />
            <span className={styles.path}>{row.id}</span>
          </label></td>
          <td><span className={styles.path}>{row.host}</span></td>
          <td><span className={styles.path}>{row.time}</span></td>
        </tr>)}</tbody>
      </table>
    </div>
    {selected && <Scope key={selected.id} row={selected} />}
  </>;
}

function Scope({ row }: { row: Snapshot }) {
  const [path, setPath] = useState<string | null>('');
  const [showDestination, show] = useState(false);
  return <PlateBody className={local.fields ?? ''}>
    <dl className={styles.facts}>
      <div><dt>Declared host</dt><dd className={styles.path}>{row.host}</dd></div>
      <div><dt>Snapshot ID</dt><dd className={styles.path}>{row.id}</dd></div>
      <div><dt>Snapshot time</dt><dd className={styles.path}>{row.time}</dd></div>
      <div><dt>Backup start</dt><dd className={styles.path}>{row.start ?? 'Unknown — no backup_start supplied.'}</dd></div>
      <div><dt>Backup end</dt><dd className={styles.path}>{row.end ?? 'Unknown — no backup_end supplied.'}</dd></div>
      <div><dt>Duration</dt><dd>{row.duration ?? 'Unknown — needs both backup times.'}</dd></div>
      <div><dt>Recorded roots</dt><dd>{row.roots.length
        ? row.roots.map((root, index) => <span className={styles.path} key={index}>{root}</span>)
        : 'Unknown — no paths supplied.'}</dd></div>
      <div><dt>Exclude patterns</dt><dd>{row.excludes?.length
        ? row.excludes.map((pattern, index) => <span className={styles.path} key={index}>{pattern}</span>)
        : row.excludes ? 'Empty list supplied.' : 'Unknown — not supplied.'}</dd></div>
    </dl>
    {row.timingWarning && <strong>Timestamp ahead of browser clock at paste.</strong>}
    <label>Compare a proposed absolute path
      <textarea rows={1} value={path ?? ''} autoComplete="off" autoCorrect="off" spellCheck={false}
        onDrop={event => event.preventDefault()}
        onChange={event => setPath(event.target.value.length > 256 ? null : event.target.value)} />
    </label>
    <div role="status">{path === null ? 'Path too long. Use up to 256 characters.' : path && comparePath(path, row.roots)}</div>
    <div>Case-sensitive path text only. Exclusions are not evaluated. A root does not prove a file exists or was backed up.
      Check data volumes separately from configuration in a snapshot file listing.</div>
    <div><button className="btn sm" aria-expanded={showDestination} onClick={() => show(!showDestination)}>
      {showDestination ? 'Close and clear destination' : 'Check restore destination'}
    </button></div>
    {showDestination && <RestoreDestination key={path} source={path ?? ''} roots={row.roots} />}
    <div className="dim">Neither a snapshot nor an end time proves success. Check job logs for failures, the schedule for missed runs,
      repository check scope and results, and a tested restore separately.</div>
  </PlateBody>;
}
