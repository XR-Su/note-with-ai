import { describe, expect, it, vi } from 'vitest';
import { createEntry, entryKey, readSyncStore, saveSyncStore, SYNC_STORE_KEY, validateChange } from './journal';
import { compareChanges, emptySyncState, expiredChanges, mergeChanges, recordEntries, recoveryHistory, syncedEntries, synchronize } from './sync';
import type { CloudFile, SyncDrive } from './sync';
import type { Entry, SyncChange, SyncState } from './types';

const entry = (time = '2026-12-01T08:00:00Z', draft = 'Original'): Entry => ({ ...createEntry([], 'daily', new Date(time)), draft });
const put = (e: Entry): SyncChange => ({ version: 1, id: crypto.randomUUID(), key: entryKey(e), kind: 'put', modifiedAt: new Date(e.updatedAt).toISOString(), entry: e });
const deletion = (e: Entry, time: string): SyncChange => ({ version: 1, id: crypto.randomUUID(), key: entryKey(e), kind: 'delete', modifiedAt: time });

function memoryDrive(seed: SyncChange[] = []) {
  const files = new Map(seed.map(c => [c.id, c]));
  const drive: SyncDrive = {
    list: vi.fn(async () => [...files.keys()].map(id => ({ id, changeId: id }))),
    read: vi.fn(async (f: CloudFile) => files.get(f.id)!),
    write: vi.fn(async (c: SyncChange) => { files.set(c.id, c); }),
    remove: vi.fn(async (f: CloudFile) => { files.delete(f.id); }),
  };
  return { drive, files };
}

describe('sync merge and retention', () => {
  it('converges on the latest modification regardless of upload or merge order', () => {
    const original = entry();
    const first = put(original);
    const second = put({ ...original, draft: 'Newer offline edit', updatedAt: '2026-12-01T09:00:00Z' });
    const a = mergeChanges(emptySyncState(), [first, second]);
    const b = mergeChanges(emptySyncState(), [second, first, second]);
    expect(syncedEntries(a)).toEqual(syncedEntries(b));
    expect(syncedEntries(a)[0].draft).toBe('Newer offline edit');
    expect(recoveryHistory(a, new Date('2026-12-02'))[0].change.entry?.draft).toBe('Original');
  });

  it('resolves same-day entries with different IDs and breaks timestamp ties deterministically', () => {
    const a = put(entry());
    const b = put(entry());
    const result = syncedEntries(mergeChanges(emptySyncState(), [a, b]));
    expect(result).toHaveLength(1);
    expect(result[0].id).toBe(compareChanges(a, b) > 0 ? a.entry!.id : b.entry!.id);
  });

  it('does not resurrect a deleted entry from a stale device but permits a later edit', () => {
    const e = entry();
    const first = put(e);
    const removed = deletion(e, '2026-12-01T09:00:00.000Z');
    const deleted = mergeChanges(emptySyncState(), [removed, first]);
    expect(syncedEntries(deleted)).toEqual([]);
    expect(recoveryHistory(deleted, new Date('2026-12-02'))).toHaveLength(1);
    const restored = put({ ...e, updatedAt: '2026-12-01T10:00:00.000Z' });
    expect(syncedEntries(mergeChanges(deleted, [restored]))).toHaveLength(1);
  });

  it('retains an old entry for 30 days after deletion, rather than after its creation', () => {
    const e = entry('2026-01-01T08:00:00Z');
    const first = put(e);
    const removed = deletion(e, '2026-12-01T09:00:00.000Z');
    const state = mergeChanges(emptySyncState(), [first, removed]);
    expect(recoveryHistory(state, new Date('2026-12-20'))).toHaveLength(1);
    expect(expiredChanges(state, new Date('2027-01-01')).map(c => c.id)).toEqual([first.id]);
    expect(expiredChanges(state, new Date('2030-01-01'))).not.toContainEqual(removed);
  });

  it('only coalesces rapid unsent draft/title edits and preserves in-flight and conversation changes', () => {
    const e = entry();
    const initial = recordEntries(emptySyncState(), [], [e]);
    const typing = { ...e, draft: 'Typed draft', updatedAt: '2026-12-01T08:00:01.000Z' };
    const coalesced = recordEntries(initial, [e], [typing]);
    expect(coalesced.pending).toHaveLength(1);
    expect(coalesced.changes[0].entry?.draft).toBe('Typed draft');
    const pinned = recordEntries(initial, [e], [typing], new Date(), new Set(initial.pending));
    expect(pinned.pending).toHaveLength(2);
    const spoken = { ...typing, messages: [...typing.messages, { id: 'answer', role: 'user' as const, content: 'Hi' }] };
    expect(recordEntries(initial, [e], [spoken]).pending).toHaveLength(2);
  });

  it('projects private settings and keys out of cloud journal payloads', () => {
    const raw = { ...put(entry()), keys: { deepseek: 'secret' }, entry: { ...entry(), keys: { deepseek: 'secret' } } };
    raw.key = entryKey(raw.entry);
    const safe = validateChange(raw);
    expect(JSON.stringify(safe)).not.toContain('secret');
    expect(() => validateChange({ ...safe, version: 2 })).toThrow();
    expect(() => validateChange({ ...safe, key: 'daily:2026-12-02' })).toThrow();
  });

  it('rejects a changed payload under an existing mutation ID', () => {
    const c = put(entry());
    const state = mergeChanges(emptySyncState(), [c]);
    expect(() => mergeChanges(state, [{ ...c, entry: { ...c.entry!, draft: 'Tampered' } }])).toThrow(/被替换/);
  });

  it('protects corrupted sync storage and preserves account-separated queues on reload', () => {
    const storage = new Map<string, string>();
    const adapter = { getItem: (k: string) => storage.get(k) ?? null, setItem: (k: string, v: string) => { storage.set(k, v); } };
    const a = recordEntries(emptySyncState(), [], [entry()]);
    const b = recordEntries(emptySyncState(), [], [entry('2026-12-02T08:00:00Z')]);
    saveSyncStore(adapter, { version: 1, activeAccount: 'a', localEntries: [], accounts: { a: { label: 'A', state: a }, b: { label: 'B', state: b } } });
    expect(readSyncStore(adapter)?.accounts.b.state.pending).toEqual(b.pending);
    adapter.setItem(SYNC_STORE_KEY, '{broken');
    expect(() => readSyncStore(adapter)).toThrow(/已停止写入/);
    expect(adapter.getItem(SYNC_STORE_KEY)).toBe('{broken');
  });
});

