import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import App from './App';
import { createEntry, ENTRIES_KEY, saveEntries } from './journal';
import { SYNC_KEY, readSyncBackups } from './sync';
import { TOKEN_PATTERN } from './sync-format';
import * as ai from './ai';
vi.mock('./sync-config', () => ({ SYNC_ENDPOINT: 'https://sync.example.test/diary-sync' }));
beforeEach(() => localStorage.clear());
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers(); });
function connected() {
  const entry = { ...createEntry([], 'daily'), draft: 'Unuploaded private original' };
  saveEntries(localStorage, [entry]);
  localStorage.setItem(SYNC_KEY, JSON.stringify({ token: `ld1_${'A'.repeat(43)}`, backend: 'x-data-center', version: 1, dirty: true, lastSyncedAt: '' }));
  return entry;
}
it('shows distinct desktop and mobile labels for connection failures', async () => {
  connected();
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('Failed to fetch')));
  render(<App />);
  const status = await screen.findByRole('button', { name: /云端同步：网络或服务连接异常/ });
  expect(status.querySelector('.sync-label-desktop')?.textContent).toBe('网络或服务连接异常');
  expect(status.querySelector('.sync-label-mobile')?.textContent).toBe('连接异常');
  fireEvent.click(status);
  expect(within(screen.getByRole('dialog')).getByRole('status').textContent).toContain('网络或服务连接异常');
});
it('shows the offline label without requesting the service', () => {
  connected();
  vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
  const fetcher = vi.fn(); vi.stubGlobal('fetch', fetcher);
  render(<App />);
  const status = screen.getByRole('button', { name: /云端同步：网络已断开/ });
  expect(status.querySelector('.sync-label-desktop')?.textContent).toBe('网络已断开');
  expect(status.querySelector('.sync-label-mobile')?.textContent).toBe('已断网');
  expect(fetcher).not.toHaveBeenCalled();
});
it('shows server errors as sync errors with a mobile label', async () => {
  connected();
  vi.stubGlobal('fetch', vi.fn(async () => new Response('', { status: 503 })));
  render(<App />);
  const status = await screen.findByRole('button', { name: /云端同步：同步异常：同步服务返回错误（503）/ });
  expect(status.querySelector('.sync-label-desktop')?.textContent).toBe('同步异常');
  expect(status.querySelector('.sync-label-mobile')?.textContent).toBe('同步异常');
});
it('explains connection failures from history actions in sync settings', async () => {
  connected();
  const state = JSON.parse(localStorage.getItem(SYNC_KEY)!);
  localStorage.setItem(SYNC_KEY, JSON.stringify({ ...state, dirty: false }));
  vi.stubGlobal('fetch', vi.fn()
    .mockResolvedValueOnce(new Response('{"version":1,"snapshot":{"version":1,"entries":[]}}'))
    .mockRejectedValueOnce(new TypeError('Failed to fetch')));
  render(<App />);
  fireEvent.click(await screen.findByRole('button', { name: /云端同步：云端与本地已同步/ }));
  fireEvent.click(screen.getByRole('button', { name: '查看历史版本' }));
  expect((await screen.findByRole('alert')).textContent).toContain('网络或服务连接异常');
});
it('shows a hollow cloud while syncing and a solid synced cloud after downloading an update', async () => {
  connected();
  const state = JSON.parse(localStorage.getItem(SYNC_KEY)!);
  localStorage.setItem(SYNC_KEY, JSON.stringify({ ...state, dirty: false }));
  let resolve!: (r: Response) => void;
  vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>(r => { resolve = r; })));
  const { container } = render(<App />);
  const syncing = screen.getByRole('button', { name: /云端同步：正在同步/ });
  expect(syncing.querySelector('svg')?.getAttribute('fill')).toBe('none');
  expect(syncing.textContent).toBe('同步中');
  expect(container.querySelector('.save-status')).toBeNull();
  await act(async () => { resolve(new Response('{"version":2,"snapshot":{"version":1,"entries":[]}}')); });
  const synced = await screen.findByRole('button', { name: /云端同步：云端更新已下载/ });
  expect(synced.querySelector('svg')?.getAttribute('fill')).toBe('currentColor');
  expect(synced.textContent).toBe('已同步');
  fireEvent.click(synced);
  expect(screen.getByRole('dialog')).toBeDefined();
});
it('switches from a solid synced cloud to a hollow cloud when an edit awaits upload', async () => {
  connected();
  vi.stubGlobal('fetch', vi.fn(async (_url, init) => {
    const body = JSON.parse(String(init.body));
    return new Response(JSON.stringify({ version: 1, snapshot: body.snapshot || { version: 1, entries: [] } }));
  }));
  render(<App />);
  const synced = await screen.findByRole('button', { name: /云端同步：云端与本地已同步/ });
  expect(synced.querySelector('svg')?.getAttribute('fill')).toBe('currentColor');
  fireEvent.click(screen.getByRole('button', { name: '记录今天' }));
  fireEvent.change(screen.getByRole('textbox', { name: '你的回答' }), { target: { value: 'A new draft' } });
  const pending = screen.getByRole('button', { name: /云端同步：本地修改待上传/ });
  expect(pending.querySelector('svg')?.getAttribute('fill')).toBe('none');
  expect(pending.textContent).toBe('待上传');
});
it('shows a conflict and preserves local data when both sides have changed without AI calls', async () => {
  connected(); const requestAI = vi.spyOn(ai, 'requestAI');
  let resolve!: (r: Response) => void;
  vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>(r => { resolve = r; })));
  const { container } = render(<App />);
  expect(screen.getByRole('button', { name: /云端同步：正在同步/ })).toBeDefined();
  expect((container.querySelector('fieldset') as HTMLFieldSetElement).disabled).toBe(true);
  await act(async () => { resolve(new Response('{"version":2,"snapshot":{"version":1,"entries":[]}}')); });
  await waitFor(() => expect((container.querySelector('fieldset') as HTMLFieldSetElement).disabled).toBe(false));
  expect(localStorage.getItem(ENTRIES_KEY)).toContain('Unuploaded private original');
  expect(readSyncBackups(localStorage)).toEqual([]);
  expect(screen.getByRole('button', { name: /云端同步：本地与云端有不同内容/ })).toBeDefined();
  expect(requestAI).not.toHaveBeenCalled();
});
it('offers offline editing after three seconds while the startup request is pending', async () => {
  connected(); vi.useFakeTimers();
  vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>(() => {})));
  const { container } = render(<App />);
  expect(screen.queryByRole('button', { name: '继续离线编辑' })).toBeNull();
  await act(async () => { await vi.advanceTimersByTimeAsync(3001); });
  fireEvent.click(screen.getByRole('button', { name: '继续离线编辑' }));
  expect((container.querySelector('fieldset') as HTMLFieldSetElement).disabled).toBe(false);
  fireEvent.click(screen.getByRole('button', { name: '记录今天' }));
  fireEvent.change(screen.getByRole('textbox', { name: '你的回答' }), { target: { value: 'Continued offline draft' } });
  expect(localStorage.getItem(ENTRIES_KEY)).toContain('Continued offline draft');
});
it('creates a system-generated immutable credential and shows only read-only sharing controls', async () => {
  const fetcher = vi.fn(async () => new Response('{"version":1,"snapshot":{"version":1,"entries":[]}}'));
  vi.stubGlobal('fetch', fetcher);
  render(<App />);
  fireEvent.click(screen.getByRole('button', { name: /云端同步：未开启/ }));
  fireEvent.click(screen.getByRole('button', { name: '创建同步空间' }));
  await screen.findByRole('button', { name: '查看口令与二维码' });
  const saved = JSON.parse(localStorage.getItem(SYNC_KEY)!);
  expect(TOKEN_PATTERN.test(saved.token)).toBe(true);
  await waitFor(() => expect(saved.version).toBe(1));
  expect(screen.queryByRole('textbox', { name: '连接已有空间' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '查看口令与二维码' }));
  expect((screen.getByLabelText('系统生成的固定同步口令') as HTMLTextAreaElement).readOnly).toBe(true);
  expect(fetcher).toHaveBeenCalledTimes(2);
});
it('rejects an invalid connection without saving a credential or replacing existing diaries', async () => {
  saveEntries(localStorage, [createEntry([], 'daily')]); const original = localStorage.getItem(ENTRIES_KEY);
  vi.stubGlobal('fetch', vi.fn(async () => new Response('{"error":"space_not_found"}', { status: 404 })));
  render(<App />);
  fireEvent.click(screen.getByRole('button', { name: /云端同步：未开启/ }));
  fireEvent.change(screen.getByLabelText('连接已有空间'), { target: { value: `ld1_${'A'.repeat(43)}` } });
  fireEvent.click(screen.getByRole('button', { name: '连接已有空间' }));
  await screen.findByRole('alert');
  expect(localStorage.getItem(SYNC_KEY)).toBeNull(); expect(localStorage.getItem(ENTRIES_KEY)).toBe(original);
});

