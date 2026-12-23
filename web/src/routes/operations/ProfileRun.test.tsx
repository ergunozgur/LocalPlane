// @vitest-environment-options {"url":"https://192.0.2.20:8443/operations/runs/run_test?ignored=1#fragment"}
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { ApiError } from '@/api/client';
import { endpoints } from '@/api/endpoints';
import type { ProfileStatus, Run } from '@/api/types';
import runFixture from '@/test/fixtures/systemd-run.json';
import { ProfileRun } from './ProfileRun';

const run = { ...runFixture, run_id: 'run_test', change_id: null, object_name: 'eth0' } as unknown as Run;
const preview: ProfileStatus = {
  run_id: run.run_id, change_id: null, preview_id: run.preview.preview_id,
  preview_digest: run.preview.preview_digest, object_id: run.object_id, interface: 'eth0', profile_uuid: 'uuid',
  prior_saved_version: '22', prior_applied_version: '9',
  prior: { method: 'auto', metric: -1, address: null, gateway: null, dns: [], manual_dns: false },
  requested: { method: 'manual', metric: 77, address: '192.0.2.4/24', gateway: '192.0.2.1', dns: ['192.0.2.53'], manual_dns: true },
  ownership_gaps: ['docker.networks'], state: 'preview', result: null, reason: null, locked: false,
  plan_expires_at: new Date(Date.now() + 60000).toISOString(), checkpoint_expires_at: null,
  seconds_left: null, blocker: null, review_token: 'apply-token',
};
const held: ProfileStatus = { ...preview, state: 'guarded', change_id: 'chg_exact', result: 'in_flight',
  checkpoint_expires_at: preview.plan_expires_at, seconds_left: 43, locked: true, review_token: 'keep-token' };
const show = () => render(<MemoryRouter><ProfileRun run={run} /></MemoryRouter>);
const destination = 'https://192.0.2.4:8443/operations/runs/run_test';
const reconnect = { name: 'Reconnect to 192.0.2.4' };
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); sessionStorage.clear(); });

it('hands keyboard focus to the same Run without waiting for Apply or probing the new address', async () => {
  const user = userEvent.setup();
  const read = vi.spyOn(endpoints, 'profileStatus').mockResolvedValue(preview);
  const apply = vi.spyOn(endpoints, 'applyProfile').mockReturnValue(new Promise<ProfileStatus>(() => {}));
  const keep = vi.spyOn(endpoints, 'keepProfile');
  show();
  const button = await screen.findByRole('button', { name: 'Apply static IPv4' });
  expect(screen.getByRole('link', { name: destination })).toHaveAttribute('href', destination);
  button.focus();
  await user.keyboard('{Enter}');
  const link = screen.getByRole('link', reconnect);
  expect(link).toHaveFocus();
  expect(link).toHaveAttribute('href', destination);
  expect(link).not.toHaveAttribute('target');
  expect(screen.getAllByRole('link').filter(a => a.getAttribute('href') === destination)).toEqual([link]);
  expect(screen.getByText(destination)).toBeVisible();
  expect(screen.getByText(/No reply yet/)).toBeVisible();
  expect(screen.getByText(/original 60 s window/)).toBeVisible();
  expect(screen.getByText(/try the link again/)).toBeVisible();
  expect(screen.queryByText(/preview|Plan expires|s left|Kept\./i)).not.toBeInTheDocument();
  expect(screen.queryByRole('button', { name: /Apply|Keep/ })).not.toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Refresh Run' })).toBeDisabled();
  fireEvent(window, new Event('pageshow'));
  expect(read).toHaveBeenCalledTimes(1);
  expect(apply).toHaveBeenCalledTimes(1);
  expect(keep).not.toHaveBeenCalled();
});

it('drops the handoff on a mismatched Run even when the Apply reply was lost', async () => {
  vi.spyOn(endpoints, 'profileStatus').mockResolvedValueOnce(preview)
    .mockResolvedValue({ ...held, run_id: 'run_other', review_token: null });
  vi.spyOn(endpoints, 'applyProfile').mockRejectedValue(new Error('lost'));
  show();
  fireEvent.click(await screen.findByRole('button', { name: 'Apply static IPv4' }));
  expect(await screen.findByText('Run or Change mismatch.')).toBeVisible();
  expect(screen.queryByRole('link', { name: /Reconnect|https:/ })).not.toBeInTheDocument();
  expect(screen.queryByRole('button', { name: /Apply|Keep/ })).not.toBeInTheDocument();
});

