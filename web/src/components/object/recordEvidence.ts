import { useEffect, useState } from 'react';
import type { IntentHistory, NetworkInterface, Observation, Sweep } from '@/api/types';
import { useResource } from '@/hooks/useResource';

// Keep a successful read only within its mounted subject. A failed transport
// is not evidence of deletion; a different response, denial or 404 is a fence.
export function useRecordRead<T>(key: string, fetcher: (signal: AbortSignal) => Promise<T>) {
  const read = useResource(key, fetcher);
  const { resource } = read;
  const [prior, setPrior] = useState<{ key: string; data: T }>();
  const settled = resource.status === 'success' && !resource.refreshing;
  const unavailable = resource.status === 'failed' && !resource.error.retryable;
  useEffect(() => {
    if (settled) setPrior({ key, data: resource.data });
    if (unavailable) setPrior(undefined);
  }, [key, resource, settled, unavailable]);
  const data = settled ? resource.data : !unavailable && prior?.key === key ? prior.data : undefined;
  return { ...read, data, earlier: !settled && data !== undefined };
}

export interface RecordScope {
  hostId: string;
  objectId: string;
  history: IntentHistory | undefined;
  filter: string;
  intentId: string | null;
  selectFilter: (filter: string) => void;
}

// A route parameter must survive both URL path normalization and React Router decoding.
export function recordId(id: string | null | undefined): id is string {
  return typeof id === 'string' && !!id && id === id.trim() && id !== '.' && id !== '..'
    && !/[/\\\p{Cc}\p{Cs}]|%2f/iu.test(id);
}

export function networkSource(source: Pick<Sweep, 'capability' | 'provider'>): boolean {
  return source.capability === 'network.observe' && source.provider === 'linux.network';
}

export function sameObservation(ref: IntentHistory['intents'][number]['captured_from'], obs: Observation): boolean {
  return ref.observation_id === obs.observation_id && ref.sweep_id === obs.sweep_id
    && ref.provider === obs.provider && ref.provider_version === obs.provider_version
    && ref.capability === obs.capability;
}

export function traceable(row: NetworkInterface): row is NetworkInterface & { observation: Observation } {
  return row.kind === 'network.interface' && recordId(row.object_id) && !!row.observation
    && networkSource(row.observation) && !!row.observation.observation_id && !!row.observation.sweep_id;
}

export function scopedHistory(data: IntentHistory, hostId: string, objectId: string): boolean {
  return data.object_id === objectId && data.intents.length === data.count
    && new Set(data.intents.map(i => i.intent_id)).size === data.intents.length
    && data.intents.every(i => i.host_id === hostId && i.object_id === objectId && !!i.intent_id
      && i.active === (data.active_intent_id === i.intent_id))
    && (data.active_intent_id === null || data.intents.some(i => i.active));
}
