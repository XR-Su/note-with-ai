import { useEffect, useRef, useState } from 'react';
import { ArrowDownToLine, Check, ExternalLink, KeyRound, ShieldCheck, Upload, X } from 'lucide-react';
import { providers } from '../ai';
import { validMemoryDays } from '../journal';
import type { Settings } from '../types';
import SyncPanel from './SyncPanel';
import type { DiarySync, SyncView } from '../sync';

export default function SettingsDialog({ settings, onSave, onClose, syncController, syncView, initialTab = 'keys', onExport, onImport, importDisabled, backupNotice }: { settings: Settings; onSave: (settings: Settings) => void; onClose: () => void; syncController?: DiarySync | null; syncView?: SyncView; initialTab?: 'keys' | 'sync'; onExport: () => void; onImport: (file: File) => void; importDisabled: boolean; backupNotice: string }) {
  const [value, setValue] = useState<Settings>({ ...settings, keys: { ...settings.keys } });
  const [memoryDays, setMemoryDays] = useState(String(settings.memoryDays));
  const memoryValid = /^\d+$/.test(memoryDays) && validMemoryDays(Number(memoryDays));
  const ref = useRef<HTMLDialogElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const [tab, setTab] = useState<'keys' | 'backup' | 'sync'>(initialTab);
  useEffect(() => {
    const dialog = ref.current;
    dialog?.showModal?.();
    return () => dialog?.close?.();
  }, []);
  return <dialog ref={ref} open={!HTMLDialogElement.prototype.showModal} className="settings-dialog" aria-labelledby="settings-title" onCancel={onClose} onClick={e => { if (e.target === e.currentTarget) onClose(); }}>
    <div className="dialog-content">
      <div className="dialog-heading"><span className="eyebrow">YOUR WRITING COMPANION</span><button className="icon-button" autoFocus aria-label="关闭设置" onClick={onClose}><X size={20} /></button></div>
      <h2 id="settings-title">{tab === 'sync' ? '让小日子，在设备间同步' : tab === 'backup' ? '给小日子，留一份备份' : '给小日子，找一位搭子'}</h2><p className="muted">{tab === 'sync' ? '记住一个口令，接着写同一份日记。' : tab === 'backup' ? '导出或导入你的日记备份。' : '选择你喜欢的 AI，让记录更轻松一点。'}</p>
      <div className="tabs"><button className={tab === 'keys' ? 'selected' : ''} onClick={() => setTab('keys')}>模型与密钥</button><button className={tab === 'backup' ? 'selected' : ''} onClick={() => setTab('backup')}>导入导出</button><button className={tab === 'sync' ? 'selected' : ''} onClick={() => setTab('sync')}>云端同步</button></div>
      {tab === 'sync' && syncView && <SyncPanel controller={syncController || null} view={syncView} />}
      {tab === 'keys' ? <>
        <div className="provider-options">{(['deepseek', 'minimax'] as const).map(p => <button key={p} className={`provider-option ${value.provider === p ? 'selected' : ''}`} onClick={() => setValue({ ...value, provider: p })}><span className="provider-letter">{p === 'deepseek' ? 'D' : 'M'}</span><span><strong>{providers[p].name}</strong><small>{providers[p].model}</small></span>{value.provider === p && <Check size={18} />}</button>)}</div>
        <div className="key-field" key={value.provider}><label htmlFor={`key-${value.provider}`}>{providers[value.provider].name} API 密钥</label><div className="key-input"><KeyRound size={16} /><input id={`key-${value.provider}`} type="password" autoComplete="off" placeholder="填写你自己的 API Key" value={value.keys[value.provider]} onChange={e => setValue({ ...value, keys: { ...value.keys, [value.provider]: e.target.value } })} /></div><a href={providers[value.provider].console} target="_blank" rel="noreferrer">到官方平台获取密钥 <ExternalLink size={12} /></a></div>
        <label className="checkbox-row"><input type="checkbox" checked={value.rememberKeys} onChange={e => setValue({ ...value, rememberKeys: e.target.checked })} /><span>在此浏览器记住 API 密钥</span></label>
        <p className="small muted">默认仅保留在当前页面内存中，刷新后需重新填写。勾选后密钥将以明文保存在浏览器本地，请勿在共享设备上使用。</p>
        <div className="key-field"><label htmlFor="memory-days">日记记忆追溯天数</label><div className="key-input"><input id="memory-days" type="number" min="0" max="180" step="1" value={memoryDays} aria-describedby="memory-help memory-error" aria-invalid={!memoryValid} onChange={e => setMemoryDays(e.target.value)} /><span>天</span></div><p id="memory-help" className="small muted">0 表示关闭，最多 180 天。仅用于“记录今天”：从这篇日记日期往前追溯，只参考已归档日记的标题和正文，不读取旧原始对话。从发送第一条回答后生效，“拾起回忆”不受影响。保存后用于下一次请求。</p>{!memoryValid && <p id="memory-error" role="alert" className="small">请输入 0–180 的整数。</p>}</div>
        <div className="privacy-note"><ShieldCheck size={19} /><p>未开启云同步时，日记只保存在你的浏览器；开启后完整日记与草稿会同步到云端。调用 AI 时发送当前这一篇的对话；开启日记记忆后，聊天还会发送追溯范围内已归档日记的日期、标题和正文，不发送旧原始对话。纠错和归档只使用当前篇。</p></div>
      </> : tab === 'backup' ? <section className="backup-panel" aria-label="日记备份">
        <p className="small muted">导出 JSON 备份仅包含日记，不包含 API 密钥。导入时会合并记录，已有相同 ID 或同一天的日记不会被覆盖。</p>
        <div className="backup-actions"><button className="secondary" onClick={onExport}><ArrowDownToLine size={16} />导出备份</button><button className="secondary" disabled={importDisabled} onClick={() => fileInput.current?.click()}><Upload size={16} />导入备份</button></div>
        <input ref={fileInput} type="file" accept=".json,application/json" hidden onChange={e => { const file = e.currentTarget.files?.[0]; e.currentTarget.value = ''; if (file) onImport(file); }} />
        {backupNotice && <p className="small backup-notice" role="status">{backupNotice}</p>}
      </section> : null}
      {tab === 'keys' && <button className="primary full" disabled={!memoryValid} onClick={() => onSave({ ...value, memoryDays: Number(memoryDays), keys: { deepseek: value.keys.deepseek.trim(), minimax: value.keys.minimax.trim() } })}>保存设置 <Check size={16} /></button>}
    </div>
  </dialog>;
}
