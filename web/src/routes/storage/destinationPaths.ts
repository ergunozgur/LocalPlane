import { absolutePath, below } from './snapshots';

export const inventoryLimit = 16 * (256 + 1);

function relation(entry: string, mapped: string): 'same' | 'inside' | 'ancestor' | 'outside' {
  if (entry === mapped) return 'same';
  if (below(entry, mapped)) return 'inside';
  if (below(mapped, entry)) return 'ancestor';
  return 'outside';
}

export function inScope(source: string, roots: string[]) {
  return absolutePath(source) && roots.some(root => root === source || below(source, root));
}

// Model one proposed layout, not the contents or layout of a restic tree.
export function compareDestination(source: string, roots: string[], target: string, inventory: string) {
  if (!inScope(source, roots)) {
    return 'Choose a source path at or below a recorded root.';
  }
  if (!absolutePath(target)) return 'Use a simple absolute target root (up to 256 characters).';
  const mapped = source === '/' ? target : target === '/' ? source : target + source;
  if (mapped.length > 256) return 'Mapped path exceeds the 256-character comparison limit.';
  if (inventory.length > inventoryLimit) return 'Supply at most 16 destination entries.';
  const entries = inventory === '' ? [] : inventory.replace(/\n$/, '').split('\n');
  if (entries.length > 16) return 'Supply at most 16 destination entries.';
  const invalid = entries.findIndex(entry => !absolutePath(entry));
  if (invalid !== -1) return `Entry ${invalid + 1}: use one simple absolute path (up to 256 characters).`;
  if (new Set(entries).size !== entries.length) return 'Remove duplicate destination entries.';
  const rows = entries.map(entry => ({ entry, relation: relation(entry, mapped) }));
  return { mapped, rows, overlaps: rows.filter(row => row.relation !== 'outside').length };
}
