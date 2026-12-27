import { useEffect, useMemo, useState } from 'react';
import { ChevronDown, ChevronRight, Copy, Lock, Server, ShieldOff } from 'lucide-react';
import { toast } from 'sonner';
import { generateSaltBase64, generateSelfHostDockerCompose } from '@cure/sync-protocol';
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

  const handleSave = async (enable: boolean): Promise<void> => {
    setSaving(true);
    try {
      const res = await syncController.configureE2ee({ enabled: enable, passphrase, salt });
      if (res.enabled) {
        setSalt(res.salt ?? '');
        toast.success(`已启用端到端加密（指纹 ${res.keyId}）`);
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
          <Lock size={12} />
          端到端加密口令管理
        </span>
        {open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
      </button>
      {open && (
        <div className="flex flex-col gap-2 border-t border-[var(--hairline)] px-3 py-2.5 text-[12px]">
          <input
            type="password"
            value={passphrase}
            onChange={(e) => setPassphrase(e.target.value)}
            placeholder="加密口令（至少 8 位，仅存本机）"
            className="rounded-[var(--radius-xs)] border border-[var(--hairline)] bg-paper px-2.5 py-1.5 text-[12px] text-ink"
          />
          <div className="flex items-center gap-1.5">
            <input
              value={salt}
              onChange={(e) => setSalt(e.target.value)}
              placeholder="密钥盐值（多台设备须一致）"
              className="min-w-0 flex-1 rounded-[var(--radius-xs)] border border-[var(--hairline)] bg-paper px-2.5 py-1.5 font-mono text-[12px] text-ink"
            />
            <button
              type="button"
              onClick={() => setSalt(generateSaltBase64())}
              className="cure-wash shrink-0 rounded-[var(--radius-xs)] border border-[var(--hairline-strong)] px-2 py-1 text-[12px] text-ink"
            >
              生成盐值
            </button>
            <button
              type="button"
              onClick={() => void copyToClipboard(salt, '密钥盐值')}
              className="cure-wash shrink-0 rounded-[var(--radius-xs)] border border-[var(--hairline-strong)] p-1.5 text-ink-secondary"
              title="复制盐值"
            >
              <Copy size={12} />
            </button>
          </div>
          <div className="flex items-center justify-end gap-2">
            {isE2eeActive && (
              <button
                type="button"
                disabled={saving}
                onClick={() => void handleSave(false)}
                className="cure-wash inline-flex items-center gap-1 rounded-[var(--radius-xs)] border border-[var(--hairline-strong)] px-2.5 py-1 text-[12px] text-ink-secondary disabled:opacity-50"
              >
                <ShieldOff size={12} />
                切回明文
              </button>
            )}
            <button
              type="button"
              disabled={saving}
              onClick={() => void handleSave(true)}
              className="rounded-[var(--radius-xs)] bg-[var(--accent-seal)] px-3 py-1 text-[12px] font-medium text-[var(--ink-on-seal)] hover:bg-[var(--accent-seal-hover)] disabled:opacity-50"
            >
              {saving ? '派生密钥中…' : isE2eeActive ? '更新口令' : '启用加密'}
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
  onSaltChange
}: {
  enabled: boolean;
  onToggle: (checked: boolean) => void;
  passphrase: string;
  onPassphraseChange: (val: string) => void;
  salt: string;
  onSaltChange: (val: string) => void;
}) {
  return (
    <div className="rounded-[var(--radius-xs)] border border-[var(--hairline)] bg-paper/80 px-2.5 py-2">
      <label className="flex cursor-pointer items-center gap-1.5 text-[12px] text-ink-secondary">
        <input
          type="checkbox"
          checked={enabled}
          onChange={(e) => {
            onToggle(e.target.checked);
            if (e.target.checked && !salt.trim()) onSaltChange(generateSaltBase64());
          }}
          className="accent-[var(--accent-seal)]"
        />
        <Lock size={12} />
        启用端到端加密（可选，默认明文）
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
              <Copy size={12} />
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
          <Server size={12.5} />
          一键生成服务端 Docker 部署配置
        </span>
        {open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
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
              <Copy size={12} />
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
