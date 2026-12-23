const byteLimit = 128 * 1024;
const limitMessage = 'Paste at most 128 KiB and 50 snapshots at a time.';

export interface Snapshot {
  id: string;
  host: string;
  time: string;
  start: string | null;
  end: string | null;
  duration: string | null;
  timingWarning: boolean;
  roots: string[];
  excludes: string[] | null;
}

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// JSON.parse silently chooses the last duplicate, including escaped spellings
// of the same key. Scan tokens only after the native parser accepts the syntax.
function ambiguousKeys(json: string): boolean {
  const objects: Set<string>[] = [];
  for (const [token, quoted, colon] of json.matchAll(/("(?:[^"\\]|\\.)*")(\s*:)?|[{}]/g)) {
    if (token === '{') objects.push(new Set());
    else if (token === '}') objects.pop();
    else if (quoted && colon) {
      const keys = objects.at(-1);
      const key = JSON.parse(quoted) as string;
      if (!keys || keys.has(key)) return true;
      keys.add(key);
    }
  }
  return false;
}

// Restic can report nanoseconds. Compare instants, not the displayed
// wall clocks, and reject dates JS would roll into the following month.
function instant(value: string): bigint | null {
  const parts = value.match(/^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.(\d{1,9}))?(Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/);
  if (!parts) return null;
  const [, local, fraction = '', zone] = parts;
  const date = new Date(`${local}Z`);
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 19) !== local) return null;
  return BigInt(Date.parse(`${local}${zone}`)) * 1_000_000n + BigInt(fraction.padEnd(9, '0'));
}

export function absolutePath(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 256 && (value === '/' ||
    (value.startsWith('/') && value.slice(1).split('/').every(part =>
      /^[a-zA-Z0-9._+@-]+$/.test(part) && part !== '.' && part !== '..')));
}

function pattern(value: unknown): value is string {
  return typeof value === 'string' && /^[a-zA-Z0-9._+@/*?![\]-]{1,256}$/.test(value);
}

function snapshot(value: unknown, now: bigint): Snapshot | string {
  if (!object(value)) return 'Each snapshot must be an object.';
  const { id, hostname, time, paths = [], excludes, summary } = value;
  if (typeof id !== 'string' || !/^[0-9a-f]{64}$/.test(id)) return 'Use the full 64-character lowercase hexadecimal id.';
  if (typeof hostname !== 'string' || !/^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,252}$/.test(hostname)) {
    return 'Supply a plain hostname for each snapshot.';
  }
  if (!Array.isArray(paths) || paths.length > 32 || !paths.every(absolutePath)) {
    return 'Check paths: use up to 32 simple absolute Linux paths.';
  }
  if (excludes !== undefined && (!Array.isArray(excludes) || excludes.length > 32 || !excludes.every(pattern))) {
    return 'Check excludes: use up to 32 simple patterns.';
  }
  if (summary !== undefined && !object(summary)) return 'Use an object for summary or omit it.';
  const start = summary?.backup_start;
  const end = summary?.backup_end;
  if (typeof time !== 'string' || (start !== undefined && typeof start !== 'string')
      || (end !== undefined && typeof end !== 'string')) {
    return 'Supply time and any summary.backup_start and summary.backup_end as timestamp strings.';
  }
  // The snapshot timestamp can be set independently of the backup interval.
  const snapshotAt = instant(time);
  const startAt = start === undefined ? null : instant(start);
  const endAt = end === undefined ? null : instant(end);
  if (snapshotAt === null || (start !== undefined && startAt === null) || (end !== undefined && endAt === null)
      || (startAt !== null && endAt !== null && endAt < startAt)) {
    return 'Check timestamps, offsets and completion order. Use RFC 3339 with a time zone.';
  }
  const elapsed = startAt === null || endAt === null ? null : endAt - startAt;
  return {
    id, host: hostname, time, start: start ?? null, end: end ?? null, roots: paths, excludes: excludes ?? null,
    duration: elapsed === null ? null : elapsed > 0n && elapsed < 1_000_000_000n ? '<1 s' : `${elapsed / 1_000_000_000n} s`,
    timingWarning: [snapshotAt, startAt, endAt].some(at => at !== null && at > now),
  };
}

export function readSnapshots(json: string): Snapshot[] | string {
  if (json.length > byteLimit || new TextEncoder().encode(json).length > byteLimit) return limitMessage;
  let list: unknown;
  try {
    list = JSON.parse(json);
    if (ambiguousKeys(json)) return 'Remove duplicate JSON fields and paste again.';
  } catch {
    return 'Invalid JSON. Paste the complete snapshots array.';
  }
  if (!Array.isArray(list)) return 'Paste a JSON array, not a single object or grouped output.';
  if (list.length > 50) return limitMessage;
  if (!list.length) return 'No snapshots supplied. This does not establish that the repository is empty.';
  const now = BigInt(Date.now()) * 1_000_000n;
  const rows: Snapshot[] = [];
  for (const item of list) {
    const row = snapshot(item, now);
    if (typeof row === 'string') return `Snapshot ${rows.length + 1}: ${row}`;
    if (rows.some(previous => previous.id === row.id)) return 'Duplicate snapshot ID. Paste a list with unique full IDs.';
    rows.push(row);
  }
  return rows;
}

export function below(path: string, root: string): boolean {
  return root === '/' ? path !== '/' : path.startsWith(`${root}/`);
}

export function comparePath(path: string, roots: string[]): string {
  if (!absolutePath(path)) return 'Use one simple absolute Linux path (up to 256 characters).';
  if (!roots.length) return 'Cannot compare — no roots supplied.';
  if (roots.includes(path)) return 'Exact recorded root.';
  if (roots.some(root => below(path, root))) return 'Below a recorded root.';
  return 'Outside the recorded roots.';
}
