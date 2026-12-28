import { useEffect, useMemo, useState } from 'react';
import { Lock, LogOut, QrCode, RefreshCw, Wifi } from 'lucide-react';
import { toast } from 'sonner';
import type {
  CureSyncE2eeEpoch,
  SyncEndpointDiagnostic,
  SyncState,
  WebDavPairingProfile
} from '@cure/sync-protocol';
import { syncController, type WebDavSyncSession } from '../../store/syncClient';
import { SyncPairingQrBox } from './SyncPairingAndLanSection';
import {
  ConnectedE2eeAccordion,
  PreConnectE2eeFields
} from './SyncSecurityAndDockerPanels';

const WEBDAV_PRESETS: ReadonlyArray<{
  id: string;
  label: string;
  url: string;
  remotePath: string;
  note: string;
}> = [
  {
    id: 'nutstore',
    label: '坚果云',
    url: 'https://dav.jianguoyun.com/dav/',
    remotePath: '/CureSync',
    note: '请在坚果云「账户信息 → 安全选项 → 第三方应用管理」生成应用密码填入下方'
  },
  {
    id: 'nextcloud',
    label: 'Nextcloud',
    url: 'https://cloud.example.com/remote.php/dav/files/你的用户名/',
    remotePath: '/CureSync',
    note: '建议在 Nextcloud「个人设置 → 安全」中创建应用专用密码'
  },
  {
    id: 'synology',
    label: '群晖 NAS',
    url: 'http://192.168.1.100:5005/',
    remotePath: '/CureSync',
    note: '请先在群晖套件中心启动 WebDAV Server（HTTP 默认 5005，HTTPS 默认 5006）'
  },
  {
    id: 'alist',
    label: 'Alist',
    url: 'http://192.168.1.100:5244/dav/',
    remotePath: '/CureSync',
    note: '请确认 Alist 用户已开启「WebDAV 读取」与「WebDAV 管理」写入权限'
  }
];

export interface WebDavSyncPanelProps {
  webdavSession: WebDavSyncSession | null;
  syncState: SyncState;
  prefill?: WebDavPairingProfile | null;
}

