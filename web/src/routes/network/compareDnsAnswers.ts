import type { DnsResult } from '@/api/types';
import { isNumericDestination } from './useConnectivity';

function addresses(result: DnsResult): Set<string> | null {
  if (result.outcome !== 'resolved' || result.truncated !== false || !result.answers?.length
    || !result.started_at || !result.ended_at) return null;
  const ips = new Set<string>();
  for (const address of result.answers) {
    const ipv6 = result.record_type === 'AAAA';
    if (!isNumericDestination(address) || address.includes(':') !== ipv6) return null;
    // Compare IPv6 by value, not by zero compression or casing.
    ips.add(ipv6 ? new URL(`http://[${address}]/`).hostname.slice(1, -1) : address);
  }
  return ips;
}

/** Request order, not resolver order or wall-clock order, defines the two sides. */
export function compareDnsAnswers(first: DnsResult, second: DnsResult) {
  if (first.name !== second.name || first.record_type !== second.record_type) {
    return { reason: 'Different DNS targets. Address changes are unknown.' };
  }
  if (first.truncated || second.truncated) {
    return { reason: 'Truncated answers. Address changes are unknown.' };
  }
  if (first.outcome !== 'resolved' || second.outcome !== 'resolved') {
    return { reason: 'Both requests must resolve to compare addresses. A failed or negative reply is not an empty address set.' };
  }
  if (!first.vantage?.trim() || first.vantage !== second.vantage) {
    return { reason: 'Execution vantage differs or is missing. Address changes are unknown.' };
  }
  const before = addresses(first);
  const after = addresses(second);
  if (!before || !after) return { reason: 'Incomplete answer evidence. Address changes are unknown.' };
  return {
    added: [...after].filter(ip => !before.has(ip)),
    removed: [...before].filter(ip => !after.has(ip)),
    unchanged: [...before].filter(ip => after.has(ip)),
  };
}
