import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ContainerLogPanel } from './ContainerLogPanel';
import { refreshAll } from '@/hooks/useResource';
import { urlOf } from '@/test/backend';

afterEach(() => vi.unstubAllGlobals());

const containerId = 'a'.repeat(64);
const otherId = 'b'.repeat(64);
const target = { objectId: 'obj_ct', containerId };

function socketRefusal(errno: number): Response {
  return Response.json({
    error: { code: 'agent_unavailable', message: 'private socket error', detail: { errno } },
  }, { status: 503 });
}

function logsResponse(message: string, fields: Record<string, unknown> = {}): Response {
  return new Response(
    JSON.stringify({
      object_id: 'obj_ct',
      container_id: containerId,
      source: 'docker.container.logs',
      line_count: 1,
      requested_lines: 50,
      read_at: '2026-08-27T21:47:01Z',
      truncated: false,
      line_limit: 2000,
      byte_limit: 1048576,
      lines: [{ timestamp: '2026-08-27T21:47:00Z', stream: 'stdout', message }],
      ...fields,
    }),
    { status: 200 },
  );
}

function logCalls(fetchMock: ReturnType<typeof vi.fn>): string[] {
  return fetchMock.mock.calls
    .filter((call) => {
      const [input, init] = call as [RequestInfo | URL, RequestInit | undefined];
      const path = urlOf(input);
      return path.startsWith('/api/v1/docker/containers/') && path.endsWith('/logs') && init?.method === 'POST';
    })
    .map((call) => urlOf((call as [RequestInfo | URL])[0]));
}

