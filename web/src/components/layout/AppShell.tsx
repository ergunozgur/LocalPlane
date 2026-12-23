/**
 * The application shell.
 *
 * Proportions and composition: a 54 px bar carrying the wordmark, the host it is
 * looking at, the navigation, a freshness stamp and the account menu — with the app bar's
 * existing glass treatment. The search palette uses the accepted full-viewport scrim.
 *
 * The bar is the only navigation layer. Search is a read-only index over the three typed
 * object-list endpoints this build actually exposes. "Run" opens a composer for guarded
 * operations this read-only console does not expose, and a "live" indicator would claim a
 * polling behaviour this build does not perform. Those controls remain omitted rather than
 * drawn as inert affordances.
 *
 * The layout uses the full viewport width. LocalPlane is a dense infrastructure interface and
 * a wide display should carry more rows and more columns, not the same narrow column with
 * larger margins. Prose blocks keep their own max-width so line length stays readable.
 */
import { useLayoutEffect, useRef } from 'react';
import { NavLink, Outlet } from 'react-router-dom';
import { StorageTransfer } from '@/routes/storage/StorageTransfer';
import { DomainNav, type Domain } from './DomainNav';
import { useEstateCounts } from '@/hooks/useEstateCounts';
import { AppearanceSelect } from './AppearanceSelect';
import { HostScope } from './HostScope';
import { ReadStamp } from './ReadStamp';
import { GlobalSearch } from './GlobalSearch';
import styles from './AppShell.module.css';

/**
 * The implemented surfaces.
 *
 * Ordered as the workflow reads: see the whole, then the two things a host is made of, then
 * what it is running, then what has been done to it.
 */
/**
 * The domains, and what each contains.
 *
 * Only real destinations appear. The first entry of each domain is that
 * domain's own surface. Section links and Search expose its deeper views.
 */
function DOMAINS(counts: ReturnType<typeof useEstateCounts>): readonly Domain[] {
  return [
    {
      id: 'overview',
      label: 'Overview',
      to: '/',
      priority: 1,
      entries: [
        {
          to: '/',
          label: 'Overview',
          root: true,
          description: 'The machine, what wants attention, and what it is running',
        },
      ],
    },
    {
      id: 'network',
      label: 'Network',
      to: '/network',
      priority: 2,
      count: counts.interfaces,
      countDescription: 'stored interface records, including retained history',
      entries: [
        {
          to: '/network',
          label: 'Interfaces',
          root: true,
          count: counts.interfaces,
          countDescription: 'stored interface records, including retained history',
          description:
            'Stored ports, bridges and tunnels, including retained history and latest-inventory membership',
        },
      ],
    },
    {
      id: 'workloads',
      label: 'Workloads',
      to: '/workloads',
      priority: 3,
      count: counts.containers,
      countDescription: 'stored container records, including retained history',
      entries: [
        {
          to: '/workloads',
          label: 'Container groups',
          root: true,
          count: counts.containerGroups,
          countDescription: 'groups of stored container records, including retained history',
          description:
            'Compose-label groups and standalone containers from stored Docker records, including retained history',
        },
        {
          to: '/workloads/runtime',
          label: 'Runtime',
          description:
            'The observed Docker engine, images in use, and runtime detection limits',
        },
      ],
    },
    {
      id: 'system',
      label: 'System',
      to: '/system',
      priority: 4,
      count: counts.units,
      countDescription: 'stored unit records, including retained history',
      entries: [
        {
          to: '/system',
          label: 'Units',
          root: true,
          count: counts.units,
          countDescription: 'stored unit records, including retained history',
          description:
            'Stored loaded-unit observations — services, sockets, timers, mounts and targets, including retained history',
        },
        {
          to: '/system?type=service',
          label: 'Services',
          count: counts.services,
          countDescription: 'stored service records, including retained history',
          description: 'Stored service-unit observations, including retained history',
        },
      ],
    },
    {
      id: 'operations',
      label: 'Operations',
      to: '/operations',
      priority: 5,
      count: counts.changes,
      attention: (counts.findings ?? 0) > 0,
      entries: [
        {
          to: '/operations',
          label: 'Runs and changes',
          root: true,
          count: counts.changes,
          description: 'What was planned, what crossed the write boundary, and how each ended',
        },
        {
          to: '/operations/findings',
          label: 'Findings',
          count: counts.findings,
          description:
            'Durable claims LocalPlane is making about this host — drift and ownership conflicts',
        },
      ],
    },
    {
      id: 'storage',
      label: 'Storage',
      to: '/storage',
      priority: 6,
      entries: [{ to: '/storage', label: 'Filesystems', root: true,
        description: 'Mounted filesystem bytes, inodes and kernel backing evidence' }],
    },
  ];
}

export function AppShell(): JSX.Element {
  const counts = useEstateCounts();
  const barRef = useRef<HTMLElement>(null);
  const mainRef = useRef<HTMLElement>(null);

  useLayoutEffect(() => {
    const bar = barRef.current!;
    const main = mainRef.current!;
    let frame = 0;
    // A wrapped bar can cover a control that is already inside the viewport.
    // Check after native Tab scrolling, without moving focus or scrolling a menu.
    function reveal(event?: FocusEvent) {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        const target = document.activeElement;
        if (!main.contains(target) || !target?.matches(':focus-visible')) return;
        const rect = target.getBoundingClientRect();
        const edge = bar.getBoundingClientRect().bottom + 4; // outline and offset
        // On entry show the top even for a table taller than the viewport.
        // A subsequent resize must not reset a reader deep in that table.
        if (rect.top < edge && rect.bottom > 0 && (event || rect.top >= 0 || rect.height <= window.innerHeight - edge)) {
          window.scrollBy(0, rect.top - edge);
        }
      });
    }
    function measure() {
      main.style.setProperty('--sticky-height', `${bar.getBoundingClientRect().height}px`);
      reveal();
    }
    measure();
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure);
    observer?.observe(bar, { box: 'border-box' });
    main.addEventListener('focusin', reveal);
    return () => {
      observer?.disconnect();
      main.removeEventListener('focusin', reveal);
      cancelAnimationFrame(frame);
    };
  }, []);

  return (
    <div className={styles.shell}>
      <a href="#main" className={styles.skip}>
        Skip to content
      </a>

      <header ref={barRef} className={styles.appbar}>
        <div className={styles.barLeft}>
          <NavLink to="/" className={styles.brand ?? ''} title="LocalPlane — Overview">
            Local<i>Plane</i>
          </NavLink>
          <HostScope />
        </div>

        <DomainNav domains={DOMAINS(counts)} />

        <div className={styles.barRight}>
          <GlobalSearch />
          <ReadStamp />
          <AppearanceSelect />
        </div>
      </header>

      <main ref={mainRef} id="main" className={styles.main}>
        <StorageTransfer><Outlet /></StorageTransfer>
      </main>
    </div>
  );
}