it('keeps the Run destination if the old address disappears while arming', async () => {
  vi.spyOn(endpoints, 'profileStatus').mockResolvedValueOnce(preview)
    .mockResolvedValueOnce({ ...preview, state: 'arming', locked: true, review_token: null })
    .mockRejectedValue(new Error('offline'));
  vi.spyOn(endpoints, 'applyProfile').mockRejectedValue(new Error('lost'));
  show();
  fireEvent.click(await screen.findByRole('button', { name: 'Apply static IPv4' }));
  expect(await screen.findByText(/arming · write lock held/)).toBeVisible();
  fireEvent.click(screen.getByRole('button', { name: 'Refresh Run' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('offline');
  expect(screen.getByRole('link', reconnect)).toHaveAttribute('href', destination);
  expect(screen.getByText(destination)).toBeVisible();
});

it.each(['failed', 'recovery_required'])('retains the %s Apply response when readback fails', async state => {
  vi.spyOn(endpoints, 'profileStatus').mockResolvedValueOnce(preview).mockRejectedValue(new Error('offline'));
  vi.spyOn(endpoints, 'applyProfile').mockResolvedValue({ ...held, state, result: state,
    reason: 'profile_unproven', review_token: null, seconds_left: null });
  show();
  fireEvent.click(await screen.findByRole('button', { name: 'Apply static IPv4' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('offline');
  expect(screen.getByText(`Earlier record · ${state.replace('_', ' ')} · write lock held`)).toBeVisible();
  expect(screen.getByRole('link', { name: /chg_exact/ })).toHaveAttribute('href', '/operations/changes/chg_exact');
  expect(screen.queryByRole('link', reconnect)).not.toBeInTheDocument();
  expect(screen.queryByRole('button', { name: /Apply|Keep/ })).not.toBeInTheDocument();
});

it('does not reopen an expired guard from an Apply reply when the old address goes offline', async () => {
  vi.spyOn(endpoints, 'profileStatus').mockResolvedValueOnce(preview).mockRejectedValue(new Error('offline'));
  vi.spyOn(endpoints, 'applyProfile').mockResolvedValue({ ...held, review_token: null, seconds_left: 0,
    blocker: 'Keep window closed. Restoration has not been verified.' });
  show();
  fireEvent.click(await screen.findByRole('button', { name: 'Apply static IPv4' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('offline');
  expect(screen.getByText(/Keep window closed/)).toBeVisible();
  expect(screen.queryByRole('link', reconnect)).not.toBeInTheDocument();
  expect(screen.queryByRole('button', { name: /Apply|Keep/ })).not.toBeInTheDocument();
});

it('retains the link after loss of Apply and readback, then follows the actual guard and recovery hold', async () => {
  vi.spyOn(endpoints, 'profileStatus').mockResolvedValueOnce(preview).mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce({ ...held, review_token: null, blocker: 'Reconnect after Apply.' })
    .mockResolvedValue({ ...held, state: 'recovery_required', result: 'recovery_required',
      reason: 'guard_unreachable', review_token: null, seconds_left: null });
  const apply = vi.spyOn(endpoints, 'applyProfile').mockRejectedValue(new Error('lost'));
  show();
  fireEvent.click(await screen.findByRole('button', { name: 'Apply static IPv4' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('offline');
  expect(screen.getByText(/Reply not confirmed/)).toBeVisible();
  expect(screen.getByRole('link', reconnect)).toHaveAttribute('href', destination);
  const refresh = screen.getByRole('button', { name: 'Refresh Run' });
  fireEvent.click(refresh);
  expect(await screen.findByText('Reconnect after Apply.')).toBeVisible();
  expect(screen.getByRole('link', reconnect)).toHaveAttribute('href', destination);
  expect(screen.getByText(/43 s left/)).toBeVisible();
  fireEvent.click(refresh);
  expect(await screen.findByText(/guard unreachable/)).toBeVisible();
  expect(screen.getByText(/write lock held/)).toBeVisible();
  expect(screen.queryByRole('link', reconnect)).not.toBeInTheDocument();
  expect(screen.queryByRole('button', { name: /Apply|Keep/ })).not.toBeInTheDocument();
  expect(apply).toHaveBeenCalledTimes(1);
});

it('keeps an explicit refusal and failed settlement visible without suggesting reconnect', async () => {
  vi.spyOn(endpoints, 'profileStatus').mockResolvedValueOnce(preview)
    .mockResolvedValue({ ...held, state: 'failed', result: 'failed', review_token: null });
  vi.spyOn(endpoints, 'applyProfile').mockRejectedValue(new ApiError({
    kind: 'backend', status: 409, message: 'Route changed.', path: '/profile-apply',
  }));
  show();
  fireEvent.click(await screen.findByRole('button', { name: 'Apply static IPv4' }));
  expect(await screen.findByText(/Apply failed\. The write lock remains/)).toBeVisible();
  expect(screen.getByRole('alert')).toHaveTextContent('Request refused · Route changed.');
  expect(screen.queryByRole('link', reconnect)).not.toBeInTheDocument();
});

it('moves focus to a refusal instead of leaving a stale reconnect action or a competing status', async () => {
  vi.spyOn(endpoints, 'profileStatus').mockResolvedValue(preview);
  vi.spyOn(endpoints, 'applyProfile').mockRejectedValue(new ApiError({
    kind: 'backend', status: 403, message: 'Access denied.', path: '/profile-apply',
  }));
  show();
  fireEvent.click(await screen.findByRole('button', { name: 'Apply static IPv4' }));
  expect(await screen.findByRole('alert')).toHaveFocus();
  expect(screen.getByRole('alert')).toHaveTextContent('Request refused · Access denied.');
  expect(screen.queryByText(/Already requested/)).not.toBeInTheDocument();
  expect(screen.queryByRole('link', reconnect)).not.toBeInTheDocument();
  expect(screen.queryByRole('button', { name: /Apply|Keep/ })).not.toBeInTheDocument();
});

it('does not link back to the current address when the connection is too old for Keep', async () => {
  vi.spyOn(endpoints, 'profileStatus').mockResolvedValue({ ...held, review_token: null,
    requested: { ...held.requested, address: '192.0.2.20/24' }, blocker: 'Reconnect after Apply.' });
  show();
  expect(await screen.findByText('Reconnect after Apply.')).toBeVisible();
  expect(screen.queryByRole('link', { name: /Reconnect|https:/ })).not.toBeInTheDocument();
  expect(screen.queryByRole('button', { name: /Keep/ })).not.toBeInTheDocument();
});

it('provides an exact reconnect link before Apply and reconciles each lost reply with reads only', async () => {
  const read = vi.spyOn(endpoints, 'profileStatus').mockResolvedValueOnce(preview).mockResolvedValueOnce(held)
    .mockResolvedValue({ ...held, state: 'succeeded', result: 'succeeded', locked: false, review_token: null });
  const apply = vi.spyOn(endpoints, 'applyProfile').mockRejectedValue(new Error('lost'));
  const keep = vi.spyOn(endpoints, 'keepProfile').mockRejectedValue(new Error('lost'));
  show();
  const button = await screen.findByRole('button', { name: 'Apply static IPv4' });
  const url = new URL(screen.getByRole('link', { name: /https:/ }).getAttribute('href')!);
  expect(url.hostname).toBe('192.0.2.4');
  expect(url.pathname).toBe('/operations/runs/run_test');
  expect(url.search).toBe('');
  expect(screen.getByText(/docker.networks/)).toBeVisible();
  expect(screen.getByText(/Saved v22 · applied v9/)).toBeVisible();
  fireEvent.click(button);
  const confirm = await screen.findByRole('button', { name: 'Keep this Change' });
  expect(screen.queryByRole('link', reconnect)).not.toBeInTheDocument();
  expect(screen.getByText(/43 s left/)).toBeVisible();
  expect(screen.getByRole('link', { name: /chg_exact/ })).toHaveAttribute('href', '/operations/changes/chg_exact');
  fireEvent.click(confirm);
  expect(await screen.findByText(/Kept\./)).toBeVisible();
  expect(keep).toHaveBeenCalledWith(run.run_id, { accept_outcomes: true, preview_id: held.preview_id,
    change_id: held.change_id, expected_preview_digest: held.preview_digest, review_token: held.review_token });
  expect(read).toHaveBeenCalledTimes(3);
  expect(keep).toHaveBeenCalledTimes(1);
  expect(apply).toHaveBeenCalledTimes(1);
});

it('drops Keep on tab return and never infers restoration from expiry', async () => {
  const read = vi.spyOn(endpoints, 'profileStatus').mockResolvedValueOnce(held)
    .mockResolvedValue({ ...held, seconds_left: 0, review_token: null, blocker: 'Restoration not verified.' });
  show();
  await screen.findByRole('button', { name: 'Keep this Change' });
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
  fireEvent(document, new Event('visibilitychange'));
  expect(screen.queryByRole('button', { name: 'Keep this Change' })).not.toBeInTheDocument();
  hidden.mockReturnValue(false);
  fireEvent(document, new Event('visibilitychange'));
  expect(await screen.findByText('Restoration not verified.')).toBeVisible();
  expect(screen.queryByRole('link', reconnect)).not.toBeInTheDocument();
  expect(read).toHaveBeenCalledTimes(2);
  expect(screen.queryByText(/Kept\./)).not.toBeInTheDocument();
});

it('refuses another Change and retains the no-replay rule after a remount', async () => {
  vi.spyOn(endpoints, 'profileStatus').mockResolvedValueOnce(held)
    .mockResolvedValueOnce({ ...held, change_id: 'other' }).mockResolvedValue(held);
  const keep = vi.spyOn(endpoints, 'keepProfile').mockRejectedValue(new Error('lost'));
  const view = show();
  fireEvent.click(await screen.findByRole('button', { name: 'Keep this Change' }));
  expect(await screen.findByText('Run or Change mismatch.')).toBeVisible();
  view.unmount();
  show();
  await waitFor(() => expect(screen.getByText(/Already requested/)).toBeVisible());
  expect(screen.queryByRole('button', { name: 'Keep this Change' })).not.toBeInTheDocument();
  expect(keep).toHaveBeenCalledTimes(1);
});
