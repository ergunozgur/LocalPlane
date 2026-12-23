/**
 * A container's recent log lines.
 *
 * Only an explicit read or tail change contacts the daemon. Opening the tab does not.
 *
 * The backend's own bounds are surfaced rather than hidden: it caps lines and bytes, and
 * says when a read was truncated. A log view that quietly drops the cap would leave an
 * operator believing they had seen the end of something.
 *
 * This is a **read, not a stream.** The design direction offers a "Live logs" tab; nothing
 * here tails, so that is not offered.
 */
import { useState } from 'react';
import { endpoints } from '@/api/endpoints';
import type { ContainerLogs } from '@/api/types';
import { Empty, Loading } from '@/components/states/SurfaceState';
import { formatTimestamp } from '@/domain/format';
import { ExcerptFilter } from './ExcerptFilter';
import { useExcerptRead } from './useExcerptRead';
import styles from './ContainerLogPanel.module.css';

const CHOICES = [50, 200, 500] as const;

type LogTarget = { objectId: string; containerId: string };

export function ContainerLogPanel(target: LogTarget): JSX.Element {
  return <Logs key={JSON.stringify([target.objectId, target.containerId])} {...target} />;
}

function Logs(target: LogTarget): JSX.Element {
  const [tail, setTail] = useState<number>(CHOICES[0]);
  const { data: logs, failure, loading, retryable, read } = useExcerptRead<ContainerLogs>();

  function readLogs(count: number): void {
    setTail(count);
    void read(async signal => {
      const response = await endpoints.containerLogs(target.objectId, count, { signal });
      if (!validLogs(response, target, count)) {
        return { failure: 'Logs unavailable. The response was invalid or did not match this container and request.' };
      }
      return { data: response };
    });
  }

  if (!logs && !loading && !failure) {
    return (
      <div className={styles.closed}>
        <button type="button" className={styles.load} onClick={() => readLogs(tail)}>
          Read recent logs
        </button>
        <span className={styles.hint}>
          Asks the daemon for this container's most recent output. Nothing is read until you
          ask.
        </span>
      </div>
    );
  }

  return (
    <>
      <div className={styles.controls}>
        <label className={styles.tail}>
          <span className="visually-hidden">Lines to read</span>
          <select
            className={styles.select}
            value={tail}
            onChange={(event) => readLogs(Number(event.target.value))}
          >
            {CHOICES.map((choice) => (
              <option key={choice} value={choice}>
                last {choice} lines
              </option>
            ))}
          </select>
        </label>
        <button type="button" className={styles.load} onClick={() => readLogs(tail)}>
          Read again
        </button>
        <span className={styles.hint}>Changing the line limit reads logs again.</span>
      </div>
      {loading ? <Loading label="Reading logs…" /> : null}
      {failure ? <div role="alert">
        {failure}{' '}
        {retryable ? <button type="button" className={styles.load} onClick={() => readLogs(tail)}>Try again</button> : null}
      </div> : null}
      {logs ? <section aria-label="Container log result">
        {loading || failure ? <strong role="status">Earlier result</strong> : null}
        <p className={styles.meta}>
          Container {logs.container_id} · read {formatTimestamp(logs.read_at) ?? 'time unavailable'} ·
          {' '}{logs.line_count} line{logs.line_count === 1 ? '' : 's'} · requested {logs.requested_lines}
          {' '}· bounded excerpt, not full history
        </p>
        {logs.truncated ? <p role="status">
          Truncated at the {logs.byte_limit} byte limit · backend maximum {logs.line_limit} lines. Output may be incomplete.
        </p> : null}
        {logs.lines.length === 0 ? (
          <Empty title={logs.truncated ? 'No lines available in truncated output' : 'No output'}
            explanation="The daemon returned no lines in this excerpt." />
        ) : (
          <ExcerptFilter rows={logs.lines} field="stream">
            {lines => <pre className={styles.log} tabIndex={0} role="region" aria-label="Container log lines">
              {lines.map((line, index) => (
                <span key={`${line.timestamp}-${index}`} className={styles.line}>
                  <span className={styles.time} title={line.timestamp ?? undefined}>
                    {formatTimestamp(line.timestamp) ?? '—'}
                  </span>
                  <span className={line.stream === 'stderr' ? styles.stderr : styles.stdout}>
                    {line.stream}
                  </span>
                  <span className={styles.message}>{line.message}</span>
                </span>
              ))}
            </pre>}
          </ExcerptFilter>
        )}
      </section> : null}
    </>
  );
}

function validLogs(logs: ContainerLogs, { objectId, containerId }: LogTarget, count: number): boolean {
  return logs && logs.object_id === objectId && typeof logs.container_id === 'string' &&
    !!logs.container_id && logs.container_id === containerId &&
    logs.source === 'docker.container.logs' && logs.requested_lines === count &&
    typeof logs.read_at === 'string' && typeof logs.truncated === 'boolean' &&
    Number.isInteger(logs.line_limit) && logs.line_limit >= count &&
    Number.isInteger(logs.byte_limit) && logs.byte_limit > 0 &&
    Array.isArray(logs.lines) && logs.line_count === logs.lines.length &&
    logs.lines.every(line => line && typeof line.message === 'string' &&
      ['stdout', 'stderr', 'unknown'].includes(line.stream) &&
      (line.timestamp === null || typeof line.timestamp === 'string'));
}