describe('ContainerLogPanel', () => {
  it('does not read logs until the operator opens the panel', () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify({})));
    vi.stubGlobal('fetch', fetchMock);
    render(<ContainerLogPanel {...target} />);

    expect(screen.getByRole('button', { name: /Read recent logs/i })).toBeInTheDocument();
    expect(logCalls(fetchMock)).toHaveLength(0);
  });

  it('reads logs once when opened and does not re-read on global refreshAll', async () => {
    const fetchMock = vi.fn<typeof fetch>((input, init) => {
      const path = urlOf(input);
      if (path === '/api/v1/docker/containers/obj_ct/logs' && init?.method === 'POST') {
        return Promise.resolve(logsResponse('hello'));
      }
      return Promise.resolve(new Response(JSON.stringify({}), { status: 404 }));
    });
    vi.stubGlobal('fetch', fetchMock);
    render(<ContainerLogPanel {...target} />);

    fireEvent.click(screen.getByRole('button', { name: /Read recent logs/i }));
    expect(await screen.findByText('hello')).toBeInTheDocument();
    expect(logCalls(fetchMock)).toHaveLength(1);

    act(() => refreshAll());
    await waitFor(() => expect(logCalls(fetchMock)).toHaveLength(1));
  });

  it('does not carry open logs or tail across object identity', async () => {
    const fetchMock = vi.fn<typeof fetch>((input, init) => {
      const path = urlOf(input);
      if (path === '/api/v1/docker/containers/obj_a/logs' && init?.method === 'POST') {
        return Promise.resolve(logsResponse('hello-A', { object_id: 'obj_a' }));
      }
      if (path === '/api/v1/docker/containers/obj_b/logs' && init?.method === 'POST') {
        return Promise.resolve(logsResponse('hello-B', { object_id: 'obj_b', container_id: otherId }));
      }
      return Promise.resolve(new Response(JSON.stringify({}), { status: 404 }));
    });
    vi.stubGlobal('fetch', fetchMock);
    const { rerender } = render(<ContainerLogPanel objectId="obj_a" containerId={containerId} />);

    fireEvent.click(screen.getByRole('button', { name: /Read recent logs/i }));
    expect(await screen.findByText('hello-A')).toBeInTheDocument();
    expect(logCalls(fetchMock)).toHaveLength(1);

    rerender(<ContainerLogPanel objectId="obj_b" containerId={otherId} />);
    expect(screen.queryByText('hello-A')).not.toBeInTheDocument();
    expect(screen.queryByText('hello-B')).not.toBeInTheDocument();
    expect(logCalls(fetchMock)).toHaveLength(1);

    fireEvent.click(screen.getByRole('button', { name: /Read recent logs/i }));
    expect(await screen.findByText('hello-B')).toBeInTheDocument();
    expect(logCalls(fetchMock)).toHaveLength(2);
  });

  it('filters only literal messages and reported streams without implying a complete tail', async () => {
    const user = userEvent.setup();
    const lines = [
      { timestamp: '2026-08-27T21:47:00.123Z', stream: 'stderr', message: 'A.* <img onerror=x>' },
      { timestamp: null, stream: 'unknown', message: 'aZZ' },
      { timestamp: null, stream: 'stdout', message: 'a.* \x1b[31mred' },
    ];
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(logsResponse('', { lines, line_count: 3, truncated: true }));
    vi.stubGlobal('fetch', fetchMock);
    const view = render(<ContainerLogPanel {...target} />);
    await user.click(screen.getByText('Read recent logs'));
    const text = await screen.findByRole('textbox', { name: 'Filter messages' });
    const stream = screen.getByRole('combobox', { name: 'Stream' });
    await user.type(text, 'a.*');
    expect(screen.getByText(/2 of 3 shown/)).toBeVisible();
    expect(view.container.querySelector('img')).toBeNull();
    expect(screen.getByTitle(lines[0]!.timestamp!)).toBeVisible();
    expect(screen.getByText(lines[2]!.message)).toBeVisible();
    await user.selectOptions(stream, 'unknown');
    expect(screen.getByText(/0 of 3 shown.*No matches in this excerpt/)).toBeVisible();
    expect(screen.getByText(/Truncated at the 1048576 byte limit/)).toBeVisible();
    expect(screen.getByText(/requested 50.*not full history/)).toBeVisible();
    expect(screen.queryByText('No output')).toBeNull();
    await user.click(screen.getByText('Clear filters'));
    expect(text).toHaveValue('');
    expect(stream).toHaveValue('');
    expect([...view.container.querySelectorAll('pre > span')].map(line => line.lastChild?.textContent))
      .toEqual(lines.map(line => line.message));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith('/api/v1/docker/containers/obj_ct/logs?tail=50',
      expect.objectContaining({ method: 'POST' }));
  });

  it('labels earlier results through interruption and replaces them on a deliberate retry', async () => {
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(logsResponse('before'))
      .mockRejectedValueOnce(new Error('private network error'))
      .mockResolvedValueOnce(logsResponse('', { requested_lines: 200, lines: [], line_count: 0 }));
    vi.stubGlobal('fetch', fetchMock);
    render(<ContainerLogPanel {...target} />);
    fireEvent.click(screen.getByText('Read recent logs'));
    fireEvent.change(await screen.findByRole('textbox'), { target: { value: 'before' } });
    fireEvent.change(screen.getByLabelText('Lines to read'), { target: { value: '200' } });
    expect(screen.getByText('Earlier result')).toBeVisible();
    expect(await screen.findByRole('alert')).toHaveTextContent('Read interrupted');
    expect(screen.getByText(new RegExp(`Container ${containerId} · read .*2026.*requested 50`))).toBeVisible();
    expect(screen.getByText('before')).toBeVisible();
    expect(screen.queryByText(/private network error/)).toBeNull();
    fireEvent.click(screen.getByText('Try again'));
    expect(await screen.findByText('No output')).toBeVisible();
    expect(screen.queryByText('Earlier result')).toBeNull();
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual(
      [50, 200, 200].map(tail => `/api/v1/docker/containers/obj_ct/logs?tail=${tail}`),
    );
  });

  it('distinguishes a client deadline from caller cancellation and keeps the filtered earlier result', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValueOnce(logsResponse('before'))
      .mockRejectedValueOnce(new DOMException('Deadline', 'AbortError'));
    vi.stubGlobal('fetch', fetchMock);
    render(<ContainerLogPanel {...target} />);
    fireEvent.click(screen.getByText('Read recent logs'));
    fireEvent.change(await screen.findByRole('textbox'), { target: { value: 'before' } });
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(AbortSignal.abort());
    try {
      fireEvent.click(screen.getByText('Read again'));
      expect(await screen.findByRole('alert')).toHaveTextContent('Read interrupted');
      expect(fetchMock.mock.calls[1]?.[1]?.signal?.aborted).toBe(true);
      expect(screen.getByText('Earlier result')).toBeVisible();
      expect(screen.getByText('before')).toBeVisible();
      expect(screen.getByRole('textbox')).toHaveValue('before');
    } finally {
      timeout.mockRestore();
    }
  });

  it('shows a selected stream that disappeared on reread and resets after an empty excerpt', async () => {
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(logsResponse('before'))
      .mockResolvedValueOnce(logsResponse('', { lines: [{ timestamp: null, stream: 'stderr', message: 'after' }] }))
      .mockResolvedValueOnce(logsResponse('', { line_count: 0, lines: [] }))
      .mockResolvedValueOnce(logsResponse('fresh'));
    vi.stubGlobal('fetch', fetchMock);
    render(<ContainerLogPanel {...target} />);
    fireEvent.click(screen.getByText('Read recent logs'));
    fireEvent.change(await screen.findByLabelText('Stream'), { target: { value: 'stdout' } });
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'before ' } });
    expect(screen.getByText(/Includes leading or trailing spaces/)).toBeVisible();
    act(() => refreshAll());
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('textbox')).toHaveValue('before ');
    fireEvent.click(screen.getByText('Read again'));
    expect(await screen.findByDisplayValue('stdout (not in excerpt)')).toBeVisible();
    expect(screen.getByText(/0 of 1 shown/)).toBeVisible();
    fireEvent.click(screen.getByText('Read again'));
    await screen.findByText('No output');
    fireEvent.click(screen.getByText('Read again'));
    expect(await screen.findByText('fresh')).toBeVisible();
    expect(screen.getByRole('textbox')).toHaveValue('');
    expect(screen.getByLabelText('Stream')).toHaveValue('');
  });

  it.each([
    ['access loss', () => new Response('private refusal', { status: 403 })],
    ['peer refusal', () => Response.json({ error: { code: 'unauthorized_peer' } }, { status: 502 })],
    ['agent socket EACCES', () => socketRefusal(13)],
    ['agent socket EPERM', () => socketRefusal(1)],
    ['object mismatch', () => logsResponse('wrong', { object_id: 'other' })],
    ['container mismatch', () => logsResponse('wrong', { container_id: otherId })],
    ['wrong tail', () => logsResponse('wrong', { requested_lines: 500 })],
    ['malformed lines', () => logsResponse('wrong', { lines: [null] })],
  ] as const)('drops private lines and filters after %s, even on a later read', async (_, next) => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValueOnce(logsResponse('private'))
      .mockResolvedValueOnce(next()).mockResolvedValueOnce(next()).mockResolvedValueOnce(logsResponse('fresh'));
    vi.stubGlobal('fetch', fetchMock);
    render(<ContainerLogPanel {...target} />);
    fireEvent.click(screen.getByText('Read recent logs'));
    fireEvent.change(await screen.findByRole('textbox'), { target: { value: 'private' } });
    // Discarding the excerpt must not let a repeated mismatch become the new identity.
    for (let attempt = 0; attempt < 2; attempt++) {
      fireEvent.click(screen.getByText('Read again'));
      await screen.findByRole('alert');
      expect(screen.queryByText(/private|wrong/)).toBeNull();
      expect(screen.queryByRole('textbox')).toBeNull();
    }
    fireEvent.click(screen.getByText('Read again'));
    expect(await screen.findByText('fresh')).toBeVisible();
    expect(screen.getByRole('textbox')).toHaveValue('');
  });

  it('resets the excerpt, filters and tail when only the selected Docker ID changes', async () => {
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(logsResponse('first'))
      .mockResolvedValueOnce(logsResponse('private', { requested_lines: 200 }))
      .mockResolvedValueOnce(logsResponse('replacement', { container_id: otherId }));
    vi.stubGlobal('fetch', fetchMock);
    const view = render(<ContainerLogPanel {...target} />);
    fireEvent.click(screen.getByText('Read recent logs'));
    await screen.findByText('first');
    fireEvent.change(screen.getByLabelText('Lines to read'), { target: { value: '200' } });
    await screen.findByText('private');
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'private' } });
    view.rerender(<ContainerLogPanel objectId={target.objectId} containerId={otherId} />);
    expect(screen.queryByText('private')).toBeNull();
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    fireEvent.click(screen.getByText('Read recent logs'));
    expect(await screen.findByText('replacement')).toBeVisible();
    expect(screen.getByLabelText('Lines to read')).toHaveValue('50');
    expect(screen.getByRole('textbox')).toHaveValue('');
  });

  it('rejects late reads on a tail or target switch even when the caller provides no key', async () => {
    let first!: (response: Response) => void;
    let last!: (response: Response) => void;
    const fetchMock = vi.fn<typeof fetch>()
      .mockImplementationOnce(() => new Promise(resolve => { first = resolve; }))
      .mockResolvedValueOnce(logsResponse('second', { requested_lines: 500 }))
      .mockImplementationOnce(() => new Promise(resolve => { last = resolve; }));
    vi.stubGlobal('fetch', fetchMock);
    const view = render(<ContainerLogPanel {...target} />);
    fireEvent.click(screen.getByText('Read recent logs'));
    fireEvent.change(screen.getByLabelText('Lines to read'), { target: { value: '500' } });
    await screen.findByText('second');
    expect(fetchMock.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
    await act(async () => first(logsResponse('obsolete')));
    expect(screen.getByText('second')).toBeVisible();
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'second' } });
    fireEvent.click(screen.getByText('Read again'));
    view.rerender(<ContainerLogPanel objectId="other" containerId={containerId} />);
    expect(fetchMock.mock.calls[2]?.[1]?.signal?.aborted).toBe(true);
    await act(async () => last(logsResponse('late', { requested_lines: 500 })));
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(screen.getByText('Read recent logs')).toBeVisible();
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('does not claim no output for a truncated response without any decoded lines', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(logsResponse('', { lines: [], line_count: 0, truncated: true })));
    render(<ContainerLogPanel {...target} />);
    fireEvent.click(screen.getByText('Read recent logs'));
    expect(await screen.findByText('No lines available in truncated output')).toBeVisible();
    expect(screen.queryByText('No output')).toBeNull();
  });
});
