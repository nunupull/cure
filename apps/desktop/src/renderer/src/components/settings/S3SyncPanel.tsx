import { useEffect, useMemo, useState } from 'react';
import { Lock, LogOut, QrCode, RefreshCw, Wifi } from 'lucide-react';
import { toast } from 'sonner';
import type { CureSyncE2eeEpoch, S3PairingProfile, SyncEndpointDiagnostic, SyncState } from '@cure/sync-protocol';
import { syncController, type S3SyncSession } from '../../store/syncClient';
import { SyncPairingQrBox } from './SyncPairingAndLanSection';
import { ConnectedE2eeAccordion, PreConnectE2eeFields } from './SyncSecurityAndDockerPanels';

const S3_PRESETS: ReadonlyArray<{
  id: string; label: string; endpoint: string; region: string; forcePathStyle: boolean; note: string;
}> = [
  {
    id: 'r2', label: 'Cloudflare R2', endpoint: 'https://你的AccountID.r2.cloudflarestorage.com',
    region: 'auto', forcePathStyle: true,
    note: '在 Cloudflare R2 控制台创建具备对象读写权限的 API 令牌，Endpoint 使用 S3 API 地址'
  },
  {
    id: 'minio', label: 'MinIO / NAS', endpoint: 'http://192.168.1.100:9000',
    region: 'us-east-1', forcePathStyle: true,
    note: '自建 MinIO 建议使用路径寻址（Path-Style）并填入具备指定存储桶读写权限的访问密钥'
  },
  {
    id: 'oss', label: '阿里云 OSS', endpoint: 'https://oss-cn-hangzhou.aliyuncs.com',
    region: 'oss-cn-hangzhou', forcePathStyle: false,
    note: '阿里云 OSS 默认使用虚拟主机寻址（关闭 Path-Style），建议配置仅限该 Bucket 的 RAM 子账号密钥'
  },
  {
    id: 'aws', label: 'AWS S3', endpoint: 'https://s3.us-east-1.amazonaws.com',
    region: 'us-east-1', forcePathStyle: false,
    note: '填入对应区域 S3 Endpoint、Bucket 名称与具备 s3:ListBucket / GetObject / PutObject 权限的密钥'
  }
];

export interface S3SyncPanelProps {
  s3Session: S3SyncSession | null;
  syncState: SyncState;
  prefill?: S3PairingProfile | null;
}

const S3_PLACEHOLDER_RE = /你的AccountID|<AccountID>|你的账号ID|<账号ID>/i;

function hasUnreplacedS3Placeholder(rawEndpoint: string): boolean {
  return S3_PLACEHOLDER_RE.test(rawEndpoint.trim());
}

