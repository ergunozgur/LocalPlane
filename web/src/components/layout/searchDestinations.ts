import type { DockerContainer, NetworkInterface, SystemdUnit } from '@/api/types';
import { serviceIntentUrl, type ServiceOperation } from '@/domain/serviceIntent';
import { OPERATIONS_WITH_UI_CONTROLS } from '@/domain/execution';
import { containerGroupOf } from '@/domain/workloads';

type Tab = { id: string; label: string; keywords?: string };

export type SearchItem = {
  id: string;
  name: string;
  domain: string;
  kind: string;
  to: string;
  fields?: string[];
  state?: string;
  tabs?: Tab[];
  service?: boolean;
  operation?: ServiceOperation;
};

function view(domain: string, name: string, to: string, keywords = ''): SearchItem {
  return { domain, name, to, kind: 'view', id: to, fields: [keywords] };
}

// Local routes don't depend on a successful inventory or record request.
const views = [
  view('Host', 'Overview', '/', 'home'),
  view('Network', 'Interfaces', '/network'),
  view('Network', 'Uplinks', '/network?view=uplinks', 'default paths metrics failover carrier replay'),
  view('Network', 'Routes', '/network?view=routes', 'routing tables default paths policy rules'),
  view('Network', 'DNS', '/network?view=dns', 'resolution resolvers domains'),
  view('Network', 'Neighbours', '/network?view=neighbours', 'neighbors arp ndp cache'),
  view('Network', 'Traffic', '/network?view=traffic', 'counters'),
  view('System', 'Units', '/system', 'systemd'),
  view('System', 'Services', '/system?type=service'),
  view('System', 'Timers', '/system?type=timer'),
  view('System', 'Sockets', '/system?type=socket'),
  view('System', 'Startup', '/system?view=startup', 'audit enablement'),
  view('System', 'Clock', '/system?view=clock', 'time zone timezone locale ntp synchronization'),
  view('System', 'Kernel', '/system?view=kernel', 'sysctl boot modules'),
  view('System', 'Packages', '/system?view=packages', 'apt dpkg holds'),
  view('Workloads', 'Container groups', '/workloads', 'docker containers'),
  view('Workloads', 'Runtime', '/workloads/runtime', 'docker images'),
  view('Operations', 'Runs and changes', '/operations', 'record lookup recovery holds mtu'),
  view('Operations', 'Find unfinished runs', '/operations?work=find', 'active'),
  view('Operations', 'Findings', '/operations/findings'),
  view('Storage', 'Filesystems', '/storage', 'mounts inodes capacity'),
  view('Host', 'Host record', '/settings?trail=host', 'provenance'),
  view('Console', 'Settings', '/settings', 'appearance theme preferences installation'),
];

const overview = { id: 'overview', label: 'Overview' };
const relationships = { id: 'relationships', label: 'Relationships' };
const lifecycle = { id: 'lifecycle', label: 'Lifecycle' };

export function interfaceItem(item: NetworkInterface): SearchItem {
  const tabs: Tab[] = [
    overview, { id: 'configure', label: 'Configure', keywords: 'profile settings ipv4 ipv6' },
    { id: 'addressing', label: 'Addressing', keywords: 'addresses' },
    { id: 'connectivity', label: 'Connectivity', keywords: 'routes dns' },
    { id: 'intent', label: 'Intent and drift', keywords: 'mtu' }, { id: 'protection', label: 'Protection' },
    { id: 'provenance', label: 'Provenance' }, relationships, { id: 'evidence', label: 'Evidence' },
  ];
  if (item.statistics) tabs.push({ id: 'traffic', label: 'Traffic' });
  if (item.interface_kind === 'wwan') tabs.push({ id: 'radio', label: 'Modem', keywords: 'radio cellular apn' });
  if (item.interface_kind === 'wireless') tabs.push({ id: 'radio', label: 'Wi-Fi', keywords: 'radio wifi wireless hotspot access point rescue' });
  return {
    id: item.object_id, name: item.name, domain: 'Network', kind: 'interface', tabs,
    to: `/network/${encodeURIComponent(item.object_id)}`,
  };
}

export function unitItem(item: SystemdUnit): SearchItem {
  const tabs: Tab[] = [overview, lifecycle, relationships, { id: 'timestamps', label: 'Timestamps' }];
  // Mirror UnitDetail's tab visibility, not the separate loaded-service action gate.
  if (item.unit_type === 'timer') tabs.push({ id: 'timer', label: 'Timer' });
  if (item.unit_type === 'service') tabs.push({ id: 'timeline', label: 'Timeline' });
  if (item.socket) tabs.push({ id: 'socket', label: 'Socket' });
  if (item.service) {
    tabs.push({ id: 'service', label: 'Service facts' });
    if (item.unit_type === 'service') tabs.push({ id: 'journal', label: 'Journal', keywords: 'logs' });
  }
  if (item.agent_process_containment) tabs.push({ id: 'agent', label: 'This unit runs the agent' });
  return {
    id: item.object_id, name: item.canonical_id, domain: 'System', kind: 'systemd unit', tabs,
    fields: item.names ?? [],
    service: item.unit_type === 'service' && item.load_state === 'loaded' &&
      item.observation?.freshness === 'current' && item.observed_in_latest_sweep === true,
    to: `/system/${encodeURIComponent(item.object_id)}`,
  };
}

