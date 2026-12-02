import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { AccountInfo } from '@azure/msal-browser';
import App from './App';
import * as onedrive from './onedrive';
import { createEntry, ENTRIES_KEY, ONEDRIVE_CLIENT_KEY, readSyncStore, saveEntries, saveSyncStore, SYNC_STORE_KEY } from './journal';
import { emptySyncState, recordEntries, syncedEntries } from './sync';
import type { SyncChange, SyncState } from './types';

const clientId = '11111111-1111-4111-8111-111111111111';
const account = (id: string): AccountInfo => ({ homeAccountId: id, localAccountId: id, environment: 'login.microsoftonline.com', tenantId: 'consumers', username: `${id}@example.com` });
const diary = (draft: string, day = '2026-12-01') => ({ ...createEntry([], 'daily', new Date(`${day}T08:00:00Z`)), draft });

function graph(seed: SyncChange[] = []) {
  const files = new Map(seed.map(c => [c.id, c]));
  vi.spyOn(onedrive, 'oneDriveToken').mockResolvedValue('test-token');
  const list = vi.spyOn(onedrive.GraphDrive.prototype, 'list').mockImplementation(async () => [...files.keys()].map(id => ({ id, changeId: id })));
  vi.spyOn(onedrive.GraphDrive.prototype, 'read').mockImplementation(async f => files.get(f.id)!);
  const write = vi.spyOn(onedrive.GraphDrive.prototype, 'write').mockImplementation(async c => { files.set(c.id, c); });
  vi.spyOn(onedrive.GraphDrive.prototype, 'remove').mockImplementation(async f => { files.delete(f.id); });
  return { files, list, write };
}

function connected(state = emptySyncState()) {
  localStorage.setItem(ONEDRIVE_CLIENT_KEY, clientId);
  saveSyncStore(localStorage, { version: 1, activeAccount: 'a', localEntries: [], accounts: { a: { label: 'a@example.com', state } } });
  saveEntries(localStorage, syncedEntries(state));
}

beforeEach(() => { localStorage.clear(); vi.setSystemTime(new Date('2026-12-01T10:00:00Z')); });
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.useRealTimers(); vi.unstubAllGlobals(); });

it('requires configuration and explicit consent before uploading existing local diaries', async () => {
  const local = diary('Private local draft');
  saveEntries(localStorage, [local]);
  const api = graph();
  vi.spyOn(onedrive, 'signInOneDrive').mockResolvedValue(account('a'));
  render(<App />);
  fireEvent.click(screen.getByRole('button', { name: '云端同步' }));
  expect((screen.getByRole('button', { name: '登录 OneDrive 并启用同步' }) as HTMLButtonElement).disabled).toBe(true);
  fireEvent.change(screen.getByLabelText('Microsoft 应用客户端 ID（公开配置）'), { target: { value: clientId } });
  fireEvent.click(screen.getByRole('button', { name: '保存客户端 ID' }));
  fireEvent.click(screen.getByRole('button', { name: '登录 OneDrive 并启用同步' }));
  await screen.findByRole('button', { name: '合并本地日记并同步' });
  expect(api.write).not.toHaveBeenCalled();
  expect(readSyncStore(localStorage)).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '合并本地日记并同步' }));
  await screen.findByRole('button', { name: /立即同步/ });
  expect(readSyncStore(localStorage)?.accounts.a.state.pending).toHaveLength(1);
  fireEvent.click(screen.getByRole('button', { name: /立即同步/ }));
  await waitFor(() => expect(api.files.size).toBe(1));
  expect([...api.files.values()][0].entry?.draft).toBe('Private local draft');
});

it('automatically downloads cloud diaries on an already connected device without clicking sync', async () => {
  vi.useFakeTimers();
  const remote = recordEntries(emptySyncState(), [], [diary('From the other device')]).changes;
  const api = graph(remote);
  connected();
  render(<App />);
  await act(async () => { await vi.advanceTimersByTimeAsync(1600); });
  expect(api.list).toHaveBeenCalled();
  expect(readSyncStore(localStorage)?.accounts.a.state.changes[0].entry?.draft).toBe('From the other device');
  expect(JSON.parse(localStorage.getItem(ENTRIES_KEY)!)[0].draft).toBe('From the other device');
});

