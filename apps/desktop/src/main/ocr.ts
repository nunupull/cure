/**
 * Zero-cost, zero-model-download OS-native OCR service.
 *
 * On Windows 10/11, spawns a lazy, idle-evicting Windows PowerShell 5.1 worker that loads
 * `Windows.Media.Ocr.OcrEngine` (WinRT) once and serves JSON-line PNG recognition requests.
 * Supports up to 10,000x10,000 px images, offline execution, and all installed OS language packs
 * (e.g. `zh-Hans-CN`, `en-US`) with 0 MB bundle bloat and 0 MB RAM when idle.
 */

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';

export interface OcrWordBox {
  text: string;
  x: number; // normalized [0..1]
  y: number;
  width: number;
  height: number;
  line: number;
}

export interface OcrPageResult {
  ok: boolean;
  lang: string;
  text: string;
  words: OcrWordBox[];
  cached?: boolean;
  error?: string;
}

export interface OcrStatusInfo {
  available: boolean;
  platform: string;
  lang: string | null;
  langs: string[];
}

const WINRT_WORKER_SCRIPT = `
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)

Add-Type -AssemblyName System.Runtime.WindowsRuntime
[void][Windows.Storage.StorageFile, Windows.Storage, ContentType=WindowsRuntime]
[void][Windows.Storage.FileAccessMode, Windows.Storage, ContentType=WindowsRuntime]
[void][Windows.Graphics.Imaging.BitmapDecoder, Windows.Graphics.Imaging, ContentType=WindowsRuntime]
[void][Windows.Graphics.Imaging.SoftwareBitmap, Windows.Graphics.Imaging, ContentType=WindowsRuntime]
[void][Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType=WindowsRuntime]
[void][Windows.Media.Ocr.OcrResult, Windows.Foundation, ContentType=WindowsRuntime]
[void][Windows.Globalization.Language, Windows.Globalization, ContentType=WindowsRuntime]

$asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
  $_.Name -eq 'AsTask' -and
  $_.GetParameters().Count -eq 1 -and
  $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation\`1'
})[0]

function Await-WinRt($op, $resultType) {
  $netTask = $asTaskGeneric.MakeGenericMethod($resultType).Invoke($null, @($op))
  $netTask.Wait() | Out-Null
  return $netTask.Result
}

$availLangs = @([Windows.Media.Ocr.OcrEngine]::AvailableRecognizerLanguages | ForEach-Object { $_.LanguageTag })
$defaultEngine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages()
if ($null -eq $defaultEngine -and $availLangs.Count -gt 0) {
  $defaultEngine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage([Windows.Globalization.Language]::new($availLangs[0]))
}
$defaultTag = if ($null -ne $defaultEngine) { $defaultEngine.RecognizerLanguage.LanguageTag } else { $null }
$engineCache = @{}
if ($null -ne $defaultEngine -and $null -ne $defaultTag) {
  $engineCache[$defaultTag] = $defaultEngine
}

[Console]::Out.WriteLine((@{ ready = $true; available = ($null -ne $defaultEngine); lang = $defaultTag; langs = $availLangs } | ConvertTo-Json -Compress))
[Console]::Out.Flush()

while ($null -ne ($line = [Console]::In.ReadLine())) {
  if ([string]::IsNullOrWhiteSpace($line)) { continue }
  $reqId = ''
  try {
    $req = $line | ConvertFrom-Json
    $reqId = [string]$req.id
    $pngPath = [string]$req.pngPath
    $langReq = if ($req.PSObject.Properties['lang'] -and $req.lang) { [string]$req.lang } else { '' }
    $eng = $defaultEngine
    if ($langReq -and $engineCache.ContainsKey($langReq)) {
      $eng = $engineCache[$langReq]
    } elseif ($langReq) {
      try {
        $candidate = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage([Windows.Globalization.Language]::new($langReq))
        if ($null -ne $candidate) {
          $engineCache[$langReq] = $candidate
          $eng = $candidate
        }
      } catch {}
    }
    if ($null -eq $eng) {
      throw 'No Windows OCR language pack available'
    }
    if (-not (Test-Path -LiteralPath $pngPath)) {
      throw 'Input image file not found'
    }
    $stream = $null
    $bitmap = $null
    try {
      $file = Await-WinRt ([Windows.Storage.StorageFile]::GetFileFromPathAsync($pngPath)) ([Windows.Storage.StorageFile])
      $stream = Await-WinRt ($file.OpenAsync([Windows.Storage.FileAccessMode]::Read)) ([Windows.Storage.Streams.IRandomAccessStream])
      $decoder = Await-WinRt ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])
      $bitmap = Await-WinRt ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])
      $ocrRes = Await-WinRt ($eng.RecognizeAsync($bitmap)) ([Windows.Media.Ocr.OcrResult])
      $pw = [Math]::Max(1.0, [double]$bitmap.PixelWidth)
      $ph = [Math]::Max(1.0, [double]$bitmap.PixelHeight)
      $words = New-Object System.Collections.Generic.List[object]
      $linesOut = New-Object System.Collections.Generic.List[string]
      $lineIdx = 0
      foreach ($ol in $ocrRes.Lines) {
        $linesOut.Add([string]$ol.Text)
        foreach ($ow in $ol.Words) {
          $r = $ow.BoundingRect
          $words.Add(@{
            text = [string]$ow.Text
            x = [Math]::Round([Math]::Max(0.0, [Math]::Min(1.0, $r.X / $pw)), 5)
            y = [Math]::Round([Math]::Max(0.0, [Math]::Min(1.0, $r.Y / $ph)), 5)
            width = [Math]::Round([Math]::Max(0.0, [Math]::Min(1.0, $r.Width / $pw)), 5)
            height = [Math]::Round([Math]::Max(0.0, [Math]::Min(1.0, $r.Height / $ph)), 5)
            line = $lineIdx
          })
        }
        $lineIdx++
      }
      $payload = @{
        id = $reqId
        ok = $true
        lang = [string]$eng.RecognizerLanguage.LanguageTag
        lines = $linesOut.ToArray()
        words = $words.ToArray()
      }
      [Console]::Out.WriteLine(($payload | ConvertTo-Json -Compress -Depth 6))
    } finally {
      if ($null -ne $bitmap) { $bitmap.Dispose() }
      if ($null -ne $stream) { $stream.Dispose() }
    }
  } catch {
    $errPayload = @{ id = $reqId; ok = $false; error = $_.Exception.Message }
    [Console]::Out.WriteLine(($errPayload | ConvertTo-Json -Compress))
  }
  [Console]::Out.Flush()
}
`;

