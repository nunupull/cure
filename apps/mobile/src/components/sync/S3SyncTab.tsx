import { useEffect, useState } from 'react';
import { CheckCircle2, HardDrive, Lock, LogOut, RefreshCw } from 'lucide-react';
import { generateSaltBase64 } from '@cure/sync-protocol';
import { useMobileStore } from '../../store/mobileStore';
import type { ParsedMobilePairing } from '../../sync/pairingCodec';
import { OfflineCacheManager } from './OfflineCacheManager';
import { SyncSecurityAndDiagnosticsPanel } from './SyncSecurityAndDiagnosticsPanel';

const S3_PRESETS: Array<{ label: string; endpoint: string; region: string }> = [
  { label: 'Cloudflare R2', endpoint: '', region: 'auto' },
  { label: 'MinIO 自托管', endpoint: 'http://192.168.1.10:9000', region: 'us-east-1' },
  { label: '阿里云 OSS', endpoint: 'https://oss-cn-hangzhou.aliyuncs.com', region: 'oss-cn-hangzhou' },
  { label: 'AWS S3', endpoint: 'https://s3.us-east-1.amazonaws.com', region: 'us-east-1' }
];

function hasPlaceholderAccountId(url: string): boolean {
  return /<账号ID>|<AccountID>|你的AccountID|<account[_-]?id>/i.test(url);
}

