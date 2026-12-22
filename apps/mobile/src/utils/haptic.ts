export function haptic(ms = 10): void {
  try {
    const nav = navigator as Navigator & { userActivation?: { hasBeenActive?: boolean } };
    if (nav.userActivation && !nav.userActivation.hasBeenActive) return;
    navigator.vibrate?.(ms);
  } catch {
    // ignore on platforms without vibration API
  }
}
