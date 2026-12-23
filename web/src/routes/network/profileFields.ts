import type { ProfileFields, ProfilePlan } from '@/api/types';

export function formValues(saved: ProfileFields) {
  return {
    method: saved.method ?? null,
    addresses: saved.addresses?.join(', ') ?? '',
    gateway: saved.gateway ?? '',
    route_metric: saved.route_metric?.toString() ?? '',
    ignore_auto_dns: typeof saved.ignore_auto_dns !== 'boolean' ? '' : saved.ignore_auto_dns ? 'explicit' : 'allow',
    dns_servers: saved.dns_servers?.join(', ') ?? '',
    emptyDns: false,
    routes: saved.routes?.map(r => ({
      destination: r.destination, gateway: r.gateway ?? '', metric: r.metric?.toString() ?? '',
    })) ?? [],
  };
}
export type FormValues = ReturnType<typeof formValues>;

function metric(text: string, automatic = false) {
  if ((!automatic || text !== '-1') && (!/^(0|[1-9]\d{0,9})$/.test(text) || Number(text) > 4294967295)) {
    throw new Error(`Use a whole route metric from ${automatic ? '-1' : '0'} to 4294967295.`);
  }
  return Number(text);
}

function list(text: string) {
  if (!text.trim()) return [];
  const entries = text.split(',').map(s => s.trim());
  if (entries.length > 128 || entries.some(v => !v)) throw new Error('Use up to 128 comma-separated entries without empty items.');
  return entries;
}

export function changes(saved: ProfileFields, form: FormValues): ProfileFields {
  const original = formValues(saved);
  const result: ProfileFields = {};
  if (form.method && form.method !== original.method) result.method = form.method;
  if (form.addresses !== original.addresses) result.addresses = list(form.addresses);
  if (form.gateway !== original.gateway) result.gateway = form.gateway;
  if (form.route_metric !== original.route_metric) result.route_metric = metric(form.route_metric, true);
  if (form.ignore_auto_dns && form.ignore_auto_dns !== original.ignore_auto_dns) result.ignore_auto_dns = form.ignore_auto_dns === 'explicit';
  if (form.emptyDns) result.dns_servers = [];
  else if (form.dns_servers !== original.dns_servers) result.dns_servers = list(form.dns_servers);
  if (JSON.stringify(form.routes) !== JSON.stringify(original.routes)) {
    result.routes = form.routes.map(r => ({
      destination: r.destination, gateway: r.gateway || null, metric: r.metric === '' ? null : metric(r.metric),
    }));
  }
  return result;
}

export const labels = {
  method: 'Addressing', addresses: 'Static addresses', gateway: 'Gateway', ignore_auto_dns: 'Automatic DNS',
  dns_servers: 'Configured DNS', route_metric: 'Route metric', routes: 'Static routes',
};

export function describe(fields: ProfileFields, key: ProfilePlan['changed'][number], ipv4: boolean): string {
  if (fields[key] === null || fields[key] === undefined) return 'Not reported';
  switch (key) {
    case 'method': return fields.method === 'auto' ? ipv4 ? 'Automatic (DHCP)' : 'Automatic (RA / SLAAC)' : fields.method === 'dhcp' ? 'DHCPv6 only' : 'Manual';
    case 'ignore_auto_dns': return fields.ignore_auto_dns ? 'Ignore' : 'Allow when supplied';
    case 'gateway': return fields.gateway || 'Remove configured gateway';
    case 'route_metric': return fields.route_metric === -1 ? 'Automatic (−1)' : String(fields.route_metric);
    case 'routes': return fields.routes?.map(r => [r.destination, r.gateway ? `via ${r.gateway}` : 'direct', typeof r.metric === 'number' ? `metric ${r.metric}` : ''].join(' ')).join('; ') || 'Empty list';
    default: return fields[key]?.join(', ') || 'Empty list';
  }
}
