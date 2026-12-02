import type { ArchivedContext, Entry, Message, Mode, Settings, SyncChange, SyncStore } from './types';

export const ENTRIES_KEY = 'little-days.entries.v1';
export const SETTINGS_KEY = 'little-days.settings.v1';
export const SYNC_STORE_KEY = 'little-days.sync.v1';
export const ONEDRIVE_CLIENT_KEY = 'little-days.onedrive-client.v1';
export const defaultSettings: Settings = { provider: 'deepseek', memoryDays: 0, rememberKeys: false, keys: { deepseek: '', minimax: '' } };

export function validMemoryDays(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 180;
}

export function archivedContext(entries: Entry[], current: Entry, days: number): ArchivedContext[] {
  if (current.mode !== 'daily' || !validMemoryDays(days) || days === 0) return [];
  // UTC arithmetic on date-only strings avoids daylight-saving changes to calendar windows.
  const anchor = Date.parse(`${current.date}T00:00:00Z`);
  if (!Number.isFinite(anchor) || new Date(anchor).toISOString().slice(0, 10) !== current.date) return [];
  const firstDate = new Date(anchor - days * 86400000).toISOString().slice(0, 10);
  return entries.filter(e => {
    const date = Date.parse(`${e.date}T00:00:00Z`);
    return e.id !== current.id && e.mode === 'daily' && e.archived && e.summary.trim() &&
      Number.isFinite(date) && new Date(date).toISOString().slice(0, 10) === e.date &&
      e.date >= firstDate && e.date < current.date;
  }).sort((a, b) => a.date.localeCompare(b.date))
    .map(({ date, title, summary }) => ({ date, title, summary }));
}

