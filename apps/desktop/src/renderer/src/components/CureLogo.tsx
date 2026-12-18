/**
 * Original minimalist folded-sheet + vermilion seal mark for Cure.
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
      <path
        d="M5 4.5C5 3.67 5.67 3 6.5 3H13.5C15.43 3 17 4.57 17 6.5V19.5C17 18.67 16.33 18 15.5 18H6.5C5.67 18 5 17.33 5 16.5V4.5Z"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinejoin="round"
      />
      <path
        d="M17 6.5H17.5C18.33 6.5 19 7.17 19 8V19.5C19 20.33 18.33 21 17.5 21H8.5C7.67 21 7 20.33 7 19.5V18"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <rect x="8.5" y="7" width="4.5" height="4.5" rx="1" fill="var(--accent-seal)" />
    </svg>
  );
}
