/**
 * Provider-derived container groups.
 *
 * The Workloads surface is built on a claim this product makes deliberately: **a workload
 * is a thing being run, and the runtime is only how it is being run.** This build does not
 * yet have durable Application identity. It can still present the grouping Docker reports:
 * Compose projects from explicit labels, plus unlabelled containers kept individually.
 *
 * The grouping is evidence-backed rather than inferred from names. The backend keeps a
 * deliberate allowlist of labels, and it happens to be exactly what this model needs:
 *
 *   com.docker.compose.project               the Compose project name
 *   com.docker.compose.service               the part this container plays in it
 *   com.docker.compose.container-number      which replica of that part
 *   com.docker.compose.project.config_files  the declaration it came from
 *   com.docker.compose.project.working_dir   where that declaration lives
 *   com.docker.compose.config-hash           per-service configuration metadata
 *
 * A container with no project label is not forced into a group.
 */
import type { DockerContainer, Sweep } from '@/api/types';
import { inventoryMembership, membershipCounts } from './inventory';

export const LABEL_PROJECT = 'com.docker.compose.project';
export const LABEL_SERVICE = 'com.docker.compose.service';
export const LABEL_CONTAINER_NUMBER = 'com.docker.compose.container-number';
export const LABEL_CONFIG_FILES = 'com.docker.compose.project.config_files';
export const LABEL_WORKING_DIR = 'com.docker.compose.project.working_dir';
export const LABEL_CONFIG_HASH = 'com.docker.compose.config-hash';

export type ContainerGroupOrigin = 'compose' | 'standalone';

export interface ContainerGroup {
  /** A presentation key, not durable LocalPlane Application identity. */
  readonly id: string;
  readonly name: string;
  readonly origin: ContainerGroupOrigin;
  readonly containers: readonly DockerContainer[];
  readonly running: number;
  /** Shared labels only when present and identical on every stored record. */
  readonly configFile: string | null;
  readonly workingDir: string | null;
  readonly configHash: string | null;
  /** Distinct Compose services within the group. Empty for a standalone container. */
  readonly services: readonly string[];
  /** Distinct docker network names the containers are attached to. */
  readonly networks: readonly string[];
}

export { inventoryMembership };

export interface InventoryMembershipCounts {
  readonly latestSighted: number;
  readonly reportedRunningLatestSighted: number;
  readonly retainedNotSeen: number;
  readonly membershipUnknown: number;
}

/** Counts remain explicitly scoped to latest inventory membership. */
export function containerMembershipCounts(
  containers: readonly DockerContainer[],
): InventoryMembershipCounts {
  const base = membershipCounts(containers);
  const latestSighted = containers.filter((container) => container.observed_in_latest_sweep === true);
  return {
    ...base,
    reportedRunningLatestSighted: latestSighted.filter((container) => container.runtime.state === 'running').length,
  };
}

// Docker provider keeps at most 512 Unicode code points plus a truncation marker.
// Never join on a clipped prefix, or trim distinct non-empty identifiers together.
export function composeLabel(value: string | undefined): string | null {
  if (!value?.trim() || (value.length > 512 && Array.from(value).length > 512)) return null;
  return value;
}

function sharedLabel(containers: readonly DockerContainer[], label: string): string | null {
  const value = composeLabel(containers[0]?.labels[label]);
  return value && containers.every(c => c.labels[label] === value) ? value : null;
}

/**
 * Group containers using provider evidence.
 *
 * Order is stable and useful rather than alphabetical: compose projects first, then
 * standalone containers, each by name — which keeps the things an operator declared above
 * the things that merely exist.
 */
