import { useId } from 'react';
import type { NetworkInterface, NetworkInterfaceList } from '@/api/types';
import { Counter } from '@/components/primitives/Chip';
import { Plate, PlateBody, PlateFoot, PlateHead } from '@/components/primitives/Plate';
import { formatTimestamp } from '@/domain/format';
import { ContextTable } from '../InterfaceRecord';
import { managerRisk } from '../managerRisk';
import { lacpConflict, portProblem, type Draft } from './linkProfiles';
import styles from './LinkDesigner.module.css';

export function LinkPorts({ list, draft, selected, blocked, expired, setPorts }: {
  list: NetworkInterfaceList; draft: Draft; selected: NetworkInterface[]; blocked: string;
  expired: (p: NetworkInterface) => boolean; setPorts: (ids: string[]) => void;
}) {
  const group = useId();
  const multi = draft.kind === 'bridge' || draft.kind === 'bond';
  const title = multi ? 'Ethernet members' : draft.kind === 'vlan' ? 'Ethernet parent' : 'Ethernet interface';
  const lacp = draft.kind === 'bond' && draft.mode === '802.3ad';
  const rows = list.interfaces.filter(p => p.interface_kind === 'ethernet').map((p, index) => {
    const checked = draft.ports.includes(p.object_id);
    const reason = portProblem(p, list) || (expired(p) ? 'Observation expired' : '')
      || (lacp && lacpConflict(p, selected));
    const unknown = lacp && (!p.link?.speed_mbps || p.link.duplex !== 'full');
    return { p, id: `${group}-${index}`, checked, reason, unknown };
  });
  return (
    <Plate as="div" className={styles.full}>
      <PlateHead level={3} title={title} meta={draft.kind === 'bond' ? 'choose at least two' : multi ? 'choose one or more' : 'choose one'}
        chips={<Counter count={selected.length} word="selected" />} />
      <ContextTable rows={rows} rowKey={row => row.id} caption={title}
        emptyState={<PlateBody tight>No stored Ethernet interfaces. Only physical Ethernet is supported.</PlateBody>}
        columns={[
          { key: 'name', header: 'Interface / ID', render: ({ p, id, checked, reason }) => (
            <label className={styles.port}>
              <input type={multi ? 'checkbox' : 'radio'} name={group} checked={checked}
                aria-labelledby={`${id}-name ${id}-reason ${id}-controller ${id}-owner`}
                disabled={Boolean(blocked || (reason && !(multi && checked)))}
                onChange={() => setPorts(!multi ? [p.object_id]
                  : checked ? draft.ports.filter(key => key !== p.object_id) : [...draft.ports, p.object_id])} />
              <span id={`${id}-name`}><strong>{p.name}</strong><small>{p.object_id}</small></span>
            </label>
          ) },
          { key: 'use', header: 'Draft eligibility', render: ({ p, id, checked, reason, unknown }) => (
            <span className={styles.reason} id={`${id}-reason`}>
              {reason || (blocked ? 'Inventory blocked' : checked ? 'Selected' : 'Selectable')}
              {!reason && !blocked && managerRisk(p) && <small>{managerRisk(p)}</small>}
              {!reason && !blocked && unknown && <small>LACP compatibility unknown</small>}
            </span>
          ) },
          { key: 'link', header: 'Recorded link', render: ({ p }) => <>
            <code>{p.link?.speed_mbps ?? '?'} Mb/s · {p.link?.duplex ?? 'duplex unknown'}</code>
            <small>{p.link?.operstate ?? 'state unknown'} · index {p.link?.ifindex ?? '?'} · MTU {p.link?.mtu ?? '?'}</small>
          </> },
          { key: 'master', header: 'Controller', render: ({ p, id }) => <>
            <span id={`${id}-controller`}>{p.link?.master ?? 'not reported'}</span>
            <small>{p.addresses?.length ?? '?'} addresses</small>
          </> },
          { key: 'owner', header: 'Management / owner', render: ({ p, id }) => (
            <span id={`${id}-owner`}>
              {p.management.state} · {p.ownership.configured_by?.owner.provider ?? p.ownership.reason}
              {p.management.state === 'managed' && <small>retained fields: {p.intent?.controlled_fields.join(', ') || 'unknown'}</small>}
              {!!p.ownership.evidence_gaps?.length && <small>Ownership incomplete</small>}
            </span>
          ) },
        ]} />
      <PlateFoot label="Inventory" source={formatTimestamp(list.last_sweep?.completed_at) ?? 'time unknown'}>
        Export requires complete evidence under one minute old.
      </PlateFoot>
    </Plate>
  );
}
