import type { ConnectivityRoute } from '@/api/types';

const maximum = 4_294_967_295;

export function parseMetric(text: string): number | null {
  if (!/^(0|[1-9][0-9]{0,9})$/.test(text)) return null;
  const metric = Number(text);
  return metric <= maximum ? metric : null;
}

export type MetricRow = {
  route: ConnectivityRoute;
  index: number;
  excluded: string | null;
  text: string;
  invalid: boolean;
  changed: boolean;
  before: Position | null;
  after: Position | null;
};

type Position = { rank: number; tied: boolean };

// Sort a group's numbers, never the displayed rows. Equal values share a
// position, including ties above the minimum (e.g. 10, 20, 20, 30 → 1, 2, 2, 4).
function positions(values: number[]) {
  const result = new Map<number, Position>();
  values.sort((a, b) => a - b).forEach((value, i) => {
    if (!result.has(value)) result.set(value, { rank: i + 1, tied: values[i + 1] === value });
  });
  return result;
}

export function metricRows(routes: ConnectivityRoute[], edits: ReadonlyMap<number, string>) {
  const groups = new Map<string, MetricRow[]>();
  const rows = routes.map((route, index): MetricRow => {
    const text = edits.get(index) ?? String(route.metric ?? '');
    const excluded = !route.table?.trim() ? 'Table unknown'
      : route.metric === null || route.metric === undefined ? 'Metric unknown'
      : !Number.isInteger(route.metric) || route.metric < 0 || route.metric > maximum ? 'Unsupported metric' : null;
    const value = parseMetric(text);
    const row: MetricRow = { route, index, excluded, text, invalid: !excluded && value === null,
      changed: !excluded && value !== null && value !== route.metric, before: null, after: null };
    if (!excluded) {
      const key = `${route.family}:${route.table}`;
      const group = groups.get(key) ?? [];
      group.push(row);
      groups.set(key, group);
    }
    return row;
  });
  for (const group of groups.values()) {
    const before = positions(group.map(r => r.route.metric!));
    // Never rank a partial draft by silently reverting or omitting a bad edit.
    const after = group.some(r => r.invalid) ? null : positions(group.map(r => Number(r.text)));
    for (const row of group) {
      row.before = before.get(row.route.metric!)!;
      row.after = after?.get(Number(row.text)) ?? null;
    }
  }
  return rows;
}