export function groupContainers(
  containers: readonly DockerContainer[],
): readonly ContainerGroup[] {
  const byProject = new Map<string, DockerContainer[]>();
  const standalone: DockerContainer[] = [];

  for (const container of containers) {
    const project = composeLabel(container.labels[LABEL_PROJECT]);
    if (project) {
      const existing = byProject.get(project);
      if (existing) existing.push(container);
      else byProject.set(project, [container]);
    } else {
      standalone.push(container);
    }
  }

  const groups: ContainerGroup[] = [];

  for (const [project, members] of byProject) {
    groups.push(buildContainerGroup(project, project, 'compose', members));
  }
  for (const container of standalone) {
    groups.push(
      buildContainerGroup(container.object_id, container.name, 'standalone', [container]),
    );
  }

  return groups.sort((a, b) => {
    if (a.origin !== b.origin) return a.origin === 'compose' ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
}

function buildContainerGroup(
  id: string,
  name: string,
  origin: ContainerGroupOrigin,
  containers: readonly DockerContainer[],
): ContainerGroup {
  const ordered = [...containers].sort((a, b) => {
    const sa = a.labels[LABEL_SERVICE] ?? a.name;
    const sb = b.labels[LABEL_SERVICE] ?? b.name;
    return sa.localeCompare(sb) || a.name.localeCompare(b.name) || compare(a.object_id, b.object_id);
  });

  const services = [
    ...new Set(ordered.map((c) => composeLabel(c.labels[LABEL_SERVICE])).filter((v) => v !== null)),
  ];
  const networks = [
    ...new Set(ordered.flatMap((c) => c.networks.map((n) => n.name))),
  ];

  return {
    id,
    name,
    origin,
    containers: ordered,
    running: ordered.filter((c) => c.runtime.state === 'running').length,
    configFile: sharedLabel(ordered, LABEL_CONFIG_FILES),
    workingDir: sharedLabel(ordered, LABEL_WORKING_DIR),
    configHash: sharedLabel(ordered, LABEL_CONFIG_HASH),
    services,
    networks,
  };
}

/** Only run for the selected project. The newest observation can be a targeted
 * read: an inventory ID match alone doesn't date the labels on that object. */
export function composeEvidence(records: readonly DockerContainer[], sweep: Sweep | null) {
  const latest = new Set(records.filter(c => sweep?.sweep_id &&
    c.observed_in_latest_sweep === true && c.observation?.sweep_id === sweep.sweep_id));
  const names = new Map<string, Set<string>>();
  for (const c of records) {
    const ids = names.get(c.name) ?? new Set<string>();
    ids.add(c.object_id);
    names.set(c.name, ids);
  }

  // Compare whole labels independently. Never manufacture a files/directory
  // pair across rows, expose raw paths or treat service hashes as project IDs.
  function origins(label: string) {
    const variants = new Map<string, number>();
    const inInventory = new Set<string>();
    let unknown = 0;
    for (const c of records) {
      const value = composeLabel(c.labels[label]);
      if (!value) {
        unknown++;
        continue;
      }
      if (!variants.has(value)) variants.set(value, variants.size + 1);
      if (latest.has(c)) inInventory.add(value);
    }
    return {
      count: variants.size, latest: inInventory.size, unknown,
      reference(c: DockerContainer) {
        const raw = c.labels[label];
        const value = composeLabel(raw);
        return value ? `#${variants.get(value)}` : raw?.trim() ? 'truncated' : 'missing';
      },
    };
  }

  return {
    sweep, latest,
    files: origins(LABEL_CONFIG_FILES),
    directories: origins(LABEL_WORKING_DIR),
    sameName: (c: DockerContainer) => (names.get(c.name)?.size ?? 0) > 1,
  };
}

/** Keep the recorded project label visible on detail, including the provider's
 * truncation marker. Only complete labels can resolve to a list group. */
export function containerGroupOf(container: DockerContainer): {
  name: string;
  origin: ContainerGroupOrigin;
  service: string | null;
} {
  const raw = container.labels[LABEL_PROJECT];
  const project = raw?.trim() ? raw : null;
  return {
    name: project ?? container.name,
    origin: project ? 'compose' : 'standalone',
    service: composeLabel(container.labels[LABEL_SERVICE]),
  };
}

/* ------------------------------------------------------------------- engine and images */

export interface EngineFacts {
  /** Reported by the observing provider, e.g. `docker 29.1.3`. */
  readonly provider: string | null;
  readonly version: string | null;
  readonly latestSightedContainers: number | null;
  readonly reportedRunningLatestSighted: number | null;
  readonly retainedNotSeen: number | null;
  readonly membershipUnknown: number | null;
  readonly observedAt: string | null;
}

/**
 * What is actually known about the engine.
 *
 * The Engine plate lists storage driver, cgroup version, image and volume counts and
 * live-restore. None of those has a contract here — the agent reads containers and networks
 * and does not call `docker system info` — so they are absent from this type rather than
 * present and empty. The plate states them as unavailable; it does not receive nulls to
 * render as though they had been looked for.
 */
export function engineFacts(sweep: Sweep | null, containers: readonly DockerContainer[] | null): EngineFacts {
  const counts = containers === null ? null : containerMembershipCounts(containers);
  return {
    provider: sweep?.provider ?? null,
    version: sweep?.provider_version ?? null,
    latestSightedContainers: counts?.latestSighted ?? null,
    reportedRunningLatestSighted: counts?.reportedRunningLatestSighted ?? null,
    retainedNotSeen: counts?.retainedNotSeen ?? null,
    membershipUnknown: counts?.membershipUnknown ?? null,
    observedAt: sweep?.completed_at ?? null,
  };
}

export interface ImageInUse {
  readonly key: string;
  readonly imageId: string | null;
  readonly consumers: readonly DockerContainer[];
}

/** Only an exact Engine ID joins records. References belong to individual containers. */
export function imagesInUse(containers: readonly DockerContainer[]): readonly ImageInUse[] {
  const groups = new Map<string, { imageId: string | null; consumers: DockerContainer[] }>();
  for (const container of containers) {
    const id = container.image.image_id;
    const imageId = id?.trim() ? id : null;
    // Unknown IDs establish neither sharing nor a distinct image count.
    const key = imageId === null ? `unknown:${container.object_id}` : `id:${imageId}`;
    const group = groups.get(key);
    if (group) group.consumers.push(container);
    else groups.set(key, { imageId, consumers: [container] });
  }

  const rows = [...groups].map(([key, { imageId, consumers }]) => {
    consumers.sort((a, b) =>
      compare(a.image.reference ?? '', b.image.reference ?? '') ||
      compare(a.name, b.name) ||
      compare(a.object_id, b.object_id),
    );
    return { key, imageId, consumers };
  });
  return rows.sort((a, b) => compare(a.key, b.key));
}

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export interface RuntimeRow {
  readonly name: string;
  /** Positive label evidence survives partial reads; empty reads need complete inventory. */
  readonly detection: 'observed' | 'absent' | 'unknown' | 'unsupported';
  readonly observedGroups: number | null;
  readonly note: string;
}

/**
 * Which runtimes are actually behind the workloads on this host.
 *
 * Compose-backed and standalone Docker are distinguishable from evidence the backend already
 * publishes. The others are the point of the Engine plate — that Workloads is the domain and
 * Docker is only what is present today — but this build has no detector for them, so they
 * are `unsupported`: not "absent", which would be a claim that they are not installed.
 */
export function runtimeRows(
  groups: readonly ContainerGroup[] | null,
  sweep: Sweep | null,
): readonly RuntimeRow[] {
  const compose = groups?.filter((group) => group.origin === 'compose') ?? null;
  const standalone = groups?.filter((group) => group.origin === 'standalone') ?? null;
  const completeInventory =
    sweep?.scope === 'inventory' && sweep.status === 'ok' && sweep.issues.length === 0;

  function detectionFor(observed: readonly ContainerGroup[] | null): RuntimeRow['detection'] {
    if (observed === null) return 'unknown';
    if (observed.length > 0) return 'observed';
    return completeInventory ? 'absent' : 'unknown';
  }

  function noteFor(
    observed: readonly ContainerGroup[] | null,
    kind: 'compose' | 'standalone',
  ): string {
    if (observed === null) return 'container inventory is unavailable; group status is unknown';
    if (observed.length > 0) {
      return kind === 'compose'
        ? `${observed.length} project${observed.length === 1 ? '' : 's'}, from compose labels on the containers`
        : 'standalone containers, observed only';
    }
    return completeInventory
      ? `no ${kind === 'compose' ? 'Compose groups' : 'standalone containers'} were observed in the complete inventory`
      : `no ${kind === 'compose' ? 'Compose groups' : 'standalone containers'} were returned; inventory completeness is unknown`;
  }

  return [
    {
      name: 'docker compose',
      detection: detectionFor(compose),
      observedGroups: compose?.length ?? null,
      note: noteFor(compose, 'compose'),
    },
    {
      name: 'docker',
      detection: detectionFor(standalone),
      observedGroups: standalone?.length ?? null,
      note: noteFor(standalone, 'standalone'),
    },
    {
      name: 'podman',
      detection: 'unsupported',
      observedGroups: null,
      note: 'no provider reads podman in this build, so its absence here is not evidence it is absent',
    },
    {
      name: 'systemd-supervised',
      detection: 'unsupported',
      observedGroups: null,
      note: 'native workloads adopted from units would live here rather than under System',
    },
    {
      name: 'kubelet',
      detection: 'unsupported',
      observedGroups: null,
      note: 'no provider reads a kubelet in this build',
    },
  ];
}
