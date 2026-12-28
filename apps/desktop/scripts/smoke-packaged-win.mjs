#!/usr/bin/env node
/**
 * Clean-room end-to-end smoke gate for the packaged Windows `Cure.exe` binary.
 *
 * Verifies:
 * 1. Packaged `resources/app.asar`, `resources/app.asar.unpacked/out/main/dbWorker.js`,
 *    `resources/mobile-dist/index.html`, and `resources/cli-dist/index.mjs` exist.
 * 2. Electron Security Fuses are flipped on `Cure.exe` (`RunAsNode=0`, `CookieEnc=1`,
 *    `NodeOpts=0`, `Inspect=0`, `AsarIntegrity=1`, `OnlyAsar=1`).
 * 3. Spawning real `Cure.exe --user-data-dir=<temp>` boots without any Win32 `#32770`
 *    error dialog, writes `cure-bridge.json` & `cure-mobile-bridge.json`, and serves:
 *    - `GET /v1/health` (200 OK)
 *    - `POST /v1/operations/list_desks` (200 OK, seeded welcome desk)
 *    - `POST /v1/operations/search_leaves` (200 OK, Schema v6 FTS5 + `search_fts_map`)
 *    - Mobile bridge `GET /` (200 OK, bundled `mobile-dist/index.html`)
 * 4. Graceful `CloseMainWindow()` / `WM_CLOSE` exits with `ExitCode === 0`,
 *    `PRAGMA user_version === 6`, `COUNT(search_fts) === COUNT(search_fts_map) === activeLeaves`,
 *    and a `0`-byte `-wal` file.
 */

import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP_ROOT = path.resolve(__dirname, '..');