describe('sync orchestration', () => {
  it('reuses validated unchanged files and reads again when the server version changes', async () => {
    const c = put(entry());
    const { drive } = memoryDrive([c]);
    drive.list = vi.fn(async () => [{ id: c.id, changeId: c.id, eTag: 'version-1' }]);
    let state = emptySyncState();
    const run = () => synchronize(drive, () => state, next => { state = next; }, new AbortController().signal);
    await run();
    await run();
    expect(drive.read).toHaveBeenCalledTimes(1);
    drive.list = vi.fn(async () => [{ id: c.id, changeId: c.id, eTag: 'version-2' }]);
    drive.read = vi.fn(async () => ({ ...c, entry: { ...c.entry!, draft: 'Modified in OneDrive' } }));
    await expect(run()).rejects.toThrow(/被替换/);
    expect(syncedEntries(state)[0].draft).toBe('Original');
  });

  it('uploads a queue, automatically downloads it on another device and propagates deletions', async () => {
    const { drive } = memoryDrive();
    const e = entry();
    let a = recordEntries(emptySyncState(), [], [e]);
    let b = emptySyncState();
    const signal = new AbortController().signal;
    await synchronize(drive, () => a, next => { a = next; }, signal);
    await synchronize(drive, () => b, next => { b = next; }, signal);
    expect(syncedEntries(b)).toEqual(syncedEntries(a));
    expect(a.pending).toEqual([]);
    a = recordEntries(a, [e], [], new Date('2026-12-01T09:00:00Z'));
    await synchronize(drive, () => a, next => { a = next; }, signal);
    await synchronize(drive, () => b, next => { b = next; }, signal);
    expect(syncedEntries(b)).toEqual([]);
  });

  it('retains a mutation after an ambiguous write and retries the same ID', async () => {
    const { drive, files } = memoryDrive();
    let state = recordEntries(emptySyncState(), [], [entry()]);
    const id = state.pending[0];
    const normalWrite = drive.write;
    drive.write = vi.fn(async (c: SyncChange) => { files.set(c.id, c); throw new Error('Connection lost after commit'); });
    await expect(synchronize(drive, () => state, next => { state = next; }, new AbortController().signal)).rejects.toThrow(/Connection lost/);
    expect(state.pending).toEqual([id]);
    drive.write = normalWrite;
    await synchronize(drive, () => state, next => { state = next; }, new AbortController().signal);
    expect(files.size).toBe(1);
    expect(state.pending).toEqual([]);
  });

  it('preserves edits made while downloading remote changes', async () => {
    const remote = put(entry());
    const { drive } = memoryDrive([remote]);
    let state = emptySyncState();
    drive.read = vi.fn(async () => {
      state = recordEntries(state, [], [{ ...remote.entry!, draft: 'Typed during download', updatedAt: '2026-12-01T10:00:00Z' }]);
      return remote;
    });
    await synchronize(drive, () => state, next => { state = next; }, new AbortController().signal);
    expect(syncedEntries(state)[0].draft).toBe('Typed during download');
  });

  it('stops rather than erasing local content when known remote files disappear', async () => {
    const c = put(entry());
    const state: SyncState = { ...emptySyncState(), changes: [c], remoteIds: [c.id] };
    const { drive } = memoryDrive();
    const save = vi.fn();
    await expect(synchronize(drive, () => state, save, new AbortController().signal)).rejects.toThrow(/被移除/);
    expect(save).not.toHaveBeenCalled();
    expect(syncedEntries(state)[0].draft).toBe('Original');
  });

  it('cleans expired remote history while retaining current deletion markers', async () => {
    const e = entry('2025-01-01T08:00:00Z');
    const first = put(e);
    const removed = deletion(e, '2025-01-02T08:00:00.000Z');
    const { drive, files } = memoryDrive([first, removed]);
    let state = { ...mergeChanges(emptySyncState(), [first, removed]), remoteIds: [first.id, removed.id] };
    await synchronize(drive, () => state, next => { state = next; }, new AbortController().signal);
    expect([...files.values()]).toEqual([removed]);
    expect(state.changes).toEqual([removed]);
  });
});
