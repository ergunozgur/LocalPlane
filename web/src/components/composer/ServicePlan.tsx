import { useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { endpoints } from '@/api/endpoints';
import type { Run, SystemdUnit, SystemdServiceOperation } from '@/api/types';
import { runRequestError } from '@/hooks/useRun';
import { OPERATIONS_WITH_UI_CONTROLS } from '@/domain/execution';
import { runUrl } from '@/domain/recordLink';
import type { ServiceIntent } from '@/domain/serviceIntent';
import styles from './Composer.module.css';
import { ManagementPathCheck } from './ManagementPathCheck';

export function ServicePlan({ unit, intent }: { unit: SystemdUnit; intent?: ServiceIntent | undefined }): JSX.Element {
  const lock = useRef(false);
  const [pending, setPending] = useState(false);
  const [observing, setObserving] = useState(false);
  const [canReplan, setCanReplan] = useState(false);
  const [run, setRun] = useState<Run | null>(null);
  const [error, setError] = useState<Error | null>(null);
  const plan = async (type: SystemdServiceOperation['type']): Promise<void> => {
    if (observing || lock.current || intent?.state === 'invalid' ||
        (intent?.state === 'staged' && type !== intent.operation) ||
        unit.unit_type !== 'service' || unit.load_state !== 'loaded') return;
    lock.current = true;
    setCanReplan(false);
    setPending(true);
    try {
      const planned = await endpoints.createServiceRun({ type, object_id: unit.object_id });
      if (!planned.run_id || !planned.host_id || planned.object_id !== unit.object_id ||
        planned.object_name !== unit.canonical_id || planned.operation !== type) {
        throw new Error('The returned Run did not match the selected service and action.');
      }
      setRun(planned);
    }
    catch (cause) { setError(cause instanceof Error ? cause : new Error('Planning response unavailable.')); }
    finally { setPending(false); }
  };
  const applicable = unit.unit_type === 'service' && unit.load_state === 'loaded';
  const available = applicable && intent?.state !== 'invalid';
  return <div>
    {intent?.state === 'invalid' ? <p role="alert" className={styles.note}>{intent.reason} Navigation alone does not request a Run.</p> : null}
    {!applicable ? <p className={styles.note}>Planning is offered for loaded service objects only. This unit is not applicable.</p> : null}
    {intent?.state === 'staged' ? <p className={styles.note}>Staged: <strong>{intent.operation}</strong> · {unit.canonical_id} · <span className="mono">{unit.object_id}</span>. Choose Plan to create a Run.</p> : null}
    {/* Keep this target's observation alive while staged detail is revalidated. */}
    <ManagementPathCheck available={available} planning={pending} onBusy={setObserving} onRecorded={() => {
      if (run && !error) { lock.current = false; setCanReplan(true); }
    }} />
    {available ? <>
    {run && !pending && !error ? <p className={styles.note}>
      {canReplan ? 'Choose Plan for a new Run.' : 'To plan again here, record another management path observation or reopen Lifecycle.'}
      {' '}The previous preview stays unchanged in <Link to="/operations">Operations → Runs and changes → Runs</Link>.
    </p> : <p className={styles.note}>Plan to review effects, interruption risks and verification before Apply. Planning does not write to the host.</p>}
    <div className={styles.actions} aria-label="Plan service action">
      {(intent?.state === 'staged' ? [intent.operation] : OPERATIONS_WITH_UI_CONTROLS).map((type) => <button key={type} type="button" className={styles.button} disabled={observing || pending || (!!run && !canReplan) || !!error} onClick={() => void plan(type)}>Plan {type.split('.').at(-1)}</button>)}
    </div>
    </> : null}
    {pending ? <p role="status">Planning… You can find the retained Run in Operations if you leave this page.</p> : null}
    {run ? <p role="status">{canReplan || pending || error ? 'Earlier Run · ' : null}<Link to={runUrl(run.run_id)}
      state={{ plannedService: { run_id: run.run_id, host_id: run.host_id, object_id: run.object_id, object_name: run.object_name, operation: run.operation } }}>
      Open Composer · {run.object_name} · {run.operation}</Link></p> : null}
    {error ? <div role="alert" className={styles.error}><p>{runRequestError(error)}</p><p>Inspect <Link to="/operations?tab=runs">Runs in Operations</Link> before planning again; a Run may already have been created.</p></div> : null}
  </div>;
}