it('keeps different accounts and their offline upload queues isolated', async () => {
  const first = recordEntries(emptySyncState(), [], [diary('Account A only')]);
  const second = recordEntries(emptySyncState(), [], [diary('Account B only', '2026-12-02')]);
  connected(first);
  const root = readSyncStore(localStorage)!;
  saveSyncStore(localStorage, { ...root, accounts: { ...root.accounts, b: { label: 'b@example.com', state: second } } });
  vi.spyOn(onedrive, 'signInOneDrive').mockResolvedValue(account('b'));
  graph();
  render(<App />);
  fireEvent.click(screen.getByRole('button', { name: '云端同步' }));
  fireEvent.click(screen.getByRole('button', { name: '重新登录 / 切换账户' }));
  await screen.findByText('b@example.com');
  const current = readSyncStore(localStorage)!;
  expect(current.activeAccount).toBe('b');
  expect(current.accounts.a.state.pending).toEqual(first.pending);
  expect(current.accounts.b.state.pending).toEqual(second.pending);
  expect(JSON.parse(localStorage.getItem(ENTRIES_KEY)!)[0].draft).toBe('Account B only');
});

it('preserves unsynced writing after authentication expires and never retries AI', async () => {
  const api = graph();
  connected(recordEntries(emptySyncState(), [], [diary('Saved before expiry')]));
  api.list.mockRejectedValue(new onedrive.CloudError('OneDrive 登录已失效，请重新登录。', true));
  render(<App />);
  fireEvent.click(screen.getByRole('button', { name: '记录今天' }));
  fireEvent.change(screen.getByRole('textbox', { name: '你的回答' }), { target: { value: 'Still writing offline' } });
  fireEvent.click(screen.getByRole('button', { name: '云端同步' }));
  fireEvent.click(screen.getByRole('button', { name: /立即同步/ }));
  await screen.findByText('OneDrive 登录已失效，请重新登录。');
  expect(readSyncStore(localStorage)?.accounts.a.state.pending.length).toBeGreaterThan(0);
  expect(JSON.parse(localStorage.getItem(ENTRIES_KEY)!)[0].draft).toBe('Still writing offline');
  expect(api.write).not.toHaveBeenCalled();
});

it('preserves in-memory writing and stops uploads when the durable queue cannot be saved', async () => {
  const api = graph();
  connected(recordEntries(emptySyncState(), [], [diary('Before quota') ]));
  const original = Storage.prototype.setItem;
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key, value) {
    if (key === SYNC_STORE_KEY) throw new DOMException('Quota', 'QuotaExceededError');
    original.call(this, key, value);
  });
  render(<App />);
  fireEvent.click(screen.getByRole('button', { name: '记录今天' }));
  fireEvent.change(screen.getByRole('textbox', { name: '你的回答' }), { target: { value: 'Only in memory' } });
  expect((screen.getByRole('textbox', { name: '你的回答' }) as HTMLTextAreaElement).value).toBe('Only in memory');
  expect(screen.getByRole('alert').textContent).toContain('同步队列保存失败');
  expect(api.write).not.toHaveBeenCalled();
});

it('restores a deleted entry as a fresh queued edit from recovery history', async () => {
  const e = diary('Restore this');
  let state: SyncState = recordEntries(emptySyncState(), [], [e]);
  state = recordEntries(state, [e], [], new Date('2026-12-01T09:00:00Z'));
  connected(state);
  graph();
  render(<App />);
  fireEvent.click(screen.getByRole('button', { name: '云端同步' }));
  fireEvent.click(screen.getByRole('button', { name: /恢复历史/ }));
  fireEvent.click(screen.getByRole('button', { name: '恢复这个版本' }));
  const restored = readSyncStore(localStorage)!.accounts.a.state;
  expect(syncedEntries(restored)[0].draft).toBe('Restore this');
  expect(restored.pending).toHaveLength(3);
});

it('blocks corrupt account storage rather than exposing or overwriting another account journal', () => {
  localStorage.setItem(SYNC_STORE_KEY, '{broken');
  saveEntries(localStorage, [diary('Legacy mirror')]);
  render(<App />);
  expect(screen.getByRole('alert').textContent).toContain('本地同步数据');
  fireEvent.click(screen.getByRole('button', { name: '记录今天' }));
  expect(localStorage.getItem(SYNC_STORE_KEY)).toBe('{broken');
  expect(screen.queryByRole('textbox', { name: '你的回答' })).toBeNull();
});