export function containerItem(item: DockerContainer): SearchItem {
  const compose = item.labels && containerGroupOf(item).origin === 'compose';
  return {
    id: item.object_id, name: item.name, domain: 'Workloads', kind: 'container',
    fields: [item.container_id, item.short_id].filter(Boolean),
    to: `/workloads/${encodeURIComponent(item.object_id)}`,
    tabs: [
      overview, lifecycle, { id: 'declaration', label: compose ? 'Declaration' : 'Labels' },
      { id: 'networking', label: 'Networking', keywords: 'ports' },
      { id: 'mounts', label: 'Mounts' }, { id: 'resources', label: 'Resources', keywords: 'usage' },
      relationships, { id: 'logs', label: 'Logs' },
    ],
  };
}

export function serviceActions(items: SearchItem[], needle: string): SearchItem[] {
  const [action = '', ...target] = needle.split(/\s+/);
  const targetText = target.join(' ');
  const exact: SearchItem[] = [];
  const named: SearchItem[] = [];
  const other: SearchItem[] = [];
  for (const item of items) {
    if (!item.service) continue;
    const text = `${item.name} ${item.id}`.toLowerCase();
    if (!target.every((part) => text.includes(part))) continue;
    const results = item.id.toLowerCase() === targetText ? exact : item.name.toLowerCase() === targetText ? named : other;
    for (const operation of OPERATIONS_WITH_UI_CONTROLS) {
      const verb = operation.split('.').at(-1)!;
      if (verb.startsWith(action)) results.push({
        ...item, operation, kind: verb, name: `${verb} ${item.name}`, to: serviceIntentUrl(item.id, operation),
      });
    }
  }
  return [...exact, ...named, ...other];
}

export const MAX_RESULTS = 40;

export function destinations(items: SearchItem[], needle: string): SearchItem[] {
  // Reserve space even on an empty query, without changing the first object or record.
  if (!needle) {
    const split = MAX_RESULTS - views.length;
    return [...items.slice(0, split), ...views, ...items.slice(split)];
  }
  const terms = needle.split(/\s+/);
  const direct = views.filter((item) => {
    const words = [item.domain, item.name, ...(item.fields ?? [])].join(' ').toLowerCase().split(' ');
    return needle.length >= 2 && terms.every((part) => words.some((word) => word.startsWith(part)));
  });
  const exact: SearchItem[] = [];
  const named: SearchItem[] = [];
  const aliases: SearchItem[] = [];
  const tabs: SearchItem[] = [];
  const other: SearchItem[] = [];
  // A tab may precede or follow its target. Don't bury an exact target under
  // dozens of similar names or a common tab keyword such as "logs".
  const isTarget = (value: string) => needle.startsWith(`${value} `) || needle.endsWith(` ${value}`);
  for (const item of items) {
    const name = item.name.toLowerCase();
    const id = item.id.toLowerCase();
    const fields = item.fields?.map((field) => field.toLowerCase()) ?? [];
    // The original result is searchable even after release. It is not a live lock.
    if (item.kind === 'change' && item.state === 'recovery_required' && fields.includes('network.interface.reconcile_mtu')) {
      fields.push('mtu recovery');
    }
    if (id === needle) exact.push(item);
    else if (name === needle) named.push(item);
    else if (item.tabs && fields.includes(needle)) aliases.push(item);
    else if ([name, id, ...fields].some((field) => field.includes(needle))) other.push(item);
    if (!item.tabs) continue;
    const target = [name, id, ...fields, item.domain, item.kind].join(' ').toLowerCase();
    for (const tab of item.tabs) {
      // Require a tab term: typing just a target must not fan out into every tab.
      const words = `${tab.label} ${tab.keywords ?? ''}`.toLowerCase().split(' ');
      const tabTerm = (part: string) => words.some((word) => word.startsWith(part));
      if (!terms.some((part) => part.length >= 3 && tabTerm(part)) ||
          !terms.every((part) => tabTerm(part) || target.includes(part))) continue;
      const match = { ...item, kind: 'tab', name: `${tab.label} · ${item.name}`, to: `${item.to}?tab=${tab.id}` };
      if (isTarget(id)) exact.push(match);
      else if (isTarget(name)) named.push(match);
      else if (fields.some(isTarget)) aliases.push(match);
      else if (tab.label.toLowerCase() === needle) tabs.push(match);
      else other.push(match);
    }
  }
  return [...direct, ...exact, ...named, ...aliases, ...tabs, ...other];
}
