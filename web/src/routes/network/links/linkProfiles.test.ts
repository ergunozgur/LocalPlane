import { describe, expect, it } from 'vitest';
import type { NetworkInterface, NetworkInterfaceList } from '@/api/types';
import { BACKEND } from '@/test/backend';
import { initialDraft, preview, type Draft } from './linkProfiles';

const base = BACKEND['/api/v1/network/interfaces'] as NetworkInterfaceList;
const first = base.interfaces[0]!;
const a: NetworkInterface = {
  ...first, name: 'enp2s0', object_id: 'obj_a',
  identity: { ...first.identity, basis: 'permanent_mac' },
};
const b: NetworkInterface = {
  ...first, name: 'enp1s0', object_id: 'obj_b',
  identity: { basis: 'device_path', value: 'private-slot', confidence: 'high' },
  link: { ...first.link!, ifindex: 7, device_path: 'private-slot', mac_is_permanent: false, mac_address: null },
};
function inventory(...interfaces: NetworkInterface[]): NetworkInterfaceList {
  return {
    ...base, interfaces, count: interfaces.length,
    last_sweep: { ...base.last_sweep!, object_count: interfaces.filter(p => p.observed_in_latest_sweep).length },
  };
}
const list = inventory(a, b);
const ethernet: Draft = {
  ...initialDraft, ports: [a.object_id], mtu: '1500', negotiation: 'fixed', speed: '100', duplex: 'full', ip: 'ipv4',
};
const vlan: Draft = { ...initialDraft, kind: 'vlan', ports: [a.object_id], name: 'lab.8', tag: '8', ip: 'dual' };
const bridge: Draft = { ...vlan, kind: 'bridge', name: 'br-test', ports: [a.object_id, b.object_id], stp: 'true', ip: 'disabled' };
const bond: Draft = { ...bridge, kind: 'bond', name: 'bond1', mode: '802.3ad', monitor: '100' };
const uuid = /uuid=([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\n/;

describe('NetworkManager keyfiles', () => {
  it('exports exact Ethernet settings, not observed profile fields', () => {
    const file = preview(ethernet, list)[0]!;
    expect(file.filename).toBe('lp-ethernet-enp2s0.nmconnection');
    expect(file.text.replace(uuid, 'uuid=UUID\n')).toBe(
      '[connection]\nid=lp-ethernet-enp2s0\nuuid=UUID\ntype=ethernet\ninterface-name=enp2s0\nautoconnect=false\n'
      + '\n[ethernet]\nmtu=1500\nauto-negotiate=false\nspeed=100\nduplex=full\n'
      + '\n[ipv4]\nmethod=auto\n\n[ipv6]\nmethod=disabled\n',
    );
    const auto = preview({ ...ethernet, negotiation: 'auto' }, list)[0]!.text;
    expect(auto).toContain('auto-negotiate=true\n\n[ipv4]');
    expect(auto).not.toMatch(/speed=|duplex=/);
    expect(preview({ ...ethernet, negotiation: 'advertise', speed: '1000' }, list)[0]!.text)
      .toContain('auto-negotiate=true\nspeed=1000\nduplex=full');
  });

  it('requires a complete speed and duplex pair for fixed and restricted advertising', () => {
    for (const negotiation of ['fixed', 'advertise']) {
      for (const missing of [{ speed: '' }, { duplex: '' }, { speed: '', duplex: '' }]) {
        expect(() => preview({ ...ethernet, negotiation, ...missing }, list)).toThrow('Choose both speed and duplex.');
      }
    }
    expect(() => preview({ ...ethernet, negotiation: 'advertise', speed: '1000', duplex: 'half' }, list))
      .toThrow(/full-duplex/);
  });

  it('uses the exact parent selected by object ID, independent of list order', () => {
    const files = preview(vlan, inventory(b, a));
    expect(files).toHaveLength(1);
    expect(files[0]!.text.replace(uuid, 'uuid=UUID\n')).toBe(
      '[connection]\nid=lp-vlan-lab.8\nuuid=UUID\ntype=vlan\ninterface-name=lab.8\nautoconnect=false\n'
      + '\n[vlan]\nparent=enp2s0\nid=8\n\n[ipv4]\nmethod=auto\n\n[ipv6]\nmethod=auto\n',
    );
  });

  it.each([bridge, bond])('links $kind ports to one new UUID, with no member IP or private data', d => {
    const files = preview(d, list);
    const ids = files.map(f => uuid.exec(f.text)![1]!);
    expect(files).toHaveLength(3);
    expect(new Set(ids).size).toBe(3);
    expect(preview(d, list)[0]!.text).not.toContain(ids[0]);
    expect(files[0]!.text).toContain(`autoconnect=false\nautoconnect-slaves=0\n\n[${d.kind}]\n`
      + (d.kind === 'bridge' ? 'stp=true' : 'mode=802.3ad\nmiimon=100')
      + '\n\n[ipv4]\nmethod=disabled\n\n[ipv6]\nmethod=disabled\n');
    for (const [i, p] of [b, a].entries()) {
      const label = `lp-port-${d.kind}-${d.name}@${p.name}`;
      expect(files[i + 1]).toEqual({
        filename: `${label}.nmconnection`,
        text: `[connection]\nid=${label}\nuuid=${ids[i + 1]}\ntype=ethernet\ninterface-name=${p.name}\n`
          + `autoconnect=false\nmaster=${ids[0]}\nslave-type=${d.kind}\n\n[ethernet]\n`
          + (d.kind === 'bridge' ? '\n[bridge-port]\n' : ''),
      });
    }
    expect(JSON.stringify(files)).not.toMatch(/private-slot|obj_|192\.168|02:00|service-lan|dddd6252/);
  });

  it('rejects name reuse, controller references, duplicates and ambiguous or stale relations', () => {
    for (const other of [
      { ...b, name: a.name, observed_in_latest_sweep: false },
      { ...b, object_id: a.object_id },
      { ...b, link: { ...b.link!, ifindex: a.link!.ifindex } },
      { ...b, link: { ...b.link!, master: a.name } },
      { ...b, link: { ...b.link!, master: vlan.name } },
      { ...b, name: vlan.name },
    ]) expect(() => preview(vlan, inventory(a, other))).toThrow();
    for (const port of [
      { ...a, observed_in_latest_sweep: false }, { ...a, observed_in_latest_sweep: null },
      { ...a, link: null }, { ...a, link: { ...a.link!, master: 'br0' } },
      { ...a, link: { ...a.link!, is_physical: false } }, { ...a, name: 'eth0\nid=foo' },
      { ...a, identity: { ...a.identity, confidence: 'low' } },
      { ...a, identity: { ...a.identity, value: 'other' } },
      { ...a, ownership: { ...a.ownership, reason: 'externally_created' } },
      { ...a, ownership: { ...a.ownership, created_by: { ...a.ownership.created_by!,
        owner: { ...a.ownership.created_by!.owner, provider: 'docker' } } } },
      { ...a, observation: { ...a.observation!, age_seconds: 61 } },
      { ...a, observation: { ...a.observation!, sweep_id: 'earlier' } },
      { ...a, observation: { ...a.observation!, freshness: 'stale' as const } },
    ]) expect(() => preview(vlan, inventory(port, b))).toThrow();
    for (const last_sweep of [null, { ...list.last_sweep!, age_seconds: 60 }, { ...list.last_sweep!, freshness: 'stale' as const },
      { ...list.last_sweep!, status: 'partial' }]) {
      expect(() => preview(vlan, { ...list, last_sweep })).toThrow();
    }
  });

  it('keeps configuration claims out of offline eligibility and exported content', () => {
    for (const reason of ['conflicting_claims', 'externally_configured']) {
      const port = { ...a, ownership: { ...a.ownership, reason, configured_by: { ...a.ownership.configured_by!,
        owner: { ...a.ownership.configured_by!.owner, provider: 'other-manager' } } } };
      expect(preview(vlan, inventory(port))[0]!.text).not.toContain('other-manager');
    }
  });

  it('rejects unsafe combinations and injection before creating any files', () => {
    for (const d of [
      { ...bridge, ports: [a.object_id, a.object_id] }, { ...bridge, ports: ['missing'] },
      { ...bridge, stp: '' }, { ...bond, ports: [b.object_id] }, { ...bond, monitor: '0' },
      { ...bond, mode: '802.3ad\nupdelay=500' }, { ...ethernet, speed: '1000' },
      { ...ethernet, duplex: '' }, { ...ethernet, mtu: '1e3' }, { ...ethernet, mtu: '1279', ip: 'ipv6' },
      { ...ethernet, ip: '' }, { ...vlan, name: a.name }, { ...vlan, ports: bridge.ports },
      ...['0', '4095', '01', '-1', '4.5', '1\n[proxy]'].map(tag => ({ ...vlan, tag })),
      ...['.', '..', 'lo', 'all', 'default', '1234567890123456', 'x\\s', 'x;y', 'x/y', 'x\n'].map(name => ({ ...vlan, name })),
    ]) expect(() => preview(d, list)).toThrow();
    expect(() => preview(bond, inventory(a, { ...b, link: { ...b.link!, speed_mbps: 100 } }))).toThrow(/LACP/);
  });
});