it('lets the user inspect and resolve a conflicting entry before uploading the merge', async () => {
  const local = connected();
  const cloud = { ...local, draft: 'Cloud draft' };
  let plans = 0;
  vi.stubGlobal('fetch', vi.fn(async (_url, init) => {
    const body = JSON.parse(String(init.body));
    if (body.action === 'pull') return new Response(JSON.stringify({ version: 2, snapshot: { version: 1, entries: [cloud] } }));
    if (body.action === 'plan') {
      plans++;
      return new Response(JSON.stringify(plans === 1
        ? { version: 2, baseAvailable: true, conflicts: [{ key: `id:${local.id}`, reason: 'changed', local, cloud }], snapshot: null }
        : { version: 2, baseAvailable: true, conflicts: [], snapshot: { version: 1, entries: [cloud] } }));
    }
    if (body.action === 'push') return new Response(JSON.stringify({ version: 3, snapshot: body.snapshot }));
    throw new Error('Unexpected action');
  }));
  render(<App />);
  const status = await screen.findByRole('button', { name: /云端同步：本地与云端有不同内容/ });
  fireEvent.click(status);
  fireEvent.click(screen.getByRole('button', { name: '合并日记' }));
  await screen.findByText('同一篇日记有不同修改');
  fireEvent.click(screen.getByRole('radio', { name: /云端：/ }));
  fireEvent.click(screen.getByRole('button', { name: '确认合并' }));
  await waitFor(() => expect(localStorage.getItem(ENTRIES_KEY)).toContain('Cloud draft'));
  expect(readSyncBackups(localStorage)[0].entries[0].draft).toBe('Unuploaded private original');
});
