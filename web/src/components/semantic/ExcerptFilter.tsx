import { useState, type ReactNode } from 'react';
import styles from './ExcerptFilter.module.css';

type Row = { message: string | null; priority?: string | null; stream?: string };

export function ExcerptFilter<T extends Row>({ rows, field, children }: {
  rows: T[];
  field: 'priority' | 'stream';
  children: (matches: T[]) => ReactNode;
}): JSX.Element {
  const [text, setText] = useState('');
  const [selected, setSelected] = useState('');
  const value = (row: T) => row[field] ?? 'unknown';
  const options = new Set(rows.map(value));
  const needle = text.toLowerCase();
  const matches = rows.filter(row =>
    (!selected || value(row) === selected) &&
    (!needle || row.message?.toLowerCase().includes(needle)),
  );
  const label = field === 'priority' ? 'Priority' : 'Stream';
  return (
    <>
      <div className={styles.controls}>
        <label className={styles.search}>
          Filter messages
          <input type="text" autoComplete="off" spellCheck={false} value={text}
            placeholder="Literal text · ignores case" onChange={event => setText(event.target.value)} />
        </label>
        <label>
          {label}
          <select value={selected} onChange={event => setSelected(event.target.value)}>
            <option value="">All</option>
            {selected && !options.has(selected) ? <option value={selected}>{selected} (not in excerpt)</option> : null}
            {[...options].sort().map(option => <option key={option} value={option}>{option}</option>)}
          </select>
        </label>
        <button type="button" onClick={() => { setText(''); setSelected(''); }}>Clear filters</button>
      </div>
      <p className={styles.count} role="status">
        {matches.length} of {rows.length} shown · loaded excerpt only
        {text && text !== text.trim() ? ' · Includes leading or trailing spaces' : null}
        {matches.length === 0 ? ' · No matches in this excerpt. Clear filters to see all loaded messages.' : null}
      </p>
      {matches.length ? children(matches) : null}
    </>
  );
}
