/**
 * Cure brand mark: continuous chamfered-corner scroll "C" with inner planar
 * fold crease and top-right vermilion square seal, sharp down to 16px in both
 * light and dark mineral themes.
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
        d="M 164 38 C 164 29.32 158.68 24 150 24 L 73.94 24 C 67.78 24 61.33 26.67 56.97 31.03 L 31.03 56.97 C 26.67 61.33 24 67.78 24 73.94 L 24 182.06 C 24 188.22 26.67 194.67 31.03 199.03 L 56.97 224.97 C 61.33 229.33 67.78 232 73.94 232 L 212 232 C 221.92 232 228 225.92 228 216 L 228 184 C 228 174.08 221.92 168 212 168 L 106 168 C 98.56 168 94 163.44 94 156 L 94 100 C 94 92.56 98.56 88 106 88 L 150 88 C 158.68 88 164 82.68 164 74 Z"
        fill="currentColor"
      />
      <path d="M 94 140 L 136 168 L 94 168 Z" fill="currentColor" fillOpacity="0.28" />
      <path
        d="M 188 24 L 204 24 C 221.92 24 232 34.08 232 52 L 232 72 C 232 82.24 226.24 88 216 88 L 188 88 C 177.76 88 172 82.24 172 72 L 172 40 C 172 29.76 177.76 24 188 24 Z"
        fill="var(--accent-seal, #D9483B)"
      />
    </svg>
  );
}
