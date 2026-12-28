import { useEffect, useState } from 'react';
import { Activity, AlertTriangle, ChevronDown, History, KeyRound, Lock } from 'lucide-react';
import { generateSaltBase64 } from '@cure/sync-protocol';
import { useMobileStore } from '../../store/mobileStore';
import type { MobileSyncDiagnostics } from '../../store/mobileTransport';

export function SyncSecurityAndDiagnosticsPanel({
  allowPasswordChange = false
}: {
  allowPasswordChange?: boolean;
}) {
  const changeCloudPassword = useMobileStore((s) => s.changeCloudPassword);
  const rotateActiveE2eePassphrase = useMobileStore((s) => s.rotateActiveE2eePassphrase);
  const getSyncDiagnostics = useMobileStore((s) => s.getSyncDiagnostics);
  const setHistoryLeafId = useMobileStore((s) => s.setHistoryLeafId);
  const setSyncSettingsOpen = useMobileStore((s) => s.setSyncSettingsOpen);

  const [activeSection, setActiveSection] = useState<'none' | 'password' | 'e2ee' | 'diag'>('none');

  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [pwLoading, setPwLoading] = useState(false);
  const [pwFeedback, setPwFeedback] = useState<{ ok: boolean; text: string } | null>(null);

  const [nextE2eePass, setNextE2eePass] = useState('');
  const [nextE2eeSalt, setNextE2eeSalt] = useState('');
  const [e2eeLoading, setE2eeLoading] = useState(false);
  const [e2eeFeedback, setE2eeFeedback] = useState<{ ok: boolean; text: string } | null>(null);

  const [diag, setDiag] = useState<MobileSyncDiagnostics | null>(null);

  useEffect(() => {
    if (activeSection !== 'diag') return;
    let cancelled = false;
    void getSyncDiagnostics().then((res) => {
      if (!cancelled) setDiag(res);
    });
    return () => {
      cancelled = true;
    };
  }, [activeSection, getSyncDiagnostics]);

  const handlePasswordSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!currentPassword || newPassword.length < 8) {
      setPwFeedback({ ok: false, text: '请填写当前密码与至少 8 位新登录密码' });
      return;
    }
    setPwLoading(true);
    setPwFeedback(null);
    try {
      const res = await changeCloudPassword({ currentPassword, newPassword });
      if (res.ok) {
        setCurrentPassword('');
        setNewPassword('');
        setPwFeedback({ ok: true, text: '登录密码已更新，其他旧会话已安全吊销' });
      } else {
        setPwFeedback({ ok: false, text: res.error || '修改密码失败' });
      }
    } finally {
      setPwLoading(false);
    }
  };

  const handleRotateE2ee = async (e: React.FormEvent) => {
    e.preventDefault();
    if (nextE2eePass.trim().length < 8) {
      setE2eeFeedback({ ok: false, text: '新端到端加密口令至少需要 8 个字符' });
      return;
    }
    setE2eeLoading(true);
    setE2eeFeedback(null);
    try {
      const res = await rotateActiveE2eePassphrase({
        newPassphrase: nextE2eePass.trim(),
        newSalt: nextE2eeSalt.trim() || generateSaltBase64()
      });
      if (res.ok) {
        setNextE2eePass('');
        setNextE2eeSalt('');
        setE2eeFeedback({
          ok: true,
          text: `已启用新密钥（指纹 ${res.keyId?.slice(0, 8) ?? ''}，保留 ${res.epochCount ?? 1} 代密钥）`
        });
      } else {
        setE2eeFeedback({ ok: false, text: res.error || '轮换加密口令失败' });
      }
    } finally {
      setE2eeLoading(false);
    }
  };

  const toggle = (sec: 'password' | 'e2ee' | 'diag') => {
    setActiveSection((cur) => (cur === sec ? 'none' : sec));
  };

  return (
    <div className="space-y-2 rounded-[16px] border border-[var(--hairline)] bg-paper p-3">
      <div className={allowPasswordChange ? 'grid grid-cols-3 gap-1.5' : 'grid grid-cols-2 gap-2'}>
        {allowPasswordChange && (
          <button
            type="button"
            onClick={() => toggle('password')}
            className="flex min-h-[42px] items-center justify-center gap-1 rounded-[11px] bg-sunken px-2 text-[12px] font-semibold text-ink-secondary active:bg-paper"
            style={
              activeSection === 'password'
                ? { backgroundColor: 'var(--accent-seal-soft)', color: 'var(--accent-seal)' }
                : undefined
            }
          >
            <KeyRound size={12.5} />
            <span>修改密码</span>
          </button>
        )}
        <button
          type="button"
          onClick={() => toggle('e2ee')}
          className="flex min-h-[42px] items-center justify-center gap-1 rounded-[11px] bg-sunken px-2 text-[12px] font-semibold text-ink-secondary active:bg-paper"
          style={
            activeSection === 'e2ee'
              ? { backgroundColor: 'var(--accent-indigo-soft)', color: 'var(--accent-indigo)' }
              : undefined
          }
        >
          <Lock size={12.5} />
          <span>密钥轮换</span>
        </button>
        <button
          type="button"
          onClick={() => toggle('diag')}
          className="flex min-h-[42px] items-center justify-center gap-1 rounded-[11px] bg-sunken px-2 text-[12px] font-semibold text-ink-secondary active:bg-paper"
          style={
            activeSection === 'diag'
              ? { backgroundColor: 'var(--accent-seal-soft)', color: 'var(--accent-seal)' }
              : undefined
          }
        >
          <Activity size={12.5} />
          <span>同步诊断</span>
          <ChevronDown
            size={12}
            className={activeSection === 'diag' ? 'rotate-180 transition-transform' : 'transition-transform'}
          />
        </button>
      </div>

      {activeSection === 'password' && allowPasswordChange && (
        <form onSubmit={(e) => void handlePasswordSubmit(e)} className="space-y-2 border-t border-[var(--hairline)] pt-2.5">
          <input
            type="password"
            value={currentPassword}
            onChange={(e) => setCurrentPassword(e.target.value)}
            placeholder="当前登录密码"
            className="min-h-[44px] w-full rounded-[10px] border border-[var(--hairline-strong)] bg-sunken/60 px-3 text-[13.5px] text-ink placeholder:text-ink-faint focus:border-[var(--accent-seal)] focus:outline-none"
          />
          <input
            type="password"
            value={newPassword}
            onChange={(e) => setNewPassword(e.target.value)}
            placeholder="新登录密码（至少 8 位）"
            className="min-h-[44px] w-full rounded-[10px] border border-[var(--hairline-strong)] bg-sunken/60 px-3 text-[13.5px] text-ink placeholder:text-ink-faint focus:border-[var(--accent-seal)] focus:outline-none"
          />
          {pwFeedback && (
            <div
              className="rounded-[9px] px-2.5 py-1.5 text-[12px] font-medium"
              style={{
                backgroundColor: pwFeedback.ok ? 'var(--sem-success-soft)' : 'var(--sem-danger-soft)',
                color: pwFeedback.ok ? 'var(--sem-success)' : 'var(--sem-danger)'
              }}
            >
              {pwFeedback.text}
            </div>
          )}
          <button
            type="submit"
            disabled={pwLoading}
            className="min-h-[44px] w-full rounded-[11px] bg-[var(--accent-seal)] text-[13px] font-semibold text-[var(--ink-on-seal)] disabled:opacity-50"
          >
            {pwLoading ? '正在更新密码…' : '确认更新登录密码'}
          </button>
        </form>
      )}

      {activeSection === 'e2ee' && (
        <form onSubmit={(e) => void handleRotateE2ee(e)} className="space-y-2 border-t border-[var(--hairline)] pt-2.5">
          <input
            type="password"
            value={nextE2eePass}
            onChange={(e) => setNextE2eePass(e.target.value)}
            placeholder="新端到端加密口令（至少 8 位，自动兼容旧数据）"
            className="min-h-[44px] w-full rounded-[10px] border border-[var(--hairline-strong)] bg-sunken/60 px-3 text-[13.5px] text-ink placeholder:text-ink-faint focus:border-[var(--accent-indigo)] focus:outline-none"
          />
          <input
            value={nextE2eeSalt}
            onChange={(e) => setNextE2eeSalt(e.target.value)}
            placeholder="新加密盐值（留空自动生成）"
            autoCapitalize="none"
            className="min-h-[44px] w-full rounded-[10px] border border-[var(--hairline-strong)] bg-sunken/60 px-3 font-mono text-[12.5px] text-ink placeholder:text-ink-faint focus:border-[var(--accent-indigo)] focus:outline-none"
          />
          {e2eeFeedback && (
            <div
              className="rounded-[9px] px-2.5 py-1.5 text-[12px] font-medium"
              style={{
                backgroundColor: e2eeFeedback.ok ? 'var(--sem-success-soft)' : 'var(--sem-danger-soft)',
                color: e2eeFeedback.ok ? 'var(--sem-success)' : 'var(--sem-danger)'
              }}
            >
              {e2eeFeedback.text}
            </div>
          )}
          <button
            type="submit"
            disabled={e2eeLoading}
            className="min-h-[44px] w-full rounded-[11px] bg-[var(--accent-indigo)] text-[13px] font-semibold text-white disabled:opacity-50"
          >
            {e2eeLoading ? '正在派生新密钥…' : '轮换加密口令（保留旧密钥）'}
          </button>
        </form>
      )}

      {activeSection === 'diag' && diag && (
        <div className="space-y-2 border-t border-[var(--hairline)] pt-2.5 text-[12.5px]">
          <div className="cure-tabular grid grid-cols-3 gap-2 rounded-[10px] bg-sunken/70 p-2.5 text-center">
            <div>
              <div className="text-[12px] text-ink-muted">同步序号</div>
              <div className="mt-0.5 font-semibold text-ink">{diag.lastPulledSeq}</div>
            </div>
            <div>
              <div className="text-[12px] text-ink-muted">待推送队列</div>
              <div className="mt-0.5 font-semibold text-ink">{diag.pendingOutboxCount}</div>
            </div>
            <div>
              <div className="text-[12px] text-ink-muted">加密密钥环</div>
              <div className="mt-0.5 font-semibold text-ink">
                {diag.e2eeEnabled ? `${diag.e2eeEpochCount} 代` : '明文'}
              </div>
            </div>
          </div>

          {diag.conflictLeaves.length === 0 ? (
            <div className="rounded-[10px] bg-sunken/50 px-3 py-2 text-[12px] text-ink-secondary">
              当前文库无未查看的多端同步冲突备份
            </div>
          ) : (
            <div className="space-y-1.5">
              {diag.conflictLeaves.slice(0, 6).map((item) => (
                <button
                  key={item.leafId}
                  type="button"
                  onClick={() => {
                    setSyncSettingsOpen(false);
                    setHistoryLeafId(item.leafId);
                  }}
                  className="flex min-h-[44px] w-full items-center justify-between gap-2 rounded-[10px] bg-[var(--sem-warning-soft)] px-3 py-1.5 text-left"
                >
                  <div className="flex min-w-0 items-center gap-1.5">
                    <AlertTriangle size={13} className="shrink-0 text-[var(--sem-warning)]" />
                    <span className="truncate text-[12.5px] font-medium text-ink">
                      {item.title}
                    </span>
                  </div>
                  <span className="cure-tabular inline-flex shrink-0 items-center gap-1 text-[12px] font-semibold text-[var(--sem-warning)]">
                    <History size={12} />
                    对比 {item.conflictCount}
                  </span>
                </button>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
