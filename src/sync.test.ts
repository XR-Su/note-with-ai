import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createEntry, ENTRIES_KEY, saveEntries } from './journal';
import { DiarySync, readSync, readSyncBackups, recoverSyncReplacement, SYNC_BACKUPS_KEY, SYNC_KEY } from './sync';
import { diarySnapshot } from './sync-format';
import type { SyncView } from './sync';
import type { Entry } from './types';

const TOKEN = `ld1_${'A'.repeat(43)}`;
const endpoint = 'https://sync.example.test/diary-sync';
beforeEach(() => { localStorage.clear(); });
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers(); });
function setup(remoteEntries?: Entry[], version = 1, dirty = true) {
  let entries = [createEntry([], 'daily')];
  entries[0].draft = 'Local unsent diary';
  saveEntries(localStorage, entries);
  localStorage.setItem(SYNC_KEY, JSON.stringify({ token: TOKEN, backend: 'x-data-center', version: 1, dirty, lastSyncedAt: '' }));
  let view: SyncView;
  const fetcher = vi.fn().mockImplementation(async () => new Response(JSON.stringify({ version, snapshot: diarySnapshot(remoteEntries || entries) })));
  const service = new DiarySync(localStorage, endpoint, { read: () => entries, canWrite: () => true, canReplace: () => true,
    replace: value => { entries = value; }, changed: value => { view = value; } }, fetcher);
  return { service, fetcher, entries: () => entries, view: () => view };
}
it('distinguishes offline, connection, and server errors and recovers on retry', async () => {
  const s = setup(undefined, 1, false);
  const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
  await s.service.sync();
  expect(s.view()).toMatchObject({ status: 'offline', message: expect.stringContaining('网络已断开') });
  expect(s.fetcher).not.toHaveBeenCalled();

  online.mockReturnValue(true);
  s.fetcher.mockRejectedValueOnce(new TypeError('Failed to fetch'));
  await s.service.sync();
  expect(s.view()).toMatchObject({ status: 'connection', message: expect.stringContaining('网络或服务连接异常') });

  s.fetcher.mockResolvedValueOnce(new Response('', { status: 503 }));
  await s.service.sync();
  expect(s.view()).toMatchObject({ status: 'error', message: expect.stringContaining('503') });
  expect(s.entries()[0].draft).toBe('Local unsent diary');
  await s.service.sync();
  expect(s.view().status).toBe('synced');
  s.service.dispose();
});
it('reports a timed out request as a connection problem', async () => {
  vi.useFakeTimers();
  const s = setup(undefined, 1, false);
  s.fetcher.mockImplementationOnce((_url, init) => new Promise((_resolve, reject) => {
    init.signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
  }));
  const pending = s.service.sync();
  await vi.advanceTimersByTimeAsync(20000);
  await pending;
  expect(s.view()).toMatchObject({ status: 'connection', message: expect.stringContaining('连接超时') });
  s.service.dispose();
});
it('classifies failed connections to an existing space without storing its token', async () => {
  const fetcher = vi.fn().mockRejectedValue(new TypeError('Failed to fetch'));
  let view!: SyncView;
  const service = new DiarySync(localStorage, endpoint, { read: () => [], canWrite: () => true, canReplace: () => true, replace: () => {}, changed: value => { view = value; } }, fetcher);
  await expect(service.connect(TOKEN)).rejects.toThrow('网络或服务连接异常');
  expect(view.status).toBe('connection');
  expect(readSync(localStorage)).toBeNull();
  service.dispose();
});
it('preserves credentials and local changes without requests while sync is paused', async () => {
  vi.useFakeTimers();
  const entries = [createEntry([], 'daily')]; saveEntries(localStorage, entries);
  localStorage.setItem(SYNC_KEY, JSON.stringify({ token: TOKEN, backend: 'x-data-center', version: 1, dirty: false, lastSyncedAt: '' }));
  const fetcher = vi.fn(); const replace = vi.fn(); let view!: SyncView;
  const service = new DiarySync(localStorage, '', { read: () => entries, canWrite: () => true, canReplace: () => true, replace, changed: value => { view = value; } }, fetcher);
  expect(view.status).toBe('disabled');
  entries[0].draft = 'Saved while paused'; saveEntries(localStorage, entries);
  service.markDirty(); await vi.advanceTimersByTimeAsync(3000); await service.sync();
  expect(fetcher).not.toHaveBeenCalled(); expect(replace).not.toHaveBeenCalled();
  expect(readSync(localStorage)).toMatchObject({ token: TOKEN, backend: 'x-data-center', version: 1, dirty: true });
  expect(JSON.parse(localStorage.getItem(ENTRIES_KEY)!)[0].draft).toBe('Saved while paused');
  expect(view.status).toBe('disabled'); service.dispose();
});
it('backs up local data before applying a newer cloud version when there are no local changes', async () => {
  const remote = [{ ...createEntry([], 'daily'), draft: 'Computer cloud diary' }];
  const s = setup(remote, 2, false); await s.service.sync();
  expect(s.entries()).toEqual(remote);
  expect(readSyncBackups(localStorage)[0].entries[0].draft).toBe('Local unsent diary');
  expect(readSync(localStorage)?.dirty).toBe(false);
  expect(s.view().status).toBe('backup');
  expect(s.fetcher).toHaveBeenCalledTimes(1);
  s.service.dispose();
});
it('binds the native fetch receiver for browsers that reject a class-instance receiver', async () => {
  const entries = [createEntry([], 'daily')]; saveEntries(localStorage, entries);
  localStorage.setItem(SYNC_KEY, JSON.stringify({ token: TOKEN, backend: 'x-data-center', version: 1, dirty: false, lastSyncedAt: '' }));
  vi.stubGlobal('fetch', function (this: unknown) {
    if (this !== globalThis) throw new TypeError('Illegal invocation');
    return Promise.resolve(new Response(JSON.stringify({ version: 1, snapshot: diarySnapshot(entries) })));
  });
  let view!: SyncView;
  const service = new DiarySync(localStorage, endpoint, { read: () => entries, canWrite: () => true, canReplace: () => true, replace: () => {}, changed: value => { view = value; } });
  await service.sync(); expect(view.status).toBe('synced'); service.dispose();
});
it('keeps local data and refuses replacement when backups cannot be saved', async () => {
  const s = setup([], 2, false);
  const original = Storage.prototype.setItem;
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key, value) {
    if (key === SYNC_BACKUPS_KEY) throw new DOMException('Quota', 'QuotaExceededError');
    return original.call(this, key, value);
  });
  await s.service.sync();
  expect(s.entries()[0].draft).toBe('Local unsent diary');
  expect(JSON.parse(localStorage.getItem(ENTRIES_KEY)!)[0].draft).toBe('Local unsent diary');
  expect(s.view().status).toBe('error');
  s.service.dispose();
});
it('rolls back both entries and sync state if metadata save fails after writing cloud entries', async () => {
  const s = setup([], 2);
  const before = localStorage.getItem(ENTRIES_KEY);
  const original = Storage.prototype.setItem;
  let failed = false;
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key, value) {
    if (key === SYNC_KEY && !failed) { failed = true; throw new DOMException('Quota'); }
    return original.call(this, key, value);
  });
  await s.service.sync();
  expect(localStorage.getItem(ENTRIES_KEY)).toBe(before);
  expect(readSync(localStorage)?.version).toBe(1);
  expect(s.entries()).toHaveLength(1); s.service.dispose();
});
it('rejects unknown cloud format and does not wipe local data', async () => {
  const s = setup();
  s.fetcher.mockResolvedValueOnce(new Response('{"version":2,"snapshot":{"version":77,"entries":[]}}'));
  await s.service.sync();
  expect(s.entries()[0].draft).toBe('Local unsent diary');
  expect(s.view().status).toBe('error'); s.service.dispose();
});
it('resolves a lost committed upload by retrying its operation before pulling', async () => {
  const s = setup(); const snapshot = diarySnapshot(s.entries());
  localStorage.setItem(SYNC_KEY, JSON.stringify({ token: TOKEN, backend: 'x-data-center', version: 1, dirty: true, lastSyncedAt: '', pending: { action: 'push', expectedVersion: 1, operationId: 'operation-1', snapshot } }));
  s.service.dispose();
  const calls: object[] = [];
  const fetcher = vi.fn(async (_url, options) => { calls.push(JSON.parse(String(options?.body))); return new Response(JSON.stringify({ version: 2, snapshot })); });
  const service = new DiarySync(localStorage, endpoint, { read: s.entries, canWrite: () => true, canReplace: () => true, replace: () => {}, changed: () => {} }, fetcher);
  await service.sync();
  expect(calls).toEqual([expect.objectContaining({ action: 'push', operationId: 'operation-1' }), { action: 'pull' }]);
  expect(readSync(localStorage)?.pending).toBeUndefined(); expect(readSync(localStorage)?.version).toBe(2); service.dispose();
});
it('does not replace an active edit or AI operation; retry can apply after it completes', async () => {
  let editable = false; let entries = [createEntry([], 'daily')]; saveEntries(localStorage, entries);
  localStorage.setItem(SYNC_KEY, JSON.stringify({ token: TOKEN, backend: 'x-data-center', version: 1, dirty: false, lastSyncedAt: '' }));
  const service = new DiarySync(localStorage, endpoint, { read: () => entries, canWrite: () => true, canReplace: () => editable, replace: next => { entries = next; }, changed: () => {} }, vi.fn(async () => new Response('{"version":2,"snapshot":{"version":1,"entries":[]}}')));
  await service.sync(); expect(entries).toHaveLength(1);
  editable = true; await service.sync(); expect(entries).toEqual([]); service.dispose();
});
it('stops a late cloud response after disposal and does not overwrite storage', async () => {
  const s = setup([], 2); let resolve!: (response: Response) => void;
  s.fetcher.mockImplementationOnce(() => new Promise<Response>(r => { resolve = r; }));
  const pending = s.service.sync(); s.service.dispose();
  resolve(new Response('{"version":2,"snapshot":{"version":1,"entries":[]}}')); await pending;
  expect(s.entries()).toHaveLength(1);
});
it('restores original entries on the next startup after an interrupted replacement', () => {
  const original = JSON.stringify([createEntry([], 'daily')]);
  localStorage.setItem(ENTRIES_KEY, '[]');
  localStorage.setItem('little-days.sync-replacement.v1', JSON.stringify({ entries: original, sync: null }));
  recoverSyncReplacement(localStorage);
  expect(localStorage.getItem(ENTRIES_KEY)).toBe(original);
  expect(localStorage.getItem(SYNC_KEY)).toBeNull();
});
it('keeps new edits dirty when an earlier upload finishes', async () => {
  const s = setup(); let resolve!: (r: Response) => void;
  // pull version 1, then leave upload in flight.
  s.fetcher.mockResolvedValueOnce(new Response(JSON.stringify({ version: 1, snapshot: diarySnapshot(s.entries()) }))).mockImplementationOnce(() => new Promise<Response>(r => { resolve = r; }));
  const pending = s.service.sync();
  await vi.waitFor(() => expect(s.fetcher).toHaveBeenCalledTimes(2));
  const uploaded = JSON.parse(String(s.fetcher.mock.calls[1][1].body)).snapshot;
  s.entries()[0].draft = 'Typed while upload was in flight'; saveEntries(localStorage, s.entries()); s.service.markDirty();
  resolve(new Response(JSON.stringify({ version: 2, snapshot: uploaded }))); await pending;
  expect(readSync(localStorage)?.dirty).toBe(true);
  expect(s.entries()[0].draft).toBe('Typed while upload was in flight'); s.service.dispose();
});

