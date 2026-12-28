import { useEffect, useMemo, useState } from 'react';
import {
  ChevronDown,
  ChevronRight,
  KeyRound,
  Laptop,
  Lock,
  LogOut,
  QrCode,
  RefreshCw,
  Trash2,
  Wifi
} from 'lucide-react';
import { toast } from 'sonner';
import type {
  CureServerPairingProfile,
  CureSyncE2eeEpoch,
  SyncEndpointDiagnostic,
  SyncState
} from '@cure/sync-protocol';
import { syncController, type SyncDeviceInfo, type SyncSession } from '../../store/syncClient';
import { SyncPairingQrBox } from './SyncPairingAndLanSection';
import {
  ConnectedE2eeAccordion,
  PreConnectE2eeFields,
  SelfHostDockerComposeAccordion
} from './SyncSecurityAndDockerPanels';

export interface CureServerSyncPanelProps {
  session: SyncSession | null;
  syncState: SyncState;
  deviceId: string | undefined;
  defaultServerUrl: string;
  prefill?: CureServerPairingProfile | null;
}

export function CureServerSyncPanel({
  session,
  syncState,
  deviceId,
  defaultServerUrl,
  prefill
}: CureServerSyncPanelProps) {
  const [serverUrl, setServerUrl] = useState(session?.serverUrl ?? defaultServerUrl);
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [authMode, setAuthMode] = useState<'login' | 'register'>('login');
  const [busy, setBusy] = useState(false);

  const [testingConn, setTestingConn] = useState(false);
  const [diag, setDiag] = useState<SyncEndpointDiagnostic | null>(null);

  const [e2eeEnabled, setE2eeEnabled] = useState(false);
  const [e2eePassphrase, setE2eePassphrase] = useState('');
  const [e2eeSalt, setE2eeSalt] = useState('');
  const [e2eePreviousEpochs, setE2eePreviousEpochs] = useState<CureSyncE2eeEpoch[]>([]);

  const [devicesOpen, setDevicesOpen] = useState(false);
  const [devicesLoading, setDevicesLoading] = useState(false);
  const [devices, setDevices] = useState<SyncDeviceInfo[]>([]);
  const [pairingOpen, setPairingOpen] = useState(false);
  const [pwOpen, setPwOpen] = useState(false);
  const [currentPw, setCurrentPw] = useState('');
  const [newPw, setNewPw] = useState('');
  const [confirmPw, setConfirmPw] = useState('');
  const [pwBusy, setPwBusy] = useState(false);

  useEffect(() => {
    if (session?.serverUrl) setServerUrl(session.serverUrl);
  }, [session?.serverUrl]);

  useEffect(() => {
    if (!prefill) return;
    setServerUrl(prefill.serverUrl);
    if (prefill.username) setUsername(prefill.username);
    if (prefill.password) setPassword(prefill.password);
    if (prefill.e2ee?.enabled) {
      setE2eeEnabled(true);
      if (prefill.e2ee.salt) setE2eeSalt(prefill.e2ee.salt);
      if (prefill.e2ee.passphrase) setE2eePassphrase(prefill.e2ee.passphrase);
      setE2eePreviousEpochs(prefill.e2ee.previousEpochs ?? []);
    } else {
      setE2eePreviousEpochs([]);
    }
    setDiag(null);
  }, [prefill]);

  const isE2eeActive = Boolean(session?.e2ee?.enabled);

  const pairingProfile = useMemo<CureServerPairingProfile>(() => {
    const activeUrl = (session?.serverUrl ?? serverUrl).trim() || 'http://127.0.0.1:8787';
    return {
      kind: 'cure-server',
      serverUrl: /^https?:\/\//i.test(activeUrl) ? activeUrl : `http://${activeUrl}`,
      username: session?.username ?? (username.trim() || undefined),
      vaultId: session?.vaultId,
      accessToken: session?.accessToken,
      refreshToken: session?.refreshToken,
      password: password || undefined,
      ...(session?.e2ee?.enabled
        ? {
            e2ee: {
              enabled: true,
              salt: session.e2ee.salt,
              keyId: session.e2ee.keyId,
              passphrase: session.e2ee.passphrase,
              ...(session.e2ee.previousEpochs?.length ? { previousEpochs: session.e2ee.previousEpochs } : {})
            }
          }
        : e2eeEnabled
          ? {
              e2ee: {
                enabled: true,
                salt: e2eeSalt || undefined,
                passphrase: e2eePassphrase || undefined,
                ...(e2eePreviousEpochs.length ? { previousEpochs: e2eePreviousEpochs } : {})
              }
            }
          : {})
    };
  }, [session, serverUrl, username, password, e2eeEnabled, e2eeSalt, e2eePassphrase, e2eePreviousEpochs]);

  const handleTestConnection = async (): Promise<void> => {
    setTestingConn(true);
    setDiag(null);
    try {
      setDiag(await syncController.testConnection(serverUrl));
    } finally {
      setTestingConn(false);
    }
  };

  const loadDevices = async (): Promise<void> => {
    setDevicesLoading(true);
    try {
      setDevices(await syncController.listDevices());
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '无法加载设备列表');
    } finally {
      setDevicesLoading(false);
    }
  };

  return (
    <div className="flex flex-col gap-2.5">
      {session ? (
        <div className="flex flex-col gap-2">
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-[var(--radius-xs)] bg-paper px-3 py-2.5 text-[12.5px]">
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-2 font-medium text-ink">
                <span>已登录：{session.username}</span>
                {isE2eeActive && (
                  <span className="inline-flex items-center gap-1 rounded bg-[var(--accent-seal-soft)] px-1.5 py-0.5 text-[12px] text-[var(--accent-seal)]">
                    <Lock size={11} strokeWidth={1.65} />
                    端到端加密（{session.e2ee?.keyId}）
                  </span>
                )}
              </div>
              <div className="mt-0.5 truncate font-mono text-[12px] text-ink-secondary">
                {session.serverUrl}
              </div>
            </div>
            <div className="flex shrink-0 items-center gap-1.5">
              <button
                type="button"
                disabled={syncState.status === 'syncing'}
                onClick={() => void syncController.syncNow()}
                className="cure-wash inline-flex items-center gap-1 rounded-[var(--radius-xs)] border border-[var(--hairline-strong)] bg-paper px-2.5 py-1 text-[12px] font-medium text-ink disabled:opacity-50"
              >
                <RefreshCw
                  size={12.5}
                  strokeWidth={1.65}
                  className={syncState.status === 'syncing' ? 'animate-spin' : ''}
                />
                立即同步
              </button>
              <button
                type="button"
                onClick={() => setPairingOpen((v) => !v)}
                className="cure-wash inline-flex items-center gap-1 rounded-[var(--radius-xs)] border border-[var(--hairline-strong)] bg-paper px-2.5 py-1 text-[12px] text-ink"
              >
                <QrCode size={12.5} strokeWidth={1.65} />
                手机配对码
              </button>
              <button
                type="button"
                onClick={async () => {
                  await syncController.signOut();
                  setDevicesOpen(false);
                  setDevices([]);
                  toast('已断开自建同步服务器');
                }}
                className="cure-wash rounded-[var(--radius-xs)] p-1.5 text-ink-muted hover:text-[var(--sem-danger)]"
                title="退出登录"
              >
                <LogOut size={13.5} strokeWidth={1.65} />
              </button>
            </div>
          </div>

          {pairingOpen && <SyncPairingQrBox profile={pairingProfile} canIncludeSecrets={true} />}

          <ConnectedE2eeAccordion activeE2ee={session.e2ee} />

          <div className="rounded-[var(--radius-xs)] border border-[var(--hairline)] bg-paper/80">
            <button
              type="button"
              onClick={() => setPwOpen((v) => !v)}
              className="flex w-full items-center justify-between px-3 py-1.5 text-[12px] text-ink-secondary hover:text-ink"
            >
              <span className="inline-flex items-center gap-1.5">
                <KeyRound size={12} strokeWidth={1.65} />
                修改密码
              </span>
              {pwOpen ? <ChevronDown size={13} strokeWidth={1.65} /> : <ChevronRight size={13} strokeWidth={1.65} />}
            </button>
            {pwOpen && (
              <form
                className="flex flex-col gap-2 border-t border-[var(--hairline)] px-3 py-2.5 text-[12px]"
                onSubmit={async (e) => {
                  e.preventDefault();
                  if (newPw.length < 8) { toast.error('新登录密码至少需要 8 位'); return; }
                  if (newPw !== confirmPw) { toast.error('两次输入的新密码不一致'); return; }
                  setPwBusy(true);
                  try {
                    await syncController.changeServerPassword({ currentPassword: currentPw, newPassword: newPw });
                    setCurrentPw(''); setNewPw(''); setConfirmPw(''); setPwOpen(false);
                    toast.success('已更新登录密码，其他设备的旧令牌已自动注销');
                  } catch (err) {
                    toast.error(err instanceof Error ? err.message : '修改密码失败');
                  } finally { setPwBusy(false); }
                }}
              >
                <input
                  required type="password" value={currentPw} onChange={(e) => setCurrentPw(e.target.value)}
                  placeholder="当前登录密码"
                  className="rounded-[var(--radius-xs)] border border-[var(--hairline)] bg-paper px-2.5 py-1.5 text-[12px] text-ink"
                />
                <div className="grid grid-cols-2 gap-2">
                  <input
                    required type="password" minLength={8} value={newPw} onChange={(e) => setNewPw(e.target.value)}
                    placeholder="新登录密码（至少 8 位）"
                    className="rounded-[var(--radius-xs)] border border-[var(--hairline)] bg-paper px-2.5 py-1.5 text-[12px] text-ink"
                  />
                  <input
                    required type="password" minLength={8} value={confirmPw} onChange={(e) => setConfirmPw(e.target.value)}
                    placeholder="确认新登录密码"
                    className="rounded-[var(--radius-xs)] border border-[var(--hairline)] bg-paper px-2.5 py-1.5 text-[12px] text-ink"
                  />
                </div>
                <div className="flex justify-end">
                  <button
                    type="submit" disabled={pwBusy}
                    className="rounded-[var(--radius-xs)] bg-[var(--accent-seal)] px-3 py-1 text-[12px] font-medium text-[var(--ink-on-seal)] hover:bg-[var(--accent-seal-hover)] disabled:opacity-50"
                  >
                    {pwBusy ? '提交中…' : '确认修改密码'}
                  </button>
                </div>
              </form>
            )}
          </div>

          <div className="rounded-[var(--radius-xs)] border border-[var(--hairline)] bg-paper/80">
            <button
              type="button"
              onClick={() => {
                const next = !devicesOpen;
                setDevicesOpen(next);
                if (next) void loadDevices();
              }}
              className="flex w-full items-center justify-between px-3 py-1.5 text-[12px] text-ink-secondary hover:text-ink"
            >
              <span className="inline-flex items-center gap-1.5">
                <Laptop size={12} strokeWidth={1.65} />
                已登录设备管理
              </span>
              {devicesOpen ? <ChevronDown size={13} strokeWidth={1.65} /> : <ChevronRight size={13} strokeWidth={1.65} />}
            </button>
            {devicesOpen && (
              <div className="flex flex-col gap-1.5 border-t border-[var(--hairline)] px-3 py-2 text-[12px]">
                {devicesLoading ? (
                  <div className="py-1 text-ink-secondary">正在读取设备列表…</div>
                ) : devices.length === 0 ? (
                  <div className="py-1 text-ink-secondary">暂无设备记录</div>
                ) : (
                  devices.map((d) => {
                    const isSelf = d.id === deviceId;
                    const isRevoked = d.revoked_at !== null;
                    return (
                      <div
                        key={d.id}
                        className="flex items-center justify-between gap-2 rounded-[var(--radius-xs)] bg-sunken/60 px-2.5 py-1.5"
                      >
                        <div className="min-w-0">
                          <div className="flex items-center gap-1.5 truncate font-medium text-ink">
                            <span className="truncate">{d.name}</span>
                            {isSelf && (
                              <span className="shrink-0 rounded bg-paper px-1.5 py-0.5 text-[12px] text-[var(--accent-indigo)]">
                                当前设备
                              </span>
                            )}
                            {isRevoked && (
                              <span className="shrink-0 rounded bg-[var(--sem-danger-soft)] px-1.5 py-0.5 text-[12px] text-[var(--sem-danger)]">
                                已注销
                              </span>
                            )}
                          </div>
                          <div className="truncate font-mono text-[12px] text-ink-secondary">
                            最近活跃：{new Date(d.last_seen_at).toLocaleString()}
                          </div>
                        </div>
                        {!isRevoked && (
                          <button
                            type="button"
                            onClick={async () => {
                              try {
                                await syncController.revokeDevice(d.id);
                                toast.success(`已踢出设备「${d.name}」`);
                                if (!isSelf) await loadDevices();
                              } catch (err) {
                                toast.error(err instanceof Error ? err.message : '踢出设备失败');
                              }
                            }}
                            className="cure-wash inline-flex shrink-0 items-center gap-1 rounded-[var(--radius-xs)] border border-[var(--hairline-strong)] px-2 py-0.5 text-[12px] text-ink-secondary hover:text-[var(--sem-danger)]"
                          >
                            <Trash2 size={11} strokeWidth={1.65} />
                            踢出
                          </button>
                        )}
                      </div>
                    );
                  })
                )}
              </div>
            )}
          </div>
        </div>
      ) : (
        <form
          className="flex flex-col gap-2"
          onSubmit={async (e) => {
            e.preventDefault();
            setBusy(true);
            try {
              await syncController.authenticate({
                mode: authMode,
                serverUrl,
                username,
                password,
                ...(e2eeEnabled
                  ? { e2ee: { enabled: true, passphrase: e2eePassphrase, salt: e2eeSalt, previousEpochs: e2eePreviousEpochs } }
                  : {})
              });
              setPassword('');
              toast.success(authMode === 'register' ? '注册并开启同步成功' : '登录并开启同步成功');
            } catch (err) {
              toast.error(`连接失败：${err instanceof Error ? err.message : String(err)}`);
            } finally {
              setBusy(false);
            }
          }}
        >
          <div className="flex items-center gap-1.5">
            <input
              required
              value={serverUrl}
              onChange={(e) => {
                setServerUrl(e.target.value);
                setDiag(null);
              }}
              placeholder="https://sync.example.com 或 http://192.168.1.10:8787"
              className="min-w-0 flex-1 rounded-[var(--radius-xs)] border border-[var(--hairline)] bg-paper px-2.5 py-1.5 text-[12.5px] text-ink"
            />
            <button
              type="button"
              disabled={testingConn || !serverUrl.trim()}
              onClick={() => void handleTestConnection()}
              className="cure-wash inline-flex shrink-0 items-center gap-1 rounded-[var(--radius-xs)] border border-[var(--hairline-strong)] bg-paper px-2.5 py-1.5 text-[12px] font-medium text-ink disabled:opacity-50"
            >
              <Wifi size={12.5} strokeWidth={1.65} />
              {testingConn ? '检测中…' : '测试连接'}
            </button>
          </div>

          {diag && (
            <div
              className="rounded-[var(--radius-xs)] px-2.5 py-1.5 text-[12px]"
              style={{
                backgroundColor: diag.ok ? 'var(--sem-success-soft)' : 'var(--sem-danger-soft)',
                color: diag.ok ? 'var(--sem-success)' : 'var(--sem-danger)'
              }}
            >
              {diag.humanMessage}
            </div>
          )}

          <div className="grid grid-cols-2 gap-2">
            <input
              required
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              placeholder="用户名"
              className="rounded-[var(--radius-xs)] border border-[var(--hairline)] bg-paper px-2.5 py-1.5 text-[12.5px] text-ink"
            />
            <input
              required
              type="password"
              minLength={8}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder="登录密码（至少 8 位）"
              className="rounded-[var(--radius-xs)] border border-[var(--hairline)] bg-paper px-2.5 py-1.5 text-[12.5px] text-ink"
            />
          </div>

          <PreConnectE2eeFields
            enabled={e2eeEnabled}
            onToggle={setE2eeEnabled}
            passphrase={e2eePassphrase}
            onPassphraseChange={setE2eePassphrase}
            salt={e2eeSalt}
            onSaltChange={setE2eeSalt}
            previousEpochs={e2eePreviousEpochs}
          />

          <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
            <div className="flex items-center gap-3">
              <button
                type="button"
                onClick={() => setAuthMode((m) => (m === 'login' ? 'register' : 'login'))}
                className="text-[12px] font-medium text-[var(--accent-indigo)] hover:underline"
              >
                {authMode === 'login' ? '首次部署？切换注册账号' : '已有账号？切换登录'}
              </button>
              <button
                type="button"
                onClick={() => setPairingOpen((v) => !v)}
                className="inline-flex items-center gap-1 text-[12px] text-ink-secondary hover:text-ink"
              >
                <QrCode size={12} strokeWidth={1.65} />
                {pairingOpen ? '收起配对码' : '生成手机配对码'}
              </button>
            </div>
            <button
              type="submit"
              disabled={busy}
              className="rounded-[var(--radius-xs)] bg-[var(--accent-seal)] px-3.5 py-1.5 text-[12.5px] font-medium text-[var(--ink-on-seal)] hover:bg-[var(--accent-seal-hover)] disabled:opacity-50"
            >
              {busy ? '连接中…' : authMode === 'login' ? '登录并同步' : '注册并同步'}
            </button>
          </div>

          {pairingOpen && (
            <SyncPairingQrBox profile={pairingProfile} canIncludeSecrets={Boolean(password)} />
          )}
        </form>
      )}

      <SelfHostDockerComposeAccordion />
    </div>
  );
}
