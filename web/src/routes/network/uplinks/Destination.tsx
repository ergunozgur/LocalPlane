import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { endpoints } from '@/api/endpoints';
import type { NetworkInterfaceList, RouteResult } from '@/api/types';
import { KeyValue, KeyValueList } from '@/components/primitives/KeyValue';
import { Plate, PlateBody, PlateFoot, PlateHead } from '@/components/primitives/Plate';
import { Value } from '@/components/semantic/UnknownValue';
import { accessLost, isNumericDestination } from '../useConnectivity';
import styles from '../ConnectivityPanel.module.css';
import { checkAnswer, connectivityLink, displayWindow } from './evidence';
import local from './Uplinks.module.css';

export function Destination({ id, list, deadline, onAccessLost, onResult }: {
  id: string; list: NetworkInterfaceList; deadline: (objectId: string) => number;
  onAccessLost: () => void;
  onResult: (result: RouteResult | null) => void;
}) {
  const [target, setTarget] = useState('');
  const [pending, setPending] = useState(false);
  const [answer, setAnswer] = useState<RouteResult | string | null>(null);
  const revision = useRef(0);
  const busy = useRef(false);
  const valid = isNumericDestination(target);
  const inventoryUntil = deadline(id);
  const [expired, setExpired] = useState(() => Date.now() >= inventoryUntil);
  const resultUntil = answer && typeof answer !== 'string'
    ? Math.min(Date.parse(answer.observed_at!) + displayWindow,
      answer.egress_object_id ? deadline(answer.egress_object_id) : Infinity) : Infinity;

  // The summary must retire with the result, including on source change,
  // expiry or a target edit while another lookup is pending.
  useLayoutEffect(() => {
    onResult(!expired && answer && typeof answer !== 'string' ? answer : null);
    return () => onResult(null);
  }, [answer, expired, onResult]);

  useEffect(() => {
    const expires = Math.min(inventoryUntil, resultUntil);
    let timer: number;
    const check = () => {
      window.clearTimeout(timer);
      const now = Date.now();
      setExpired(now >= inventoryUntil);
      if (now >= inventoryUntil) {
        revision.current++;
        setAnswer(null);
      } else if (now >= resultUntil) {
        setAnswer('Lookup expired. Look up again for a new selection.');
      } else {
        timer = window.setTimeout(check, Math.min(expires - now, 2_147_483_647));
      }
    };
    check();
    document.addEventListener('visibilitychange', check);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', check);
    };
  }, [inventoryUntil, resultUntil]);

  async function lookup() {
    if (busy.current || !valid) return;
    const started = Date.now();
    if (started >= inventoryUntil) { setExpired(true); return; }
    busy.current = true;
    const request = revision.current;
    setPending(true);
    setAnswer(null);
    try {
      const result = await endpoints.connectivityRoute(id, { destination: target });
      if (request !== revision.current) return;
      const received = Date.now();
      const error = checkAnswer(result, list, id, target, started, received);
      if (received >= inventoryUntil) setExpired(true);
      else if (!error && result.egress_object_id && received >= deadline(result.egress_object_id)) {
        setAnswer('Egress evidence expired. Observe network and repeat the lookup.');
      } else setAnswer(error ?? result);
    } catch (error) {
      if (accessLost(error)) {
        onAccessLost();
        if (request === revision.current) setAnswer('Route lookup refused. Check access before trying again.');
      } else if (request === revision.current) setAnswer(`Route lookup failed for ${target}. Check the connection and look up again.`);
    } finally {
      busy.current = false;
      setPending(false);
    }
  }

  return <Plate>
    <PlateHead title="Destination check" meta="Host route · no packets sent" />
    <PlateBody tight>
      {expired ? <p className={styles.warning}>Inventory freshness expired or unverified. Use Observe network to renew it.</p> : <>
      <form className={local.lookup} onSubmit={event => { event.preventDefault(); void lookup(); }}>
        <label className={styles.field}>Numeric IPv4 or IPv6 destination
          <input value={target} maxLength={45} autoComplete="off" spellCheck={false}
            onChange={event => { revision.current++; setTarget(event.target.value); setAnswer(null); }} />
        </label>
        <button type="submit" className={local.button} disabled={pending || !valid}>Look up route</button>
      </form>
      <p className={styles.note}>One address without prefix or zone. Unmarked lookup, not bound to a source or interface.</p>
      <div role="status" aria-atomic="true">
        {pending ? 'Waiting for route lookup…' : typeof answer === 'string'
          ? <p className={styles.warning}>{answer}</p> : answer ? <>
            <p className={styles.state}>{answer.status === 'selected' ? 'Selected route' : answer.status === 'no_route'
              ? 'No matching route' : 'Route prohibited'} · <code>{answer.destination}</code></p>
            {answer.status === 'selected' ? <KeyValueList>
              <KeyValue label="Egress">{answer.egress_object_id
                ? <Link to={connectivityLink(answer.egress_object_id)}>{answer.egress_interface}</Link>
                : <><Value value={answer.egress_interface} mono /> (interface identity unknown)</>} · ifindex {answer.egress_ifindex}</KeyValue>
              <KeyValue label="Gateway"><Value value={answer.gateway} mono /> · source <Value value={answer.source} mono /></KeyValue>
              <KeyValue label="Table"><Value value={answer.table} mono /> · metric <Value value={answer.metric} mono /> · {answer.route_type}</KeyValue>
            </KeyValueList> : null}
            <p className={styles.note}>Observed {answer.observed_at}. This lookup need not use a default route.</p>
          </> : 'No result for this target.'}
      </div>
      </>}
    </PlateBody>
    <PlateFoot label="scope" source="Kernel selection only"><span className={local.foot}>Internet reachability not tested.</span></PlateFoot>
  </Plate>;
}