it('pauses on divergent local and cloud changes until a user chooses an overwrite', async () => {
  const remote = [{ ...createEntry([], 'daily'), draft: 'Cloud version' }];
  const s = setup(remote, 2);
  await s.service.sync();
  expect(s.view().status).toBe('conflict');
  expect(s.entries()[0].draft).toBe('Local unsent diary');
  expect(readSyncBackups(localStorage)).toEqual([]);
  await s.service.overwrite('cloud');
  expect(s.entries()).toEqual(remote);
  expect(readSyncBackups(localStorage)[0].entries[0].draft).toBe('Local unsent diary');
  s.service.dispose();
});

it('never applies a merge plan if the user edits while the plan is in flight', async () => {
  const s = setup([], 2);
  await s.service.sync();
  let resolve!: (r: Response) => void;
  s.fetcher.mockImplementationOnce(() => new Promise<Response>(r => { resolve = r; }));
  const plan = s.service.prepareMerge();
  s.entries()[0].draft = 'New edit while planning'; saveEntries(localStorage, s.entries()); s.service.markDirty();
  resolve(new Response(JSON.stringify({ version: 2, baseAvailable: true, conflicts: [], snapshot: diarySnapshot([]) })));
  await expect(plan).rejects.toThrow('本地内容已变化');
  expect(s.entries()[0].draft).toBe('New edit while planning');
  expect(s.view().status).toBe('conflict');
  s.service.dispose();
});

