import { expect, it } from 'vitest';
import { checkAddresses } from './addresses';
import { apSupport, reportedBands } from '../wifiCapabilities';

const draft = { subnet: '192.168.9.0/24', gateway: '192.168.9.1', start: '192.168.9.50', end: '192.168.9.200' };

it.each([
  '192.168.9.0', '192.168.9.0/024', '192.168.9.0/33', '192.168.9.0/31', '192.168.9.0/32',
  '192.168.9.50/24', '192.168.09.0/24', '192.168.256.0/24', '192.168.9.0/24/1', '172.16.0.0/11',
  '172.32.0.0/16', '10.0.0.0/7', '100.64.0.0/10', '169.254.0.0/16', '0.0.0.0/0',
])('rejects invalid, unaligned, non-private or too small subnet %s', subnet => {
  expect(checkAddresses({ ...draft, subnet }, []).errors.subnet).toBeTruthy();
});

it('matches nested assignments in both directions, including host and default prefixes but not adjacent networks', () => {
  const { errors, suggestion } = checkAddresses(draft, [
    '192.168.8.255/24', '192.168.10.1/24', '192.168.0.5/16', '192.168.9.135/26',
    '192.168.9.255/32', '192.168.9.255/32', '203.0.113.1/0', '2001:db8::1/64',
  ]);
  expect(errors.subnet).toBe('Overlaps 192.168.0.5/16, 192.168.9.135/26, 192.168.9.255/32, 203.0.113.1/0.');
  expect(suggestion).toBeNull();
});

it('proposes only usable addresses including a one-lease /30 and a bounded pool on a large network', () => {
  const small = { ...draft, subnet: '172.31.255.252/30' };
  const { suggestion } = checkAddresses(small, []);
  expect(suggestion).toEqual({ gateway: '172.31.255.253', start: '172.31.255.254', end: '172.31.255.254' });
  expect(checkAddresses({ ...small, ...suggestion }, [])).toMatchObject({ leases: 1, errors: {} });
  expect(checkAddresses({ ...draft, subnet: '10.0.0.0/8' }, []).suggestion?.end).toBe('10.0.0.201');
});

it.each([
  ['gateway', '192.168.9.0', /reserved/], ['start', '192.168.9.255', /reserved/],
  ['end', '192.168.10.0', /Outside/], ['end', '192.168.9.9', /at or after/],
  ['gateway', '192.168.9.50', /outside the DHCP/], ['gateway', '192.168.9.100', /outside the DHCP/],
  ['gateway', '192.168.9.200', /outside the DHCP/], ['start', '192.168.9.2e1', /dotted/],
] as const)('checks %s at %s', (field, value, reason) => {
  expect(checkAddresses({ ...draft, [field]: value }, []).errors[field]).toMatch(reason);
});

it('separates AP support from valid frequency bits, IBSS security and unknown evidence', () => {
  expect(reportedBands(0x900)).toBe('6 GHz');
  expect(reportedBands(0x2100)).toBe('None listed');
  expect(reportedBands(0x800)).toBe('Unknown');
  expect(reportedBands(0xf40)).toBe('2.4 GHz · 5 GHz · 6 GHz');
  expect(apSupport(0x900)).toBe('Not advertised');
  expect(apSupport(0x40)).toBe('Advertised');
  expect(apSupport(null)).toBe('Unknown');
});
