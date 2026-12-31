import { useEffect, useRef, useState } from 'react';
import { Camera, Check, Copy, Download, RefreshCw, X } from 'lucide-react';
import QRCode from 'qrcode';
import jsQR from 'jsqr';
import type { DiarySync, SyncView } from '../sync';
import { SYNC_ENDPOINT } from '../sync-config';
import { TOKEN_PATTERN } from '../sync-format';
import type { Entry } from '../types';

function download(entries: Entry[], date: string) {
  const url = URL.createObjectURL(new Blob([JSON.stringify({ version: 1, exportedAt: date, entries }, null, 2)], { type: 'application/json' }));
  const a = document.createElement('a'); a.href = url; a.download = `little-days-before-sync-${date.slice(0, 10)}.json`; a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function EntryPreview({ entry }: { entry: Entry }) {
  return <article className="sync-entry-preview"><strong>{entry.date} · {entry.title}</strong>
    {entry.summary && <p>{entry.summary}</p>}
    {entry.messages.map(message => <div key={message.id}><p><b>{message.role === 'user' ? '你' : '搭子'}：</b>{message.content}</p>{message.english && <p>{message.english}</p>}{message.chinese && <p>{message.chinese}</p>}{message.explanation && <p>{message.explanation}</p>}</div>)}
    {entry.draft && <p><b>未发送草稿：</b>{entry.draft}</p>}
  </article>;
}

export default function SyncPanel({ controller, view }: { controller: DiarySync | null; view: SyncView }) {
  const [token, setToken] = useState('');
  const [error, setError] = useState('');
  const [working, setWorking] = useState(false);
  const [show, setShow] = useState(false);
  const [qr, setQR] = useState('');
  const [preview, setPreview] = useState<string | null>(null);
  const [scanning, setScanning] = useState(false);
  const video = useRef<HTMLVideoElement>(null);
  const stream = useRef<MediaStream | null>(null);
  const scanTimer = useRef<ReturnType<typeof setInterval> | undefined>(undefined);
  const stopped = useRef(false);
  const [copied, setCopied] = useState(false);
  const [choices, setChoices] = useState<Record<string, 'local' | 'cloud'>>({});
  const stopCamera = () => { stopped.current = true; stream.current?.getTracks().forEach(t => t.stop()); stream.current = null; clearInterval(scanTimer.current); setScanning(false); };
  useEffect(() => () => { stopped.current = true; stream.current?.getTracks().forEach(t => t.stop()); clearInterval(scanTimer.current); }, []);
  useEffect(() => {
    if (!show || !view.token) { setQR(''); return; }
    let cancelled = false;
    void QRCode.toDataURL(view.token, { width: 220, margin: 2, errorCorrectionLevel: 'M' }).then(value => { if (!cancelled) setQR(value); }).catch(() => setError('二维码生成失败，请复制口令。'));
    return () => { cancelled = true; };
  }, [show, view.token]);
  async function action(callback: () => Promise<void> | void) {
    setWorking(true); setError('');
    try { await callback(); } catch (e) { setError((e as Error).message); }
    finally { setWorking(false); }
  }
  function decode(source: CanvasImageSource, width: number, height: number): boolean {
    const canvas = document.createElement('canvas');
    const scale = Math.min(1, 1200 / Math.max(width, height));
    canvas.width = Math.round(width * scale); canvas.height = Math.round(height * scale);
    const context = canvas.getContext('2d');
    if (!context) throw new Error('此浏览器无法读取二维码，请粘贴口令。');
    context.drawImage(source, 0, 0, canvas.width, canvas.height);
    const data = context.getImageData(0, 0, canvas.width, canvas.height);
    const result = jsQR(data.data, data.width, data.height);
    if (!result || !TOKEN_PATTERN.test(result.data)) return false;
    setToken(result.data); stopCamera(); setError(''); return true;
  }
  async function startCamera() {
    stopped.current = false; setError('');
    try {
      if (!navigator.mediaDevices?.getUserMedia) throw new Error('此浏览器无法调用相机，请读取二维码图片或粘贴口令。');
      const media = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' }, audio: false });
      if (stopped.current) { media.getTracks().forEach(t => t.stop()); return; }
      stream.current = media; setScanning(true);
      // The video stays mounted so the stream can be assigned immediately.
      video.current!.srcObject = media; await video.current!.play();
      scanTimer.current = setInterval(() => {
        if (video.current?.videoWidth) {
          try { decode(video.current, video.current.videoWidth, video.current.videoHeight); }
          catch { stopCamera(); setError('无法识别二维码，请粘贴口令。'); }
        }
      }, 400);
    } catch (e) { stopCamera(); setError((e as Error).message); }
  }
  const disabled = working || view.status === 'syncing' || !SYNC_ENDPOINT;
  return <section className="sync-panel" aria-label="云端同步设置">
    <p className="small">无需账号。创建一个同步空间，在其他设备粘贴或扫描同一口令，就能自动同步完整日记。</p>
    <div role="status" className={`sync-detail ${view.status}`}><strong>{view.message}</strong>{view.lastSyncedAt && <p>上次成功同步：{new Date(view.lastSyncedAt).toLocaleString('zh-CN')}</p>}</div>
    {!SYNC_ENDPOINT && <p className="small">云同步已暂停，日记继续本地保存。已有口令和备份仍保留。</p>}
    {view.token ? <>
      <div className="sync-actions"><button className="secondary" onClick={() => setShow(!show)}>{show ? '隐藏口令与二维码' : '查看口令与二维码'}</button><button className="secondary" onClick={() => void action(() => controller?.sync())} disabled={disabled}><RefreshCw size={15} />立即同步</button></div>
      {show && <div className="sync-passphrase"><label htmlFor="sync-token">系统生成的固定同步口令</label><textarea id="sync-token" readOnly value={view.token} autoComplete="off" spellCheck={false} /><button className="text-button" onClick={() => void action(async () => { await navigator.clipboard.writeText(view.token); setCopied(true); })}>{copied ? <Check size={14} /> : <Copy size={14} />}{copied ? '已复制' : '复制口令'}</button>{qr && <img src={qr} width="220" height="220" alt="连接此同步空间的二维码" />}</div>}
      {view.legacy && <button className="secondary" disabled={disabled} onClick={() => { if (window.confirm('将当前设备的日记迁移到新同步服务，并保留旧设置和本地备份。是否继续？')) void action(() => controller?.migrate()); }}>迁移此设备到新服务</button>}
      <p className="small muted">口令保存在此浏览器，不支持自定义或修改。持有口令的人可以读写日记，请自行妥善保存；没有邮箱找回功能。</p>
    </> : <>
      <button className="primary" disabled={disabled || !controller || !SYNC_ENDPOINT} onClick={() => void action(() => controller!.create())}>创建同步空间</button>
      <div className="key-field"><label htmlFor="existing-sync-token">连接已有空间</label><div className="key-input"><input id="existing-sync-token" type="password" placeholder="粘贴已有设备的同步口令" value={token} autoComplete="off" onChange={e => setToken(e.target.value.trim())} /></div></div>
      <div className="sync-actions"><button className="secondary" disabled={disabled || !controller || !SYNC_ENDPOINT || !TOKEN_PATTERN.test(token)} onClick={() => void action(() => controller!.connect(token))}>连接已有空间</button><button className="text-button" disabled={scanning} onClick={() => void startCamera()}><Camera size={15} />扫描二维码</button><label className="text-button scan-file">读取二维码图片<input type="file" accept="image/*" onChange={e => {
        const file = e.target.files?.[0]; if (!file) return;
        void action(async () => {
          if (file.size > 10 * 1024 * 1024) throw new Error('二维码图片超过 10 MB。');
          const url = URL.createObjectURL(file);
          try { const image = new Image(); image.src = url; await image.decode(); if (!decode(image, image.naturalWidth, image.naturalHeight)) throw new Error('未识别到有效同步口令，请重新选择图片。'); }
          finally { URL.revokeObjectURL(url); }
        }); e.target.value = '';
      }} /></label></div>
      <video ref={video} className={scanning ? 'sync-camera' : 'sync-camera hidden-camera'} muted playsInline />{scanning && <button className="text-button" onClick={stopCamera}><X size={14} />停止扫描</button>}
      <p className="small muted">连接后可选择合并或覆盖，二维码只在本机识别，不上传图片。</p>
    </>}
    {view.conflict && <section className="sync-conflicts" aria-label="同步冲突处理">
      <h3>选择同步方式</h3><p className="small">处理之前可继续编辑；本地或云端内容变化时需重新选择。</p>
      <div className="sync-actions">
        <button className="secondary" disabled={disabled} onClick={() => { setChoices({}); void action(() => controller?.prepareMerge()); }}>合并日记</button>
        <button className="secondary" disabled={disabled} onClick={() => { if (window.confirm('用云端全部日记覆盖本地？本地内容会先备份。')) void action(() => controller?.overwrite('cloud')); }}>云端覆盖本地</button>
        <button className="secondary" disabled={disabled} onClick={() => { if (window.confirm('用本地全部日记覆盖云端？云端当前版本会保留在历史中。')) void action(() => controller?.overwrite('local')); }}>本地覆盖云端</button>
      </div>
      {view.conflict.conflicts && <>
        {!view.conflict.baseAvailable && <p className="small">共同历史不可用：无法确认的删除不会自动执行。</p>}
        {view.conflict.conflicts.map(conflict => <fieldset key={conflict.key} className="sync-detail">
          <legend>{conflict.reason === 'date' ? '同一天有两篇日记' : conflict.reason === 'deleted' ? '删除与修改冲突' : '同一篇日记有不同修改'}</legend>
          {(['local', 'cloud'] as const).map(side => <div key={side} style={{ marginBlock: '0.5rem' }}>
            <label><input type="radio" name={conflict.key} checked={choices[conflict.key] === side} onChange={() => setChoices(current => ({ ...current, [conflict.key]: side }))} />
              {side === 'local' ? ' 本地：' : ' 云端：'}{conflict[side] ? `${conflict[side]!.date} · ${conflict[side]!.title}` : '已删除'}</label>
            {conflict[side] && <details><summary>查看内容</summary><EntryPreview entry={conflict[side]!} /></details>}
          </div>)}
        </fieldset>)}
        <button className="primary" disabled={disabled || view.conflict.conflicts.some(c => !choices[c.key])} onClick={() => void action(() => controller?.prepareMerge(choices))}>确认合并</button>
      </>}
    </section>}
    {view.token && !view.legacy && <section aria-label="云端历史版本">
      <h3>云端历史版本 · 最近 5 份</h3>
      <button className="secondary" disabled={disabled} onClick={() => void action(() => controller?.loadHistory())}>查看历史版本</button>
      <ul className="sync-backups">{view.history?.map(h => <li key={h.version}><span>版本 {h.version} · {new Date(h.date).toLocaleString('zh-CN')}</span><div><button className="text-button" disabled={disabled} onClick={() => void action(() => controller?.previewCloud(h.version))}>查看</button><button className="text-button" disabled={disabled} onClick={() => { if (window.confirm('恢复此云端历史版本？本地内容会先备份，当前云端版本也会保留为历史。')) void action(() => controller?.restoreCloud(h.version)); }}>恢复</button></div>{view.historyPreview?.version === h.version && <div className="backup-preview">{view.historyPreview.entries.map(e => <EntryPreview key={e.id} entry={e} />)}</div>}</li>)}</ul>
    </section>}
    {error && <p role="alert" className="sync-error">{error}</p>}
    <h3>覆盖前备份 · 最近 5 份</h3>
    {view.backups.length === 0 ? <p className="small muted">尚无覆盖前备份。</p> : <ul className="sync-backups">{view.backups.map(b => <li key={b.id}><span>{new Date(b.date).toLocaleString('zh-CN')} · {b.entries.length} 篇</span><div><button className="text-button" onClick={() => setPreview(preview === b.id ? null : b.id)}>查看</button><button className="text-button" onClick={() => download(b.entries, b.date)}><Download size={13} />导出</button><button className="text-button" disabled={disabled} onClick={() => { if (window.confirm('恢复这份备份将替换当前日记，并按同步规则上传。当前内容会先备份，是否恢复？')) void action(() => controller?.restore(b.id)); }}>恢复</button></div>{preview === b.id && <div className="backup-preview">{b.entries.map(e => <EntryPreview key={e.id} entry={e} />)}</div>}</li>)}</ul>}
  </section>;
}
