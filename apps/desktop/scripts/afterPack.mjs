/**
 * Electron Fuses hardening hook (RFC-001 §4.4) invoked by electron-builder `afterPack`.
 *
 * Requires `@electron/fuses` to be installed (`npm i -D @electron/fuses --workspace=@cure/desktop`).
 * Set `CURE_REQUIRE_FUSES=1` in CI to fail the build if `@electron/fuses` is unavailable.
 */

import path from 'node:path';

export default async function afterPack(context) {
  let fuses;
  try {
    fuses = await import('@electron/fuses');
  } catch {
    const msg =
      '[cure afterPack] @electron/fuses is not installed; skipping Electron Fuses flip. ' +
      'Install via `npm i -D @electron/fuses --workspace=@cure/desktop` before publishing release builds.';
    if (process.env.CURE_REQUIRE_FUSES === '1') {
      throw new Error(msg);
    }
    console.warn(msg);
    return;
  }

  const { flipFuses, FuseVersion, FuseV1Options } = fuses;
  const platform = context.electronPlatformName;
  const productFilename = context.packager.appInfo.productFilename;
  const executablePath =
    platform === 'win32'
      ? path.join(context.appOutDir, `${productFilename}.exe`)
      : platform === 'darwin'
        ? path.join(context.appOutDir, `${productFilename}.app`)
        : path.join(context.appOutDir, context.packager.executableName || productFilename);

  await flipFuses(executablePath, {
    version: FuseVersion.V1,
    [FuseV1Options.RunAsNode]: false,
    [FuseV1Options.EnableCookieEncryption]: true,
    [FuseV1Options.EnableNodeOptionsEnvironmentVariable]: false,
    [FuseV1Options.EnableNodeCliInspectArguments]: false,
    [FuseV1Options.EnableEmbeddedAsarIntegrityValidation]: true,
    [FuseV1Options.OnlyLoadAppFromAsar]: true
  });

  console.log(`[cure afterPack] Electron Fuses applied to ${executablePath}`);
}
