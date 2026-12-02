import { describe, expect, it, vi } from 'vitest';
import { createEntry, entryKey } from './journal';
import { authRedirectUri, CloudError, GRAPH_URL, GraphDrive } from './onedrive';
import type { SyncChange } from './types';

const response = (data: unknown, status = 200, headers?: HeadersInit) => new Response(JSON.stringify(data), { status, headers });
const signal = () => new AbortController().signal;
const change = (): SyncChange => {
  const entry = createEntry([], 'daily');
  return { version: 1, id: crypto.randomUUID(), key: entryKey(entry), kind: 'put', modifiedAt: entry.updatedAt, entry };
};

describe('Microsoft Graph transport', () => {
  it('paginates the app folder and rejects foreign next links before sending tokens', async () => {
    const c = change();
    const fetcher = vi.fn().mockResolvedValueOnce(response({ id: 'app-root', folder: {} }))
      .mockResolvedValueOnce(response({ value: [{ id: 'file', name: `little-days-${c.id}.json`, file: {} }], '@odata.nextLink': `${GRAPH_URL}/next` }))
      .mockResolvedValueOnce(response({ value: [], '@odata.nextLink': 'https://attacker.example/steal' }));
    const drive = new GraphDrive(async () => 'token', GRAPH_URL, fetcher);
    await expect(drive.list(signal())).rejects.toThrow(/不可信/);
    expect(fetcher).toHaveBeenCalledTimes(3);
    expect(fetcher.mock.calls.every(([url]) => url.startsWith(GRAPH_URL))).toBe(true);
  });

  it('downloads from a preauthenticated URL without sending the Graph token', async () => {
    const c = change();
    const url = 'https://files.1drv.com/test-download';
    const fetcher = vi.fn().mockResolvedValueOnce(response({ id: 'file', '@microsoft.graph.downloadUrl': url }))
      .mockResolvedValueOnce(response(c));
    const drive = new GraphDrive(async () => 'private-token', GRAPH_URL, fetcher);
    expect(await drive.read({ id: 'file', changeId: c.id }, signal())).toEqual(c);
    expect(fetcher.mock.calls[0][1].headers.Authorization).toBe('Bearer private-token');
    expect(fetcher.mock.calls[1][1].headers).toBeUndefined();
    expect(fetcher.mock.calls[1][1].credentials).toBe('omit');
    expect(fetcher.mock.calls[0][0]).not.toContain('/content');
  });

  it('writes an immutable filename with only the validated diary payload', async () => {
    const c = change();
    const fetcher = vi.fn().mockResolvedValueOnce(response({ id: 'folder/id', folder: {} })).mockResolvedValueOnce(response({ id: 'file' }, 201));
    const drive = new GraphDrive(async () => 'token', GRAPH_URL, fetcher);
    await drive.write(c, signal());
    expect(fetcher.mock.calls[1][0]).toBe(`${GRAPH_URL}/me/drive/items/folder%2Fid:/little-days-${c.id}.json:/content`);
    expect(fetcher.mock.calls[1][1].method).toBe('PUT');
    expect(JSON.parse(fetcher.mock.calls[1][1].body)).toEqual(c);
  });

  it.each([401, 403])('requires user login for status %s without opening an automatic popup', async status => {
    const fetcher = vi.fn().mockResolvedValue(response({}, status));
    const drive = new GraphDrive(async () => 'token', GRAPH_URL, fetcher);
    await expect(drive.list(signal())).rejects.toMatchObject({ loginRequired: true });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('honors rate-limit retry timing', async () => {
    const fetcher = vi.fn().mockResolvedValue(response({}, 429, { 'Retry-After': '120' }));
    const drive = new GraphDrive(async () => 'token', GRAPH_URL, fetcher);
    await expect(drive.list(signal())).rejects.toMatchObject({ retryAfter: 120 });
  });

  it('rejects corrupt or unsupported file content and insecure download URLs', async () => {
    const fetcher = vi.fn().mockResolvedValueOnce(response({ '@microsoft.graph.downloadUrl': 'https://files.1drv.com/data' }))
      .mockResolvedValueOnce(new Response('{broken'))
      .mockResolvedValueOnce(response({ '@microsoft.graph.downloadUrl': 'http://attacker.example/data' }));
    const drive = new GraphDrive(async () => 'token', GRAPH_URL, fetcher);
    const file = { id: 'file', changeId: crypto.randomUUID() };
    await expect(drive.read(file, signal())).rejects.toThrow(/损坏/);
    await expect(drive.read(file, signal())).rejects.toThrow(/不安全/);
    expect(fetcher).toHaveBeenCalledTimes(3);
  });

  it('times out a stalled request and preserves cancellation distinctly', async () => {
    const fetcher = vi.fn((_url, init) => new Promise<Response>((_resolve, reject) => {
      init.signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
    }));
    const drive = new GraphDrive(async () => 'token', GRAPH_URL, fetcher, 5);
    await expect(drive.list(signal())).rejects.toThrow(/超时/);
    const controller = new AbortController();
    controller.abort(new DOMException('Account changed', 'AbortError'));
    await expect(drive.list(controller.signal)).rejects.toThrow(/Account changed/);
  });

  it('places the callback within the current deployment directory', () => {
    expect(authRedirectUri()).toBe(new URL('auth.html', new URL('.', window.location.href)).href);
    expect(new CloudError('Expired', true).loginRequired).toBe(true);
  });
});
