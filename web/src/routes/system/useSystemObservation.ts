import { useEffect, useRef, useState } from 'react';
import { ApiError, request } from '@/api/client';
import type { paths } from '@/api/schema';

type View = 'clock' | 'kernel' | 'packages';
export type SystemReport<V extends View> =
  paths[`/api/v1/system/${V}/observe`]['post']['responses'][200]['content']['application/json'];

// Generated types describe the authenticated backend. Also fail closed on
// incompatible JSON from a different build, including unknown nested fields.
export function fields<T extends object>(value: T, ...names: (keyof T & string)[]) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).length === names.length && names.every(key => Object.hasOwn(value, key));
}

export function accessDenial(error: ApiError) {
  if (error.status === 403 && ['origin_required', 'origin_invalid', 'origin_not_allowed', 'origin_unavailable'].includes(error.code ?? '')) {
    return 'Access denied. Check the console address and open it from the approved origin.';
  }
  if (error.status === 401 || error.status === 403) return 'Access denied. Check your session before trying again.';
  if (error.code === 'unauthorized_peer') return 'The agent refused the backend connection. Check agent access permissions.';
  return null;
}

function failure(view: View, error: unknown) {
  const subject = { clock: 'Clock', kernel: 'Kernel', packages: 'Package' }[view];
  if (error instanceof ApiError) {
    const denied = accessDenial(error);
    if (denied) return denied;
    if (error.code === 'system_busy') return 'Another System read is still running. Wait for it to finish, then try again.';
    if (error.kind === 'timeout' || error.code === 'timeout' || error.status === 504) return `${subject} observation timed out. Try again.`;
    if (error.code === 'unsupported_method' || error.code === 'capability_unavailable') {
      return `This agent does not support ${view} observation. Check the agent version and capabilities.`;
    }
    if (error.kind !== 'malformed') return `${subject} observation failed. Check agent availability and try again.`;
  }
  return `Unreadable ${view} response. Check backend compatibility and try again.`;
}

// Unlike stored resources this is never subscribed to global refresh. Results
// belong to one mounted view, never to the router, history or a shared cache.
export function useSystemObservation<V extends View>(
  view: V, readable: (report: SystemReport<V>) => boolean,
  onReport?: (report: SystemReport<V> | undefined) => void,
) {
  const active = useRef<AbortController | null>(null);
  const [sample, setSample] = useState<{ report: SystemReport<V>; received: string }>();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => () => active.current?.abort(), []);

  async function observe() {
    if (active.current) return;
    const controller = new AbortController();
    active.current = controller;
    setPending(true);
    setError('');
    try {
      const report = await request<SystemReport<V>>(`/system/${view}/observe`, {
        method: 'POST', signal: controller.signal,
      });
      if (controller.signal.aborted) return;
      if (!readable(report)) throw new Error();
      setSample({ report, received: new Date().toISOString() });
      onReport?.(report);
    } catch (reason) {
      if (controller.signal.aborted) return;
      if (reason instanceof ApiError && (accessDenial(reason) || reason.code === 'unsupported_method'
        || reason.code === 'capability_unavailable')) {
        setSample(undefined);
        onReport?.(undefined);
      }
      setError(failure(view, reason));
    } finally {
      active.current = null;
      if (!controller.signal.aborted) setPending(false);
    }
  }

  return { sample, pending, error, observe };
}
