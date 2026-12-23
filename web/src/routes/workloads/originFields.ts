import type { DockerContainer } from '@/api/types';
import { composeLabel } from '@/domain/workloads';

export function exactContainer(c: DockerContainer) {
  return c.identity.basis === 'provider_id' && c.identity.confidence === 'high'
    && c.identity.value === c.container_id && /^[a-f0-9]{64}$/.test(c.container_id);
}

// Keep the same completeness boundary as project membership. A clipped prefix
// is neither a usable name for navigation nor evidence of a particular revision.
export function recordedLabel(value: string | undefined, format?: RegExp) {
  if (!value?.trim()) return { text: null, reason: 'Not recorded' };
  if (!composeLabel(value)) return { text: null, reason: 'Truncated · value hidden' };
  if (!format?.test(value)) return { text: null, reason: 'Recorded · value hidden' };
  return { text: value, reason: null };
}

// Only display plain identifiers and local paths, never arbitrary label text.
export const projectName = /^[\w.-]+(?:[+/][\w.-]+)*$/;
export const serviceName = /^[\w.-]+$/;
export const localPath = /^\/(?!\/)[\w./+-]*$/;
export const configFiles = /^\/(?!\/)[\w./+-]+(?:,\/(?!\/)[\w./+-]+)*$/;

// Only return fixed descriptions. Even a repository path can carry a credential.
export function softwareSource(value: string | undefined) {
  const source = composeLabel(value);
  if (!source) return recordedLabel(value).reason;
  if (/^https:\/\/github\.com\//i.test(source)) return 'GitHub · address hidden';
  if (/^https:\/\/gitlab\.com\//i.test(source)) return 'GitLab.com · address hidden';
  if (/^https:\/\//i.test(source)) return 'HTTPS · address hidden';
  return recordedLabel(value).reason;
}

export function imageReference(value: string | null) {
  if (!value?.trim()) return null;
  // Repository (possibly with registry port), tag and optional digest.
  return /^[\w.-]+(?::\d+)?(?:\/[\w.-]+)*(?::[\w.-]+)?(?:@sha256:[a-f0-9]{64})?$/i.test(value)
    ? value : 'Reference hidden';
}
