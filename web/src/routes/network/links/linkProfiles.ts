import type { NetworkInterface, NetworkInterfaceList } from '@/api/types';

export type LinkKind = 'ethernet' | 'vlan' | 'bridge' | 'bond';
export const ipChoices = {
  disabled: 'No IP · both families disabled',
  ipv4: 'Automatic IPv4 · IPv6 disabled',
  ipv6: 'Automatic IPv6 · IPv4 disabled',
  dual: 'Automatic IPv4 and IPv6',
};

export const initialDraft = {
  kind: 'ethernet' as LinkKind, name: '', ports: [] as string[], ip: '',
  mtu: '', negotiation: '', speed: '', duplex: '',
  tag: '', stp: '', mode: '', monitor: '',
};
export type Draft = typeof initialDraft;
export type Keyfile = { filename: string; text: string };

// A deliberately narrow ASCII subset: safe as Linux names, GKeyFile values and
// download components. Never interpolate labels, profile data or free-form text.
const safeName = (s: string) => /^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,14}$/.test(s)
  && !['lo', 'all', 'default', 'bonding_masters'].includes(s);
const integer = (s: string, min: number, max: number) =>
  /^[1-9][0-9]*$/.test(s) && Number(s) >= min && Number(s) <= max;

// A local ceiling, not an assumption about the backend's configured TTL.
export const maxAgeSeconds = 60;
const recent = (age: number | null | undefined) =>
  typeof age === 'number' && age >= 0 && age < maxAgeSeconds;

export function inventoryProblem({ last_sweep: sweep, interfaces, count, host_id }: NetworkInterfaceList) {
  if (!host_id || !sweep?.sweep_id || sweep.scope !== 'inventory' || sweep.capability !== 'network.observe'
    || sweep.status !== 'ok' || sweep.issues.length || sweep.missing.length || sweep.freshness !== 'current' || !recent(sweep.age_seconds)
    || count !== interfaces.length || interfaces.some(p => typeof p.observed_in_latest_sweep !== 'boolean')
    || new Set(interfaces.map(p => p.object_id)).size !== count
    || sweep.object_count !== interfaces.filter(p => p.observed_in_latest_sweep).length) {
    return 'A complete, current inventory less than a minute old is required. Use Observe network.';
  }
  return '';
}

export function portProblem(p: NetworkInterface, list: NetworkInterfaceList): string {
  const { link, observation, identity, ownership } = p;
  if (!p.observed_in_latest_sweep || !list.last_sweep || observation?.freshness !== 'current' || !recent(observation.age_seconds)
    || observation.sweep_id !== list.last_sweep.sweep_id || observation.fidelity !== 'complete'
    || observation.provider !== list.last_sweep.provider
    || observation.capability !== 'network.observe') return 'Not current and complete in this inventory';
  if (p.kind !== 'network.interface' || p.interface_kind !== 'ethernet' || !link?.is_physical || link.arphrd_type !== 1
    || link.link_kind !== null || !link.ifindex || !Number.isSafeInteger(link.ifindex) || link.ifindex < 1) {
    return 'Physical Ethernet not established';
  }
  const knownIdentity = identity.basis === 'device_path' ? link.device_path === identity.value
    : ['permanent_mac', 'mac_address'].includes(identity.basis) && link.mac_is_permanent
      && link.mac_address?.toLowerCase() === identity.value.toLowerCase();
  if (!safeName(p.name) || !p.object_id || !identity.value || identity.confidence !== 'high'
    || !knownIdentity) return 'Unsafe name or weak identity';
  if (link.master !== null || observation.gaps.includes('master')) return 'Controller reported or unresolved';
  // A configuration manager can compete at activation, not at export. A
  // contradictory creator claim still calls the physical port into question.
  if (ownership.reason === 'externally_created'
    || (ownership.created_by && !['kernel', 'networkmanager'].includes(ownership.created_by.owner.provider))) {
    return 'External creation conflicts with physical port evidence';
  }
  if (list.interfaces.some(other => other !== p && (
    other.name === p.name || other.object_id === p.object_id || other.link?.master === p.name
    || (other.observed_in_latest_sweep && (other.link?.ifindex === link.ifindex
      || (other.identity.basis === identity.basis && other.identity.value === identity.value)
      || (link.mac_is_permanent && link.mac_address && other.link?.mac_is_permanent
        && other.link.mac_address?.toLowerCase() === link.mac_address.toLowerCase())))
  ))) return 'Duplicate identity, name, index or controller reference';
  return '';
}

// Compare only reported values. Absence of a conflict is not proof of LACP support.
export function lacpConflict(port: NetworkInterface, members: NetworkInterface[]) {
  const speed = port.link?.speed_mbps;
  if (port.link?.duplex === 'half') return 'LACP requires full duplex.';
  if (speed && members.some(p => p.link?.speed_mbps && p.link.speed_mbps !== speed)) {
    return 'LACP members must have the same speed.';
  }
  return '';
}

