import { useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import { endpoints } from '@/api/endpoints';
import type { ConnectivitySnapshot, NetworkInterfaceList } from '@/api/types';
import { useResource } from '@/hooks/useResource';
import { exactSource } from './interfaceRecords';

export function useStoredSource(list: NetworkInterfaceList, blocked: boolean, view: 'routes' | 'dns',
  validate: (snapshot: ConnectivitySnapshot, host: string) => void) {
  const [params] = useSearchParams();
  const location = useLocation();
  const navigate = useNavigate();
  const source = exactSource(list, params);
  const id = !blocked ? source?.object_id : undefined;
  const key = JSON.stringify([view, list.host_id, id, source?.observation?.observation_id]);
  // NetworkList already handles global refresh. Read once after inventory
  // settles, never concurrently against the previous source list.
  const { resource, refresh } = useResource(key, async signal => {
    if (!id) return null;
    const snapshot = await endpoints.connectivity(id, { signal });
    if (snapshot.object_id !== id) throw new Error('Stored evidence does not match this record.');
    validate(snapshot, list.host_id);
    return { key, snapshot };
  }, { kind: 'live' });

  function choose(value: string) {
    const next = new URLSearchParams(params);
    if (value) next.set('source', value);
    else next.delete('source');
    navigate({ search: next.toString(), hash: location.hash }, {
      state: { ...location.state as object | null, routing: undefined },
    });
  }

  // useResource retains the previous body through a refresh and until its key effect runs.
  const snapshot = id && resource.status === 'success' && !resource.refreshing && resource.data?.key === key
    ? resource.data.snapshot : null;
  const failure = id && resource.status === 'failed' ? resource.error : null;
  const reading = !!id && !snapshot && !failure;
  const readAt = snapshot && resource.status === 'success' ? resource.fetchedAt : null;
  return { source, id, choose, snapshot, failure, reading, readAt, refresh, requested: params.has('source') };
}
