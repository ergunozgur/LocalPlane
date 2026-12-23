import type { ConnectivitySnapshot } from '@/api/types';

type Resolver = NonNullable<ConnectivitySnapshot['resolver']['value']>;
type Link = NonNullable<Resolver['links']>[number];

function labels(name: string): string[] | null {
  if (name.length > 254) return null;
  const bare = name.endsWith('.') ? name.slice(0, -1) : name;
  const parts = bare.split('.');
  if (bare.length > 253 || !parts.every((part) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(part))) return null;
  return parts.map((part) => part.toLowerCase());
}

// Only absolute ASCII host names. Don't expand short names, interpret escapes,
// convert IDNs, or model local or reverse resolution.
export function isUnicastName(name: string): boolean {
  const parts = name.endsWith('.') ? labels(name) : null;
  if (!parts || parts.length < 2) return false;
  const last = parts[parts.length - 1]!;
  return !/^(?:\d+|0x[0-9a-f]+|local|localhost|invalid|onion|alt)$/.test(last)
    && !/(?:^|\.)(?:localhost\.localdomain|in-addr\.arpa|ip6\.arpa)$/.test(parts.join('.'));
}

function compareDomains(scope: Link, target: string) {
  // resolve1 supplies structured names (including "."), without a tilde.
  // Use strings only if this scope lacks the structured list, not if it is empty.
  const domains = scope.routing_domains ?? scope.domains?.map((name) =>
    ({ name: name.replace(/^~/, ''), route_only: name.startsWith('~') }));
  let unknown = !domains;
  const matches = [];
  for (const domain of domains ?? []) {
    const parts = domain.name === '.' ? [] : labels(domain.name);
    if (!parts) {
      unknown = true;
      continue;
    }
    if (!parts.length || target.endsWith(`.${parts.join('.')}`)) {
      matches.push({ ...domain, count: parts.length });
    }
  }
  matches.sort((a, b) => b.count - a.count);
  return { matches, unknown, depth: matches[0]?.count ?? -1 };
}

export function explainScopes(resolver: Resolver, name: string) {
  if (!isUnicastName(name)) return null;
  // Leading separator makes exact equality and a whole-label suffix equivalent.
  const target = `.${name.slice(0, -1).toLowerCase()}`;
  const global: Link = {
    servers: resolver.global_servers ?? null,
    routing_domains: resolver.global_routing_domains ?? null,
    domains: resolver.global_domains ?? null,
  };
  const rows = [global, ...(resolver.links ?? [])].map((scope, index) => ({
    index, scope, ...compareDomains(scope, target),
  }));
  const eligible = rows.filter(({ scope, depth }) => scope.servers?.length && depth >= 0);
  const best = eligible.reduce((max, row) => Math.max(max, row.depth), -1);
  const tied = eligible.filter((row) => row.depth === best).length > 1;
  const uncertain = rows.some(({ scope, unknown, depth }) =>
    scope.servers?.length !== 0 && (unknown || (depth >= 0 && !scope.servers)));
  const fallback = best < 0 && !uncertain && !!resolver.links?.length;

  function reason({ index, scope, depth }: typeof rows[number]) {
    if (best >= 0 && depth > best) {
      return scope.servers ? 'More specific · no servers reported' : 'More specific · servers unknown';
    }
    if (!scope.servers) return 'Servers unknown';
    if (!scope.servers.length) return 'No servers reported';
    if (depth >= 0) {
      if (depth < best) return 'Less specific';
      return tied ? 'Tied best match' : 'Best recorded match';
    }
    if (!fallback) return best < 0 ? 'Fallback unknown' : 'No recorded match';
    if (index === 0) return 'Global fallback candidate';
    if (typeof scope.dns_default_route !== 'boolean') return 'DNS default route unknown';
    return scope.dns_default_route ? 'DNS default-route candidate' : 'Not a DNS default route';
  }

  return {
    best, tied, fallback,
    rows: rows.map((row) => ({ ...row, reason: reason(row) })),
  };
}
