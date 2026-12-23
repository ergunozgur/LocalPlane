import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ApiError } from '@/api/client';
import { endpoints } from '@/api/endpoints';
import type { RadioObservation } from '@/api/types';

type Reading = {
  id: string;
  observation: string;
  pending: boolean;
  status?: RadioObservation['status'] | 'interrupted' | 'refused';
  data?: RadioObservation;
  revision?: number;
  stale?: boolean;
  deadline?: { wall: number; monotonic: number };
};

function remaining(deadline: Reading['deadline']) {
  return deadline ? Math.min(deadline.wall - Date.now(), deadline.monotonic - performance.now()) : 0;
}

/** Keep an explicit read across tab changes, never across interface selections. */
export function useRadio(id: string, host: string | undefined) {
  const [reading, setReading] = useState<Reading>();
  const request = useRef({ ticket: 0 }).current;
  // Retire pending replies and drafts before paint on host change or access loss.
  useLayoutEffect(() => {
    setReading(undefined);
    const interrupt = () => {
      request.ticket++;
      setReading(old => {
        if (old?.pending) return { id, observation: old.observation, pending: false, status: 'interrupted' };
        return old?.data ? { ...old, status: 'interrupted' } : old;
      });
    };
    window.addEventListener('offline', interrupt);
    return () => {
      request.ticket++;
      window.removeEventListener('offline', interrupt);
    };
  }, [id, host, request]);

  async function observe(observation: string) {
    const ticket = ++request.ticket;
    const wall = Date.now();
    const monotonic = performance.now();
    setReading(old => old?.id === id && old.observation === observation
      ? { ...old, pending: true } : { id, observation, pending: true });
    try {
      const data = await endpoints.observeRadio(id, { observation_id: observation });
      if (ticket !== request.ticket) return;
      if (data.object_id !== id || data.observation_id !== observation) {
        setReading({ id, observation, pending: false, status: 'conflict' });
      } else if (data.status === 'observed' || data.status === 'partial') {
        // Charge the full round trip too. A slow or suspended request cannot extend proof.
        const ttl = Math.min(60, data.valid_for_seconds) * 1000;
        const deadline = { wall: wall + ttl, monotonic: monotonic + ttl };
        setReading({ id, observation, pending: false, status: data.status, data, deadline, revision: ticket,
          stale: !(remaining(deadline) > 0) });
      } else if (data.status === 'busy' || data.status === 'unavailable') {
        setReading(old => old && { ...old, pending: false, status: data.status });
      } else {
        setReading({ id, observation, pending: false, status: data.status });
      }
    } catch (error) {
      if (ticket !== request.ticket) return;
      if (error instanceof ApiError && (error.status === 401 || error.status === 403)) {
        setReading({ id, observation, pending: false, status: 'refused' });
      } else {
        setReading(old => old && { ...old, pending: false, status: 'interrupted' });
      }
    }
  }

  const deadline = reading?.deadline;
  useEffect(() => {
    if (!deadline) return;
    let timer: number;
    const check = () => {
      window.clearTimeout(timer);
      const left = remaining(deadline);
      if (left > 0) timer = window.setTimeout(check, Math.ceil(left));
      else setReading(old => old?.deadline === deadline ? { ...old, stale: true } : old);
    };
    check();
    document.addEventListener('visibilitychange', check);
    window.addEventListener('pageshow', check);
    window.addEventListener('focus', check);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', check);
      window.removeEventListener('pageshow', check);
      window.removeEventListener('focus', check);
    };
  }, [deadline]);
  function stillFresh() {
    if (!reading?.stale && remaining(deadline) > 0) return true;
    setReading(old => old && { ...old, stale: true });
    return false;
  }
  return { reading, observe, stillFresh };
}