export function WebDavSyncPanel({ webdavSession, syncState, prefill }: WebDavSyncPanelProps) {
  const [url, setUrl] = useState(webdavSession?.url ?? 'https://dav.jianguoyun.com/dav/');
  const [remotePath, setRemotePath] = useState(webdavSession?.remotePath ?? '/CureSync');
  const [username, setUsername] = useState(webdavSession?.username ?? '');
  const [password, setPassword] = useState('');
  const [presetHint, setPresetHint] = useState<string | null>(null);

  const [testing, setTesting] = useState(false);
  const [connecting, setConnecting] = useState(false);
  const [diag, setDiag] = useState<SyncEndpointDiagnostic | null>(null);

  const [e2eeEnabled, setE2eeEnabled] = useState(false);
  const [e2eePassphrase, setE2eePassphrase] = useState('');
  const [e2eeSalt, setE2eeSalt] = useState('');
  const [e2eePreviousEpochs, setE2eePreviousEpochs] = useState<CureSyncE2eeEpoch[]>([]);
  const [pairingOpen, setPairingOpen] = useState(false);

  useEffect(() => {
    if (!webdavSession) return;
    setUrl(webdavSession.url);
    setRemotePath(webdavSession.remotePath);
    setUsername(webdavSession.username);
  }, [webdavSession]);

  useEffect(() => {
    if (!prefill) return;
    setUrl(prefill.url);
    if (prefill.remotePath) setRemotePath(prefill.remotePath);
    setUsername(prefill.username);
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

  const isE2eeActive = Boolean(webdavSession?.e2ee?.enabled);

  const pairingProfile = useMemo<WebDavPairingProfile | null>(() => {
    const activeUrl = (webdavSession?.url ?? url).trim();
    const activeUser = (webdavSession?.username ?? username).trim();
    if (!/^https?:\/\//i.test(activeUrl) || !activeUser) return null;
    return {
      kind: 'webdav',
      url: activeUrl,
      remotePath: (webdavSession?.remotePath ?? remotePath).trim() || '/CureSync',
      username: activeUser,
      vaultId: webdavSession?.vaultId ?? undefined,
      password: webdavSession?.password ?? (password || undefined),
      ...(webdavSession?.e2ee?.enabled
        ? {
            e2ee: {
              enabled: true,
              salt: webdavSession.e2ee.salt,
              keyId: webdavSession.e2ee.keyId,
              passphrase: webdavSession.e2ee.passphrase,
              ...(webdavSession.e2ee.previousEpochs?.length ? { previousEpochs: webdavSession.e2ee.previousEpochs } : {})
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
  }, [webdavSession, url, remotePath, username, password, e2eeEnabled, e2eeSalt, e2eePassphrase, e2eePreviousEpochs]);

  const handleTest = async (): Promise<void> => {
    setTesting(true);
    setDiag(null);
    try {
      setDiag(
        await syncController.testWebDavConnection({
          url: url.trim(),
          remotePath: remotePath.trim() || '/CureSync',
          username: username.trim(),
          password
        })
      );
    } finally {
      setTesting(false);
    }
  };

  if (webdavSession) {
    return (
      <div className="flex flex-col gap-2">
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-[var(--radius-xs)] bg-paper px-3 py-2.5 text-[12.5px]">
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2 font-medium text-ink">
              <span>已连接 WebDAV：{webdavSession.username}</span>
              {isE2eeActive && (
                <span className="inline-flex items-center gap-1 rounded bg-[var(--accent-seal-soft)] px-1.5 py-0.5 text-[12px] text-[var(--accent-seal)]">
                  <Lock size={11} strokeWidth={1.65} />
                  端到端加密（{webdavSession.e2ee?.keyId}）
                </span>
              )}
            </div>
            <div className="mt-0.5 truncate font-mono text-[12px] text-ink-secondary">
              {webdavSession.url} · 目录 {webdavSession.remotePath}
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
                toast('已断开 WebDAV 同步');
              }}
              className="cure-wash rounded-[var(--radius-xs)] p-1.5 text-ink-muted hover:text-[var(--sem-danger)]"
              title="断开 WebDAV"
            >
              <LogOut size={13.5} strokeWidth={1.65} />
            </button>
          </div>
        </div>

        {pairingOpen && pairingProfile && (
          <SyncPairingQrBox profile={pairingProfile} canIncludeSecrets={true} />
        )}

        <ConnectedE2eeAccordion activeE2ee={webdavSession.e2ee} />
      </div>
    );
  }

  return (
    <form
      className="flex flex-col gap-2"
      onSubmit={async (e) => {
        e.preventDefault();
        setConnecting(true);
        try {
          const res = await syncController.connectWebDav({
            url,
            remotePath,
            username,
            password,
            ...(e2eeEnabled
              ? { e2ee: { enabled: true, passphrase: e2eePassphrase, salt: e2eeSalt, previousEpochs: e2eePreviousEpochs } }
              : {})
          });
          setDiag(res);
          setPassword('');
          toast.success('已启用 WebDAV 多设备同步');
        } catch (err) {
          toast.error(`WebDAV 连接失败：${err instanceof Error ? err.message : String(err)}`);
        } finally {
          setConnecting(false);
        }
      }}
    >
      <div className="flex flex-wrap items-center gap-1.5 text-[12px]">
        <span className="text-ink-secondary">常用模板：</span>
        {WEBDAV_PRESETS.map((p) => (
          <button
            key={p.id}
            type="button"
            onClick={() => {
              setUrl(p.url);
              setRemotePath(p.remotePath);
              setPresetHint(p.note);
              setDiag(null);
            }}
            className="cure-wash rounded-full border border-[var(--hairline-strong)] bg-paper px-2.5 py-0.5 text-[12px] font-medium text-ink"
          >
            {p.label}
          </button>
        ))}
      </div>

      {presetHint && (
        <div className="rounded-[var(--radius-xs)] bg-paper px-2.5 py-1.5 text-[12px] text-ink-secondary">
          {presetHint}
        </div>
      )}

      <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
        <input
          required
          value={url}
          onChange={(e) => {
            setUrl(e.target.value);
            setDiag(null);
          }}
          placeholder="WebDAV 服务地址（如 https://dav.jianguoyun.com/dav/）"
          className="rounded-[var(--radius-xs)] border border-[var(--hairline)] bg-paper px-2.5 py-1.5 text-[12.5px] text-ink sm:col-span-2"
        />
        <input
          required
          value={remotePath}
          onChange={(e) => {
            setRemotePath(e.target.value);
            setDiag(null);
          }}
          placeholder="远端目录 /CureSync"
          className="rounded-[var(--radius-xs)] border border-[var(--hairline)] bg-paper px-2.5 py-1.5 font-mono text-[12px] text-ink"
        />
      </div>

      <div className="grid grid-cols-2 gap-2">
        <input
          required
          value={username}
          onChange={(e) => {
            setUsername(e.target.value);
            setDiag(null);
          }}
          placeholder="WebDAV 账号 / 用户名"
          className="rounded-[var(--radius-xs)] border border-[var(--hairline)] bg-paper px-2.5 py-1.5 text-[12.5px] text-ink"
        />
        <input
          required
          type="password"
          value={password}
          onChange={(e) => {
            setPassword(e.target.value);
            setDiag(null);
          }}
          placeholder="应用专用密码 / 访问口令"
          className="rounded-[var(--radius-xs)] border border-[var(--hairline)] bg-paper px-2.5 py-1.5 text-[12.5px] text-ink"
        />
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
        <div className="flex items-center gap-2">
          <button
            type="button"
            disabled={testing || !url.trim() || !username.trim()}
            onClick={() => void handleTest()}
            className="cure-wash inline-flex items-center gap-1 rounded-[var(--radius-xs)] border border-[var(--hairline-strong)] bg-paper px-2.5 py-1.5 text-[12px] font-medium text-ink disabled:opacity-50"
          >
            <Wifi size={12.5} strokeWidth={1.65} />
            {testing ? '检测读写中…' : '测试连接'}
          </button>
          {pairingProfile && (
            <button
              type="button"
              onClick={() => setPairingOpen((v) => !v)}
              className="inline-flex items-center gap-1 text-[12px] text-ink-secondary hover:text-ink"
            >
              <QrCode size={12} strokeWidth={1.65} />
              {pairingOpen ? '收起配对码' : '生成手机配对码'}
            </button>
          )}
        </div>
        <button
          type="submit"
          disabled={connecting}
          className="rounded-[var(--radius-xs)] bg-[var(--accent-seal)] px-3.5 py-1.5 text-[12.5px] font-medium text-[var(--ink-on-seal)] hover:bg-[var(--accent-seal-hover)] disabled:opacity-50"
        >
          {connecting ? '校验并同步中…' : '启用 WebDAV 并立即同步'}
        </button>
      </div>

      {pairingOpen && pairingProfile && (
        <SyncPairingQrBox profile={pairingProfile} canIncludeSecrets={Boolean(password)} />
      )}
    </form>
  );
}