export function draftProblem(d: Draft, list: NetworkInterfaceList): string {
  const blocked = inventoryProblem(list);
  if (blocked) return blocked;
  const ports = list.interfaces.filter(p => d.ports.includes(p.object_id));
  if (ports.length !== d.ports.length || new Set(d.ports).size !== d.ports.length
    || ports.some(p => portProblem(p, list))) return 'Re-select unique, eligible ports.';
  if (d.kind !== 'ethernet') {
    if (!safeName(d.name)) return 'Use 1–15 ASCII letters, digits or underscores; dots and hyphens only after the first character. Avoid reserved names.';
    if (list.interfaces.some(p => p.name === d.name || p.link?.master === d.name)) {
      return 'That name already appears in stored links or controller references.';
    }
  }
  switch (d.kind) {
    case 'ethernet':
      if (ports.length !== 1) return 'Select one Ethernet interface.';
      if (!integer(d.mtu, 576, 9216)) return 'Enter an MTU of 576–9216 bytes.';
      if (['dual', 'ipv6'].includes(d.ip) && Number(d.mtu) < 1280) return 'IPv6 needs an MTU of at least 1280 bytes.';
      if (d.negotiation !== 'auto') {
        if (!['fixed', 'advertise'].includes(d.negotiation)) return 'Select a negotiation policy.';
        if (!['10', '100', '1000', '2500', '5000', '10000'].includes(d.speed)
          || !['half', 'full'].includes(d.duplex)) return 'Choose both speed and duplex.';
        if (Number(d.speed) >= 1000 && (d.duplex !== 'full' || d.negotiation === 'fixed')) {
          return 'For gigabit and faster BASE-T, advertise one full-duplex mode with negotiation.';
        }
      }
      break;
    case 'vlan':
      if (ports.length !== 1) return 'Select one Ethernet parent.';
      if (!integer(d.tag, 1, 4094)) return 'Enter an 802.1Q ID from 1 to 4094.';
      break;
    case 'bridge':
      if (!ports.length) return 'Select at least one bridge member.';
      if (!['true', 'false'].includes(d.stp)) return 'Choose whether to use spanning tree.';
      break;
    case 'bond':
      if (ports.length < 2) return 'Select at least two bond members.';
      if (!['active-backup', '802.3ad'].includes(d.mode)) return 'Choose a bond mode.';
      if (!integer(d.monitor, 50, 10000)) return 'Enter an MII monitoring interval of 50–10000 ms.';
      if (d.mode === '802.3ad' && ports.some(p => lacpConflict(p, ports))) {
        return 'LACP requires compatible full-duplex members at the same speed.';
      }
      break;
    default: return 'Choose a supported profile type.';
  }
  return Object.hasOwn(ipChoices, d.ip) ? '' : 'Choose IP behavior for the new profile.';
}

// getRandomValues also works on local HTTP origins where randomUUID may not.
function uuid(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6]! & 15) | 64;
  bytes[8] = (bytes[8]! & 63) | 128;
  const hex = Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function preview(d: Draft, list: NetworkInterfaceList): Keyfile[] {
  const problem = draftProblem(d, list);
  if (problem) throw new Error(problem);
  const ports = list.interfaces.filter(p => d.ports.includes(p.object_id)).map(p => p.name).sort();
  const name = d.kind === 'ethernet' ? ports[0]! : d.name;
  const id = `lp-${d.kind}-${name}`;
  const controller = d.kind === 'bridge' || d.kind === 'bond';
  const root = uuid();
  const connection = (label: string, uid: string, type: LinkKind, device: string) =>
    `[connection]\nid=${label}\nuuid=${uid}\ntype=${type}\ninterface-name=${device}\nautoconnect=false\n`;
  let text = connection(id, root, d.kind, name);
  if (controller) text += 'autoconnect-slaves=0\n';
  text += `\n[${d.kind}]\n`;
  switch (d.kind) {
    case 'ethernet':
      text += `mtu=${d.mtu}\nauto-negotiate=${d.negotiation !== 'fixed'}\n`;
      if (d.negotiation !== 'auto') text += `speed=${d.speed}\nduplex=${d.duplex}\n`;
      break;
    case 'vlan': text += `parent=${ports[0]}\nid=${d.tag}\n`; break;
    case 'bridge': text += `stp=${d.stp}\n`; break;
    case 'bond': text += `mode=${d.mode}\nmiimon=${d.monitor}\n`; break;
  }
  for (const family of ['ipv4', 'ipv6']) {
    text += `\n[${family}]\nmethod=${d.ip === 'dual' || d.ip === family ? 'auto' : 'disabled'}\n`;
  }
  const files = [{ filename: `${id}.nmconnection`, text }];
  if (controller) {
    for (const port of ports) {
      const label = `lp-port-${d.kind}-${name}@${port}`;
      files.push({
        filename: `${label}.nmconnection`,
        text: connection(label, uuid(), 'ethernet', port)
          + `master=${root}\nslave-type=${d.kind}\n\n[ethernet]\n`
          + (d.kind === 'bridge' ? '\n[bridge-port]\n' : ''),
      });
    }
  }
  return files;
}
