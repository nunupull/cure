import { useEffect, useRef, useState } from 'react';
import { Pause, Play } from 'lucide-react';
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
  if (
    typeof fallbackDurationSec === 'number' &&
    Number.isFinite(fallbackDurationSec) &&
    fallbackDurationSec > 0
  ) {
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
  const trackRef = useRef<HTMLDivElement | null>(null);
  const [playing, setPlaying] = useState(false);
  const [scrubbing, setScrubbing] = useState(false);
  const [currentSec, setCurrentSec] = useState(0);
  const [reportedDur, setReportedDur] = useState(0);
  const [rateIdx, setRateIdx] = useState(0);

  const rate = PLAYBACK_RATES[rateIdx] ?? 1;
  const totalSec = resolveEffectiveAudioDuration(reportedDur, fallbackDurationSec, currentSec);
  const safeMax = Math.max(1, totalSec);
  const progressRatio = Math.max(0, Math.min(1, currentSec / safeMax));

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

  const seekAtClientX = (clientX: number) => {
    const rect = trackRef.current?.getBoundingClientRect();
    if (!rect || rect.width <= 0) return;
    const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
    const next = Math.round(ratio * safeMax * 4) / 4;
    setCurrentSec(next);
    if (audioRef.current && Number.isFinite(next)) {
      try {
        audioRef.current.currentTime = next;
      } catch {
        // ignore unseekable stream state
      }
    }
  };

  return (
    <div
      className="space-y-2 rounded-[8px] border border-[var(--hairline)] bg-sunken/70 p-3"
      onClick={(e) => e.stopPropagation()}
    >
      <audio
        ref={audioRef}
        preload="metadata"
        src={src}
        onLoadedMetadata={(e) => setReportedDur(e.currentTarget.duration)}
        onDurationChange={(e) => setReportedDur(e.currentTarget.duration)}
        onTimeUpdate={(e) => {
          if (!scrubbing) setCurrentSec(e.currentTarget.currentTime);
        }}
        onEnded={() => {
          setPlaying(false);
          setCurrentSec(0);
        }}
        onPause={() => setPlaying(false)}
        onPlay={() => setPlaying(true)}
      />

      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2 text-[13.5px] font-semibold text-ink">
          <span
            aria-hidden="true"
            className={`ui-telemetry-dot shrink-0 ${playing ? 'animate-pulse' : ''}`}
            style={
              {
                '--ui-dot-color': playing ? 'var(--accent-seal)' : 'var(--ink-muted)'
              } as React.CSSProperties
            }
          />
          <span className="ui-protocol-badge shrink-0">VOICE</span>
          <span className="truncate">{title}</span>
        </div>

        <button
          type="button"
          aria-label="切换播放倍速"
          onClick={cycleSpeed}
          className="cure-tabular min-h-[44px] min-w-[44px] shrink-0 rounded-[6px] bg-paper px-2.5 text-[12px] font-semibold text-ink-secondary ring-1 ring-[var(--hairline)] active:scale-95"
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
          {playing ? (
            <Pause size={17} strokeWidth={1.65} />
          ) : (
            <Play size={17} strokeWidth={1.65} className="translate-x-[1px]" />
          )}
        </button>

        {/* Custom 44px touch-target scrubber track (zero inconsistent browser range input) */}
        <div
          ref={trackRef}
          role="slider"
          tabIndex={0}
          aria-label="音频进度条"
          aria-valuemin={0}
          aria-valuemax={safeMax}
          aria-valuenow={Math.round(currentSec)}
          style={{ touchAction: 'none' }}
          onPointerDown={(e) => {
            e.stopPropagation();
            e.currentTarget.setPointerCapture(e.pointerId);
            setScrubbing(true);
            seekAtClientX(e.clientX);
          }}
          onPointerMove={(e) => {
            if (!scrubbing) return;
            seekAtClientX(e.clientX);
          }}
          onPointerUp={() => setScrubbing(false)}
          onPointerCancel={() => setScrubbing(false)}
          className="relative flex h-11 min-w-0 flex-1 cursor-pointer items-center"
        >
          <div className="relative h-[6px] w-full overflow-hidden rounded-full bg-paper ring-1 ring-[var(--hairline-strong)]">
            <div
              className="h-full rounded-full transition-[width] duration-75"
              style={{
                width: `${Math.round(progressRatio * 1000) / 10}%`,
                backgroundColor: 'var(--accent-seal)'
              }}
            />
          </div>
          <span
            aria-hidden="true"
            className="pointer-events-none absolute h-3 w-3 -translate-x-1/2 rounded-full bg-[var(--accent-seal)] shadow-xs ring-2 ring-paper"
            style={{ left: `${Math.round(progressRatio * 1000) / 10}%` }}
          />
        </div>

        <span className="cure-tabular shrink-0 text-[12px] font-medium text-ink-muted">
          {formatVoiceDuration(Math.floor(currentSec))}
          {totalSec > 0 ? ` / ${formatVoiceDuration(totalSec)}` : ''}
        </span>
      </div>
    </div>
  );
}
