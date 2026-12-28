import { useEffect, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  CloudOff,
  Copy,
  Download,
  Lock,
  LogOut,
  RefreshCw
} from 'lucide-react';
import { generateSaltBase64 } from '@cure/sync-protocol';
import { formatFileSize } from '@cure/core';
import { useMobileStore } from '../../store/mobileStore';
import type { ParsedMobilePairing } from '../../sync/pairingCodec';
import { OfflineCacheManager } from './OfflineCacheManager';
import { SyncSecurityAndDiagnosticsPanel } from './SyncSecurityAndDiagnosticsPanel';

export function CloudServerSyncTab({
  prefill
}: {
  prefill: ParsedMobilePairing | null;
}) {
  const hostedOnSyncServer = useMobileStore((s) => s.hostedOnSyncServer);
  const cloudSession = useMobileStore((s) => s.cloudSession);
  const syncStatus = useMobileStore((s) => s.syncStatus);
  const syncError = useMobileStore((s) => s.syncError);
  const pendingOutboxCount = useMobileStore((s) => s.pendingOutboxCount);
  const offlineBlobStats = useMobileStore((s) => s.offlineBlobStats);
  const lastSyncedAt = useMobileStore((s) => s.lastSyncedAt);
  const connectCloudSync = useMobileStore((s) => s.connectCloudSync);
  const testCloudServer = useMobileStore((s) => s.testCloudServer);
  const disconnectCloudSync = useMobileStore((s) => s.disconnectCloudSync);
  const cacheAllVaultBlobsOffline = useMobileStore((s) => s.cacheAllVaultBlobsOffline);
  const showBanner = useMobileStore((s) => s.showBanner);
  const syncNow = useMobileStore((s) => s.syncNow);

  const [mode, setMode] = useState<'login' | 'register'>('login');
  const [serverUrl, setServerUrl] = useState('');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [e2eeEnabled, setE2eeEnabled] = useState(false);
  const [e2eePassphrase, setE2eePassphrase] = useState('');
  const [e2eeSalt, setE2eeSalt] = useState('');
  const [prevPassphrase, setPrevPassphrase] = useState('');
  const [prevSalt, setPrevSalt] = useState('');
  const [showPrevKey, setShowPrevKey] = useState(false);

  const [testing, setTesting] = useState(false);
  const [testMsg, setTestMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [cachingBlobs, setCachingBlobs] = useState(false);
  const [errText, setErrText] = useState('');

  useEffect(() => {
    if (prefill && prefill.ok && prefill.profile === 'cure-server') {
      setServerUrl(prefill.serverUrl);
      if (prefill.username) setUsername(prefill.username);
      if (prefill.password) setPassword(prefill.password);
      if (prefill.e2ee?.enabled) {
        setE2eeEnabled(true);
        if (prefill.e2ee.passphrase) setE2eePassphrase(prefill.e2ee.passphrase);
        if (prefill.e2ee.salt) setE2eeSalt(prefill.e2ee.salt);
      }
      return;
    }
    if (!serverUrl) {
      if (cloudSession?.serverUrl) {
        setServerUrl(cloudSession.serverUrl);
      } else if (
        hostedOnSyncServer &&
        typeof window !== 'undefined' &&
        !/^https?:\/\/localhost/i.test(window.location.origin)
      ) {
        setServerUrl(window.location.origin);
      }
    }
  }, [prefill, hostedOnSyncServer, cloudSession?.serverUrl]);

  const handleTest = async () => {
    if (!serverUrl.trim()) return;
    setTesting(true);
    setTestMsg(null);
    try {
      const res = await testCloudServer(serverUrl);
      setTestMsg(
        res.ok
          ? {
              ok: true,
              text: `已连通 · ${res.latencyMs}ms${res.serverVersion ? ` (v${res.serverVersion})` : ''}`
            }
          : { ok: false, text: res.error || '无法连接到服务器' }
      );
    } finally {
      setTesting(false);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!serverUrl.trim() || !username.trim() || password.length < 8) {
      setErrText('请填写服务器地址、用户名和至少 8 位登录密码');
      return;
    }
    if (e2eeEnabled && e2eePassphrase.trim().length < 8) {
      setErrText('端到端加密口令至少需要 8 个字符');
      return;
    }
    setSubmitting(true);
    setErrText('');
    try {
      const res = await connectCloudSync({
        mode,
        serverUrl: serverUrl.trim(),
        username: username.trim(),
        password,
        e2ee: e2eeEnabled
          ? {
              enabled: true,
              passphrase: e2eePassphrase.trim(),
              salt: e2eeSalt.trim() || undefined,
              ...(prevPassphrase.trim() && prevSalt.trim()
                ? { previousPassphrase: prevPassphrase.trim(), previousSalt: prevSalt.trim() }
                : {}),
              ...(prefill?.ok && prefill.profile === 'cure-server' && prefill.e2ee?.previousEpochs
                ? { previousEpochs: prefill.e2ee.previousEpochs }
                : {})
            }
          : undefined
      });
      if (!res.ok) {
        setErrText(res.error || '登录失败');
      } else {
        setPassword('');
      }
    } finally {
      setSubmitting(false);
    }
  };

  if (cloudSession) {
    const isWarn =
      syncStatus === 'offline' || syncStatus === 'error' || syncStatus === 'warning';
    return (
      <div className="space-y-3">
        <div
          style={{ backgroundColor: 'var(--surface-paper)' }}
          className="rounded-[16px] border border-[var(--hairline)] p-4"
        >
          <div className="flex items-start justify-between gap-2">
            <div className="min-w-0">
              <div className="text-[15px] font-semibold text-ink">{cloudSession.username}</div>
              <div className="mt-0.5 truncate font-mono text-[12px] text-ink-muted">
                {cloudSession.serverUrl}
              </div>
              {cloudSession.e2ee?.enabled && (
                <div
                  className="mt-2 inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-[12px] font-medium"
                  style={{
                    backgroundColor: 'var(--accent-indigo-soft)',
                    color: 'var(--accent-indigo)'
                  }}
                >
                  <Lock size={11.5} />
                  <span>
                    端到端加密 · {cloudSession.e2ee.keyId.slice(0, 8)}
                    {cloudSession.e2ee.previousEpochs?.length
                      ? ` (+${cloudSession.e2ee.previousEpochs.length} 代旧密钥)`
                      : ''}
                  </span>
                </div>
              )}
            </div>

            <span
              className="inline-flex shrink-0 items-center gap-1 rounded-full px-2.5 py-1 text-[12px] font-medium"
              style={{
                backgroundColor: isWarn ? 'var(--sem-warning-soft)' : 'var(--sem-success-soft)',
                color: isWarn ? 'var(--sem-warning)' : 'var(--sem-success)'
              }}
            >
              {syncStatus === 'offline' ? (
                <CloudOff size={12} />
              ) : syncStatus === 'warning' || syncStatus === 'error' ? (
                <AlertTriangle size={12} />
              ) : (
                <CheckCircle2 size={12} />
              )}
              {syncStatus === 'syncing'
                ? '同步中'
                : syncStatus === 'offline'
                  ? '离线暂存'
                  : syncStatus === 'warning'
                    ? '附件待校验'
                    : syncStatus === 'error'
                      ? '待重试'
                      : '实时在线'}
            </span>
          </div>

          <div className="cure-tabular mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-[var(--hairline)] pt-2.5 text-[12px] text-ink-muted">
            <span>
              {pendingOutboxCount > 0 ? `待上传 ${pendingOutboxCount} 条` : '全部记录已同步'}
              {offlineBlobStats.count > 0
                ? ` · 已离线缓存 ${offlineBlobStats.count} 个附件 (${formatFileSize(offlineBlobStats.totalBytes)})`
                : ''}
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
            className="flex min-h-[46px] items-center justify-center gap-1.5 rounded-[14px] bg-[var(--accent-seal)] text-[14px] font-semibold text-[var(--ink-on-seal)] active:scale-[0.98] disabled:opacity-50"
          >
            <RefreshCw size={15} className={syncStatus === 'syncing' ? 'animate-spin' : ''} />
            立即同步
          </button>
          <button
            type="button"
            disabled={cachingBlobs}
            onClick={async () => {
              setCachingBlobs(true);
              try {
                const res = await cacheAllVaultBlobsOffline();
                showBanner({
                  message:
                    res.failed > 0
                      ? `已离线缓存 ${res.cached} 个附件，${res.failed} 个待重试`
                      : `已校验缓存 ${res.cached} 个 PDF 与图片附件`
                });
              } finally {
                setCachingBlobs(false);
              }
            }}
            className="flex min-h-[46px] items-center justify-center gap-1.5 rounded-[14px] border border-[var(--hairline-strong)] bg-paper text-[13.5px] font-medium text-ink active:bg-sunken disabled:opacity-50"
          >
            <Download size={14.5} />
            {cachingBlobs ? '缓存中…' : '离线缓存附件'}
          </button>
        </div>

        <SyncSecurityAndDiagnosticsPanel allowPasswordChange />

        <OfflineCacheManager activeTargetKey={cloudSession.syncTargetKey} />

        <button
          type="button"
          onClick={() => void disconnectCloudSync()}
          className="flex min-h-[44px] w-full items-center justify-center gap-1.5 rounded-[14px] bg-sunken text-[13.5px] font-medium text-ink-secondary active:opacity-80"
        >
          <LogOut size={14.5} />
          断开当前同步服务
        </button>
      </div>
    );
  }

  return (
    <form onSubmit={(e) => void handleSubmit(e)} className="space-y-3">
      <div className="grid grid-cols-2 gap-1 rounded-[12px] bg-sunken p-1">
        {(['login', 'register'] as const).map((m) => (
          <button
            key={m}
            type="button"
            onClick={() => setMode(m)}
            className="min-h-[40px] rounded-[9px] text-[13.5px] font-medium transition-colors"
            style={{
              backgroundColor: mode === m ? 'var(--surface-paper)' : 'transparent',
              color: mode === m ? 'var(--ink-primary)' : 'var(--ink-muted)'
            }}
          >
            {m === 'login' ? '登录已有账号' : '注册新账号'}
          </button>
        ))}
      </div>

      <div className="flex gap-2">
        <input
          value={serverUrl}
          onChange={(e) => setServerUrl(e.target.value)}
          placeholder="https://sync.example.com"
          inputMode="url"
          autoCapitalize="none"
          className="min-h-[46px] min-w-0 flex-1 rounded-[12px] border border-[var(--hairline-strong)] bg-paper px-3.5 text-[14px] text-ink placeholder:text-ink-faint focus:border-[var(--accent-seal)] focus:outline-none"
        />
        <button
          type="button"
          disabled={testing || !serverUrl.trim()}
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

      <input
        value={username}
        onChange={(e) => setUsername(e.target.value)}
        placeholder="用户名"
        autoCapitalize="none"
        autoComplete="username"
        className="min-h-[46px] w-full rounded-[12px] border border-[var(--hairline-strong)] bg-paper px-3.5 text-[14px] text-ink placeholder:text-ink-faint focus:border-[var(--accent-seal)] focus:outline-none"
      />

      <input
        type="password"
        value={password}
        onChange={(e) => setPassword(e.target.value)}
        placeholder="登录密码（至少 8 位）"
        autoComplete={mode === 'login' ? 'current-password' : 'new-password'}
        className="min-h-[46px] w-full rounded-[12px] border border-[var(--hairline-strong)] bg-paper px-3.5 text-[14px] text-ink placeholder:text-ink-faint focus:border-[var(--accent-seal)] focus:outline-none"
      />

      {/* Optional Zero-Knowledge E2EE Toggle */}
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
            <div className="flex gap-2">
              <input
                value={e2eeSalt}
                onChange={(e) => setE2eeSalt(e.target.value)}
                placeholder="加密盐值（与桌面端保持一致）"
                autoCapitalize="none"
                className="min-h-[44px] min-w-0 flex-1 rounded-[10px] border border-[var(--hairline-strong)] bg-sunken/60 px-3 font-mono text-[12.5px] text-ink placeholder:text-ink-faint focus:border-[var(--accent-indigo)] focus:outline-none"
              />
              <button
                type="button"
                onClick={() => {
                  if (e2eeSalt) {
                    void navigator.clipboard?.writeText(e2eeSalt);
                    showBanner({ message: '已复制加密盐值' });
                  } else {
                    setE2eeSalt(generateSaltBase64());
                  }
                }}
                className="inline-flex min-h-[44px] shrink-0 items-center gap-1 rounded-[10px] bg-sunken px-3 text-[12.5px] font-medium text-ink-secondary"
              >
                <Copy size={13} />
                {e2eeSalt ? '复制' : '生成'}
              </button>
            </div>
            <button
              type="button"
              onClick={() => setShowPrevKey((v) => !v)}
              className="min-h-[36px] text-[12px] font-medium text-[var(--accent-indigo)]"
            >
              {showPrevKey ? '收起旧加密口令' : '曾轮换过口令？补充旧密钥'}
            </button>
            {showPrevKey && (
              <div className="grid grid-cols-2 gap-2">
                <input
                  type="password"
                  value={prevPassphrase}
                  onChange={(e) => setPrevPassphrase(e.target.value)}
                  placeholder="旧加密口令"
                  className="min-h-[42px] min-w-0 rounded-[10px] border border-[var(--hairline-strong)] bg-sunken/60 px-3 text-[12.5px] text-ink placeholder:text-ink-faint focus:outline-none"
                />
                <input
                  value={prevSalt}
                  onChange={(e) => setPrevSalt(e.target.value)}
                  placeholder="旧盐值"
                  autoCapitalize="none"
                  className="min-h-[42px] min-w-0 rounded-[10px] border border-[var(--hairline-strong)] bg-sunken/60 px-3 font-mono text-[12px] text-ink placeholder:text-ink-faint focus:outline-none"
                />
              </div>
            )}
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
        {submitting
          ? '正在连接同步服务…'
          : mode === 'login'
            ? '登录并开始同步'
            : '注册并开始同步'}
      </button>
    </form>
  );
}
