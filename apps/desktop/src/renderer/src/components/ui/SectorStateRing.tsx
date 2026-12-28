import type { LeafStatus } from '@cure/core';

export interface SectorStatusMeta {
  label: string;
  progress: number;
  accent: string;
  softBg: string;
}

export const SECTOR_STATUS_META: Record<LeafStatus, SectorStatusMeta> = {
  inbox: {
    label: '收集箱',
    progress: 0,
    accent: 'var(--sem-warning)',
    softBg: 'var(--sem-warning-soft)'
  },
  note: {
    label: '笔记',
    progress: 0.35,
    accent: 'var(--accent-indigo)',
    softBg: 'var(--accent-indigo-soft)'
  },
  draft: {
    label: '草稿',
    progress: 0.68,
    accent: 'var(--accent-seal)',
    softBg: 'var(--accent-seal-soft)'
  },
  done: {
    label: '已完成',
    progress: 1,
    accent: 'var(--sem-success)',
    softBg: 'var(--sem-success-soft)'
  }
};

export function buildSectorArcPath(progress: number, cx = 7.5, cy = 7.5, radius = 4.4): string {
  const clamped = Math.max(0.02, Math.min(0.98, progress));
  const rad = (clamped * 360 - 90) * (Math.PI / 180);
  const x = (cx + radius * Math.cos(rad)).toFixed(2);
  const y = (cy + radius * Math.sin(rad)).toFixed(2);
  const largeArc = clamped > 0.5 ? 1 : 0;
  return `M${cx} ${cy} L${cx} ${(cy - radius).toFixed(2)} A${radius} ${radius} 0 ${largeArc} 1 ${x} ${y} Z`;
}

export interface SectorStateRingProps {
  status: LeafStatus;
  size?: number;
  label?: string;
  className?: string;
}

export function SectorStateRing({
  status,
  size = 15,
  label,
  className = ''
}: SectorStateRingProps) {
  const meta = SECTOR_STATUS_META[status] ?? SECTOR_STATUS_META.note;
  const ariaProps = label
    ? ({ role: 'img', 'aria-label': label } as const)
    : ({ 'aria-hidden': true } as const);

  if (meta.progress <= 0) {
    return (
      <svg
        width={size}
        height={size}
        viewBox="0 0 15 15"
        fill="none"
        data-status-ring={status}
        className={`shrink-0 ${className}`.trim()}
        {...ariaProps}
      >
        <circle
          cx="7.5"
          cy="7.5"
          r="5.8"
          stroke={meta.accent}
          strokeOpacity="0.72"
          strokeWidth="1.5"
          strokeDasharray="2.4 2.2"
        />
      </svg>
    );
  }

  if (meta.progress >= 1) {
    return (
      <svg
        width={size}
        height={size}
        viewBox="0 0 15 15"
        fill="none"
        data-status-ring={status}
        className={`shrink-0 ${className}`.trim()}
        {...ariaProps}
      >
        <path
          fillRule="evenodd"
          clipRule="evenodd"
          d="M7.5 1a6.5 6.5 0 1 0 0 13 6.5 6.5 0 0 0 0-13Zm3.03 4.97a.75.75 0 0 1 0 1.06l-3.5 3.5a.75.75 0 0 1-1.06 0l-1.5-1.5a.75.75 0 1 1 1.06-1.06l.97.97 2.97-2.97a.75.75 0 0 1 1.06 0Z"
          fill={meta.accent}
        />
      </svg>
    );
  }

  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 15 15"
      fill="none"
      data-status-ring={status}
      className={`shrink-0 ${className}`.trim()}
      {...ariaProps}
    >
      <circle cx="7.5" cy="7.5" r="5.8" stroke={meta.accent} strokeWidth="1.5" />
      <path d={buildSectorArcPath(meta.progress)} fill={meta.accent} />
    </svg>
  );
}
