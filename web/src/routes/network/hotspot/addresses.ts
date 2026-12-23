export type AddressDraft = { subnet: string; gateway: string; start: string; end: string };

function ipv4(text: string) {
  const octets = text.split('.');
  if (octets.length !== 4 || octets.some(part => !/^(0|[1-9]\d{0,2})$/.test(part) || Number(part) > 255)) {
    return null;
  }
  return octets.reduce((value, part) => value * 256 + Number(part), 0);
}

// Assignments may contain host bits and /0 through /32. Use unsigned
// arithmetic throughout, including when a prefix crosses the signed boundary.
function prefix(text: string) {
  const [host, length, ...extra] = text.split('/');
  if (!host || !length || extra.length || !/^(0|[1-9]\d?)$/.test(length) || Number(length) > 32) return null;
  const address = ipv4(host);
  if (address === null) return null;
  const size = 2 ** (32 - Number(length));
  const first = Math.floor(address / size) * size;
  return { address, first, last: first + size - 1 };
}

type Prefix = NonNullable<ReturnType<typeof prefix>>;
const privateBlocks = ['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16'].map(block => prefix(block)!);

function subnetError(network: Prefix | null) {
  if (!network) return 'Enter an IPv4 network and prefix, e.g. 192.168.9.0/24.';
  if (network.first !== network.address) return 'Use the network address, not a host address.';
  if (network.last - network.first < 3) return 'Use /30 or larger to fit a gateway and at least one lease.';
  if (!privateBlocks.some(block => network.first >= block.first && network.last <= block.last)) {
    return 'Keep the whole subnet inside 10/8, 172.16/12 or 192.168/16.';
  }
  return undefined;
}

function dotted(value: number) {
  return [24, 16, 8, 0].map(shift => (value >>> shift) & 255).join('.');
}

export function checkAddresses(draft: AddressDraft, assigned: string[]) {
  const network = prefix(draft.subnet);
  const subnet = subnetError(network);
  const errors: Partial<Record<keyof AddressDraft, string>> = {};
  if (subnet && draft.subnet) errors.subnet = subnet;
  const conflicts = new Set<string>();
  const usable = network && !subnet ? network : null;
  if (usable) {
    for (const text of assigned) {
      const local = prefix(text);
      if (local && usable.first <= local.last && local.first <= usable.last) conflicts.add(text);
    }
    if (conflicts.size) errors.subnet = `Overlaps ${[...conflicts].join(', ')}.`;
  }

  function host(field: 'gateway' | 'start' | 'end') {
    if (!draft[field]) return null;
    const address = ipv4(draft[field]);
    if (address === null) errors[field] = 'Enter a dotted IPv4 address.';
    else if (!usable) return null;
    else if (address < usable.first || address > usable.last) errors[field] = 'Outside the subnet.';
    else if (address === usable.first || address === usable.last) errors[field] = 'Network and broadcast addresses are reserved.';
    else return address;
    return null;
  }
  const gateway = host('gateway');
  const start = host('start');
  const end = host('end');
  let leases: number | null = null;
  if (start !== null && end !== null) {
    if (start > end) errors.end = 'DHCP end must be at or after the start.';
    else if (gateway !== null && start <= gateway && gateway <= end) errors.gateway = 'Keep the gateway outside the DHCP range.';
    else leases = end - start + 1;
  }
  const suggestion = usable && !conflicts.size ? {
    gateway: dotted(usable.first + 1),
    start: dotted(usable.first + 2),
    end: dotted(Math.min(usable.first + 201, usable.last - 1)),
  } : null;
  return { errors, leases, suggestion };
}
