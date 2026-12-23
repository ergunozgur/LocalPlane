import { useEffect, useRef, useState } from 'react';
import { ApiError } from '@/api/client';

type Failure<F> = { failure: string | F; keepEarlier?: boolean };
type Outcome<T, F> = { data: T } | Failure<F>;

function readFailure(error: unknown): Failure<never> {
  if (error instanceof ApiError) {
    const { status, code, kind } = error;
    // Agent socket EPERM / EACCES arrive as unavailable, not HTTP 403.
    const socketDenied = code === 'agent_unavailable' && (error.detail.errno === 1 || error.detail.errno === 13);
    if (status === 401 || status === 403 || code === 'unauthorized_peer' || socketDenied) {
      return { failure: 'Access denied. The excerpt is unavailable.' };
    }
    if (status === 404 || status === 409) {
      return { failure: 'Target unavailable or changed. Check the selection before reading again.' };
    }
    // A lost response body can carry an HTTP status, including a refusal.
    if ((kind === 'unreachable' && (status === null || status === 200)) || kind === 'timeout') {
      return { failure: 'Read interrupted. No new excerpt was received.', keepEarlier: true };
    }
    if ((status === 503 && (code === 'agent_unavailable' || code === 'maintenance_active')) ||
        (status === 504 && code === 'timeout')) {
      return { failure: `Read unavailable (HTTP ${status}). Try again later.`, keepEarlier: true };
    }
  }
  return { failure: 'Excerpt unavailable. The read failed or the response was invalid.' };
}

/** Mount inside a keyed target. Only explicit controls start a read; never share private results. */
export function useExcerptRead<T, F = never>() {
  const [data, setData] = useState<T | null>(null);
  const [loading, setLoading] = useState(false);
  const [retryable, setRetryable] = useState(false);
  const [failure, setFailure] = useState<string | F | null>(null);
  const active = useRef<AbortController | null>(null);
  useEffect(() => () => active.current?.abort(), []);

  async function read(load: (signal: AbortSignal) => Promise<Outcome<T, F>>): Promise<void> {
    active.current?.abort();
    const request = new AbortController();
    active.current = request;
    setLoading(true);
    setRetryable(false);
    setFailure(null);
    const result = await load(request.signal).catch((error: unknown) => {
      if (!request.signal.aborted && error instanceof ApiError) setRetryable(error.retryable);
      return readFailure(error);
    });
    if (request.signal.aborted) return;
    setLoading(false);
    if ('failure' in result) {
      if (!result.keepEarlier) setData(null);
      setFailure(result.failure);
    } else {
      setData(result.data);
    }
  }

  return { data, loading, failure, retryable, read };
}
