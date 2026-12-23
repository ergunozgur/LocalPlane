import type { NetworkInterface, NetworkInterfaceList } from '@/api/types';
import { PlateBody } from '@/components/primitives/Plate';
import { inventoryMembership } from '@/domain/inventory';
import form from './NetworkProfileEditor.module.css';

export function SourcePicker({ list, source, requested, choose }: {
  list: NetworkInterfaceList;
  source: NetworkInterface | undefined;
  requested: boolean;
  choose: (value: string) => void;
}) {
  const seen = new Set<string>();
  const ambiguous = new Set<string>();
  for (const { object_id: id } of list.interfaces) {
    if (seen.has(id)) ambiguous.add(id);
    seen.add(id);
  }
  const membership = (item: NetworkInterface) => inventoryMembership(item.observed_in_latest_sweep).label;
  return <PlateBody tight>
    <div className={form.row}>
      <label className={form.field}>Interface record
        <select value={source?.object_id ?? ''} onChange={event => choose(event.target.value)}>
          <option value="">Choose a stored record</option>
          {list.interfaces.map((item, index) => {
            const invalid = !item.object_id || ambiguous.has(item.object_id);
            return <option key={index} value={item.object_id} disabled={invalid}>
              {item.name} · {item.object_id} · {invalid ? 'ID not unique' : membership(item)}
            </option>;
          })}
        </select>
      </label>
    </div>
    {source ? <div className={form.note}>
      <span className="mono">{source.name} · {source.object_id}</span> · {membership(source)}
      {' · '}{source.observation?.freshness ?? 'unknown'} at inventory read
    </div> : requested && <div role="alert" className={form.warning}>
      Source not uniquely listed. Choose another interface record.
    </div>}
  </PlateBody>;
}
