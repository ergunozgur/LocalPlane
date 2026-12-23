import type { ConnectivityEvidence, ConnectivityRoute, ConnectivityRule } from '@/api/types';
import { Tag } from '@/components/primitives/Chip';
import { KeyValue, KeyValueList } from '@/components/primitives/KeyValue';
import { Plate, PlateBody, PlateFoot, PlateHead } from '@/components/primitives/Plate';
import { Value } from '@/components/semantic/UnknownValue';
import { defaults } from '../uplinks/evidence';
import { metricRows } from '../uplinks/metrics';
import { ruleText, tableKey, type Filters } from './records';
import styles from './Routes.module.css';

function quality(e: ConnectivityEvidence) {
  if (e.status !== 'observed') return e.status.replace('_', ' ');
  return e.gaps?.length ? 'partial' : e.completeness;
}

export function DefaultPath({ rows, evidence }: {
  rows: ConnectivityRoute[]; evidence: ConnectivityEvidence | undefined;
}) {
  const entries = metricRows(defaults(rows), new Map());
  return <Plate aria-label="Default path">
    <PlateHead title="Default path" meta="Installed entries"
      chips={evidence && <Tag>{quality(evidence)} · {evidence.freshness} at read</Tag>} />
    <PlateBody tight>
      {entries.length ? <KeyValueList>
        {entries.map(({ route, index, before }) => <KeyValue key={index} label={<>
          {route.family === 'ipv4' ? 'IPv4' : 'IPv6'}<span className={styles.sub}>table <Value value={route.table} /></span>
        </>}>
          <div className="mono">{route.nexthops?.length
            ? route.nexthops.map((hop, i) => <div key={i}>
              <Value value={hop.interface} />{hop.gateway && ` → ${hop.gateway}`}
              {hop.weight != null && ` · weight ${hop.weight}`}
            </div>) : 'Next hop unknown'}</div>
          <span className={styles.sub}>{route.route_type && `${route.route_type} · `}metric <Value value={route.metric} />
            {before?.tied && ' · tied'}</span>
        </KeyValue>)}
      </KeyValueList> : evidence?.status === 'observed' && quality(evidence) === 'complete'
        ? 'No default reported for this selection.' : 'Default path unknown.'}
    </PlateBody>
    <PlateFoot>Metrics alone do not select a path. Check a destination in Connectivity.</PlateFoot>
  </Plate>;
}

export function PolicyRules({ rows, evidence, update }: {
  rows: ConnectivityRule[]; evidence: ConnectivityEvidence | undefined; update: (change: Partial<Filters>) => void;
}) {
  return <Plate aria-label="Policy rules">
    <PlateHead title="Policy rules" meta="All tables" chips={evidence && <Tag>{quality(evidence)}</Tag>} />
    <PlateBody tight>
      {rows.length ? <KeyValueList>
        {rows.map((rule, index) => <KeyValue key={index} label={<span className="mono">
          {rule.family === 'ipv4' ? 'IPv4' : 'IPv6'} · <Value value={rule.priority} />
        </span>}>
          <span className="mono">{ruleText(rule)} {rule.action || (rule.table ? 'table' : 'action unknown')}{' '}
            {rule.table?.trim() && <button className={styles.lookup} type="button"
              aria-label={`Show ${rule.family} table ${rule.table}`}
              onClick={() => update({ family: rule.family, table: tableKey(rule) })}>{rule.table}</button>}
          </span>
        </KeyValue>)}
      </KeyValueList> : evidence?.status === 'observed' && quality(evidence) === 'complete'
        ? 'No rules reported for this family selection.' : 'Routing rules unknown.'}
    </PlateBody>
    <PlateFoot source={evidence?.source}>
      {evidence && <span>{evidence.freshness} at read · {evidence.observed_at ?? 'time unknown'}</span>}
      {evidence?.gaps?.map((gap, i) => <span className={styles.warning} key={i}>{gap}</span>)}
      Lower rule numbers run first and can select a different table.
    </PlateFoot>
  </Plate>;
}
