/**
 * Cure brand mark: Swiss-grid split between a continuous linear note (left bar)
 * and modular spatial whiteboard cards (right stacked modules), forming an
 * abstract geometric "C" silhouette that stays razor-sharp down to 16px.
 */
export function CureLogo({ size = 20 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      aria-hidden="true"
      className="shrink-0"
    >
      {/* Left continuous note spine */}
      <rect x="3" y="3" width="7.8" height="18" rx="2.8" fill="currentColor" />
      {/* Top-right focal card in Cure vermilion accent */}
      <rect x="13.2" y="3" width="7.8" height="7.8" rx="2.6" fill="var(--accent-seal)" />
      {/* Bottom-right spatial card in muted ink */}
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
