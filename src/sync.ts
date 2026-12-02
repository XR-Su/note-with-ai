import { entryKey, validateChange, validateEntries } from './journal';
import type { Entry, SyncChange, SyncState } from './types';

export const HISTORY_DAYS = 30;
const HISTORY_MS = HISTORY_DAYS * 86400000;
export const emptySyncState = (): SyncState => ({ changes: [], pending: [], remoteIds: [], remoteEtags: {}, lastSyncedAt: null });

export function compareChanges(a: SyncChange, b: SyncChange): number {
  const time = Date.parse(a.modifiedAt) - Date.parse(b.modifiedAt);
  return time || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

export function winners(changes: SyncChange[]): Map<string, SyncChange> {
  const result = new Map<string, SyncChange>();
  for (const c of changes) {
    const previous = result.get(c.key);
    if (!previous || compareChanges(c, previous) > 0) result.set(c.key, c);
  }
  return result;
}

export function syncedEntries(state: SyncState): Entry[] {
  return validateEntries([...winners(state.changes).values()].filter(c => c.kind === 'put').map(c => c.entry));
}

export function mergeChanges(state: SyncState, incoming: SyncChange[]): SyncState {
  const result = new Map(state.changes.map(c => [c.id, c]));
  for (const value of incoming) {
    const c = validateChange(value);
    const previous = result.get(c.id);
    if (previous && JSON.stringify(previous) !== JSON.stringify(c)) throw new Error('云端变更被替换，已停止同步并保留本地内容。');
    result.set(c.id, c);
  }
  const next = { ...state, changes: [...result.values()] };
  syncedEntries(next);
  return next;
}

export function recordEntries(state: SyncState, before: Entry[], after: Entry[], now = new Date(), inFlight: Set<string> = new Set()): SyncState {
  const old = new Map(before.map(e => [entryKey(e), e]));
  const next = new Map(validateEntries(after).map(e => [entryKey(e), e]));
  const changes: SyncChange[] = [];
  for (const [key, entry] of next) {
    if (JSON.stringify(old.get(key)) === JSON.stringify(entry)) continue;
    changes.push({ version: 1, id: crypto.randomUUID(), key, kind: 'put', modifiedAt: new Date(entry.updatedAt).toISOString(), entry });
  }
  for (const key of old.keys()) if (!next.has(key)) changes.push({ version: 1, id: crypto.randomUUID(), key, kind: 'delete', modifiedAt: now.toISOString() });
  // Coalesce rapid unsent draft/title keystrokes, never a request already sent or a conversation change.
  const coalesced = new Set<string>();
  for (const c of changes.filter(c => c.kind === 'put')) {
    const previous = state.changes.at(-1);
    if (!previous?.entry || previous.key !== c.key || !state.pending.includes(previous.id) || state.remoteIds.includes(previous.id) || inFlight.has(previous.id) ||
      Math.abs(Date.parse(c.modifiedAt) - Date.parse(previous.modifiedAt)) > 2000) continue;
    const stable = (e: Entry) => JSON.stringify({ ...e, draft: '', title: '', updatedAt: '' });
    if (stable(previous.entry) === stable(c.entry!)) coalesced.add(previous.id);
  }
  const base = { ...state, changes: state.changes.filter(c => !coalesced.has(c.id)), pending: state.pending.filter(id => !coalesced.has(id)) };
  return { ...mergeChanges(base, changes), pending: [...base.pending, ...changes.map(c => c.id)] };
}

function orderedGroups(changes: SyncChange[]): SyncChange[][] {
  const groups = new Map<string, SyncChange[]>();
  for (const c of changes) groups.set(c.key, [...(groups.get(c.key) || []), c]);
  return [...groups.values()].map(group => group.sort(compareChanges));
}

export function recoveryHistory(state: SyncState, now = new Date()): { change: SyncChange; expiresAt: string }[] {
  return orderedGroups(state.changes).flatMap(group => group.slice(0, -1).flatMap((c, i) => {
    const expires = Date.parse(group[i + 1].modifiedAt) + HISTORY_MS;
    return c.kind === 'put' && expires > now.getTime() ? [{ change: c, expiresAt: new Date(expires).toISOString() }] : [];
  })).sort((a, b) => compareChanges(b.change, a.change));
}

export function expiredChanges(state: SyncState, now = new Date()): SyncChange[] {
  return orderedGroups(state.changes).flatMap(group => group.slice(0, -1).filter((c, i) =>
    !state.pending.includes(c.id) && Date.parse(group[i + 1].modifiedAt) + HISTORY_MS <= now.getTime()));
}

export interface CloudFile { id: string; changeId: string; eTag?: string; }
export interface SyncDrive {
  list: (signal: AbortSignal) => Promise<CloudFile[]>;
  read: (file: CloudFile, signal: AbortSignal) => Promise<SyncChange>;
  write: (change: SyncChange, signal: AbortSignal) => Promise<void>;
  remove: (file: CloudFile, signal: AbortSignal) => Promise<void>;
}

// get/save always use the current state: typing during network I/O must not be overwritten by a stale snapshot.
export async function synchronize(drive: SyncDrive, get: () => SyncState, save: (state: SyncState) => void, signal: AbortSignal): Promise<void> {
  const files = await drive.list(signal);
  const ids = new Set(files.map(f => f.changeId));
  if (ids.size !== files.length) throw new Error('云端同步文件重复，已停止同步。');
  const initial = get();
  const expired = new Set(expiredChanges(initial).map(c => c.id));
  if (initial.remoteIds.some(id => !ids.has(id) && !expired.has(id))) throw new Error('OneDrive 同步文件被移除。已保留本地内容，请先导出备份再检查云端文件。');
  const incoming: SyncChange[] = [];
  const known = new Map(initial.changes.map(c => [c.id, c]));
  const etags = { ...initial.remoteEtags };
  // Only reuse a validated payload when its server-provided eTag is unchanged.
  for (const file of files) {
    if (known.has(file.changeId) && file.eTag && etags[file.changeId] === file.eTag) continue;
    const change = await drive.read(file, signal);
    if (change.id !== file.changeId) throw new Error('云端文件名与变更身份不一致。');
    incoming.push(change);
    if (file.eTag) etags[file.changeId] = file.eTag;
  }
  signal.throwIfAborted();
  const merged = mergeChanges(get(), incoming);
  // Locally expired history may have been cleaned by another device.
  const missingExpired = merged.changes.filter(c => expired.has(c.id) && !ids.has(c.id));
  const missing = new Set(missingExpired.map(c => c.id));
  save({ ...merged, changes: merged.changes.filter(c => !missing.has(c.id)),
    remoteIds: [...new Set([...merged.remoteIds.filter(id => !missing.has(id)), ...incoming.map(c => c.id)])],
    remoteEtags: Object.fromEntries(Object.entries(etags).filter(([id]) => !missing.has(id))) });
  // A bounded batch; edits added during uploads remain pending for the next pass.
  for (const id of [...get().pending]) {
    signal.throwIfAborted();
    const change = get().changes.find(c => c.id === id);
    if (!change) continue;
    await drive.write(change, signal);
    signal.throwIfAborted();
    const current = get();
    save({ ...current, pending: current.pending.filter(p => p !== id), remoteIds: [...new Set([...current.remoteIds, id])] });
  }
  const expiredIds = new Set(expiredChanges(get()).map(c => c.id));
  for (const file of files.filter(f => expiredIds.has(f.changeId))) {
    await drive.remove(file, signal);
    signal.throwIfAborted();
    const current = get();
    save({ ...current, changes: current.changes.filter(c => c.id !== file.changeId), remoteIds: current.remoteIds.filter(id => id !== file.changeId),
      remoteEtags: Object.fromEntries(Object.entries(current.remoteEtags || {}).filter(([id]) => id !== file.changeId)) });
  }
  const current = get();
  // Also prune expired local history whose remote file was already removed.
  const remainingExpired = new Set(expiredChanges(current).filter(c => !current.remoteIds.includes(c.id)).map(c => c.id));
  save({ ...current, changes: current.changes.filter(c => !remainingExpired.has(c.id)), lastSyncedAt: new Date().toISOString() });
}