it('merges selected conflicts, backs up local data and uploads the result', async () => {
  const s = setup([], 2);
  await s.service.sync();
  const original = s.entries()[0];
  const cloud = { ...original, draft: 'Cloud draft' };
  s.fetcher.mockResolvedValueOnce(new Response(JSON.stringify({ version: 2, baseAvailable: true, conflicts: [{ key: `id:${original.id}`, reason: 'changed', local: original, cloud }], snapshot: null })));
  await s.service.prepareMerge();
  expect(s.view().conflict?.conflicts?.[0].reason).toBe('changed');
  const merged = diarySnapshot([cloud]);
  s.fetcher.mockResolvedValueOnce(new Response(JSON.stringify({ version: 2, baseAvailable: true, conflicts: [], snapshot: merged })))
    .mockResolvedValueOnce(new Response(JSON.stringify({ version: 2, snapshot: diarySnapshot([]) })))
    .mockResolvedValueOnce(new Response(JSON.stringify({ version: 3, snapshot: merged })));
  await s.service.prepareMerge({ [`id:${original.id}`]: 'cloud' });
  expect(s.entries()[0].draft).toBe('Cloud draft');
  expect(readSyncBackups(localStorage)[0].entries[0].draft).toBe('Local unsent diary');
  expect(readSync(localStorage)).toMatchObject({ version: 3, dirty: false });
  s.service.dispose();
});