function parseExeArg(argv) {
  const idx = argv.indexOf('--exe');
  if (idx !== -1 && argv[idx + 1]) {
    return path.resolve(argv[idx + 1]);
  }
  return path.join(DESKTOP_ROOT, 'release', 'win-unpacked', 'Cure.exe');
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function assertCond(cond, message) {
  if (!cond) {
    throw new Error(`[smoke-packaged-win] ${message}`);
  }
}

async function verifyElectronFuses(exePath) {
  const { getCurrentFuseWire, FuseV1Options, FuseState } = await import('@electron/fuses');
  const wire = await getCurrentFuseWire(exePath);
  const expected = [
    ['RunAsNode', FuseV1Options.RunAsNode, FuseState.DISABLE],
    ['EnableCookieEncryption', FuseV1Options.EnableCookieEncryption, FuseState.ENABLE],
    ['EnableNodeOptionsEnvironmentVariable', FuseV1Options.EnableNodeOptionsEnvironmentVariable, FuseState.DISABLE],
    ['EnableNodeCliInspectArguments', FuseV1Options.EnableNodeCliInspectArguments, FuseState.DISABLE],
    ['EnableEmbeddedAsarIntegrityValidation', FuseV1Options.EnableEmbeddedAsarIntegrityValidation, FuseState.ENABLE],
    ['OnlyLoadAppFromAsar', FuseV1Options.OnlyLoadAppFromAsar, FuseState.ENABLE]
  ];
  for (const [label, opt, state] of expected) {
    assertCond(wire[opt] === state, `Expected Electron Fuse ${label}=${state}, got ${wire[opt]}`);
  }
}

/**
 * Inspects Win32 top-level windows owned by `rootPid` (or direct child processes)
 * for any `#32770` native error dialog, or optionally posts `WM_CLOSE` (`0x0010`)
 * to the main `Chrome_WidgetWin_1` window.
 */
function inspectOrCloseWin32Windows(rootPid, closeMainWindow = false) {
  if (process.platform !== 'win32') return { dialogs: [], closedCount: 0 };
  const psScript = `
$ErrorActionPreference = 'Stop'
Add-Type @"
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
public static class CureWinProbe {
  public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc fn, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool EnumChildWindows(IntPtr hWnd, EnumWindowsProc fn, IntPtr lParam);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassName(IntPtr hWnd, StringBuilder sb, int max);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder sb, int max);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr hWnd, uint msg, IntPtr wParam, IntPtr lParam);
}
"@
$pids = New-Object 'System.Collections.Generic.HashSet[uint32]'
[void]$pids.Add([uint32]${rootPid})
Get-CimInstance Win32_Process -Filter "ParentProcessId = ${rootPid}" -ErrorAction SilentlyContinue | ForEach-Object {
  [void]$pids.Add([uint32]$_.ProcessId)
}
$dialogs = New-Object System.Collections.Generic.List[string]
$closed = 0
$doClose = ${closeMainWindow ? '$true' : '$false'}
[CureWinProbe]::EnumWindows({
  param($hWnd, $lParam)
  [uint32]$wPid = 0
  [void][CureWinProbe]::GetWindowThreadProcessId($hWnd, [ref]$wPid)
  if (-not $pids.Contains($wPid)) { return $true }
  $cls = New-Object System.Text.StringBuilder 128
  [void][CureWinProbe]::GetClassName($hWnd, $cls, $cls.Capacity)
  $clsName = $cls.ToString()
  if ($clsName -eq '#32770') {
    $title = New-Object System.Text.StringBuilder 512
    [void][CureWinProbe]::GetWindowText($hWnd, $title, $title.Capacity)
    $parts = New-Object System.Collections.Generic.List[string]
    $parts.Add($title.ToString())
    [CureWinProbe]::EnumChildWindows($hWnd, {
      param($child, $lp)
      $txt = New-Object System.Text.StringBuilder 2048
      [void][CureWinProbe]::GetWindowText($child, $txt, $txt.Capacity)
      $s = $txt.ToString().Trim()
      if ($s.Length -gt 0) { $parts.Add($s) }
      return $true
    }, [IntPtr]::Zero) | Out-Null
    $dialogs.Add(($parts -join ' | '))
  } elseif ($doClose -and $clsName -eq 'Chrome_WidgetWin_1' -and [CureWinProbe]::IsWindowVisible($hWnd)) {
    [void][CureWinProbe]::PostMessage($hWnd, 0x0010, [IntPtr]::Zero, [IntPtr]::Zero)
    $script:closed++
  }
  return $true
}, [IntPtr]::Zero) | Out-Null
if ($doClose -and $closed -eq 0) {
  $p = Get-Process -Id ${rootPid} -ErrorAction SilentlyContinue
  if ($p -and $p.CloseMainWindow()) { $closed++ }
}
@{ dialogs = $dialogs; closedCount = $closed } | ConvertTo-Json -Compress
`;
  try {
    const out = execFileSync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', psScript],
      { encoding: 'utf8', timeout: 8000 }
    ).trim();
    if (!out) return { dialogs: [], closedCount: 0 };
    const parsed = JSON.parse(out);
    const dialogs = Array.isArray(parsed.dialogs)
      ? parsed.dialogs
      : parsed.dialogs
        ? [String(parsed.dialogs)]
        : [];
    return { dialogs, closedCount: Number(parsed.closedCount ?? 0) };
  } catch {
    return { dialogs: [], closedCount: 0 };
  }
}

function killProcessTree(pid) {
  if (!pid) return;
  try {
    if (process.platform === 'win32') {
      execFileSync('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' });
    } else {
      process.kill(pid, 'SIGKILL');
    }
  } catch {
    // Process already exited
  }
}

async function fetchJson(url, options = {}) {
  const res = await fetch(url, options);
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    // leave null
  }
  return { status: res.status, text, json };
}

