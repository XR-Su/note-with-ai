import type { AccountInfo, PublicClientApplication } from '@azure/msal-browser';
import { validateChange } from './journal';
import type { SyncChange } from './types';
import type { CloudFile, SyncDrive } from './sync';

export const GRAPH_URL = 'https://graph.microsoft.com/v1.0';
const SCOPES = ['Files.ReadWrite.AppFolder'];
export const changeFileName = (id: string) => `little-days-${id}.json`;

export class CloudError extends Error {
  constructor(message: string, public readonly loginRequired = false, public readonly retryAfter = 30) { super(message); }
}

export function authRedirectUri(): string {
  return new URL('auth.html', new URL('.', window.location.href)).href;
}

const clients = new Map<string, Promise<PublicClientApplication>>();
async function getClient(clientId: string): Promise<PublicClientApplication> {
  if (!/^[a-f0-9-]{36}$/i.test(clientId)) throw new CloudError('请先配置 Microsoft 应用的客户端 ID。');
  let client = clients.get(clientId);
  if (!client) {
    client = (async () => {
      const { PublicClientApplication } = await import('@azure/msal-browser');
      const app = new PublicClientApplication({
        auth: { clientId, authority: 'https://login.microsoftonline.com/consumers', redirectUri: authRedirectUri() },
        cache: { cacheLocation: 'sessionStorage' },
      });
      await app.initialize();
      return app;
    })();
    clients.set(clientId, client);
    void client.catch(() => clients.delete(clientId));
  }
  return client;
}

export async function signInOneDrive(clientId: string): Promise<AccountInfo> {
  try {
    const app = await getClient(clientId);
    const result = await app.loginPopup({ scopes: SCOPES, prompt: 'select_account' });
    if (!result.account) throw new Error('missing account');
    return result.account;
  } catch (error) {
    if (error instanceof CloudError) throw error;
    throw new CloudError('Microsoft 登录未完成。请允许登录弹窗，并检查个人账户、客户端 ID 和回调地址。', true);
  }
}

export async function oneDriveToken(clientId: string, accountId: string): Promise<string> {
  try {
    const app = await getClient(clientId);
    const account = app.getAllAccounts().find(a => a.homeAccountId === accountId);
    if (!account) throw new Error('missing account');
    const result = await app.acquireTokenSilent({ scopes: SCOPES, account });
    if (result.account?.homeAccountId !== accountId) throw new Error('account mismatch');
    return result.accessToken;
  } catch (error) {
    if (error instanceof CloudError) throw error;
    throw new CloudError('OneDrive 登录已失效，请重新登录同一账户。本地日记和待同步修改已保留。', true);
  }
}

export async function clearOneDriveSession(clientId: string, accountId: string): Promise<void> {
  const app = await getClient(clientId);
  const account = app.getAllAccounts().find(a => a.homeAccountId === accountId);
  if (account) await app.clearCache({ account });
}

// The injectable base and fetch are for contract tests; the UI always uses the fixed Microsoft Graph URL.
export class GraphDrive implements SyncDrive {
  private rootId: string | null = null;
  constructor(private token: () => Promise<string>, private base = GRAPH_URL, private fetcher: typeof fetch = fetch, private timeoutMs = 20000) {}

  private async request(path: string, signal: AbortSignal, init: RequestInit = {}): Promise<Response> {
    const url = path.startsWith('/') ? `${this.base}${path}` : path;
    if (!url.startsWith(`${this.base}/`)) throw new CloudError('OneDrive 返回了不可信的分页地址。');
    signal.throwIfAborted();
    const token = await this.token();
    signal.throwIfAborted();
    return this.fetchResponse(url, signal, { ...init, headers: { ...init.headers, Authorization: `Bearer ${token}` } });
  }

  private async fetchResponse(url: string, signal: AbortSignal, init: RequestInit = {}): Promise<Response> {
    const controller = new AbortController();
    const abort = () => controller.abort(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const response = await this.fetcher(url, { ...init, signal: controller.signal, credentials: 'omit' });
      if (!response.ok) {
        const code = response.status;
        if (code === 401) throw new CloudError('OneDrive 授权已失效，请重新登录。本地内容已保留。', true);
        if (code === 403) throw new CloudError('OneDrive 拒绝访问，请检查应用文件夹权限并重新授权。', true);
        if (code === 429) {
          const retry = response.headers.get('Retry-After');
          const seconds = retry && /^\d+$/.test(retry) ? Number(retry) : retry ? (Date.parse(retry) - Date.now()) / 1000 : 60;
          throw new CloudError('OneDrive 请求过于频繁，稍后自动重试。待同步修改已保留。', false, Number.isFinite(seconds) ? Math.max(30, seconds) : 60);
        }
        if (code === 507) throw new CloudError('OneDrive 空间不足，请清理网盘后重试。');
        throw new CloudError(`OneDrive 请求失败（${code}），本地内容已保留，请稍后重试。`);
      }
      // Read while the deadline is active; a stalled response body also needs a timeout.
      const text = await response.text();
      if (text.length > 20 * 1024 * 1024) throw new CloudError('OneDrive 响应超过 20 MB，已停止同步。');
      return new Response(text || null, { status: response.status, headers: response.headers });
    } catch (error) {
      if (signal.aborted) throw signal.reason;
      if (error instanceof CloudError) throw error;
      throw new CloudError(controller.signal.aborted ? 'OneDrive 请求超时，待同步修改已保留。' : '无法连接 OneDrive，请检查网络或跨域访问。待同步修改已保留。');
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
    }
  }