export function localDate(date = new Date()): string {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

export function createEntry(entries: Entry[], mode: Mode, now = new Date()): Entry {
  const date = localDate(now);
  const existing = entries.find(e => e.mode === 'daily' && e.date === date);
  if (mode === 'daily' && existing) return existing;
  return {
    id: crypto.randomUUID(), mode, date, title: mode === 'daily' ? '今天的小日子' : '一段想留住的回忆',
    createdAt: now.toISOString(), updatedAt: now.toISOString(), archived: false, summary: '', draft: '',
    messages: [{ id: crypto.randomUUID(), role: 'assistant',
      content: mode === 'daily' ? 'Let’s slow down for a moment. What is one little thing from today that stayed with you?' : 'Some moments stay with us. What memory would you like to revisit today?',
      chinese: mode === 'daily' ? '先让自己慢下来。今天，有哪件小事让你印象深刻？' : '有些瞬间，值得再一次回望。今天，你想聊聊哪一段回忆？' }],
  };
}

export function validateEntries(value: unknown): Entry[] {
  if (!Array.isArray(value)) throw new Error('日记文件格式无效。');
  const ids = new Set<string>();
  const days = new Set<string>();
  for (const e of value) {
    if (!e || typeof e !== 'object' || typeof e.id !== 'string' || !e.id || ids.has(e.id) ||
      !['daily', 'memory'].includes(e.mode) || typeof e.date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(e.date) ||
      typeof e.archived !== 'boolean' || !['title', 'summary', 'draft', 'createdAt', 'updatedAt'].every(k => typeof e[k] === 'string') ||
      !Number.isFinite(Date.parse(e.createdAt)) || !Number.isFinite(Date.parse(e.updatedAt)) || !Array.isArray(e.messages) ||
      e.messages.some((m: Record<string, unknown>) => !m || typeof m.id !== 'string' || !['user', 'assistant'].includes(String(m.role)) || typeof m.content !== 'string' ||
        ['english', 'explanation', 'chinese'].some(k => m[k] !== undefined && typeof m[k] !== 'string') ||
        (m.translation !== undefined && typeof m.translation !== 'boolean'))) throw new Error('日记文件格式无效。');
    const messageIds = e.messages.map((m: { id: string }) => m.id);
    if (messageIds.some((id: string) => !id) || new Set(messageIds).size !== messageIds.length) throw new Error('日记文件格式无效：回答 ID 重复或为空。');
    if (e.mode === 'daily' && days.has(e.date)) throw new Error('日记文件格式无效：同一天存在多篇日记。');
    ids.add(e.id);
    if (e.mode === 'daily') days.add(e.date);
  }
  // Project known journal fields: imports and cloud files cannot smuggle settings or keys.
  return value.map(e => ({
    id: e.id, mode: e.mode, date: e.date, title: e.title, createdAt: e.createdAt,
    updatedAt: e.updatedAt, archived: e.archived, summary: e.summary, draft: e.draft,
    messages: e.messages.map((m: Message) => {
      const message: Message = { id: m.id, role: m.role, content: m.content };
      for (const key of ['english', 'explanation', 'chinese'] as const) if (m[key] !== undefined) message[key] = m[key];
      if (m.translation !== undefined) message.translation = m.translation;
      return message;
    }),
  }));
}

export function readEntries(storage: Pick<Storage, 'getItem'>): Entry[] {
  try {
    const raw = storage.getItem(ENTRIES_KEY);
    return raw === null ? [] : validateEntries(JSON.parse(raw));
  } catch { throw new Error('本地日记无法读取或已损坏。为保护记录，已停止写入；请先导出原始数据备份。'); }
}

export function saveEntries(storage: Pick<Storage, 'setItem'>, entries: Entry[]): void {
  const safe = validateEntries(entries);
  try { storage.setItem(ENTRIES_KEY, JSON.stringify(safe)); }
  catch { throw new Error('浏览器保存失败，可能空间不足或禁用了本地存储。当前内容仍在页面中，请立即导出备份，不要刷新。'); }
}

export function entryKey(entry: Entry): string {
  return entry.mode === 'daily' ? `daily:${entry.date}` : `memory:${entry.id}`;
}

export function validateChange(value: unknown): SyncChange {
  const c = value as Partial<SyncChange> | null;
  if (!c || c.version !== 1 || typeof c.id !== 'string' || !/^[a-f0-9-]{36}$/.test(c.id) ||
    typeof c.key !== 'string' || !/^(daily:\d{4}-\d{2}-\d{2}|memory:.+)$/.test(c.key) ||
    typeof c.modifiedAt !== 'string' || !Number.isFinite(Date.parse(c.modifiedAt)) ||
    (c.kind !== 'put' && c.kind !== 'delete')) throw new Error('云端同步文件格式无效，已保留本地日记。');
  const modifiedAt = new Date(c.modifiedAt).toISOString();
  if (c.kind === 'delete') return { version: 1, id: c.id, key: c.key, modifiedAt, kind: 'delete' };
  const entry = validateEntries([c.entry])[0];
  if (entryKey(entry) !== c.key || new Date(entry.updatedAt).toISOString() !== modifiedAt) throw new Error('云端日记身份或修改时间不一致。');
  return { version: 1, id: c.id, key: c.key, modifiedAt, kind: 'put', entry };
}

function validateSyncStore(value: unknown): SyncStore {
  const s = value as SyncStore;
  if (!s || s.version !== 1 || (s.activeAccount !== null && typeof s.activeAccount !== 'string') ||
    !s.accounts || typeof s.accounts !== 'object' || Array.isArray(s.accounts)) throw new Error('同步存储格式无效。');
  const accounts: SyncStore['accounts'] = {};
  for (const [id, p] of Object.entries(s.accounts)) {
    if (!id || ['__proto__', 'constructor', 'prototype'].includes(id) || !p || typeof p.label !== 'string' ||
      !p.state || !Array.isArray(p.state.changes) || !Array.isArray(p.state.pending) || !Array.isArray(p.state.remoteIds) ||
      (p.state.lastSyncedAt !== null && (typeof p.state.lastSyncedAt !== 'string' || !Number.isFinite(Date.parse(p.state.lastSyncedAt))))) throw new Error('同步账户格式无效。');
    const changes = p.state.changes.map(validateChange);
    const ids = new Set(changes.map(c => c.id));
    if (ids.size !== changes.length || p.state.pending.some(id => typeof id !== 'string' || !ids.has(id)) ||
      p.state.remoteIds.some(id => typeof id !== 'string' || !ids.has(id))) throw new Error('同步变更列表格式无效。');
    const etags = p.state.remoteEtags ?? {};
    if (!etags || typeof etags !== 'object' || Array.isArray(etags) ||
      Object.entries(etags).some(([key, value]) => !p.state.remoteIds.includes(key) || typeof value !== 'string')) throw new Error('同步文件版本缓存格式无效。');
    accounts[id] = { label: p.label, state: { changes, pending: [...new Set(p.state.pending)],
      remoteIds: [...new Set(p.state.remoteIds)], remoteEtags: { ...etags }, lastSyncedAt: p.state.lastSyncedAt } };
  }
  if (s.activeAccount !== null && !Object.hasOwn(accounts, s.activeAccount)) throw new Error('同步账户不存在。');
  return { version: 1, activeAccount: s.activeAccount, localEntries: validateEntries(s.localEntries), accounts };
}

export function readSyncStore(storage: Pick<Storage, 'getItem'>): SyncStore | null {
  try {
    const raw = storage.getItem(SYNC_STORE_KEY);
    return raw === null ? null : validateSyncStore(JSON.parse(raw));
  } catch { throw new Error('本地同步数据无法读取或已损坏。为保护不同账户的日记，已停止写入；请先导出原始同步数据。'); }
}

export function saveSyncStore(storage: Pick<Storage, 'setItem'>, store: SyncStore): void {
  const safe = validateSyncStore(store);
  try { storage.setItem(SYNC_STORE_KEY, JSON.stringify(safe)); }
  catch { throw new Error('同步队列保存失败，可能本地空间不足。当前内容仍在页面中，请导出备份，不要刷新。'); }
}

export function mergeEntries(existing: Entry[], imported: unknown): Entry[] {
  const incoming = validateEntries(imported);
  const result = [...existing];
  for (const entry of incoming) {
    if (result.some(e => e.id === entry.id || (e.mode === 'daily' && entry.mode === 'daily' && e.date === entry.date))) continue;
    result.push(entry);
  }
  return result;
}

export function persistSettings(storage: Pick<Storage, 'setItem'>, settings: Settings): void {
  if (!validMemoryDays(settings.memoryDays)) throw new Error('日记记忆追溯天数必须是 0–180 的整数。');
  try { storage.setItem(SETTINGS_KEY, JSON.stringify({ ...settings, keys: settings.rememberKeys ? settings.keys : { deepseek: '', minimax: '' } })); }
  catch { throw new Error('设置保存失败，请检查浏览器本地存储权限。'); }
}

export function readSettings(storage?: Pick<Storage, 'getItem'>): Settings {
  try {
    storage ??= localStorage;
    const s = JSON.parse(storage.getItem(SETTINGS_KEY) || 'null');
    if (!s) return { ...defaultSettings, keys: { ...defaultSettings.keys } };
    return { provider: s.provider === 'minimax' ? 'minimax' : 'deepseek', memoryDays: validMemoryDays(s.memoryDays) ? s.memoryDays : 0, rememberKeys: s.rememberKeys === true,
      keys: { deepseek: s.rememberKeys === true && typeof s.keys?.deepseek === 'string' ? s.keys.deepseek : '', minimax: s.rememberKeys === true && typeof s.keys?.minimax === 'string' ? s.keys.minimax : '' } };
  } catch { return { ...defaultSettings, keys: { ...defaultSettings.keys } }; }
}
