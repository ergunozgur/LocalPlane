import type { StorageCounters, StorageMount } from '@/api/types';

/** Preserve readable path distinctions without interpreting control/bidi characters. */
export function displayPath(value: string): string {
  return [...value].map((character) => {
    if (character === '\\') return '\\\\';
    if (character === '\n') return '\\n';
    if (character === '\t') return '\\t';
    const code = character.charCodeAt(0);
    if (code < 32 || code === 127 || (code >= 0x202a && code <= 0x202e) || (code >= 0x2066 && code <= 0x2069)) {
      return `\\u${code.toString(16).padStart(4, '0')}`;
    }
    return character;
  }).join('');
}

export function availablePercent(counters: StorageCounters | null): number | null {
  if (!counters || BigInt(counters.total) === 0n) return null;
  return Number(BigInt(counters.available) * 10000n / BigInt(counters.total)) / 100;
}

export function availability(counters: StorageCounters): string {
  const percent = availablePercent(counters);
  if (percent === null) return 'Total is zero; ratio unknown';
  if (percent === 0 && counters.available !== '0') return '<0.01% available';
  return `${percent.toFixed(2)}% available`;
}

/** Compare unrounded fractions. A small positive reserve of usable space is not zero. */
export function byPressure(metric: 'bytes' | 'inodes') {
  return (a: StorageMount, b: StorageMount): number => {
    const left = a[metric];
    const right = b[metric];
    if (!left || left.total === '0') return !right || right.total === '0' ? a.mount_id - b.mount_id : 1;
    if (!right || right.total === '0') return -1;
    const difference = BigInt(left.available) * BigInt(right.total) - BigInt(right.available) * BigInt(left.total);
    return difference < 0n ? -1 : difference > 0n ? 1 : a.mount_id - b.mount_id;
  };
}

export function size(value: string | undefined): string {
  if (value === undefined) return 'Unknown';
  const number = BigInt(value);
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB', 'EiB'];
  let unit = 1n;
  let index = 0;
  while (number >= unit * 1024n && index < units.length - 1) { unit *= 1024n; index++; }
  return `${Number(number * 10n / unit) / 10} ${units[index]}`;
}
