import { useId, useRef, useState, type ReactNode } from 'react';
import type { NetworkInterface, NetworkInterfaceList } from '@/api/types';
import { PlateBody } from '@/components/primitives/Plate';
import { Empty } from '@/components/states/SurfaceState';
import { duplicateNames } from './interfaceRecords';
import styles from './NetworkList.module.css';

type Match = {
  showId?: boolean;
  detail?: string;
};
export type InterfaceRow = NetworkInterface & Match;
export type InterfaceFilters = { query: string; scope: string };

// Match literal parts of the stored text, not subnet membership or inferred state.
function matchReason(row: NetworkInterface, term: string): Match | null {
  const contains = (value: string) => value.toLowerCase().includes(term);
  if (!term || contains(row.name)) return {};
  if (contains(row.object_id)) return { showId: true };
  if (contains(row.interface_kind)) return { detail: `Kind · ${row.interface_kind}` };
  const addresses = row.addresses
    ?.map(({ address, prefix_length }) => `${address}/${prefix_length}`)
    .filter(contains);
  if (!addresses?.length) return null;
  const exact = addresses.find((value) => value.toLowerCase() === term || value.toLowerCase().startsWith(`${term}/`));
  const more = addresses.length > 1 ? ` · ${addresses.length} matches` : '';
  return { detail: `Address · ${exact ?? addresses[0]}${more}` };
}

// The sweep, totals and addressing summary continue to describe the full inventory.
export function InterfaceFinder({ list, children, controls }: {
  list: NetworkInterfaceList;
  children: (rows: InterfaceRow[]) => ReactNode;
  controls?: { filters: InterfaceFilters; change: (filters: InterfaceFilters) => void };
}): JSX.Element {
  const [local, setLocal] = useState({ query: '', scope: '' });
  const { query, scope } = controls?.filters ?? local;
  const change = controls?.change ?? setLocal;
  const search = useRef<HTMLInputElement>(null);
  const hint = useId();
  const term = query.trim().toLowerCase();
  const duplicates = duplicateNames(list.interfaces);

  const rows: InterfaceRow[] = [];
  let unread = 0;
  for (const row of list.interfaces) {
    const seen = row.observed_in_latest_sweep;
    const membership = seen === true ? 'latest' : seen === false ? 'retained' : 'unknown';
    if (scope && membership !== scope) continue;
    if (row.addresses === null) unread++;
    const match = matchReason(row, term);
    if (!match) continue;
    rows.push({ ...row, ...match, showId: match.showId || duplicates.has(row.name) });
  }

  function clear() {
    change({ query: '', scope: '' });
    search.current?.focus();
  }

  return (
    <>
      <PlateBody tight>
        <div className={styles.filters}>
          <label className={styles.search}>
            Find interfaces
            <input
              type="search"
              ref={search}
              value={query}
              placeholder="Name, object ID, kind or IP/prefix"
              autoComplete="off"
              spellCheck={false}
              aria-describedby={hint}
              onChange={(event) => change({ query: event.target.value, scope })}
              onKeyDown={(event) => {
                if (event.key === 'Escape' && !event.nativeEvent.isComposing && (query || scope)) {
                  event.preventDefault();
                  event.stopPropagation();
                  clear();
                }
              }}
            />
          </label>
          <select
            aria-label="Inventory membership"
            value={scope}
            onChange={(event) => change({ query, scope: event.target.value })}
          >
            <option value="">All stored</option>
            <option value="latest">Seen in latest inventory</option>
            <option value="retained">Retained · not seen</option>
            <option value="unknown">Membership unknown</option>
          </select>
          <button type="button" className="btn sm" onClick={clear} disabled={!query && !scope}>
            Clear filters
          </button>
          <span id={hint}>
            <span className="visually-hidden">Match any part of a name, object ID, kind or IP address with prefix. </span>
            <kbd>Esc</kbd> in search clears filters
          </span>
          <span role="status" className={styles.count}>
            {rows.length} of {list.count} stored
            {term && unread > 0 ? ` · Addresses unknown for ${unread} in scope` : ''}
          </span>
        </div>
      </PlateBody>
      {!list.interfaces.length ? (
        <Empty
          title="No stored interfaces"
          explanation="Use Observe network to request a new observation. An empty inventory does not establish that the host has no interfaces."
        />
      ) : !rows.length ? (
        <Empty title="No matching interfaces" explanation="Try a shorter search or clear the filters to see all stored interfaces." />
      ) : children(rows)}
    </>
  );
}
