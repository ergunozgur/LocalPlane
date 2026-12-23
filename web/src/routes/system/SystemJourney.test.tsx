import { StrictMode } from 'react';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { BrowserRouter } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { App } from '@/App';
import { AuthenticationProvider } from '@/auth/AuthProvider';
import { PreferencesProvider } from '@/preferences/preferences';
import { BACKEND } from '@/test/backend';
import kernel from '@/test/fixtures/system-kernel.json';
import clock from './clock.test.json';
import packages from './package-report.fixture.json';
import type { Audit } from './startupPage';

const audit: Audit = {
  host_id: 'saved-host', inventory: null, service_count: 0, comparison_count: 0,
  services: [], next_offset: null,
};
const samples = { clock, kernel, packages };
const markers = { clock: 'Europe/Paris', kernel: '6.8.0-17-generic', packages: 'libssl3:amd64' };
const startup = '/api/v1/systemd/startup-audit?limit=50&offset=0';
afterEach(() => vi.unstubAllGlobals());

function failure(status: number, code: string) {
  return Response.json({ error: { code, message: 'PRIVATE', detail: { raw: 'PRIVATE' } } }, { status });
}

function open(address: string, respond: (view: keyof typeof samples) => Response | Promise<Response>) {
  window.history.replaceState(null, '', address);
  const reads: string[] = [];
  const posts: [string, unknown][] = [];
  vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (init?.method === 'POST') {
      posts.push([url, init.body]);
      return respond(url.split('/')[4] as keyof typeof samples);
    }
    reads.push(url);
    return Response.json(url === startup ? audit : BACKEND[url.split('?')[0]!] ?? {});
  }));
  render(<StrictMode><PreferencesProvider><BrowserRouter>
    <AuthenticationProvider><App /></AuthenticationProvider>
  </BrowserRouter></PreferencesProvider></StrictMode>);
  return { user: userEvent.setup(), reads, posts };
}

it.each(['Startup', 'Clock', 'Kernel', 'Packages'] as const)(
  'opens %s from Search, reads only on consent, and returns without replay', async label => {
    const { user, reads, posts } = open('/system?type=timer', view => Response.json(samples[view]));
    await screen.findByLabelText('Unit type');
    const expected: [string, undefined][] = [];
    const view = label.toLowerCase() as 'startup' | keyof typeof samples;
    await user.keyboard('{Control>}k{/Control}');
    await user.type(await screen.findByRole('combobox', { name: /search/i }), label);
    expect(await screen.findByRole('option', { name: `Open System view ${label}`, selected: true })).toBeVisible();
    await user.keyboard('{Enter}');
    expect(window.location.search).toBe(`?view=${view}`);
    expect(screen.getByRole('link', { name: label })).toHaveAttribute('aria-current', 'page');
    await user.click(screen.getByRole('button', { name: /Re-read stored records/ }));
    expect(posts).toEqual(expected);
    if (view === 'startup') {
      await screen.findByText('No saved unit inventory');
      expect(reads).toContain(startup);
    } else {
      const observe = screen.getByRole('button', { name: `Observe ${view}` });
      observe.focus();
      await user.keyboard('{Enter}');
      await screen.findByText(markers[view]);
      expected.push([`/api/v1/system/${view}/observe`, undefined]);
      await user.click(screen.getByRole('button', { name: /Re-read stored records/ }));
    }
    expect(posts).toEqual(expected);
    act(() => window.history.back());
    await waitFor(() => expect(window.location.search).toBe('?type=timer'));
    expect(await screen.findByLabelText('Unit type')).toHaveValue('timer');
    for (const marker of Object.values(markers)) expect(screen.queryByText(marker)).toBeNull();
    expect(posts).toEqual(expected);
  });

it('drops an in-flight sample across tabs and Back, and starts the next read empty', async () => {
  let finish!: (response: Response) => void;
  const pending = new Promise<Response>(resolve => { finish = resolve; });
  const { user, posts } = open('/system?view=clock&type=service', () => pending);
  await user.click(await screen.findByRole('button', { name: 'Observe clock' }));
  expect(window.location.search).toBe('?view=clock');
  expect(screen.getByRole('button', { name: 'Observing clock…' })).toBeDisabled();
  await user.click(screen.getByRole('link', { name: 'Kernel' }));
  await act(async () => finish(Response.json(clock)));
  expect(screen.queryByText(markers.clock)).toBeNull();
  act(() => window.history.back());
  await screen.findByRole('button', { name: 'Observe clock' });
  expect(screen.queryByText(markers.clock)).toBeNull();
  expect(posts).toEqual([['/api/v1/system/clock/observe', undefined]]);
});

it.each(['clock', 'kernel', 'packages'] as const)('clears %s evidence on agent refusal, not a login failure', async view => {
  const replies = [Response.json(samples[view]), failure(503, 'system_busy'),
    failure(502, 'unauthorized_peer'), Response.json(samples[view])];
  const { user, posts } = open(`/system?view=${view}`, () => replies.shift()!);
  const button = await screen.findByRole('button', { name: `Observe ${view}` });
  await user.click(button);
  await screen.findByText(markers[view]);
  await user.click(button);
  expect(await screen.findByRole('alert')).toHaveTextContent('still running');
  expect(screen.getByText(/Earlier result/)).toBeVisible();
  expect(screen.getByText(markers[view])).toBeVisible();
  await user.click(button);
  const alert = await screen.findByRole('alert');
  expect(alert).toHaveTextContent('agent refused the backend connection');
  expect(alert).not.toHaveTextContent(/session|sign in|PRIVATE/i);
  expect(document.body).not.toHaveTextContent(/Earlier inventory|PRIVATE|Reboot requested/);
  expect(screen.queryByText(markers[view])).toBeNull();
  await user.click(button);
  await screen.findByText(markers[view]);
  expect(posts).toHaveLength(4);
});

it('distinguishes busy, timeout and unsupported without displaying server text or retrying', async () => {
  const replies = [Response.json(kernel), failure(503, 'system_busy'), failure(504, 'timeout'), failure(503, 'unsupported_method')];
  const { user, posts } = open('/system?view=kernel', () => replies.shift()!);
  const button = await screen.findByRole('button', { name: 'Observe kernel' });
  await user.click(button);
  await screen.findByText(markers.kernel);
  for (const message of [/still running/, /timed out/, /does not support/]) {
    await user.click(button);
    expect(await screen.findByRole('alert')).toHaveTextContent(message);
    expect(document.body).not.toHaveTextContent('PRIVATE');
    if (replies.length) expect(screen.getByText(/Earlier result/).parentElement).toHaveTextContent('04:05:06 UTC');
  }
  expect(screen.queryByText(markers.kernel)).toBeNull();
  expect(posts).toHaveLength(4);
});

it('keeps earlier data on an ordinary 502 but not on an Origin refusal', async () => {
  const replies = [Response.json(clock), failure(502, 'provider_error'), failure(403, 'origin_not_allowed')];
  const { user } = open('/system?view=clock', () => replies.shift()!);
  const button = await screen.findByRole('button', { name: 'Observe clock' });
  await user.click(button);
  await screen.findByText(markers.clock);
  await user.click(button);
  expect(await screen.findByRole('alert')).toHaveTextContent('observation failed');
  expect(screen.getByText(/Earlier result/)).toBeVisible();
  expect(screen.getByText(markers.clock)).toBeVisible();
  await user.click(button);
  expect(await screen.findByRole('alert')).toHaveTextContent('console address');
  expect(screen.queryByText(markers.clock)).toBeNull();
  expect(document.body).not.toHaveTextContent('PRIVATE');
});
