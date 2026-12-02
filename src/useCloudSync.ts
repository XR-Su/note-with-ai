import { useEffect, useRef, useState } from 'react';
import type { AccountInfo } from '@azure/msal-browser';
import { ONEDRIVE_CLIENT_KEY, readEntries, readSyncStore, saveSyncStore, SYNC_STORE_KEY } from './journal';
import { authRedirectUri, clearOneDriveSession, CloudError, GraphDrive, oneDriveToken, signInOneDrive } from './onedrive';
import { emptySyncState, recordEntries, recoveryHistory, syncedEntries, synchronize } from './sync';
import type { Entry, SyncChange, SyncState, SyncStore } from './types';

interface Options {
  initialStore: SyncStore | null;
  getEntries: () => Entry[];
  requireWrite: () => void;
  writeEntries: (entries: Entry[]) => void;
  canApply: () => boolean;
  onAccountSwitch: () => void;
}

export function useCloudSync(options: Options) {
  const opts = useRef(options);
  opts.current = options;
  const [store, setStore] = useState(options.initialStore);
  const storeRef = useRef(store);
  const lastRaw = useRef<string | null | undefined>(undefined);
  const dirty = useRef(false);
  const [clientId, setClientId] = useState(() => {
    try { return localStorage.getItem(ONEDRIVE_CLIENT_KEY) || import.meta.env.VITE_MICROSOFT_CLIENT_ID || ''; }
    catch { return import.meta.env.VITE_MICROSOFT_CLIENT_ID || ''; }
  });
  const clientRef = useRef(clientId);
  clientRef.current = clientId;
  const [status, setStatus] = useState<'idle' | 'syncing' | 'login' | 'error' | 'offline'>('idle');
  const [error, setError] = useState('');
  const [connecting, setConnecting] = useState(false);
  const [candidate, setCandidate] = useState<AccountInfo | null>(null);
  const controller = useRef<AbortController | null>(null);
  const inFlight = useRef(new Set<string>());
  const retryAt = useRef(0);
  const [revision, setRevision] = useState(0);

  function saveStore(next: SyncStore) {
    opts.current.requireWrite();
    const raw = localStorage.getItem(SYNC_STORE_KEY);
    if (lastRaw.current === undefined) lastRaw.current = raw;
    if (raw !== lastRaw.current) throw new Error('另一标签页更改了同步账户，已停止写入。请导出备份后刷新。');
    storeRef.current = next;
    setStore(next);
    try {
      saveSyncStore(localStorage, next);
      lastRaw.current = localStorage.getItem(SYNC_STORE_KEY);
      dirty.current = false;
    } catch (e) { dirty.current = true; throw e; }
  }

  function persist(entries: Entry[]) {
    opts.current.requireWrite();
    const root = storeRef.current;
    if (root) {
      const account = root.activeAccount;
      const next = account ? { ...root, accounts: { ...root.accounts, [account]: { ...root.accounts[account],
        state: recordEntries(root.accounts[account].state, opts.current.getEntries(), entries, new Date(), inFlight.current) } } } : { ...root, localEntries: entries };
      saveStore(next);
    }
    opts.current.writeEntries(entries);
    setRevision(r => r + 1);
  }

  async function syncNow(manual = false) {
    const account = storeRef.current?.activeAccount;
    if (!account || controller.current || dirty.current || !opts.current.canApply()) return;
    if (!navigator.onLine) { setStatus('offline'); return; }
    if (!manual && Date.now() < retryAt.current) return;
    try { opts.current.requireWrite(); }
    catch { return; }
    const ctrl = new AbortController();
    controller.current = ctrl;
    setStatus('syncing');
    setError('');
    const get = (): SyncState => {
      ctrl.signal.throwIfAborted();
      if (dirty.current) throw new Error('同步队列尚未成功保存，已暂停上传。请先导出备份并恢复本地存储。');
      const root = storeRef.current;
      if (root?.activeAccount !== account) throw new DOMException('Account changed', 'AbortError');
      return root.accounts[account].state;
    };
    const save = (state: SyncState) => {
      get();
      if (!opts.current.canApply()) throw new DOMException('Journal is busy', 'AbortError');
      const nextEntries = syncedEntries(state);
      const changed = JSON.stringify(nextEntries) !== JSON.stringify(opts.current.getEntries());
      const root = storeRef.current!;
      saveStore({ ...root, accounts: { ...root.accounts, [account]: { ...root.accounts[account], state } } });
      if (changed) opts.current.writeEntries(nextEntries);
    };
    try {
      const drive = new GraphDrive(() => oneDriveToken(clientRef.current, account));
      const write = drive.write.bind(drive);
      drive.write = async (change, signal) => {
        inFlight.current.add(change.id);
        try { await write(change, signal); } finally { inFlight.current.delete(change.id); }
      };
      await synchronize(drive, get, save, ctrl.signal);
      if (controller.current === ctrl) { setStatus('idle'); retryAt.current = 0; }
    } catch (e) {
      if (controller.current !== ctrl || ctrl.signal.aborted) return;
      if (e instanceof DOMException && e.name === 'AbortError') { setStatus('idle'); return; }
      const failure = e instanceof Error ? e : new Error('OneDrive 同步失败。');
      setError(failure.message);
      setStatus(e instanceof CloudError && e.loginRequired ? 'login' : 'error');
      retryAt.current = e instanceof CloudError && e.loginRequired ? Infinity : Date.now() + (e instanceof CloudError ? e.retryAfter : 30) * 1000;
    } finally {
      if (controller.current === ctrl) controller.current = null;
    }
  }
  const syncRef = useRef(syncNow);
  syncRef.current = syncNow;

  useEffect(() => {
    try { lastRaw.current = localStorage.getItem(SYNC_STORE_KEY); }
    catch { /* Initial load already reports storage protection. */ }
    return () => { controller.current?.abort(); controller.current = null; };
  }, []);

  useEffect(() => {
    if (!store?.activeAccount) return;
    const timer = setTimeout(() => void syncRef.current(), 1500);
    return () => clearTimeout(timer);
  }, [store?.activeAccount, revision]);

  useEffect(() => {
    const online = () => { retryAt.current = 0; void syncRef.current(); };
    const offline = () => { controller.current?.abort(); controller.current = null; setStatus('offline'); };
    const focus = () => { if (document.visibilityState === 'visible') void syncRef.current(); };
    const storage = (e: StorageEvent) => {
      if (e.key === SYNC_STORE_KEY || e.key === null) { controller.current?.abort(); controller.current = null; }
    };
    window.addEventListener('online', online);
    window.addEventListener('offline', offline);
    document.addEventListener('visibilitychange', focus);
    window.addEventListener('storage', storage);
    const timer = setInterval(() => void syncRef.current(), 30000);
    return () => {
      clearInterval(timer);
      window.removeEventListener('online', online);
      window.removeEventListener('offline', offline);
      document.removeEventListener('visibilitychange', focus);
      window.removeEventListener('storage', storage);
    };
  }, []);

  async function activate(account: AccountInfo, includeLocal: boolean) {
    opts.current.requireWrite();
    if (!opts.current.canApply()) throw new Error('请先结束当前 AI 请求或保存正在编辑的回答，再切换账户。');
    const previous = storeRef.current;
    const root = previous || { version: 1 as const, activeAccount: null, localEntries: opts.current.getEntries(), accounts: {} };
    const id = account.homeAccountId;
    if (!id || ['__proto__', 'constructor', 'prototype'].includes(id)) throw new Error('Microsoft 账户身份无效。');
    const profile = Object.hasOwn(root.accounts, id) ? root.accounts[id] : { label: account.username || account.name || '个人 OneDrive',
      state: includeLocal ? recordEntries(emptySyncState(), [], root.localEntries) : emptySyncState() };
    controller.current?.abort();
    controller.current = null;
    const next = { ...root, activeAccount: id, accounts: { ...root.accounts, [id]: profile } };
    try { saveStore(next); }
    catch (e) { storeRef.current = previous; setStore(previous); throw e; }
    opts.current.onAccountSwitch();
    opts.current.writeEntries(syncedEntries(profile.state));
    retryAt.current = 0;
    setStatus('idle');
    setCandidate(null);
    setError('');
    setRevision(r => r + 1);
  }

  async function connect() {
    if (connecting) return;
    setConnecting(true);
    setError('');
    try {
      opts.current.requireWrite();
      if (!opts.current.canApply()) throw new Error('请先结束当前 AI 请求或保存正在编辑的回答，再登录。');
      const account = await signInOneDrive(clientRef.current);
      opts.current.requireWrite();
      const root = storeRef.current;
      const local = root?.localEntries || opts.current.getEntries();
      if (!root?.accounts[account.homeAccountId] && local.length) setCandidate(account);
      else await activate(account, false);
    } catch (e) { setError((e as Error).message); }
    finally { setConnecting(false); }
  }

  async function chooseMerge(includeLocal: boolean) {
    if (!candidate) return;
    try { await activate(candidate, includeLocal); }
    catch (e) { setError((e as Error).message); }
  }

  async function disconnect() {
    const root = storeRef.current;
    if (!root?.activeAccount) return;
    try {
      opts.current.requireWrite();
      if (!opts.current.canApply()) throw new Error('请先结束当前 AI 请求或保存正在编辑的回答，再断开账户。');
      const account = root.activeAccount;
      controller.current?.abort();
      controller.current = null;
      const next = { ...root, activeAccount: null };
      try { saveStore(next); }
      catch (e) { storeRef.current = root; setStore(root); throw e; }
      opts.current.onAccountSwitch();
      opts.current.writeEntries(next.localEntries);
      setStatus('idle');
      setError('');
      try { await clearOneDriveSession(clientRef.current, account); } catch { /* Local disconnection already succeeded. */ }
    } catch (e) { setError((e as Error).message); }
  }

  function configure(value: string) {
    try {
      const next = value.trim();
      if (!/^[a-f0-9-]{36}$/i.test(next)) throw new Error('客户端 ID 应为 Microsoft 应用注册页面提供的 UUID。');
      if (storeRef.current?.activeAccount) throw new Error('请先断开当前账户，再修改客户端 ID。');
      localStorage.setItem(ONEDRIVE_CLIENT_KEY, next);
      setClientId(next);
      setError('');
    } catch (e) { setError((e as Error).message); }
  }

  function restore(change: SyncChange) {
    if (!change.entry) return;
    try {
      if (!opts.current.canApply()) throw new Error('请先结束当前 AI 请求或保存正在编辑的回答，再恢复历史。');
      const restored = { ...change.entry, updatedAt: new Date().toISOString() };
      const next = opts.current.getEntries().filter(e => !(e.mode === 'daily' && restored.mode === 'daily' && e.date === restored.date) && e.id !== restored.id);
      persist([...next, restored]);
      setError('');
    } catch (e) { setError((e as Error).message); }
  }

  const account = store?.activeAccount ? store.accounts[store.activeAccount] : null;
  function reload() {
    const fresh = readSyncStore(localStorage);
    storeRef.current = fresh;
    setStore(fresh);
    lastRaw.current = localStorage.getItem(SYNC_STORE_KEY);
    return fresh ? fresh.activeAccount ? syncedEntries(fresh.accounts[fresh.activeAccount].state) : fresh.localEntries : readEntries(localStorage);
  }
  return { clientId, redirectUri: authRedirectUri(), account, status, error, connecting, candidate,
    localCount: store?.localEntries.length ?? opts.current.getEntries().length,
    history: account ? recoveryHistory(account.state) : [],
    pending: account?.state.pending.length || 0,
    persist, reload, connect, configure, chooseMerge, cancelMerge: () => setCandidate(null), disconnect,
    syncNow: () => syncRef.current(true), restore };
}