async function main() {
  const exePath = parseExeArg(process.argv.slice(2));
  assertCond(
    fs.existsSync(exePath),
    `Missing packaged executable at ${exePath} — build unpacked bundle first via electron-builder --win --dir.`
  );

  const resourcesDir = path.join(path.dirname(exePath), 'resources');
  assertCond(fs.existsSync(path.join(resourcesDir, 'app.asar')), 'Missing resources/app.asar');
  assertCond(
    fs.existsSync(path.join(resourcesDir, 'app.asar.unpacked', 'out', 'main', 'dbWorker.js')),
    'Missing resources/app.asar.unpacked/out/main/dbWorker.js (check electron-builder.yml asarUnpack)'
  );
  assertCond(
    fs.existsSync(path.join(resourcesDir, 'mobile-dist', 'index.html')),
    'Missing resources/mobile-dist/index.html'
  );
  assertCond(
    fs.existsSync(path.join(resourcesDir, 'cli-dist', 'index.mjs')),
    'Missing resources/cli-dist/index.mjs'
  );

  await verifyElectronFuses(exePath);
  console.log('[smoke-packaged-win] Verified resources layout & Electron Fuses wire.');

  const tempUserDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cure-packaged-smoke-'));
  const childEnv = { ...process.env, CURE_USER_DATA_DIR: tempUserDataDir };
  delete childEnv.ELECTRON_RUN_AS_NODE;
  delete childEnv.NODE_OPTIONS;

  let child = null;
  let exitPromise = null;
  let exited = false;

  try {
    child = spawn(exePath, [`--user-data-dir=${tempUserDataDir}`], {
      cwd: path.dirname(exePath),
      env: childEnv,
      stdio: ['ignore', 'pipe', 'pipe']
    });

    let stderrBuf = '';
    child.stderr?.on('data', (chunk) => {
      stderrBuf += chunk.toString('utf8');
    });

    exitPromise = new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('exit', (code, signal) => {
        exited = true;
        resolve({ code, signal });
      });
    });

    const bridgePath = path.join(tempUserDataDir, 'cure-bridge.json');
    const mobileBridgePath = path.join(tempUserDataDir, 'cure-mobile-bridge.json');
    const bootDeadline = Date.now() + 25_000;
    let bridgeInfo = null;
    let mobileInfo = null;
    let lastWinProbeAt = 0;

    while (Date.now() < bootDeadline) {
      if (exited) {
        const res = await exitPromise;
        throw new Error(
          `Cure.exe exited prematurely during startup (code=${res.code}, signal=${res.signal}). Stderr: ${stderrBuf}`
        );
      }
      if (Date.now() - lastWinProbeAt >= 1200) {
        lastWinProbeAt = Date.now();
        const probe = inspectOrCloseWin32Windows(child.pid, false);
        assertCond(
          probe.dialogs.length === 0,
          `Win32 #32770 error dialog detected during startup: ${probe.dialogs.join(' || ')}`
        );
      }
      if (fs.existsSync(bridgePath) && fs.existsSync(mobileBridgePath)) {
        try {
          bridgeInfo = JSON.parse(fs.readFileSync(bridgePath, 'utf8'));
          mobileInfo = JSON.parse(fs.readFileSync(mobileBridgePath, 'utf8'));
          if (bridgeInfo?.port && bridgeInfo?.token && mobileInfo?.port) break;
        } catch {
          // Wait for atomic JSON write completion
        }
      }
      await sleep(300);
    }

    assertCond(
      Boolean(bridgeInfo?.port && bridgeInfo?.token && mobileInfo?.port),
      `Timed out waiting for cure-bridge.json & cure-mobile-bridge.json in ${tempUserDataDir}`
    );

    const authHeaders = {
      Authorization: `Bearer ${bridgeInfo.token}`,
      'Content-Type': 'application/json'
    };

    const health = await fetchJson(`http://127.0.0.1:${bridgeInfo.port}/v1/health`, {
      headers: authHeaders
    });
    assertCond(health.status === 200 && health.json?.ok === true, `GET /v1/health failed: ${health.status} ${health.text}`);

    const desks = await fetchJson(`http://127.0.0.1:${bridgeInfo.port}/v1/operations/list_desks`, {
      method: 'POST',
      headers: authHeaders,
      body: '{}'
    });
    assertCond(
      desks.status === 200 && desks.json?.ok === true && Array.isArray(desks.json?.result) && desks.json.result.length >= 1,
      `POST /v1/operations/list_desks failed: ${desks.status} ${desks.text}`
    );

    const search = await fetchJson(`http://127.0.0.1:${bridgeInfo.port}/v1/operations/search_leaves`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ query: '白板', limit: 5 })
    });
    assertCond(
      search.status === 200 && search.json?.ok === true && Array.isArray(search.json?.result) && search.json.result.length >= 1,
      `POST /v1/operations/search_leaves failed: ${search.status} ${search.text}`
    );

    const mobileRes = await fetch(`http://127.0.0.1:${mobileInfo.port}/`);
    const mobileHtml = await mobileRes.text();
    assertCond(
      mobileRes.status === 200 && mobileHtml.includes('id="root"'),
      `Mobile bridge GET / failed (${mobileRes.status})`
    );

    // Wait briefly so BrowserWindow finishes mounting renderer & registering pre-close flush listener
    let closeSent = false;
    const windowDeadline = Date.now() + 10_000;
    while (Date.now() < windowDeadline) {
      await sleep(500);
      const probe = inspectOrCloseWin32Windows(child.pid, true);
      assertCond(
        probe.dialogs.length === 0,
        `Win32 #32770 error dialog detected while running: ${probe.dialogs.join(' || ')}`
      );
      if (probe.closedCount > 0) {
        closeSent = true;
        break;
      }
    }
    assertCond(closeSent, 'Failed to locate visible main Chrome_WidgetWin_1 window to send graceful WM_CLOSE');

    const exitRes = await Promise.race([
      exitPromise,
      sleep(12_000).then(() => ({ timeout: true }))
    ]);
    assertCond(!exitRes.timeout, 'Timed out waiting for Cure.exe to exit after graceful CloseMainWindow');
    assertCond(
      exitRes.code === 0,
      `Expected Cure.exe graceful exit code 0, got code=${exitRes.code} signal=${exitRes.signal}`
    );

    const dbPath = path.join(tempUserDataDir, 'vault', 'cure.db');
    assertCond(fs.existsSync(dbPath), `Missing SQLite vault database at ${dbPath}`);

    const walPath = `${dbPath}-wal`;
    const walBytes = fs.existsSync(walPath) ? fs.statSync(walPath).size : 0;
    assertCond(walBytes === 0, `Expected 0-byte WAL file after graceful shutdown, got ${walBytes} bytes`);

    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const userVersion = Number(db.prepare('PRAGMA user_version').get()?.user_version ?? 0);
      assertCond(userVersion === 6, `Expected PRAGMA user_version === 6, got ${userVersion}`);

      const activeLeaves = Number(
        db.prepare('SELECT COUNT(*) AS cnt FROM leaves WHERE deleted_at_hlc IS NULL').get()?.cnt ?? 0
      );
      const ftsCount = Number(db.prepare('SELECT COUNT(*) AS cnt FROM search_fts').get()?.cnt ?? 0);
      const mapCount = Number(db.prepare('SELECT COUNT(*) AS cnt FROM search_fts_map').get()?.cnt ?? 0);
      assertCond(
        activeLeaves > 0 && ftsCount === activeLeaves && mapCount === activeLeaves,
        `FTS invariant mismatch: activeLeaves=${activeLeaves}, search_fts=${ftsCount}, search_fts_map=${mapCount}`
      );
    } finally {
      db.close();
    }

    console.log(
      `[smoke-packaged-win] PASS — Cure.exe booted cleanly from app.asar, passed health/desks/FTS5/mobile-bridge checks, exited with code 0, user_version=6, and 0-byte WAL.`
    );
  } finally {
    if (child?.pid && !exited) {
      killProcessTree(child.pid);
      await sleep(300);
    }
    fs.rmSync(tempUserDataDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
