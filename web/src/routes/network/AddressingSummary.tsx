import type { Address, NetworkInterface } from '@/api/types';
import { Plate, PlateFoot, PlateHead } from '@/components/primitives/Plate';
import { Value } from '@/components/semantic/UnknownValue';
import { Empty } from '@/components/states/SurfaceState';
import { addressLifetimeState, formatAddressLifetime } from '@/domain/format';
import { ContextTable, InterfaceEvidence, InterfaceName } from './InterfaceRecord';
import { duplicateNames } from './interfaceRecords';
import styles from './InterfacePanels.module.css';

function Lifetime({ address, kind }: { address: Address; kind: 'preferred' | 'valid' }) {
  const seconds = address[`${kind}_lifetime_s`];
  const state = addressLifetimeState(address[`${kind}_lifetime_state`], seconds);
  return <span className="mono">{formatAddressLifetime(state, seconds)}</span>;
}

export function AddressingSummary({ interfaces, observedAt }: {
  interfaces: readonly NetworkInterface[];
  observedAt: Date;
}) {
  const duplicates = duplicateNames(interfaces);
  const unread = interfaces.filter(row => row.addresses === null).length;
  const rows = interfaces.flatMap(row => (row.addresses ?? []).map(address => ({ row, address })));

  return (
    <Plate className={styles.context}>
      <PlateHead
        title="Addressing summary"
        meta={`${rows.length} stored addresses`}
        asOf={`read ${observedAt.toLocaleTimeString()}`}
      />
      <ContextTable
        caption="Addressing summary"
        rows={rows}
        rowKey={({ row, address }) => `${row.object_id}-${address.family}-${address.address}-${address.prefix_length}`}
        emptyState={
          <Empty
            title={unread > 0 ? 'No address records reported' : 'No stored addresses'}
            explanation={unread > 0
              ? 'Address sources were unavailable for some interfaces; their addresses are unknown, not absent.'
              : 'No stored interface record reports an address. This does not establish current absence.'}
          />
        }
        columns={[
          {
            key: 'address', header: 'Address',
            render: ({ address }) => (
              <>
                <span className="mono">{address.address}/{address.prefix_length}</span>
                <span className={styles.secondary}>
                  {address.family} · <Value value={address.scope} reason="Scope unknown" />
                </span>
              </>
            ),
          },
          {
            key: 'interface', header: 'Interface',
            render: ({ row, address }) => (
              <>
                <InterfaceName row={row} showId={duplicates.has(row.name)}
                  origin={`${address.family}:${address.address}/${address.prefix_length}`} />
                <span className={styles.secondary}>
                  <Value value={row.ownership.configured_by?.owner.provider} reason="Interface configurator unknown" />
                </span>
              </>
            ),
          },
          {
            key: 'dynamic', header: 'Dynamic',
            render: ({ address }) => (
              <Value value={address.dynamic === true ? 'yes' : address.dynamic === false ? 'no' : null}
                reason="Dynamic flag not reported" />
            ),
          },
          {
            key: 'lifetime', header: 'Lifetime',
            render: ({ address }) => (
              <>
                Valid <Lifetime address={address} kind="valid" />
                <span className={styles.secondary}>Preferred <Lifetime address={address} kind="preferred" /></span>
              </>
            ),
          },
          { key: 'observed', header: 'Observed', render: ({ row }) => <InterfaceEvidence row={row} dated /> },
        ]}
      />
      <PlateFoot>
        <span className={styles.note}>Provider names identify interface configurators. Lifetimes at observation, not a live countdown.</span>
        {unread > 0 && (
          <span className={styles.unread}>
            {unread} interface{unread === 1 ? '' : 's'} had no address source available — their addresses are unknown, not absent
          </span>
        )}
      </PlateFoot>
    </Plate>
  );
}
