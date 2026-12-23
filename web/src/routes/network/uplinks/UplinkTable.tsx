import type { ComponentProps } from 'react';
import { DataTable } from '@/components/primitives/DataTable';
import table from '@/components/primitives/DataTable.module.css';
import local from './Uplinks.module.css';

// Keep a single scroller, reachable even for read-only ledgers with no links.
export function UplinkTable<T>(props: ComponentProps<typeof DataTable<T>> & { caption: string; rows: readonly T[] }) {
  if (!props.rows.length) return <DataTable<T> {...props} />;
  return <div className={`${table.wrap} ${local.scroll}`} role="region" aria-label={`Scroll ${props.caption}`} tabIndex={0}>
    <DataTable<T> {...props} />
  </div>;
}