it('does not contact the new service for legacy credentials until explicitly migrated', async () => {
  const entries = [createEntry([], 'daily')]; saveEntries(localStorage, entries);
  const old = { token: TOKEN, version: 7, dirty: true, lastSyncedAt: '' };
  localStorage.setItem(SYNC_KEY, JSON.stringify(old));
  const fetcher = vi.fn(async (_url: RequestInfo | URL, _init?: RequestInit) => new Response(JSON.stringify({ version: 1, snapshot: diarySnapshot(entries) })));
  let view!: SyncView;
  const service = new DiarySync(localStorage, endpoint, { read: () => entries, canWrite: () => true, canReplace: () => true, replace: () => {}, changed: value => { view = value; } }, fetcher);
  await service.sync();
  expect(fetcher).not.toHaveBeenCalled(); expect(view.legacy).toBe(true);
  await service.migrate();
  expect(JSON.parse(localStorage.getItem('little-days.sync-legacy.v1')!)).toEqual(old);
  expect(readSync(localStorage)).toMatchObject({ token: TOKEN, backend: 'x-data-center', version: 1 });
  expect(readSyncBackups(localStorage)[0].entries).toEqual(entries);
  expect(fetcher.mock.calls[0][1]?.headers).toMatchObject({ Authorization: `Bearer ${TOKEN}` });
  service.dispose();
});

it('preserves the existing space when a legacy migration finds the same token already created', async () => {
  const entries = [createEntry([], 'daily')]; saveEntries(localStorage, entries);
  localStorage.setItem(SYNC_KEY, JSON.stringify({ token: TOKEN, version: 4, dirty: true, lastSyncedAt: '' }));
  const fetcher = vi.fn()
    .mockResolvedValueOnce(new Response(JSON.stringify({ error: 'token_exists' }), { status: 409 }))
    .mockResolvedValueOnce(new Response(JSON.stringify({ version: 1, snapshot: diarySnapshot([]) })));
  let view!: SyncView;
  const service = new DiarySync(localStorage, endpoint, { read: () => entries, canWrite: () => true, canReplace: () => true, replace: () => {}, changed: value => { view = value; } }, fetcher);
  await service.migrate();
  expect(view.status).toBe('conflict');
  expect(readSync(localStorage)).toMatchObject({ token: TOKEN, version: 0, dirty: true });
  expect(entries).toHaveLength(1);
  expect(fetcher).toHaveBeenCalledTimes(2);
  service.dispose();
});

it('restores a server history version as a new upload while backing up local content', async () => {
  const s = setup(undefined, 1, false);
  const historical = diarySnapshot([{ ...s.entries()[0], draft: 'Historical draft' }]);
  s.fetcher.mockResolvedValueOnce(new Response(JSON.stringify({ version: 1, snapshot: historical })))
    .mockResolvedValueOnce(new Response(JSON.stringify({ version: 1, snapshot: diarySnapshot(s.entries()) })))
    .mockResolvedValueOnce(new Response(JSON.stringify({ version: 1, snapshot: diarySnapshot(s.entries()) })))
    .mockResolvedValueOnce(new Response(JSON.stringify({ version: 2, snapshot: historical })));
  await s.service.restoreCloud(1);
  expect(s.entries()[0].draft).toBe('Historical draft');
  expect(readSyncBackups(localStorage)[0].entries[0].draft).toBe('Local unsent diary');
  expect(readSync(localStorage)).toMatchObject({ version: 2, dirty: false });
  s.service.dispose();
});
