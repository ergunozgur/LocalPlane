import type { RadioObservation } from '@/api/types';

// NetworkManager NMDeviceWifiCapabilities, not access point security flags.
// https://github.com/NetworkManager/NetworkManager/blob/1.46.0/src/libnm-core-public/nm-dbus-interface.h#L312-L319
export const CAP_AP = 0x40;
export const FREQ_VALID = 0x100;
export const bands = [
  { label: '2.4 GHz', flag: 0x200 },
  { label: '5 GHz', flag: 0x400 },
  { label: '6 GHz', flag: 0x800 }, // 0x2000 is IBSS_RSN, not a frequency.
];
export const RSN = 0x20;
export const CCMP = 0x08;
export type Wifi = NonNullable<RadioObservation['wifi']>;

export function wifiFlags({ wireless_capabilities: flags }: Wifi) {
  return typeof flags === 'number' && Number.isInteger(flags) && flags >= 0 && flags <= 0xffffffff
    ? flags : null;
}

export function bandOptions(flags: number | null) {
  return flags !== null && flags & FREQ_VALID ? bands.filter(item => flags & item.flag) : [];
}

export function reportedBands(flags: number | null) {
  if (flags === null || !(flags & FREQ_VALID)) return 'Unknown';
  return bandOptions(flags).map(item => item.label).join(' · ') || 'None listed';
}

export function apSupport(flags: number | null) {
  return flags === null ? 'Unknown' : flags & CAP_AP ? 'Advertised' : 'Not advertised';
}

export function reportedSecurity(flags: number | null) {
  if (flags === null) return 'Unknown';
  return [flags & RSN ? 'RSN' : '', flags & CCMP ? 'CCMP' : ''].filter(Boolean).join(' · ') || 'Neither RSN nor CCMP reported';
}
