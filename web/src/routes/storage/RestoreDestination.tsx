import { useState } from 'react';
import { compareDestination, inScope, inventoryLimit } from './destinationPaths';
import styles from './Storage.module.css';
import local from './SnapshotInspector.module.css';

const policies = {
  always: 'Restic defaults to overwriting existing files. Replacement is possible.',
  never: 'Restic skips existing files. Skipped files may still contain old data.',
  'if-changed': 'Needs evidence of changes from comparing files, not just paths.',
  'if-newer': 'Needs modification times on both sides. Snapshot time cannot decide which files are newer.',
};

const relations = {
  same: 'Same path',
  inside: 'Inside mapped scope',
  ancestor: 'Ancestor of mapped path',
  outside: 'Outside mapped scope',
};

function field(label: string, value: string | null, limit: number, set: (value: string | null) => void, rows = 1) {
  return <label>{label}
    <textarea rows={rows} value={value ?? ''} autoComplete="off" autoCorrect="off" spellCheck={false}
      onDrop={event => event.preventDefault()}
      onChange={event => set(event.target.value.length > limit ? null : event.target.value)} />
    {value === null && <span role="alert">Too long. Re-enter up to {limit} characters.</span>}
  </label>;
}

export function RestoreDestination({ source, roots }: { source: string; roots: string[] }) {
  const [alias, setAlias] = useState<string | null>('');
  const [target, setTarget] = useState<string | null>('');
  const [inventory, setInventory] = useState<string | null>('');
  const [policy, setPolicy] = useState<keyof typeof policies | ''>('');
  const [submitted, submit] = useState(false);

  if (!inScope(source, roots)) return <div role="status">To check a destination, enter a proposed source path
    at or below a recorded root above.</div>;

  function compare() {
    if (!alias || !/^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,62}$/.test(alias)) {
      return 'Use a destination alias of up to 63 letters, digits, dots, underscores or hyphens. Start with a letter, digit or underscore.';
    }
    if (!policy) return 'Choose the proposed overwrite policy.';
    if (inventory === null) return 'Replace the oversized destination list.';
    return compareDestination(source, roots, target ?? '', inventory);
  }
  const result = submitted ? compare() : null;
  return <section aria-label="Restore destination" className={local.fields} onChange={() => submit(false)}>
    <div>Proposed layout only: append the full source path to the target root.
      Source <code>/</code> maps to the target root itself. Changing source clears the destination.</div>
    <div>Sanitized labels and paths only. No real host paths or secrets. Nothing is read, restored or overwritten.</div>
    <div className={local.targets}>
      {field('Destination alias (one host and mount)', alias, 63, value => {
        setAlias(value);
        setInventory('');
      })}
      {field('Proposed target root', target, 256, setTarget)}
      <label>Restic overwrite policy
        <select className="inp" autoComplete="off" value={policy}
          onChange={event => setPolicy(event.target.value as typeof policy)}>
          <option value="">Choose policy</option>
          <option value="always">always (default)</option>
          <option value="never">never</option>
          <option value="if-changed">if-changed</option>
          <option value="if-newer">if-newer</option>
        </select>
      </label>
    </div>
    {field('Known destination paths · one absolute path per line, up to 16', inventory, inventoryLimit, setInventory, 2)}
    <div className="dim">Use paths from the same destination as the target root. Blank means unknown.
      Changing alias clears the list. Simple ASCII paths only, including the mapped path: 256 characters max each.</div>
    <div><button className="btn sm" onClick={() => submit(true)}>Compare paths</button></div>
    {typeof result === 'string' ? <div role="alert">{result}</div> : result && <>
      <dl className={styles.facts}>
        <div><dt>Source path</dt><dd className={styles.path}>{source}</dd></div>
        <div><dt>Target root · {alias}</dt><dd className={styles.path}>{target}</dd></div>
        <div><dt>Mapped path</dt><dd className={styles.path}>{result.mapped}</dd></div>
      </dl>
      {target === '/' && <strong>Target / preserves the original paths. On the source host this could overlap live data.</strong>}
      <div role="status">{result.rows.length
        ? `Path overlaps: ${result.overlaps} of ${result.rows.length} supplied paths.`
        : 'No destination entries supplied.'} Unlisted paths are unknown. Conflicts cannot be ruled out.</div>
      {result.rows.length > 0 && <table className={`${styles.table} ${local.entries}`}>
        <thead><tr><th>Known path · {alias}</th><th>Relation to mapped path</th></tr></thead>
        <tbody>{result.rows.map(row => <tr key={row.entry}>
          <td><span className={styles.path}>{row.entry}</span></td><td>{relations[row.relation]}</td>
        </tr>)}</tbody>
      </table>}
      <div>Overlaps are potential conflicts only. Check parents for blockers and directories for shared files.
        Entry types, symlinks, exclusions and file contents are unresolved.</div>
      <div><strong>If files coincide · {policy}:</strong> {policy && policies[policy]}</div>
      <div className="dim">The alias does not verify host or mount identity. Confirm inventory freshness, access and free space separately.
        Unlike this comparison, a restic dry-run inspects existing content. Neither proves recovery.
        Restoring data does not recreate services.</div>
    </>}
  </section>;
}