export function normalizeOcrLines(lines: readonly string[]): string {
  return lines
    .map((raw) => {
      // WinRT `zh-Hans-CN` inserts ASCII spaces between adjacent CJK characters
      let s = raw.trim();
      let prev = '';
      while (s !== prev) {
        prev = s;
        s = s.replace(/([\u3000-\u9fff\uf900-\ufaff\uff00-\uffef])\s+([\u3000-\u9fff\uf900-\ufaff\uff00-\uffef])/g, '$1$2');
      }
      return s;
    })
    .filter((s) => s.length > 0)
    .join('\n');
}

interface PendingReq {
  resolve: (val: Record<string, unknown>) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

const IDLE_EVICT_MS = 90_000;
const REQUEST_TIMEOUT_MS = 25_000;
const MAX_PNG_BYTES = 20 * 1024 * 1024;

export class NativeOcrService {
  private child: ChildProcessWithoutNullStreams | null = null;
  private readyPromise: Promise<OcrStatusInfo> | null = null;
  private statusCache: OcrStatusInfo | null = null;
  private pending = new Map<string, PendingReq>();
  private idleTimer: NodeJS.Timeout | null = null;
  private queue: Promise<void> = Promise.resolve();

  private resetIdleTimer(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      if (this.pending.size === 0) {
        this.dispose();
      } else {
        this.resetIdleTimer();
      }
    }, IDLE_EVICT_MS);
    this.idleTimer.unref?.();
  }

  private ensureWorker(): Promise<OcrStatusInfo> {
    if (process.platform !== 'win32') {
      const info: OcrStatusInfo = { available: false, platform: process.platform, lang: null, langs: [] };
      this.statusCache = info;
      return Promise.resolve(info);
    }
    if (this.readyPromise && this.child && !this.child.killed) {
      this.resetIdleTimer();
      return this.readyPromise;
    }

    const encoded = Buffer.from(WINRT_WORKER_SCRIPT, 'utf16le').toString('base64');
    const child = spawn(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded],
      { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true }
    );
    this.child = child;
    // Drain stderr and guard stdin against unhandled EPIPE if the PowerShell worker exits unexpectedly
    child.stderr.resume();
    child.stdin.on('error', () => {
      // Handled via child exit / pending request rejection
    });
    const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });

    let resolveReady: ((info: OcrStatusInfo) => void) | null = null;
    const readyTimer = setTimeout(() => {
      if (resolveReady) {
        const fn = resolveReady;
        resolveReady = null;
        if (this.child === child) {
          this.child = null;
          this.readyPromise = null;
        }
        try {
          child.kill();
        } catch {
          // ignore
        }
        fn({ available: false, platform: 'win32', lang: null, langs: [] });
      }
    }, 15_000);

    this.readyPromise = new Promise<OcrStatusInfo>((resolve) => {
      resolveReady = resolve;
    });

    rl.on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed.startsWith('{')) return;
      try {
        const msg = JSON.parse(trimmed) as Record<string, unknown>;
        if (msg.ready === true && resolveReady) {
          clearTimeout(readyTimer);
          const langs = Array.isArray(msg.langs)
            ? msg.langs.map(String)
            : typeof msg.langs === 'string' && msg.langs
              ? [msg.langs]
              : [];
          const info: OcrStatusInfo = {
            available: msg.available === true,
            platform: 'win32',
            lang: typeof msg.lang === 'string' ? msg.lang : null,
            langs
          };
          this.statusCache = info;
          const fn = resolveReady;
          resolveReady = null;
          this.resetIdleTimer();
          fn(info);
          return;
        }
        const id = typeof msg.id === 'string' ? msg.id : '';
        const req = this.pending.get(id);
        if (req) {
          clearTimeout(req.timer);
          this.pending.delete(id);
          req.resolve(msg);
          this.resetIdleTimer();
        }
      } catch {
        // Ignore stray non-JSON stdout lines
      }
    });

    const handleExit = (reason: string): void => {
      clearTimeout(readyTimer);
      rl.close();
      if (this.child === child) {
        this.child = null;
        this.readyPromise = null;
      }
      if (resolveReady) {
        const fn = resolveReady;
        resolveReady = null;
        fn({ available: false, platform: 'win32', lang: null, langs: [] });
      }
      for (const [id, req] of this.pending) {
        clearTimeout(req.timer);
        req.reject(new Error(`OCR worker exited (${reason})`));
        this.pending.delete(id);
      }
    };

    child.on('exit', (code) => handleExit(`code ${code ?? 'null'}`));
    child.on('error', (err) => handleExit(err.message));

    return this.readyPromise;
  }

  async getStatus(): Promise<OcrStatusInfo> {
    if (this.statusCache) return this.statusCache;
    return this.ensureWorker();
  }

  recognizePng(pngBase64: string, lang?: string): Promise<OcrPageResult> {
    const run = this.queue.then(() => this.recognizePngInner(pngBase64, lang));
    this.queue = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  recognizeFile(filePath: string, lang?: string): Promise<OcrPageResult> {
    const run = this.queue.then(() => this.recognizeFileInner(filePath, lang));
    this.queue = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  private async recognizeFileInner(filePath: string, lang?: string): Promise<OcrPageResult> {
    const status = await this.ensureWorker();
    if (!status.available || !this.child) {
      return {
        ok: false,
        lang: '',
        text: '',
        words: [],
        error: process.platform === 'win32' ? '未检测到可用的 Windows OCR 语言包' : '当前平台暂未内置系统 OCR'
      };
    }
    if (!filePath || !fs.existsSync(filePath)) {
      return { ok: false, lang: '', text: '', words: [], error: '图像文件不存在' };
    }
    const stat = fs.statSync(filePath);
    if (stat.size === 0 || stat.size > MAX_PNG_BYTES) {
      return { ok: false, lang: '', text: '', words: [], error: 'OCR 图像体积无效或超过 20 MiB 上限' };
    }
    return this.runWorkerOnFile(filePath, status, lang);
  }

  private async recognizePngInner(pngBase64: string, lang?: string): Promise<OcrPageResult> {
    const status = await this.ensureWorker();
    if (!status.available || !this.child) {
      return {
        ok: false,
        lang: '',
        text: '',
        words: [],
        error: process.platform === 'win32' ? '未检测到可用的 Windows OCR 语言包' : '当前平台暂未内置系统 OCR'
      };
    }

    const stripped = pngBase64.replace(/^data:image\/[a-z0-9.+-]+;base64,/i, '');
    const buf = Buffer.from(stripped, 'base64');
    if (buf.byteLength === 0 || buf.byteLength > MAX_PNG_BYTES) {
      return { ok: false, lang: '', text: '', words: [], error: 'OCR 图像体积无效或超过 20 MiB 上限' };
    }

    const tmpFile = path.join(os.tmpdir(), `cure-ocr-${crypto.randomUUID()}.png`);
    fs.writeFileSync(tmpFile, buf);
    try {
      return await this.runWorkerOnFile(tmpFile, status, lang);
    } finally {
      try {
        fs.rmSync(tmpFile, { force: true });
      } catch {
        // On Windows, a timed-out WinRT decoder can briefly hold the temp file handle
      }
    }
  }

  private async runWorkerOnFile(
    imagePath: string,
    status: OcrStatusInfo,
    lang?: string
  ): Promise<OcrPageResult> {
    const id = crypto.randomUUID();
    try {
      const resp = await new Promise<Record<string, unknown>>((resolve, reject) => {
        const timer = setTimeout(() => {
          this.pending.delete(id);
          // Dispose stuck worker so it releases file handles and recovers cleanly on the next call
          this.dispose();
          reject(new Error('OCR 识别超时'));
        }, REQUEST_TIMEOUT_MS);
        this.pending.set(id, { resolve, reject, timer });
        this.child!.stdin.write(JSON.stringify({ id, pngPath: imagePath, ...(lang ? { lang } : {}) }) + '\n');
      });

      if (resp.ok !== true) {
        return {
          ok: false,
          lang: '',
          text: '',
          words: [],
          error: typeof resp.error === 'string' ? resp.error : 'OCR 识别失败'
        };
      }

      const rawLines = Array.isArray(resp.lines)
        ? resp.lines.map(String)
        : typeof resp.lines === 'string'
          ? [resp.lines]
          : [];
      const rawWords = Array.isArray(resp.words) ? resp.words : resp.words ? [resp.words] : [];
      const words: OcrWordBox[] = [];
      for (const item of rawWords) {
        if (!item || typeof item !== 'object') continue;
        const w = item as Record<string, unknown>;
        const text = typeof w.text === 'string' ? w.text : '';
        if (!text) continue;
        words.push({
          text,
          x: Number(w.x) || 0,
          y: Number(w.y) || 0,
          width: Number(w.width) || 0,
          height: Number(w.height) || 0,
          line: Number(w.line) || 0
        });
      }

      return {
        ok: true,
        lang: typeof resp.lang === 'string' ? resp.lang : status.lang ?? '',
        text: normalizeOcrLines(rawLines),
        words
      };
    } catch (err) {
      return {
        ok: false,
        lang: '',
        text: '',
        words: [],
        error: err instanceof Error ? err.message : String(err)
      };
    }
  }

  dispose(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    if (this.child && !this.child.killed) {
      try {
        this.child.stdin.end();
      } catch {
        // ignore
      }
      try {
        this.child.kill();
      } catch {
        // ignore
      }
    }
    this.child = null;
    this.readyPromise = null;
  }
}
