export function CureLogo({ size = 18 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      aria-hidden="true"
      className="shrink-0"
    >
      <rect x="3" y="3" width="7.8" height="18" rx="2.8" fill="currentColor" />
      <rect x="13.2" y="3" width="7.8" height="7.8" rx="2.6" fill="var(--accent-seal)" />
      <rect
        x="13.2"
        y="13.2"
        width="7.8"
        height="7.8"
        rx="2.6"
        fill="currentColor"
        fillOpacity="0.46"
      />
    </svg>
  );
}
