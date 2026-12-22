import { useEffect, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import { CheckCircle2, Cloud, CloudOff, LogOut, RefreshCw, Wifi, X } from 'lucide-react';
import { useMobileStore } from '../store/mobileStore';

export function MobileSyncSheet() {
  const open = useMobileStore((s) => s.syncSettingsOpen);
  const setOpen = useMobileStore((s) => s.setSyncSettingsOpen);
  const hostedOnSyncServer = useMobileStore((s) => s.hostedOnSyncServer);
  const cloudSession = useMobileStore((s) => s.cloudSession);
  const connectionMode = useMobileStore((s) => s.connectionMode);
  const syncStatus = useMobileStore((s) => s.syncStatus);
  const syncError = useMobileStore((s) => s.syncError);
  const pendingOutboxCount = useMobileStore((s) => s.pendingOutboxCount);
  const lastSyncedAt = useMobileStore((s) => s.lastSyncedAt);
  const connectCloudSync = useMobileStore((s) => s.connectCloudSync);
  const testCloudServer = useMobileStore((s) => s.testCloudServer);
  const disconnectCloudSync = useMobileStore((s) => s.disconnectCloudSync);
  const syncNow = useMobileStore((s) => s.syncNow);

  const [mode, setMode] = useState<'login' | 'register'>('login');
  const [serverUrl, setServerUrl] = useState('');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [testing, setTesting] = useState(false);
  const [testMsg, setTestMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [errText, setErrText] = useState('');

  useEffect(() => {
    if (!open) return;
    setErrText('');
    setTestMsg(null);
    if (!serverUrl) {
      if (cloudSession?.serverUrl) setServerUrl(cloudSession.serverUrl);
      else if (hostedOnSyncServer && typeof window !== 'undefined') setServerUrl(window.location.origin);
    }
  }, [open, hostedOnSyncServer, cloudSession?.serverUrl]);

  const handleTest = async () => {
    if (!serverUrl.trim()) return;
    setTesting(true);
    setTestMsg(null);
    try {
      const res = await testCloudServer(serverUrl);
      setTestMsg(
        res.ok
          ? { ok: true, text: `已连通 · ${res.latencyMs}ms` }
          : { ok: false, text: res.error || '无法连接' }
      );
    } finally {
      setTesting(false);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!serverUrl.trim() || !username.trim() || password.length < 8) {
      setErrText('请填写服务器地址、用户名和至少 8 位密码');
      return;
    }
    setSubmitting(true);
    setErrText('');
    try {
      const res = await connectCloudSync({
        mode,
        serverUrl: serverUrl.trim(),
        username: username.trim(),
        password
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

  return (
    <AnimatePresence>
      {open && (
        <motion.div
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.16 }}
          className="fixed inset-0 z-50 flex flex-col justify-end bg-[var(--surface-scrim)] backdrop-blur-[3px]"
          onClick={() => setOpen(false)}
        >
          <motion.div
            initial={{ y: '100%' }}
            animate={{ y: 0 }}
            exit={{ y: '100%' }}
            transition={{ type: 'spring', stiffness: 360, damping: 34 }}
            onClick={(e) => e.stopPropagation()}
            style={{ backgroundColor: 'var(--surface-elevated)' }}
            className="cure-safe-bottom rounded-t-[24px] border-t border-[var(--hairline-strong)] px-5 pt-4 pb-6 shadow-[var(--shadow-modal)]"
          >
            <div className="flex items-center justify-between pb-3">
              <div className="flex items-center gap-2">
                <Cloud size={17} style={{ color: 'var(--accent-seal)' }} />
                <span className="text-[15.5px] font-semibold text-ink">多端同步</span>
              </div>
              <button
                type="button"
                aria-label="关闭同步设置"
                onClick={() => setOpen(false)}
                className="flex h-8 w-8 items-center justify-center rounded-full bg-sunken text-ink-muted"
              >
                <X size={15} />
              </button>
            </div>

            {cloudSession ? (
              <div className="space-y-3.5">
                <div
                  style={{ backgroundColor: 'var(--surface-paper)' }}
                  className="rounded-[16px] border border-[var(--hairline)] p-4"
                >
                  <div className="flex items-center justify-between">
                    <div className="min-w-0">
                      <div className="text-[14.5px] font-semibold text-ink">{cloudSession.username}</div>
                      <div className="mt-0.5 truncate font-mono text-[12px] text-ink-muted">
                        {cloudSession.serverUrl}
                      </div>
                    </div>
                    <span
                      className="inline-flex shrink-0 items-center gap-1 rounded-full px-2.5 py-1 text-[11.5px] font-medium"
                      style={{
                        backgroundColor:
                          syncStatus === 'offline' || syncStatus === 'error'
                            ? 'var(--sem-warning-soft)'
                            : 'var(--sem-success-soft)',
                        color:
                          syncStatus === 'offline' || syncStatus === 'error'
                            ? 'var(--sem-warning)'
                            : 'var(--sem-success)'
                      }}
                    >
                      {syncStatus === 'offline' ? <CloudOff size={12} /> : <CheckCircle2 size={12} />}
                      {syncStatus === 'syncing'
                        ? '同步中'
                        : syncStatus === 'offline'
                          ? '离线缓存'
                          : syncStatus === 'error'
                            ? '待重试'
                            : '实时在线'}
                    </span>
                  </div>

                  <div className="mt-3 flex items-center justify-between border-t border-[var(--hairline)] pt-2.5 text-[12px] text-ink-muted">
                    <span>
                      {pendingOutboxCount > 0 ? `本地待上传 ${pendingOutboxCount} 条` : '所有修改已同步'}
                    </span>
                    {lastSyncedAt && (
                      <span className="cure-tabular">
                        {new Date(lastSyncedAt).toLocaleTimeString('zh-CN', {
                          hour: '2-digit',
                          minute: '2-digit'
                        })}
                      </span>
                    )}
                  </div>
                  {syncError && (
                    <div className="mt-2 rounded-[10px] bg-[var(--sem-danger-soft)] px-3 py-1.5 text-[12px] text-[var(--sem-danger)]">
                      {syncError}
                    </div>
                  )}
                </div>

                <div className="grid grid-cols-2 gap-2.5">
                  <button
                    type="button"
                    disabled={syncStatus === 'syncing'}
                    onClick={() => void syncNow()}
                    className="flex items-center justify-center gap-1.5 rounded-[14px] bg-[var(--accent-seal)] py-2.5 text-[13.5px] font-semibold text-[var(--ink-on-seal)] active:scale-[0.98]"
                  >
                    <RefreshCw size={14} className={syncStatus === 'syncing' ? 'animate-spin' : ''} />
                    立即同步
                  </button>
                  <button
                    type="button"
                    onClick={() => void disconnectCloudSync()}
                    className="flex items-center justify-center gap-1.5 rounded-[14px] border border-[var(--hairline-strong)] bg-sunken py-2.5 text-[13.5px] font-medium text-ink-secondary"
                  >
                    <LogOut size={14} />
                    断开同步服
                  </button>
                </div>
              </div>
            ) : (
              <form onSubmit={(e) => void handleSubmit(e)} className="space-y-3">
                {connectionMode === 'lan' && (
                  <div className="flex items-center gap-2 rounded-[12px] bg-[var(--sem-success-soft)] px-3 py-2 text-[12.5px] text-[var(--sem-success)]">
                    <Wifi size={14} className="shrink-0" />
                    <span>当前已局域网直连电脑；登录自托管同步服后，出门 4G/5G 也能双向同步</span>
                  </div>
                )}

                <div className="grid grid-cols-2 gap-1 rounded-[12px] bg-sunken p-1">
                  {(['login', 'register'] as const).map((m) => (
                    <button
                      key={m}
                      type="button"
                      onClick={() => setMode(m)}
                      className="rounded-[9px] py-1.5 text-[13px] font-medium transition-colors"
                      style={{
                        backgroundColor: mode === m ? 'var(--surface-paper)' : 'transparent',
                        color: mode === m ? 'var(--ink-primary)' : 'var(--ink-muted)'
                      }}
                    >
                      {m === 'login' ? '登录已有账号' : '注册首个账号'}
                    </button>
                  ))}
                </div>

                <div className="flex gap-2">
                  <input
                    value={serverUrl}
                    onChange={(e) => setServerUrl(e.target.value)}
                    placeholder="https://你的同步服务器地址"
                    inputMode="url"
                    autoCapitalize="none"
                    className="min-w-0 flex-1 rounded-[12px] border border-[var(--hairline-strong)] bg-paper px-3.5 py-2.5 text-[14px] text-ink placeholder:text-ink-faint focus:border-[var(--accent-seal)] focus:outline-none"
                  />
                  <button
                    type="button"
                    disabled={testing || !serverUrl.trim()}
                    onClick={() => void handleTest()}
                    className="shrink-0 rounded-[12px] border border-[var(--hairline-strong)] bg-sunken px-3.5 text-[13px] font-medium text-ink-secondary disabled:opacity-40"
                  >
                    {testing ? '测速…' : '测速'}
                  </button>
                </div>

                {testMsg && (
                  <div
                    className="text-[12px] font-medium"
                    style={{ color: testMsg.ok ? 'var(--sem-success)' : 'var(--sem-danger)' }}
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
                  className="w-full rounded-[12px] border border-[var(--hairline-strong)] bg-paper px-3.5 py-2.5 text-[14px] text-ink placeholder:text-ink-faint focus:border-[var(--accent-seal)] focus:outline-none"
                />
                <input
                  type="password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder="密码（至少 8 位）"
                  autoComplete={mode === 'login' ? 'current-password' : 'new-password'}
                  className="w-full rounded-[12px] border border-[var(--hairline-strong)] bg-paper px-3.5 py-2.5 text-[14px] text-ink placeholder:text-ink-faint focus:border-[var(--accent-seal)] focus:outline-none"
                />

                {errText && <div className="text-[12.5px] text-[var(--sem-danger)]">{errText}</div>}

                <button
                  type="submit"
                  disabled={submitting}
                  className="w-full rounded-[14px] bg-[var(--accent-seal)] py-3 text-[14.5px] font-semibold text-[var(--ink-on-seal)] active:scale-[0.99] disabled:opacity-50"
                >
                  {submitting ? '正在连接同步…' : mode === 'login' ? '连接同步服务器' : '注册并开始同步'}
                </button>
              </form>
            )}
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}
