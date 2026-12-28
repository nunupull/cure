import { useEffect, useMemo, useState } from 'react';
import { ChevronDown, ChevronRight, Copy, KeyRound, Lock, Plus, Server, ShieldOff, Trash2 } from 'lucide-react';
import { toast } from 'sonner';
import { generateSaltBase64, generateSelfHostDockerCompose, type CureSyncE2eeEpoch } from '@cure/sync-protocol';
import { syncController, type SyncE2eeConfig } from '../../store/syncClient';

async function copyToClipboard(val: string, label: string): Promise<void> {
  if (!val.trim()) return;
  try {
    await navigator.clipboard.writeText(val);
    toast.success(`已复制${label}`);
  } catch {
    toast.error('复制失败，请手动选中复制');
  }
}

export function ConnectedE2eeAccordion({ activeE2ee }: { activeE2ee?: SyncE2eeConfig }) {
  const [open, setOpen] = useState(false);
  const [passphrase, setPassphrase] = useState(activeE2ee?.passphrase ?? '');
  const [salt, setSalt] = useState(activeE2ee?.salt ?? '');
  const [addingOld, setAddingOld] = useState(false);
  const [oldPassphrase, setOldPassphrase] = useState('');
  const [oldSalt, setOldSalt] = useState('');
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (activeE2ee?.enabled) {
      setPassphrase(activeE2ee.passphrase);
      setSalt(activeE2ee.salt);
    } else {
      setPassphrase('');
    }
  }, [activeE2ee?.enabled, activeE2ee?.passphrase, activeE2ee?.salt]);

  const isE2eeActive = Boolean(activeE2ee?.enabled);
  const prevEpochs = activeE2ee?.previousEpochs ?? [];

  const handleSave = async (enable: boolean, opts?: { clearPrev?: boolean; addOld?: boolean }): Promise<void> => {
    setSaving(true);
    try {
      const res = await syncController.configureE2ee({
        enabled: enable,
        passphrase,
        salt,
        ...(opts?.clearPrev ? { clearPreviousEpochs: true } : {}),
        ...(opts?.addOld ? { extraPreviousEpoch: { passphrase: oldPassphrase, salt: oldSalt } } : {})
      });
      if (res.enabled) {
        setSalt(res.salt ?? '');
        if (opts?.addOld) {
          setOldPassphrase('');
          setOldSalt('');
          setAddingOld(false);
          toast.success(`已补充历史解密密钥（共保留 ${res.historicalCount} 代旧密钥）`);
        } else if (opts?.clearPrev) {
          toast.success('已清空历史旧密钥环');
        } else {
          const histTip = res.historicalCount > 0 ? `，已保留 ${res.historicalCount} 代旧解密密钥` : '';
          toast.success(`已更新端到端加密主密钥（指纹 ${res.keyId}${histTip}）`);
        }
        void syncController.syncNow();
      } else {
        setPassphrase('');
        toast('已切换回默认明文同步');
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '更新加密配置失败');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="rounded-[var(--radius-xs)] border border-[var(--hairline)] bg-paper/80">
      <button
        type="button"
        onClick={() => {
          setOpen((v) => !v);
          if (!salt.trim()) setSalt(activeE2ee?.salt || generateSaltBase64());
        }}
        className="flex w-full items-center justify-between px-3 py-1.5 text-[12px] text-ink-secondary hover:text-ink"
      >
        <span className="inline-flex items-center gap-1.5">
          <Lock size={12} strokeWidth={1.65} />
          端到端加密与密钥轮换
          {prevEpochs.length > 0 && (
            <span className="cure-tabular rounded bg-[var(--accent-seal-soft)] px-1.5 py-0.5 text-[12px] text-[var(--accent-seal)]">
              保留 {prevEpochs.length} 代旧密钥
            </span>
          )}
        </span>
        {open ? <ChevronDown size={13} strokeWidth={1.65} /> : <ChevronRight size={13} strokeWidth={1.65} />}
      </button>
      {open && (
        <div className="flex flex-col gap-2 border-t border-[var(--hairline)] px-3 py-2.5 text-[12px]">
          <input
            type="password"
            value={passphrase}
            onChange={(e) => setPassphrase(e.target.value)}
            placeholder="主加密口令（至少 8 位，修改后旧密钥自动转入历史解密环）"
            className="rounded-[var(--radius-xs)] border border-[var(--hairline)] bg-paper px-2.5 py-1.5 text-[12px] text-ink"
          />
          <div className="flex items-center gap-1.5">
            <input
              value={salt}
              onChange={(e) => setSalt(e.target.value)}
              placeholder="主密钥盐值（轮换新世代时点击右侧生成新盐值）"
              className="min-w-0 flex-1 rounded-[var(--radius-xs)] border border-[var(--hairline)] bg-paper px-2.5 py-1.5 font-mono text-[12px] text-ink"
            />
            <button
              type="button"
              onClick={() => setSalt(generateSaltBase64())}
              className="cure-wash shrink-0 rounded-[var(--radius-xs)] border border-[var(--hairline-strong)] px-2 py-1 text-[12px] text-ink"
            >
              生成新盐值
            </button>
            <button
              type="button"
              onClick={() => void copyToClipboard(salt, '密钥盐值')}
              className="cure-wash shrink-0 rounded-[var(--radius-xs)] border border-[var(--hairline-strong)] p-1.5 text-ink-secondary"
              title="复制盐值"
            >
              <Copy size={12} strokeWidth={1.65} />
            </button>
          </div>

          {isE2eeActive && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-[var(--radius-xs)] bg-sunken/70 px-2.5 py-1.5 text-[12px] text-ink-secondary">
              <span className="inline-flex items-center gap-1.5 font-mono">
                <KeyRound size={12} strokeWidth={1.65} />
                主密钥 {activeE2ee?.keyId}
                {prevEpochs.length > 0
                  ? ` · 历史密钥 ${prevEpochs.map((e) => e.keyId.slice(0, 8)).join(', ')}`
                  : ' · 无历史旧密钥'}
              </span>
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => setAddingOld((v) => !v)}
                  className="cure-wash inline-flex items-center gap-1 rounded-[var(--radius-xs)] border border-[var(--hairline-strong)] bg-paper px-2 py-0.5 text-[12px] text-ink"
                >
                  <Plus size={11.5} strokeWidth={1.65} />
                  {addingOld ? '收起' : '补充旧口令'}
                </button>
                {prevEpochs.length > 0 && (
                  <button
                    type="button"
                    disabled={saving}
                    onClick={() => void handleSave(true, { clearPrev: true })}
                    className="cure-wash inline-flex items-center gap-1 rounded-[var(--radius-xs)] border border-[var(--hairline-strong)] bg-paper px-2 py-0.5 text-[12px] text-ink-secondary hover:text-[var(--sem-danger)]"
                  >
                    <Trash2 size={11.5} strokeWidth={1.65} />
                    清空历史
                  </button>
                )}
              </div>
            </div>
          )}

          {isE2eeActive && addingOld && (
            <div className="flex flex-wrap items-center gap-1.5 rounded-[var(--radius-xs)] border border-[var(--hairline)] bg-sunken/50 p-2">
              <input
                type="password"
                value={oldPassphrase}
                onChange={(e) => setOldPassphrase(e.target.value)}
                placeholder="历史旧口令（至少 8 位）"
                className="min-w-[140px] flex-1 rounded-[var(--radius-xs)] border border-[var(--hairline)] bg-paper px-2 py-1 text-[12px] text-ink"
              />
              <input
                value={oldSalt}
                onChange={(e) => setOldSalt(e.target.value)}
                placeholder="历史旧盐值"
                className="min-w-[140px] flex-1 rounded-[var(--radius-xs)] border border-[var(--hairline)] bg-paper px-2 py-1 font-mono text-[12px] text-ink"
              />
              <button
                type="button"
                disabled={saving || oldPassphrase.length < 8 || !oldSalt.trim()}
                onClick={() => void handleSave(true, { addOld: true })}
                className="rounded-[var(--radius-xs)] bg-[var(--accent-seal)] px-2.5 py-1 text-[12px] font-medium text-[var(--ink-on-seal)] disabled:opacity-50"
              >
                加入解密环
              </button>
            </div>
          )}

          <div className="flex items-center justify-end gap-2">
            {isE2eeActive && (
              <button
                type="button"
                disabled={saving}
                onClick={() => void handleSave(false)}
                className="cure-wash inline-flex items-center gap-1 rounded-[var(--radius-xs)] border border-[var(--hairline-strong)] px-2.5 py-1 text-[12px] text-ink-secondary disabled:opacity-50"
              >
                <ShieldOff size={12} strokeWidth={1.65} />
                切回明文
              </button>
            )}
            <button
              type="button"
              disabled={saving}
              onClick={() => void handleSave(true)}
              className="rounded-[var(--radius-xs)] bg-[var(--accent-seal)] px-3 py-1 text-[12px] font-medium text-[var(--ink-on-seal)] hover:bg-[var(--accent-seal-hover)] disabled:opacity-50"
            >
              {saving ? '派生密钥中…' : isE2eeActive ? '轮换 / 保存口令' : '启用加密'}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

export function PreConnectE2eeFields({
  enabled,
  onToggle,
  passphrase,
  onPassphraseChange,
  salt,
  onSaltChange,
  previousEpochs
}: {
  enabled: boolean;
  onToggle: (checked: boolean) => void;
  passphrase: string;
  onPassphraseChange: (val: string) => void;
  salt: string;
  onSaltChange: (val: string) => void;
  previousEpochs?: CureSyncE2eeEpoch[];
}) {
  return (
    <div className="rounded-[var(--radius-xs)] border border-[var(--hairline)] bg-paper/80 px-2.5 py-2">
      <label className="flex cursor-pointer items-center justify-between gap-1.5 text-[12px] text-ink-secondary">
        <span className="inline-flex items-center gap-1.5">
          <input
            type="checkbox"
            checked={enabled}
            onChange={(e) => {
              onToggle(e.target.checked);
              if (e.target.checked && !salt.trim()) onSaltChange(generateSaltBase64());
            }}
            className="accent-[var(--accent-seal)]"
          />
          <Lock size={12} strokeWidth={1.65} />
          启用端到端加密（可选，默认明文）
        </span>
        {enabled && previousEpochs && previousEpochs.length > 0 && (
          <span className="cure-tabular rounded bg-[var(--accent-seal-soft)] px-1.5 py-0.5 text-[12px] text-[var(--accent-seal)]">
            已附带 {previousEpochs.length} 代历史密钥
          </span>
        )}
      </label>
      {enabled && (
        <div className="mt-2 flex flex-col gap-1.5">
          <input
            required
            type="password"
            minLength={8}
            value={passphrase}
            onChange={(e) => onPassphraseChange(e.target.value)}
            placeholder="加密口令（至少 8 位，不上传远端）"
            className="rounded-[var(--radius-xs)] border border-[var(--hairline)] bg-paper px-2.5 py-1.5 text-[12px] text-ink"
          />
          <div className="flex items-center gap-1.5">
            <input
              required
              value={salt}
              onChange={(e) => onSaltChange(e.target.value)}
              placeholder="密钥盐值（多台设备须一致）"
              className="min-w-0 flex-1 rounded-[var(--radius-xs)] border border-[var(--hairline)] bg-paper px-2.5 py-1.5 font-mono text-[12px] text-ink"
            />
            <button
              type="button"
              onClick={() => onSaltChange(generateSaltBase64())}
              className="cure-wash shrink-0 rounded-[var(--radius-xs)] border border-[var(--hairline-strong)] px-2 py-1 text-[12px] text-ink"
            >
              生成
            </button>
            <button
              type="button"
              onClick={() => void copyToClipboard(salt, '密钥盐值')}
              className="cure-wash shrink-0 rounded-[var(--radius-xs)] border border-[var(--hairline-strong)] p-1.5 text-ink-secondary"
              title="复制盐值"
            >
              <Copy size={12} strokeWidth={1.65} />
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

export function SelfHostDockerComposeAccordion() {
  const [open, setOpen] = useState(false);
  const [port, setPort] = useState(8787);
  const [allowSignup, setAllowSignup] = useState(true);
  const [domain, setDomain] = useState('');

  const yamlText = useMemo(() => {
    try {
      return generateSelfHostDockerCompose({
        port,
        allowSignup,
        publicDomain: domain.trim() || null
      });
    } catch {
      return generateSelfHostDockerCompose({ port: 8787, allowSignup });
    }
  }, [port, allowSignup, domain]);

  return (
    <div className="rounded-[var(--radius-xs)] border border-[var(--hairline)] bg-paper/80">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="flex w-full items-center justify-between px-3 py-1.5 text-[12px] font-medium text-ink-secondary hover:text-ink"
      >
        <span className="inline-flex items-center gap-1.5">
          <Server size={12.5} strokeWidth={1.65} />
          一键生成服务端 Docker 部署配置
        </span>
        {open ? <ChevronDown size={13} strokeWidth={1.65} /> : <ChevronRight size={13} strokeWidth={1.65} />}
      </button>
      {open && (
        <div className="flex flex-col gap-2 border-t border-[var(--hairline)] px-3 py-2.5 text-[12px]">
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
            <label className="flex flex-col gap-1">
              <span className="text-ink-secondary">监听端口</span>
              <input
                type="number"
                min={1}
                max={65535}
                value={port}
                onChange={(e) => setPort(Number(e.target.value) || 8787)}
                className="rounded-[var(--radius-xs)] border border-[var(--hairline)] bg-paper px-2 py-1 font-mono text-[12px] text-ink"
              />
            </label>
            <label className="flex flex-col gap-1 sm:col-span-2">
              <span className="text-ink-secondary">反向代理域名（可选，留空为局域网端口直连）</span>
              <input
                value={domain}
                onChange={(e) => setDomain(e.target.value)}
                placeholder="https://sync.example.com"
                className="rounded-[var(--radius-xs)] border border-[var(--hairline)] bg-paper px-2 py-1 font-mono text-[12px] text-ink"
              />
            </label>
          </div>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <label className="flex cursor-pointer items-center gap-1.5 text-ink-secondary">
              <input
                type="checkbox"
                checked={allowSignup}
                onChange={(e) => setAllowSignup(e.target.checked)}
                className="accent-[var(--accent-seal)]"
              />
              允许注册新账号（创建个人账号后可随时关闭）
            </label>
            <button
              type="button"
              onClick={() => void copyToClipboard(yamlText, 'docker-compose.yml 配置')}
              className="cure-wash inline-flex items-center gap-1 rounded-[var(--radius-xs)] border border-[var(--hairline-strong)] bg-paper px-2.5 py-1 text-[12px] font-medium text-ink"
            >
              <Copy size={12} strokeWidth={1.65} />
              复制 docker-compose.yml
            </button>
          </div>
          <pre className="max-h-[164px] overflow-auto rounded-[var(--radius-xs)] bg-sunken/80 p-2.5 font-mono text-[12px] leading-relaxed text-ink">
            {yamlText}
          </pre>
        </div>
      )}
    </div>
  );
}