export function S3SyncTab({
  prefill
}: {
  prefill: ParsedMobilePairing | null;
}) {
  const s3Session = useMobileStore((s) => s.s3Session);
  const syncStatus = useMobileStore((s) => s.syncStatus);
  const syncError = useMobileStore((s) => s.syncError);
  const pendingOutboxCount = useMobileStore((s) => s.pendingOutboxCount);
  const lastSyncedAt = useMobileStore((s) => s.lastSyncedAt);
  const testS3Server = useMobileStore((s) => s.testS3Server);
  const connectS3Sync = useMobileStore((s) => s.connectS3Sync);
  const disconnectS3Sync = useMobileStore((s) => s.disconnectS3Sync);
  const syncNow = useMobileStore((s) => s.syncNow);

  const [endpoint, setEndpoint] = useState(s3Session?.endpoint ?? '');
  const [bucket, setBucket] = useState(s3Session?.bucket ?? '');
  const [region, setRegion] = useState(s3Session?.region ?? 'auto');
  const [prefix, setPrefix] = useState(s3Session?.prefix ?? '');
  const [accessKeyId, setAccessKeyId] = useState(s3Session?.accessKeyId ?? '');
  const [secretAccessKey, setSecretAccessKey] = useState('');
  const [e2eeEnabled, setE2eeEnabled] = useState(Boolean(s3Session?.e2ee?.enabled));
  const [e2eePassphrase, setE2eePassphrase] = useState('');
  const [e2eeSalt, setE2eeSalt] = useState(s3Session?.e2ee?.salt ?? '');

  const [testing, setTesting] = useState(false);
  const [testMsg, setTestMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [errText, setErrText] = useState('');

  useEffect(() => {
    if (prefill && prefill.ok && prefill.profile === 's3') {
      setEndpoint(prefill.endpoint);
      setBucket(prefill.bucket);
      setRegion(prefill.region || 'auto');
      setPrefix(prefill.keyPrefix || '');
      setAccessKeyId(prefill.accessKeyId);
      if (prefill.secretAccessKey) setSecretAccessKey(prefill.secretAccessKey);
      if (prefill.e2ee?.enabled) {
        setE2eeEnabled(true);
        if (prefill.e2ee.passphrase) setE2eePassphrase(prefill.e2ee.passphrase);
        if (prefill.e2ee.salt) setE2eeSalt(prefill.e2ee.salt);
      }
    }
  }, [prefill]);

  const handleTest = async () => {
    if (hasPlaceholderAccountId(endpoint)) {
      setTestMsg({
        ok: false,
        text: '请将地址中的 <账号ID> 替换为你的真实 Cloudflare 账号 ID'
      });
      return;
    }
    setTesting(true);
    setTestMsg(null);
    setErrText('');
    try {
      const res = await testS3Server({
        endpoint: endpoint.trim(),
        bucket: bucket.trim(),
        region: region.trim() || 'auto',
        prefix: prefix.trim(),
        accessKeyId: accessKeyId.trim(),
        secretAccessKey: secretAccessKey.trim()
      });
      setTestMsg({ ok: res.ok, text: res.humanMessage });
    } finally {
      setTesting(false);
    }
  };

  const handleConnect = async (e: React.FormEvent) => {
    e.preventDefault();
    if (hasPlaceholderAccountId(endpoint)) {
      setErrText('请将地址中的 <账号ID> 替换为你的真实 Cloudflare 账号 ID');
      return;
    }
    if (!endpoint.trim() || !bucket.trim() || !accessKeyId.trim() || !secretAccessKey.trim()) {
      setErrText('请填写 S3 Endpoint、Bucket、Access Key ID 与 Secret Access Key');
      return;
    }
    if (e2eeEnabled && e2eePassphrase.trim().length < 8) {
      setErrText('端到端加密口令至少需要 8 个字符');
      return;
    }
    setSubmitting(true);
    setErrText('');
    try {
      const res = await connectS3Sync({
        endpoint: endpoint.trim(),
        region: region.trim() || 'auto',
        bucket: bucket.trim(),
        prefix: prefix.trim(),
        accessKeyId: accessKeyId.trim(),
        secretAccessKey: secretAccessKey.trim(),
        e2ee: e2eeEnabled
          ? {
              enabled: true,
              passphrase: e2eePassphrase.trim(),
              salt: e2eeSalt.trim() || generateSaltBase64(),
              ...(prefill?.ok && prefill.profile === 's3' && prefill.e2ee?.previousEpochs
                ? { previousEpochs: prefill.e2ee.previousEpochs }
                : {})
            }
          : undefined
      });
      if (!res.ok) {
        setErrText(res.error || '连接 S3 对象存储失败');
      } else {
        setSecretAccessKey('');
      }
    } finally {
      setSubmitting(false);
    }
  };

  if (s3Session) {
    return (
      <div className="space-y-3">
        <div
          style={{ backgroundColor: 'var(--surface-paper)' }}
          className="rounded-[16px] border border-[var(--hairline)] p-4"
        >
          <div className="flex items-start justify-between gap-2">
            <div className="min-w-0">
              <div className="flex items-center gap-1.5 text-[15px] font-semibold text-ink">
                <HardDrive size={15.5} style={{ color: 'var(--accent-seal)' }} />
                <span className="truncate">{s3Session.bucket}</span>
              </div>
              <div className="mt-1 truncate font-mono text-[12px] text-ink-muted">
                {s3Session.endpoint}
                {s3Session.prefix ? `/${s3Session.prefix}` : ''}
              </div>
              {s3Session.e2ee?.enabled && (
                <div
                  className="mt-2 inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-[12px] font-medium"
                  style={{
                    backgroundColor: 'var(--accent-indigo-soft)',
                    color: 'var(--accent-indigo)'
                  }}
                >
                  <Lock size={11.5} />
                  <span>端到端加密 · {s3Session.e2ee.keyId.slice(0, 8)}</span>
                </div>
              )}
            </div>
            <span
              className="inline-flex shrink-0 items-center gap-1 rounded-full px-2.5 py-1 text-[12px] font-medium"
              style={{
                backgroundColor: 'var(--sem-success-soft)',
                color: 'var(--sem-success)'
              }}
            >
              <CheckCircle2 size={12} />
              {syncStatus === 'syncing' ? '同步中' : '已连接'}
            </span>
          </div>

          <div className="cure-tabular mt-3 flex items-center justify-between border-t border-[var(--hairline)] pt-2.5 text-[12px] text-ink-muted">
            <span>
              {pendingOutboxCount > 0 ? `本地待推送 ${pendingOutboxCount} 条` : 'S3 对象存储已连通'}
            </span>
            {lastSyncedAt && (
              <span>
                {new Date(lastSyncedAt).toLocaleTimeString('zh-CN', {
                  hour: '2-digit',
                  minute: '2-digit'
                })}
              </span>
            )}
          </div>

          {syncError && (
            <div className="mt-2.5 rounded-[10px] bg-[var(--sem-danger-soft)] px-3 py-2 text-[12.5px] text-[var(--sem-danger)]">
              {syncError}
            </div>
          )}
        </div>

        <div className="grid grid-cols-2 gap-2.5">
          <button
            type="button"
            disabled={syncStatus === 'syncing'}
            onClick={() => void syncNow()}
            className="flex min-h-[46px] items-center justify-center gap-1.5 rounded-[14px] bg-[var(--accent-seal)] text-[14px] font-semibold text-[var(--ink-on-seal)] active:scale-[0.98]"
          >
            <RefreshCw size={15} className={syncStatus === 'syncing' ? 'animate-spin' : ''} />
            立即同步
          </button>
          <button
            type="button"
            onClick={() => void disconnectS3Sync()}
            className="flex min-h-[46px] items-center justify-center gap-1.5 rounded-[14px] border border-[var(--hairline-strong)] bg-sunken text-[13.5px] font-medium text-ink-secondary"
          >
            <LogOut size={14.5} />
            断开 S3
          </button>
        </div>

        <SyncSecurityAndDiagnosticsPanel />

        <OfflineCacheManager activeTargetKey={s3Session.syncTargetKey} />
      </div>
    );
  }

  return (
    <form onSubmit={(e) => void handleConnect(e)} className="space-y-3">
      <div className="flex flex-wrap gap-1.5">
        {S3_PRESETS.map((p) => (
          <button
            key={p.label}
            type="button"
            onClick={() => {
              setEndpoint(p.endpoint);
              setRegion(p.region);
            }}
            className="min-h-[36px] rounded-full border border-[var(--hairline-strong)] bg-paper px-3 text-[12.5px] font-medium text-ink-secondary active:bg-sunken"
          >
            {p.label}
          </button>
        ))}
      </div>

      <div className="flex gap-2">
        <input
          value={endpoint}
          onChange={(e) => setEndpoint(e.target.value)}
          placeholder="https://<账号ID>.r2.cloudflarestorage.com"
          inputMode="url"
          autoCapitalize="none"
          className="min-h-[46px] min-w-0 flex-1 rounded-[12px] border border-[var(--hairline-strong)] bg-paper px-3.5 text-[14px] text-ink placeholder:text-ink-faint focus:border-[var(--accent-seal)] focus:outline-none"
        />
        <button
          type="button"
          disabled={testing || !endpoint.trim() || !bucket.trim()}
          onClick={() => void handleTest()}
          className="min-h-[46px] shrink-0 rounded-[12px] border border-[var(--hairline-strong)] bg-sunken px-3.5 text-[13.5px] font-medium text-ink-secondary active:bg-paper disabled:opacity-40"
        >
          {testing ? '检测中…' : '测试连接'}
        </button>
      </div>

      {testMsg && (
        <div
          className="cure-tabular rounded-[10px] px-3 py-2 text-[12.5px] font-medium"
          style={{
            backgroundColor: testMsg.ok ? 'var(--sem-success-soft)' : 'var(--sem-danger-soft)',
            color: testMsg.ok ? 'var(--sem-success)' : 'var(--sem-danger)'
          }}
        >
          {testMsg.text}
        </div>
      )}

      <div className="grid grid-cols-2 gap-2">
        <input
          value={bucket}
          onChange={(e) => setBucket(e.target.value)}
          placeholder="存储桶 Bucket"
          autoCapitalize="none"
          className="min-h-[46px] min-w-0 rounded-[12px] border border-[var(--hairline-strong)] bg-paper px-3.5 font-mono text-[13.5px] text-ink placeholder:text-ink-faint focus:border-[var(--accent-seal)] focus:outline-none"
        />
        <input
          value={region}
          onChange={(e) => setRegion(e.target.value)}
          placeholder="区域 Region (auto)"
          autoCapitalize="none"
          className="min-h-[46px] min-w-0 rounded-[12px] border border-[var(--hairline-strong)] bg-paper px-3.5 font-mono text-[13.5px] text-ink placeholder:text-ink-faint focus:border-[var(--accent-seal)] focus:outline-none"
        />
      </div>

      <input
        value={prefix}
        onChange={(e) => setPrefix(e.target.value)}
        placeholder="目录前缀（可选，如 notes）"
        autoCapitalize="none"
        className="min-h-[46px] w-full rounded-[12px] border border-[var(--hairline-strong)] bg-paper px-3.5 font-mono text-[13.5px] text-ink placeholder:text-ink-faint focus:border-[var(--accent-seal)] focus:outline-none"
      />

      <input
        value={accessKeyId}
        onChange={(e) => setAccessKeyId(e.target.value)}
        placeholder="Access Key ID"
        autoCapitalize="none"
        className="min-h-[46px] w-full rounded-[12px] border border-[var(--hairline-strong)] bg-paper px-3.5 font-mono text-[13.5px] text-ink placeholder:text-ink-faint focus:border-[var(--accent-seal)] focus:outline-none"
      />

      <input
        type="password"
        value={secretAccessKey}
        onChange={(e) => setSecretAccessKey(e.target.value)}
        placeholder="Secret Access Key"
        className="min-h-[46px] w-full rounded-[12px] border border-[var(--hairline-strong)] bg-paper px-3.5 text-[14px] text-ink placeholder:text-ink-faint focus:border-[var(--accent-seal)] focus:outline-none"
      />

      <div className="rounded-[14px] border border-[var(--hairline)] bg-paper/75 px-3.5 py-2.5">
        <button
          type="button"
          onClick={() => {
            const next = !e2eeEnabled;
            setE2eeEnabled(next);
            if (next && !e2eeSalt) setE2eeSalt(generateSaltBase64());
          }}
          className="flex min-h-[38px] w-full items-center justify-between text-left"
        >
          <span className="inline-flex items-center gap-2 text-[13.5px] font-medium text-ink">
            <Lock size={14.5} style={{ color: 'var(--accent-indigo)' }} />
            端到端加密（可选）
          </span>
          <span
            className="rounded-full px-2.5 py-0.5 text-[12px] font-semibold"
            style={{
              backgroundColor: e2eeEnabled ? 'var(--accent-indigo-soft)' : 'var(--surface-sunken)',
              color: e2eeEnabled ? 'var(--accent-indigo)' : 'var(--ink-muted)'
            }}
          >
            {e2eeEnabled ? '已开启' : '未开启'}
          </span>
        </button>

        {e2eeEnabled && (
          <div className="mt-2.5 space-y-2 border-t border-[var(--hairline)] pt-2.5">
            <input
              type="password"
              value={e2eePassphrase}
              onChange={(e) => setE2eePassphrase(e.target.value)}
              placeholder="端到端加密口令（至少 8 位）"
              className="min-h-[44px] w-full rounded-[10px] border border-[var(--hairline-strong)] bg-sunken/60 px-3 text-[13.5px] text-ink placeholder:text-ink-faint focus:border-[var(--accent-indigo)] focus:outline-none"
            />
            <input
              value={e2eeSalt}
              onChange={(e) => setE2eeSalt(e.target.value)}
              placeholder="加密盐值（与桌面端一致）"
              autoCapitalize="none"
              className="min-h-[44px] w-full rounded-[10px] border border-[var(--hairline-strong)] bg-sunken/60 px-3 font-mono text-[12.5px] text-ink placeholder:text-ink-faint focus:border-[var(--accent-indigo)] focus:outline-none"
            />
          </div>
        )}
      </div>

      {errText && (
        <div className="rounded-[10px] bg-[var(--sem-danger-soft)] px-3 py-2 text-[12.5px] text-[var(--sem-danger)]">
          {errText}
        </div>
      )}

      <button
        type="submit"
        disabled={submitting}
        className="min-h-[48px] w-full rounded-[14px] bg-[var(--accent-seal)] text-[14.5px] font-semibold text-[var(--ink-on-seal)] active:scale-[0.99] disabled:opacity-50"
      >
        {submitting ? '正在校验并启用…' : '保存并启用 S3 同步'}
      </button>
    </form>
  );
}