export function S3SyncPanel({ s3Session, syncState, prefill }: S3SyncPanelProps) {
  const [endpoint, setEndpoint] = useState(s3Session?.endpoint ?? '');
  const [bucket, setBucket] = useState(s3Session?.bucket ?? '');
  const [region, setRegion] = useState(s3Session?.region ?? 'auto');
  const [keyPrefix, setKeyPrefix] = useState(s3Session?.keyPrefix ?? '');
  const [accessKeyId, setAccessKeyId] = useState(s3Session?.accessKeyId ?? '');
  const [secretAccessKey, setSecretAccessKey] = useState('');
  const [forcePathStyle, setForcePathStyle] = useState(s3Session?.forcePathStyle ?? true);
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
    if (!s3Session) return;
    setEndpoint(s3Session.endpoint);
    setBucket(s3Session.bucket);
    setRegion(s3Session.region);
    setKeyPrefix(s3Session.keyPrefix);
    setAccessKeyId(s3Session.accessKeyId);
    if (typeof s3Session.forcePathStyle === 'boolean') setForcePathStyle(s3Session.forcePathStyle);
  }, [s3Session]);

  useEffect(() => {
    if (!prefill) return;
    setEndpoint(prefill.endpoint);
    setBucket(prefill.bucket);
    if (prefill.region) setRegion(prefill.region);
    if (prefill.keyPrefix !== undefined) setKeyPrefix(prefill.keyPrefix);
    setAccessKeyId(prefill.accessKeyId);
    if (prefill.secretAccessKey) setSecretAccessKey(prefill.secretAccessKey);
    if (typeof prefill.forcePathStyle === 'boolean') setForcePathStyle(prefill.forcePathStyle);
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

  const isE2eeActive = Boolean(s3Session?.e2ee?.enabled);

  const pairingProfile = useMemo<S3PairingProfile | null>(() => {
    const activeEndpoint = (s3Session?.endpoint ?? endpoint).trim();
    const activeBucket = (s3Session?.bucket ?? bucket).trim();
    const activeAk = (s3Session?.accessKeyId ?? accessKeyId).trim();
    if (
      !/^https?:\/\//i.test(activeEndpoint) ||
      hasUnreplacedS3Placeholder(activeEndpoint) ||
      !activeBucket ||
      !activeAk
    ) {
      return null;
    }
    const e2ee = s3Session?.e2ee?.enabled
      ? {
          enabled: true, salt: s3Session.e2ee.salt, keyId: s3Session.e2ee.keyId, passphrase: s3Session.e2ee.passphrase,
          ...(s3Session.e2ee.previousEpochs?.length ? { previousEpochs: s3Session.e2ee.previousEpochs } : {})
        }
      : e2eeEnabled
        ? {
            enabled: true, salt: e2eeSalt || undefined, passphrase: e2eePassphrase || undefined,
            ...(e2eePreviousEpochs.length ? { previousEpochs: e2eePreviousEpochs } : {})
          }
        : undefined;
    return {
      kind: 's3',
      endpoint: activeEndpoint,
      bucket: activeBucket,
      region: (s3Session?.region ?? region).trim() || 'auto',
      accessKeyId: activeAk,
      secretAccessKey: s3Session?.secretAccessKey ?? (secretAccessKey || undefined),
      keyPrefix: (s3Session?.keyPrefix ?? keyPrefix).trim() || undefined,
      forcePathStyle: s3Session?.forcePathStyle ?? forcePathStyle,
      vaultId: s3Session?.vaultId ?? undefined,
      ...(e2ee ? { e2ee } : {})
    };
  }, [
    s3Session, endpoint, bucket, region, keyPrefix, accessKeyId,
    secretAccessKey, forcePathStyle, e2eeEnabled, e2eeSalt, e2eePassphrase, e2eePreviousEpochs
  ]);

  const handleTest = async (): Promise<void> => {
    if (hasUnreplacedS3Placeholder(endpoint)) {
      setDiag({
        ok: false, latencyMs: 0, serverVersion: null, s3Enabled: true, writable: null,
        errorCode: 'INVALID_URL',
        humanMessage: '请先将 Endpoint 中的「你的AccountID」替换为真实的 Cloudflare R2 账号 ID'
      });
      return;
    }
    setTesting(true);
    setDiag(null);
    try {
      setDiag(
        await syncController.testS3Connection({
          endpoint: endpoint.trim(), bucket: bucket.trim(), region: region.trim() || 'auto',
          accessKeyId: accessKeyId.trim(), secretAccessKey, keyPrefix: keyPrefix.trim(), forcePathStyle
        })
      );
    } finally { setTesting(false); }
  };

  if (s3Session) {
    return (
      <div className="flex flex-col gap-2">
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-[var(--radius-xs)] bg-paper px-3 py-2.5 text-[12.5px]">
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2 font-medium text-ink">
              <span>已连接 S3 存储桶：{s3Session.bucket}</span>
              {isE2eeActive && (
                <span className="inline-flex items-center gap-1 rounded bg-[var(--accent-seal-soft)] px-1.5 py-0.5 text-[12px] text-[var(--accent-seal)]">
                  <Lock size={11} strokeWidth={1.65} />端到端加密（{s3Session.e2ee?.keyId}）
                </span>
              )}
            </div>
            <div className="mt-0.5 truncate font-mono text-[12px] text-ink-secondary">
              {s3Session.endpoint}{s3Session.keyPrefix ? ` · 前缀 ${s3Session.keyPrefix}` : ''}
            </div>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            <button
              type="button" disabled={syncState.status === 'syncing'} onClick={() => void syncController.syncNow()}
              className="cure-wash inline-flex items-center gap-1 rounded-[var(--radius-xs)] border border-[var(--hairline-strong)] bg-paper px-2.5 py-1 text-[12px] font-medium text-ink disabled:opacity-50"
            >
              <RefreshCw size={12.5} strokeWidth={1.65} className={syncState.status === 'syncing' ? 'animate-spin' : ''} />立即同步
            </button>
            <button
              type="button" onClick={() => setPairingOpen((v) => !v)}
              className="cure-wash inline-flex items-center gap-1 rounded-[var(--radius-xs)] border border-[var(--hairline-strong)] bg-paper px-2.5 py-1 text-[12px] text-ink"
            >
              <QrCode size={12.5} strokeWidth={1.65} />手机配对码
            </button>
            <button
              type="button" title="断开 S3 对象存储"
              onClick={async () => { await syncController.signOut(); toast('已断开 S3 对象存储同步'); }}
              className="cure-wash rounded-[var(--radius-xs)] p-1.5 text-ink-muted hover:text-[var(--sem-danger)]"
            >
              <LogOut size={13.5} strokeWidth={1.65} />
            </button>
          </div>
        </div>
        {pairingOpen && pairingProfile && <SyncPairingQrBox profile={pairingProfile} canIncludeSecrets={true} />}
        <ConnectedE2eeAccordion activeE2ee={s3Session.e2ee} />
      </div>
    );
  }

  return (
    <form
      className="flex flex-col gap-2"
      onSubmit={async (e) => {
        e.preventDefault();
        if (hasUnreplacedS3Placeholder(endpoint)) {
          const msg = '请先将 Endpoint 中的「你的AccountID」替换为真实的 Cloudflare R2 账号 ID';
          setDiag({
            ok: false, latencyMs: 0, serverVersion: null, s3Enabled: true, writable: null,
            errorCode: 'INVALID_URL', humanMessage: msg
          });
          toast.error(msg);
          return;
        }
        setConnecting(true);
        try {
          const res = await syncController.connectS3({
            endpoint, bucket, region, accessKeyId, secretAccessKey, keyPrefix, forcePathStyle,
            ...(e2eeEnabled ? { e2ee: { enabled: true, passphrase: e2eePassphrase, salt: e2eeSalt, previousEpochs: e2eePreviousEpochs } } : {})
          });
          setDiag(res);
          setSecretAccessKey('');
          toast.success('已启用 S3 对象存储直连同步');
        } catch (err) {
          toast.error(`S3 连接失败：${err instanceof Error ? err.message : String(err)}`);
        } finally { setConnecting(false); }
      }}
    >
      <div className="flex flex-wrap items-center gap-1.5 text-[12px]">
        <span className="text-ink-secondary">常用模板：</span>
        {S3_PRESETS.map((p) => (
          <button
            key={p.id} type="button"
            onClick={() => {
              setEndpoint(p.endpoint); setRegion(p.region);
              setForcePathStyle(p.forcePathStyle); setPresetHint(p.note); setDiag(null);
            }}
            className="cure-wash rounded-full border border-[var(--hairline-strong)] bg-paper px-2.5 py-0.5 text-[12px] font-medium text-ink"
          >
            {p.label}
          </button>
        ))}
      </div>

      {presetHint && (
        <div className="rounded-[var(--radius-xs)] bg-paper px-2.5 py-1.5 text-[12px] text-ink-secondary">{presetHint}</div>
      )}

      <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
        <input
          required value={endpoint} onChange={(e) => { setEndpoint(e.target.value); setDiag(null); }}
          placeholder="S3 Endpoint（如 https://<AccountID>.r2.cloudflarestorage.com）"
          className="rounded-[var(--radius-xs)] border border-[var(--hairline)] bg-paper px-2.5 py-1.5 text-[12.5px] text-ink sm:col-span-2"
        />
        <input
          required value={bucket} onChange={(e) => { setBucket(e.target.value); setDiag(null); }}
          placeholder="Bucket 存储桶名"
          className="rounded-[var(--radius-xs)] border border-[var(--hairline)] bg-paper px-2.5 py-1.5 font-mono text-[12px] text-ink"
        />
      </div>

      <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
        <input
          value={region} onChange={(e) => { setRegion(e.target.value); setDiag(null); }}
          placeholder="Region（默认 auto）"
          className="rounded-[var(--radius-xs)] border border-[var(--hairline)] bg-paper px-2.5 py-1.5 font-mono text-[12px] text-ink"
        />
        <input
          value={keyPrefix} onChange={(e) => { setKeyPrefix(e.target.value); setDiag(null); }}
          placeholder="可选目录前缀（如 notes）"
          className="rounded-[var(--radius-xs)] border border-[var(--hairline)] bg-paper px-2.5 py-1.5 font-mono text-[12px] text-ink sm:col-span-2"
        />
      </div>

      <div className="grid grid-cols-2 gap-2">
        <input
          required value={accessKeyId} onChange={(e) => { setAccessKeyId(e.target.value); setDiag(null); }}
          placeholder="Access Key ID"
          className="rounded-[var(--radius-xs)] border border-[var(--hairline)] bg-paper px-2.5 py-1.5 font-mono text-[12px] text-ink"
        />
        <input
          required type="password" value={secretAccessKey} onChange={(e) => { setSecretAccessKey(e.target.value); setDiag(null); }}
          placeholder="Secret Access Key"
          className="rounded-[var(--radius-xs)] border border-[var(--hairline)] bg-paper px-2.5 py-1.5 text-[12.5px] text-ink"
        />
      </div>

      <label className="flex cursor-pointer items-center gap-2 text-[12px] text-ink-secondary">
        <input
          type="checkbox" checked={forcePathStyle}
          onChange={(e) => { setForcePathStyle(e.target.checked); setDiag(null); }}
          className="accent-[var(--accent-seal)]"
        />
        <span>启用路径寻址（Path-Style，Cloudflare R2 与自建 MinIO 建议开启）</span>
      </label>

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
        enabled={e2eeEnabled} onToggle={setE2eeEnabled}
        passphrase={e2eePassphrase} onPassphraseChange={setE2eePassphrase}
        salt={e2eeSalt} onSaltChange={setE2eeSalt}
        previousEpochs={e2eePreviousEpochs}
      />

      <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
        <div className="flex items-center gap-2">
          <button
            type="button"
            disabled={testing || !endpoint.trim() || !bucket.trim() || !accessKeyId.trim() || !secretAccessKey}
            onClick={() => void handleTest()}
            className="cure-wash inline-flex items-center gap-1 rounded-[var(--radius-xs)] border border-[var(--hairline-strong)] bg-paper px-2.5 py-1.5 text-[12px] font-medium text-ink disabled:opacity-50"
          >
            <Wifi size={12.5} strokeWidth={1.65} />{testing ? '检测读写中…' : '测试连接'}
          </button>
          {pairingProfile && (
            <button
              type="button" onClick={() => setPairingOpen((v) => !v)}
              className="inline-flex items-center gap-1 text-[12px] text-ink-secondary hover:text-ink"
            >
              <QrCode size={12} strokeWidth={1.65} />{pairingOpen ? '收起配对码' : '生成手机配对码'}
            </button>
          )}
        </div>
        <button
          type="submit" disabled={connecting}
          className="rounded-[var(--radius-xs)] bg-[var(--accent-seal)] px-3.5 py-1.5 text-[12.5px] font-medium text-[var(--ink-on-seal)] hover:bg-[var(--accent-seal-hover)] disabled:opacity-50"
        >
          {connecting ? '校验并同步中…' : '启用 S3 并立即同步'}
        </button>
      </div>

      {pairingOpen && pairingProfile && (
        <SyncPairingQrBox profile={pairingProfile} canIncludeSecrets={Boolean(secretAccessKey)} />
      )}
    </form>
  );
}
