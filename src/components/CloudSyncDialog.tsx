import { useEffect, useRef, useState } from 'react';
import { Cloud, CloudOff, History, RefreshCw, X } from 'lucide-react';
import type { useCloudSync } from '../useCloudSync';

export default function CloudSyncDialog({ cloud, disabled, onClose }: {
  cloud: ReturnType<typeof useCloudSync>; disabled: boolean; onClose: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [clientId, setClientId] = useState(cloud.clientId);
  const [historyOpen, setHistoryOpen] = useState(false);
  useEffect(() => {
    const element = dialog.current;
    element?.showModal?.();
    return () => element?.close?.();
  }, []);
  const working = disabled || cloud.connecting || cloud.status === 'syncing';
  return <dialog ref={dialog} open={!HTMLDialogElement.prototype.showModal} className="settings-dialog cloud-dialog" aria-labelledby="cloud-title" onCancel={onClose}>
    <div className="dialog-content">
      <div className="dialog-heading"><span className="eyebrow">YOUR DAYS, EVERYWHERE</span><button className="icon-button" autoFocus aria-label="关闭云端同步" onClick={onClose}><X size={20} /></button></div>
      <h2 id="cloud-title"><Cloud size={23} /> OneDrive 云端同步</h2>
      <p className="muted">使用同一个个人 Microsoft 账户，手机和电脑打开小日子后自动同步。</p>
      {cloud.error && <p role="alert" className="cloud-error">{cloud.error}</p>}
      {cloud.account ? <>
        <div className="cloud-account"><strong>{cloud.account.label}</strong><p role="status">{cloud.status === 'syncing' ? '正在同步…' : cloud.status === 'offline' ? '当前离线，联网后继续同步' : cloud.status === 'login' ? '需要重新登录，修改保留在本地' : cloud.status === 'error' ? '同步暂停，修改保留在本地' : cloud.pending ? `${cloud.pending} 项修改待同步` : cloud.account.state.lastSyncedAt ? '已与 OneDrive 同步' : '等待首次同步'}</p>{cloud.account.state.lastSyncedAt && <small>上次同步：{new Date(cloud.account.state.lastSyncedAt).toLocaleString()}</small>}</div>
        <div className="cloud-actions"><button className="primary" disabled={working} onClick={() => void cloud.syncNow()}><RefreshCw size={15} />立即同步</button><button className="secondary" disabled={working} onClick={() => void cloud.connect()}>重新登录 / 切换账户</button><button className="text-button" disabled={working} onClick={() => void cloud.disconnect()}><CloudOff size={15} />断开并返回本地日记</button></div>
        <p className="small muted">断开后此账户的本地副本和待上传队列仍独立保留，下次登录同一账户可继续同步。</p>
        <button className="text-button" aria-expanded={historyOpen} onClick={() => setHistoryOpen(!historyOpen)}><History size={15} />恢复历史（{cloud.history.length}）</button>
        {historyOpen && <div className="cloud-history">{cloud.history.length ? cloud.history.map(({ change, expiresAt }) => <article key={change.id}><strong>{change.entry!.title}</strong><p>{change.entry!.date} · {new Date(change.modifiedAt).toLocaleString()}</p><p className="history-preview">{change.entry!.draft || change.entry!.summary || change.entry!.messages.find(m => m.role === 'user')?.content || '尚未填写正文'}</p><small>可恢复至 {new Date(expiresAt).toLocaleDateString()}</small><button className="secondary" disabled={working} onClick={() => cloud.restore(change)}>恢复这个版本</button></article>) : <p className="small muted">暂无可恢复的旧版本。被覆盖或被删除的内容保留 30 天。</p>}</div>}
      </> : <>
        <p>连接后，完整日记、原文对话、英文结果和未发送草稿将存入你的 OneDrive 应用文件夹。AI 密钥和 AI 设置不会上传。</p>
        <p className="small muted">云端文件可在 OneDrive 查看，不是端到端加密。冲突按设备修改时间自动选择较晚版本，旧版本保留 30 天供恢复。</p>
        {!cloud.clientId && <p className="cloud-config-note">此部署尚未配置 Microsoft 应用。站点维护者需先注册支持个人账户的应用，并填写客户端 ID。</p>}
        <details open={!cloud.clientId}><summary>Microsoft 应用配置</summary><div className="key-field"><label htmlFor="cloud-client-id">Microsoft 应用客户端 ID（公开配置）</label><div className="key-input"><input id="cloud-client-id" value={clientId} autoComplete="off" onChange={e => setClientId(e.target.value)} placeholder="xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx" /></div><p className="small muted">SPA 回调地址：<code>{cloud.redirectUri}</code></p><button className="secondary" disabled={working || !clientId.trim()} onClick={() => cloud.configure(clientId)}>保存客户端 ID</button></div></details>
        <button className="primary full" disabled={working || !cloud.clientId || !!cloud.candidate} onClick={() => void cloud.connect()}>登录 OneDrive 并启用同步</button>
      </>}
      {cloud.candidate && <section className="cloud-merge" aria-labelledby="cloud-merge-title"><h3 id="cloud-merge-title">首次连接 {cloud.candidate.username || '此账户'}</h3><p>已有 {cloud.localCount} 篇未绑定账户的本地日记。是否将它们并入这个 OneDrive 账户？相同日记按修改时间合并；本地日记仍独立保留。</p><div className="cloud-actions"><button className="primary" disabled={working} onClick={() => void cloud.chooseMerge(true)}>合并本地日记并同步</button><button className="secondary" disabled={working} onClick={() => void cloud.chooseMerge(false)}>只读取此账户云端日记</button><button className="text-button" onClick={cloud.cancelMerge}>取消连接</button></div></section>}
      <p className="small muted cloud-footnote">应用打开时自动检查云端更新，离线修改联网后同步；关闭网页后不保证持续同步。请勿直接修改或删除应用文件夹中的同步文件。</p>
    </div>
  </dialog>;
}
