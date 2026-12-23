import type { RadioObservation } from '@/api/types';

export type Modem = NonNullable<RadioObservation['cellular']>;
type Mode = NonNullable<Modem['capabilities']['current_mode']>;

const generations = [[1, 'CS'], [2, '2G'], [4, '3G'], [8, '4G LTE'], [16, '5G NR']] as const;

function mask(value: number, separator = ' + ') {
  if (value === 0xffffffff) return 'Any';
  return generations.filter(([bit]) => (value & bit) !== 0).map(([, label]) => label).join(separator);
}

export function describeMode(pair: Mode) {
  return `${mask(pair.allowed)} · ${pair.preferred ? `prefer ${mask(pair.preferred)}` : 'no preference'}`;
}

export function supportedModes({ modes, modes_status }: Modem['capabilities']) {
  if (!modes) return modes_status;
  // ANY is a selectable policy, not proof of every generation in the mask.
  const explicit = modes.reduce((bits, pair) => pair.allowed === 0xffffffff ? bits : bits | pair.allowed, 0);
  return mask(explicit, ' · ') || (modes.length ? 'Any · generations unknown' : 'None reported');
}

export function modeKey(pair: Mode) {
  return `${pair.allowed}:${pair.preferred}`;
}