  private async root(signal: AbortSignal): Promise<string> {
    if (this.rootId) return this.rootId;
    const data = await (await this.request('/me/drive/special/approot', signal)).json();
    if (typeof data.id !== 'string' || !data.id || !data.folder) throw new CloudError('OneDrive 应用文件夹响应无效。');
    this.rootId = data.id;
    return data.id;
  }

  async list(signal: AbortSignal): Promise<CloudFile[]> {
    const root = await this.root(signal);
    let path: string | undefined = `/me/drive/items/${encodeURIComponent(root)}/children?$select=id,name,file,eTag`;
    const seen = new Set<string>();
    const files: CloudFile[] = [];
    while (path) {
      if (seen.has(path)) throw new CloudError('OneDrive 分页响应重复。');
      seen.add(path);
      const data: { value: Record<string, unknown>[]; '@odata.nextLink'?: unknown } = await (await this.request(path, signal)).json();
      if (!Array.isArray(data.value)) throw new CloudError('OneDrive 文件列表响应无效。');
      for (const file of data.value) {
        if (typeof file.name !== 'string') throw new CloudError('OneDrive 文件信息无效。');
        if (!file.name.startsWith('little-days-')) continue;
        const match = /^little-days-([a-f0-9-]{36})\.json$/.exec(file.name);
        if (!match || !file.file || typeof file.id !== 'string' || !file.id) throw new CloudError('OneDrive 同步文件名或类型无效。');
        if (file.eTag !== undefined && typeof file.eTag !== 'string') throw new CloudError('OneDrive 文件版本信息无效。');
        files.push({ id: file.id, changeId: match[1], eTag: file.eTag as string | undefined });
      }
      const next: unknown = data['@odata.nextLink'];
      if (next !== undefined && typeof next !== 'string') throw new CloudError('OneDrive 分页地址无效。');
      path = next;
    }
    return files;
  }

  async read(file: CloudFile, signal: AbortSignal): Promise<SyncChange> {
    // /content redirects are prohibited by browsers after an Authorization CORS preflight.
    const metadata = await (await this.request(`/me/drive/items/${encodeURIComponent(file.id)}?$select=id,@microsoft.graph.downloadUrl`, signal)).json();
    const link: unknown = metadata['@microsoft.graph.downloadUrl'];
    if (typeof link !== 'string') throw new CloudError('OneDrive 未返回文件下载地址。');
    let url: URL;
    try { url = new URL(link); } catch { throw new CloudError('OneDrive 文件下载地址无效。'); }
    const localTest = this.base !== GRAPH_URL && url.origin === new URL(this.base).origin;
    if ((url.protocol !== 'https:' && !localTest) || url.username || url.password) throw new CloudError('OneDrive 文件下载地址不安全。');
    signal.throwIfAborted();
    // Never send the Graph token or browser credentials to a preauthenticated download URL.
    const response = await this.fetchResponse(url.href, signal);
    const text = await response.text();
    if (text.length > 20 * 1024 * 1024) throw new CloudError('OneDrive 同步文件超过 20 MB。');
    try { return validateChange(JSON.parse(text)); }
    catch { throw new CloudError('OneDrive 同步文件损坏或版本不受支持。已保留本地日记，请导出备份后检查文件。'); }
  }

  async write(change: SyncChange, signal: AbortSignal): Promise<void> {
    const root = await this.root(signal);
    const safe = validateChange(change);
    await this.request(`/me/drive/items/${encodeURIComponent(root)}:/${changeFileName(safe.id)}:/content`, signal,
      { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(safe) });
  }

  async remove(file: CloudFile, signal: AbortSignal): Promise<void> {
    await this.request(`/me/drive/items/${encodeURIComponent(file.id)}`, signal, { method: 'DELETE' });
  }
}
