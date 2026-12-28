import { useEffect, useRef, useState } from 'react';
import { Music, Pause, Play } from 'lucide-react';
import { haptic } from '../utils/haptic';
import { formatVoiceDuration } from '../utils/useVoiceMemoRecorder';

const PLAYBACK_RATES = [1, 1.5, 2] as const;

export function resolveEffectiveAudioDuration(
  reportedDuration: number,
  fallbackDurationSec?: number,
  currentTimeSec = 0
): number {
  if (Number.isFinite(reportedDuration) && reportedDuration > 0) {
    return Math.max(1, Math.round(reportedDuration));
  }
  if (typeof fallbackDurationSec === 'number' && Number.isFinite(fallbackDurationSec) && fallbackDurationSec > 0) {
    return Math.max(Math.round(fallbackDurationSec), Math.ceil(currentTimeSec));
  }
  return Math.max(0, Math.ceil(currentTimeSec));
}

export function MobileAudioPlayer({
  src,
  title,
  fallbackDurationSec
}: {
  src: string;
  title: string;
  fallbackDurationSec?: number;
}) {
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const [playing, setPlaying] = useState(false);
  const [currentSec, setCurrentSec] = useState(0);
  const [reportedDur, setReportedDur] = useState(0);
  const [rateIdx, setRateIdx] = useState(0);

  const rate = PLAYBACK_RATES[rateIdx] ?? 1;
  const totalSec = resolveEffectiveAudioDuration(reportedDur, fallbackDurationSec, currentSec);

  useEffect(() => {
    setPlaying(false);
    setCurrentSec(0);
    setReportedDur(0);
  }, [src]);

  const togglePlay = async () => {
    const el = audioRef.current;
    if (!el) return;
    haptic(8);
    if (playing) {
      el.pause();
      setPlaying(false);
      return;
    }
    el.playbackRate = rate;
    try {
      await el.play();
      setPlaying(true);
    } catch {
      setPlaying(false);
    }
  };

  const cycleSpeed = () => {
    haptic(6);
    const nextIdx = (rateIdx + 1) % PLAYBACK_RATES.length;
    const nextRate = PLAYBACK_RATES[nextIdx] ?? 1;
    setRateIdx(nextIdx);
    if (audioRef.current) {
      audioRef.current.playbackRate = nextRate;
    }
  };

  return (
    <div
      className="space-y-2.5 rounded-[12px] border border-[var(--hairline)] bg-sunken/70 p-3"
      onClick={(e) => e.stopPropagation()}
    >
      <audio
        ref={audioRef}
        preload="metadata"
        src={src}
        onLoadedMetadata={(e) => setReportedDur(e.currentTarget.duration)}
        onDurationChange={(e) => setReportedDur(e.currentTarget.duration)}
        onTimeUpdate={(e) => setCurrentSec(e.currentTarget.currentTime)}
        onEnded={() => {
          setPlaying(false);
          setCurrentSec(0);
        }}
        onPause={() => setPlaying(false)}
        onPlay={() => setPlaying(true)}
      />

      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2 text-[13.5px] font-semibold text-ink">
          <Music size={15} className="shrink-0" style={{ color: 'var(--accent-seal)' }} />
          <span className="truncate">{title}</span>
        </div>

        <button
          type="button"
          aria-label="切换播放倍速"
          onClick={cycleSpeed}
          className="cure-tabular min-h-[32px] shrink-0 rounded-full bg-paper px-2.5 text-[12px] font-semibold text-ink-secondary ring-1 ring-[var(--hairline)] active:scale-95"
        >
          {rate}x
        </button>
      </div>

      <div className="flex items-center gap-2.5">
        <button
          type="button"
          aria-label={playing ? '暂停语音' : '播放语音'}
          onClick={() => void togglePlay()}
          className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-[var(--accent-seal)] text-[var(--ink-on-seal)] shadow-xs active:scale-95"
        >
          {playing ? <Pause size={17} /> : <Play size={17} className="ml-0.5" />}
        </button>

        <input
          type="range"
          aria-label="音频进度条"
          min={0}
          max={Math.max(1, totalSec)}
          step={0.25}
          value={Math.min(currentSec, Math.max(1, totalSec))}
          onChange={(e) => {
            const next = Number(e.target.value);
            setCurrentSec(next);
            if (audioRef.current && Number.isFinite(next)) {
              try {
                audioRef.current.currentTime = next;
              } catch {
                // ignore unseekable stream state
              }
            }
          }}
          className="h-6 min-w-0 flex-1 accent-[var(--accent-seal)]"
        />

        <span className="cure-tabular shrink-0 text-[12px] font-medium text-ink-muted">
          {formatVoiceDuration(Math.floor(currentSec))}
          {totalSec > 0 ? ` / ${formatVoiceDuration(totalSec)}` : ''}
        </span>
      </div>
    </div>
  );
}
