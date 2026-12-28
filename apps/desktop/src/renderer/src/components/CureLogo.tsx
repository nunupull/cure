/**
 * Cure brand mark: two interlocking rounded cards, vermilion seal over amber
 * ledger, compiled from the golden-interlock modular preset. Closed paths only,
 * an 11.5% gutter keeps the notch readable down to 16px on light and dark chrome.
 */
export function CureLogo({ size = 20 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 256 256"
      fill="none"
      aria-hidden="true"
      data-icon-pack="foundry-2d-math"
      className="shrink-0"
    >
      <path
        d="M 26 50.57 A 24.57 24.57 0 0 1 50.57 26 L 133.12 26 A 16.38 16.38 0 0 1 149.5 42.38 L 149.5 103.5 A 10 10 0 0 1 139.5 113.5 L 95.5 113.5 A 8 8 0 0 0 87.5 121.5 L 87.5 173.62 A 16.38 16.38 0 0 1 71.12 190 L 42.38 190 A 16.38 16.38 0 0 1 26 173.62 Z"
        fill="#D9483B"
      />
      <path
        d="M 230 205.43 A 24.57 24.57 0 0 1 205.43 230 L 122.88 230 A 16.38 16.38 0 0 1 106.5 213.62 L 106.5 152.5 A 10 10 0 0 1 116.5 142.5 L 160.5 142.5 A 8 8 0 0 0 168.5 134.5 L 168.5 82.38 A 16.38 16.38 0 0 1 184.88 66 L 213.62 66 A 16.38 16.38 0 0 1 230 82.38 Z"
        fill="#F59E0B"
      />
    </svg>
  );
}