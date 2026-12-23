import type { DockerContainer } from '@/api/types';
import { formatTimestamp } from '@/domain/format';
import {
  composeLabel, type composeEvidence, LABEL_CONTAINER_NUMBER, LABEL_SERVICE,
} from '@/domain/workloads';
import styles from './WorkloadList.module.css';

type Evidence = ReturnType<typeof composeEvidence>;

export function ComposeSummary({ evidence }: { evidence: Evidence }) {
  const { sweep, latest, files, directories } = evidence;
  function summary(title: string, field: typeof files) {
    return (
      <span>
        <b>{title}</b> · {field.count} distinct stored · {sweep
          ? `${field.latest} tied to latest inventory`
          : 'inventory unknown'}
        {field.latest > 1 ? ' · competing labels in latest inventory'
          : field.count > 1 && ' · different stored labels, not confirmed in one inventory'}
        {field.unknown > 0 && ` · ${field.unknown} missing or truncated`}
      </span>
    );
  }
  return (
    <div className={styles.summary}>
      <span>
        <b>Project membership</b> · {sweep
          ? `${latest.size} stored project label${latest.size === 1 ? '' : 's'} tied to the latest inventory`
          : 'No inventory to compare'}
        . Inventory badges track IDs. Labels come from each object’s newest observation.
      </span>
      {summary('Config files', files)}
      {summary('Working directory', directories)}
      <span>Numbers match identical label text within each field in this view, not file contents. Open a container’s Declaration or Labels for details.</span>
      <span>Project names can be reused. “Compare saved inventories” shows host-wide ID differences, not project joins or departures.</span>
    </div>
  );
}

export function ComposeMember({ container: c, evidence }: { container: DockerContainer; evidence: Evidence }) {
  const observation = c.observation;
  const service = composeLabel(c.labels[LABEL_SERVICE]);
  const replica = composeLabel(c.labels[LABEL_CONTAINER_NUMBER]);
  return (
    <div className={styles.member}>
      <div>
        <span>Service {service && /^[\w.-]+$/.test(service) ? <code>{service}</code>
          : service ? 'label unrecognised' : c.labels[LABEL_SERVICE]?.trim() ? 'label truncated' : 'label missing'}
          {' · '}Replica <code>{replica && /^\d+$/.test(replica) ? replica : 'unknown'}</code>
        </span>
        <span>Config files <b>{evidence.files.reference(c)}</b>
          {' · '}Working directory <b>{evidence.directories.reference(c)}</b>
        </span>
      </div>
      <div>
        <span>Docker ID <code>{c.container_id || 'unknown'}</code></span>
        {evidence.sameName(c) && <b>Same name, distinct object IDs</b>}
      </div>
      <div>
        <span>Observed {formatTimestamp(observation?.observed_at) ?? 'time unknown'}</span>
        <span>{!evidence.sweep ? 'No inventory to compare'
          : evidence.latest.has(c) ? 'Labels from latest inventory'
          : observation?.sweep_id && observation.sweep_id !== evidence.sweep.sweep_id
            ? 'Labels from another sweep' : 'Label source unknown'}
          {observation && (observation.fidelity !== 'complete' || observation.gaps?.length > 0)
            ? ' · incomplete evidence' : ''}
        </span>
      </div>
    </div>
  );
}
