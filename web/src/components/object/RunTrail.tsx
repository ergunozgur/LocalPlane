import { useEffect, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { endpoints } from '@/api/endpoints';
import type { Finding, Run } from '@/api/types';
import { changeUrl, findingUrl, runUrl } from '@/domain/recordLink';
import { recordId, type RecordScope, useRecordRead } from './recordEvidence';
import styles from './RecordRail.module.css';

function IntentBasis({ scope, id, version }: {
  scope: RecordScope; id: string | null | undefined; version?: number | null;
}): JSX.Element {
  if (!id) return <div>No intent reference.</div>;
  const intent = scope.history?.intents.find(i => i.intent_id === id && (version === null || version === undefined || version === i.version));
  return <div>Intent <code>{id}</code> · {intent
    ? <>v{intent.version} · {intent.origin}{intent.revision ? <> · revision <code>{intent.revision.revision_id}</code></> : null}</>
    : 'no matching version loaded'}</div>;
}

export function FindingBasis({ scope, finding }: { scope: RecordScope; finding: Finding }): JSX.Element {
  return <div className={styles.basis}>
    Finding <code>{finding.finding_id}</code>
    <IntentBasis scope={scope} id={finding.evidence?.intent_id} />
    Observation <code>{finding.evidence?.observation ?? 'unknown'}</code> · sweep <code>{finding.evidence?.sweep ?? 'unknown'}</code>
  </div>;
}

interface TrailProps {
  runId: string;
  changeId: string | null;
  previewId?: string | null;
}

export function RunTrail({ runId, changeId, previewId }: TrailProps): JSX.Element {
  const [params, setParams] = useSearchParams();
  function select() {
    const next = new URLSearchParams(params);
    next.set('trace', runId);
    if (changeId) next.set('change', changeId);
    else next.delete('change');
    if (previewId) next.set('preview', previewId);
    else next.delete('preview');
    setParams(next, { replace: true });
  }
  return <div className={styles.basis}>
    Run <code>{runId || 'unknown'}</code>{changeId ? <> · Change <code>{changeId}</code></> : null}
    {recordId(runId) ? (
      <button type="button" className={styles.retry} onClick={select}>
        Trace Run {runId}
      </button>
    ) : <div>Missing or unsupported Run ID.</div>}
  </div>;
}

// A selected record is not a thirteenth timeline entry. It can outlive
// the originating summary page, including across a visit to a detail route.
export function SelectedRun({ scope }: { scope: RecordScope }): JSX.Element | null {
  const [params] = useSearchParams();
  const runId = params.get('trace');
  const section = useRef<HTMLElement>(null);
  useEffect(() => { if (runId) section.current?.focus(); }, [runId]);
  if (!runId) return null;
  const changeId = params.get('change');
  const previewId = params.get('preview');
  return <section aria-label="Selected Run" tabIndex={-1} ref={section} className={styles.selection}>
    <strong>Selected Run · <code>{runId}</code></strong>
    <button className={styles.retry} type="button" onClick={() => scope.selectFilter(scope.filter)}>Close trace</button>
    {recordId(runId) ? <PublishedLinks key={JSON.stringify([runId, previewId, changeId])}
      scope={scope} runId={runId} changeId={changeId} previewId={previewId} /> : <p>Unsupported Run ID.</p>}
  </section>;
}

function Gap({ label, retry, earlier = false }: { label: string; retry: () => void; earlier?: boolean }): JSX.Element {
  return <div role="status">
    {earlier ? `Showing earlier ${label}.` : `${label} unavailable or does not match this record.`}
    <button type="button" className={styles.retry} onClick={retry}>Retry {label}</button>
  </div>;
}

// Summaries omit the plan's references. Read the selected Run, not the current
// intent, and do not require a published target to fall inside any list window.
function PublishedLinks({ scope, runId, changeId, previewId }: TrailProps & { scope: RecordScope }): JSX.Element {
  const { resource, refresh, data: run, earlier } = useRecordRead(`trail:run:${runId}`, signal => endpoints.run(runId, { signal }));
  // An independently read Change belongs to this selection, not the failed
  // request. Preserve its keyed reader while retrying and on Run recovery.
  const [fallback, setFallback] = useState(false);
  useEffect(() => { if (resource.status === 'failed') setFallback(true); }, [resource.status]);
  if (!run) return <div className={styles.basis}>
    {resource.status === 'failed' ? <Gap label="Run" retry={refresh} />
      : <div role="status">Reading Run…</div>}
    {fallback && recordId(changeId) && changeId !== 'recovery-holds'
      ? <LinkedChange key={changeId} scope={scope} id={changeId} runId={runId} previewId={previewId} /> : null}
  </div>;
  if (run.run_id !== runId || run.host_id !== scope.hostId || run.object_id !== scope.objectId
    || run.preview?.what?.object_id !== scope.objectId || !run.preview.preview_id
    || (previewId && run.preview.preview_id !== previewId) || (changeId && run.change_id !== changeId)
    || run.change_created !== !!run.change_id
    || (run.change && (run.change.change_id !== run.change_id || run.change.run_id !== runId
      || run.change.host_id !== scope.hostId || run.change.object_id !== scope.objectId
      || run.change.preview_id !== run.preview.preview_id || run.change.operation !== run.operation))) {
    return <Gap label="Run" retry={refresh} />;
  }
  const { why, evidence } = run.preview;
  const intent = evidence?.intent;
  const conflict = intent && ((why?.intent_id != null && why.intent_id !== intent.intent_id)
    || (why?.intent_version != null && why.intent_version !== intent.version));
  const findingId = why?.drift_finding_id;
  const intentId = conflict ? null : intent?.intent_id ?? why?.intent_id ?? null;
  return <div className={styles.basis}>
    {earlier && resource.status === 'failed' ? <Gap label="Run" retry={refresh} earlier />
      : earlier ? <div>Refreshing · earlier Run</div> : null}
    <Link to={runUrl(runId)}>Open Run {runId}</Link> · {run.state}
    <div>Published plan <code>{run.preview.preview_id}</code></div>
    <div>Observation <code>{evidence?.observation?.observation_id ?? 'unknown'}</code> · sweep <code>{evidence?.observation?.sweep_id ?? 'unknown'}</code></div>
    {conflict ? <div>Conflicting intent references.</div> :
      <IntentBasis scope={scope} id={intentId} version={intent?.version ?? why?.intent_version ?? null} />}
    {findingId ? (recordId(findingId)
      ? <LinkedFinding key={findingId} id={findingId} scope={scope} planIntent={intentId} />
      : <div>Unsupported Finding ID.</div>) : <div>No Finding cited by this plan.</div>}
    {run.change_id && run.change_created && recordId(run.change_id) && run.change_id !== 'recovery-holds'
      ? <LinkedChange key={run.change_id} scope={scope} id={run.change_id} runId={runId} previewId={run.preview.preview_id} run={run} />
      : <div>{run.change_created || run.change_id ? 'Change reference unavailable.' : 'No Change recorded for this Run.'}</div>}
  </div>;
}

function LinkedFinding({ id, scope, planIntent }: { id: string; scope: RecordScope; planIntent: string | null }): JSX.Element {
  const { resource, refresh, data: row, earlier } = useRecordRead(`trail:finding:${id}`, signal => endpoints.finding(id, { signal }));
  if (resource.status === 'loading') return <div role="status">Reading Finding…</div>;
  if (!row || row.finding_id !== id || row.host_id !== scope.hostId || row.object_id !== scope.objectId || row.finding_type !== 'network.interface.drift') {
    return <Gap label={`Finding ${id}`} retry={refresh} />;
  }
  return <div>
    {earlier && resource.status === 'failed' ? <Gap label={`Finding ${id}`} retry={refresh} earlier />
      : earlier ? <div>Refreshing · earlier Finding</div> : null}
    <Link to={findingUrl(id)}>Open cited Finding {id}</Link> · {row.status}
    {planIntent && row.evidence?.intent_id && planIntent !== row.evidence.intent_id
      ? <div>The Finding now cites a different intent than this plan.</div> : null}
    <FindingBasis finding={row} scope={scope} />
  </div>;
}

function LinkedChange({ id, scope, runId, previewId, run }: {
  id: string; scope: RecordScope; runId: string; previewId: string | null | undefined; run?: Run;
}): JSX.Element {
  const { resource, refresh, data, earlier } = useRecordRead(`trail:change:${id}`, signal => endpoints.change(id, { signal }));
  const row = data ?? run?.change;
  if (!row && resource.status === 'loading') return <div role="status">Reading Change…</div>;
  if (!row || row.change_id !== id || row.host_id !== scope.hostId || row.object_id !== scope.objectId
    || row.run_id !== runId || (previewId && row.preview_id !== previewId) || (run && row.operation !== run.operation)) {
    return <Gap label={`Change ${id}`} retry={refresh} />;
  }
  return <div>
    {resource.status === 'failed' ? <Gap label={`Change ${id}`} retry={refresh} earlier={earlier || !data} /> : null}
    {!data ? <div>Change evidence embedded in the Run</div>
      : earlier && resource.status === 'success' ? <div>Refreshing · earlier Change</div> : null}
    <Link to={changeUrl(id)}>Open Change {id}</Link> · {row.result} · host effect {row.host_effect}
  </div>;
}
