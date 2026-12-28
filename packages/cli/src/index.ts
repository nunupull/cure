import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { invokeOperation, operationsToMcpTools, type OperationAdapter } from '@cure/core';
import {
  runCliBackup,
  runCliExportDesk,
  runCliGarbageCollectBlobs,
  runCliImportFolder,
  runCliVerifyBackup,
  type CliExportFormat
} from './maintenanceCommands.ts';
import { startMcpHttp, startMcpStdio } from './mcp.ts';
import {
  createBridgeAdapter,
  createHeadlessSqliteAdapter,
  discoverLiveBridge,
  resolveDbPath
} from './sqliteAdapter.ts';

function parseArgs(argv: string[]) {
  const flags = new Map<string, string | true>();
  const positional: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next && !next.startsWith('--')) {
        flags.set(key, next);
        i++;
      } else {
        flags.set(key, true);
      }
    } else {
      positional.push(a);
    }
  }
  return { flags, positional };
}

function printHelp(): void {
  console.log(`Cure CLI & MCP Server (@cure/cli)

Usage:
  cure ops                                           List all defineOperation tools (JSON)
  cure call <opName> [jsonArgs] [--db path]          Invoke an operation (prefers live desktop bridge)
  cure backup <out.curebak> [--db path]              Export SHA-256 verified .curebak vault archive
  cure verify <file.curebak>                         Cryptographically inspect & verify a .curebak archive
  cure export <deskIdOrTitle> --format md|html|docx|canvas|zip [--out file] [--db path]
                                                     Export a board offline to Markdown, HTML, Word .docx, or JSON Canvas
  cure import <folder> [--title name] [--subfolders folios|subdesks] [--db path]
                                                     Import a nested Markdown & attachments folder into SQLite + CAS blobs
  cure gc [--apply] [--db path]                      Scan (or delete with --apply) unreferenced orphan CAS blobs safely
  cure screenshot <out.png>                          Capture live Cure desktop window screenshot
  cure mcp [--db path]                               Start MCP JSON-RPC 2.0 server over stdio
  cure mcp --http [--port 8791] [--token-file path]  Start MCP HTTP server on 127.0.0.1 (0o600 token)
`);
}

const VALID_EXPORT_FORMATS = new Set<CliExportFormat>(['md', 'html', 'docx', 'canvas', 'zip']);

async function main(): Promise<void> {
  const { flags, positional } = parseArgs(process.argv.slice(2));
  const cmd = positional[0];
  if (!cmd || cmd === 'help' || flags.has('help')) {
    printHelp();
    return;
  }

  if (cmd === 'ops') {
    console.log(JSON.stringify(operationsToMcpTools(), null, 2));
    return;
  }

  const explicitDb = typeof flags.get('db') === 'string' ? (flags.get('db') as string) : undefined;

  if (cmd === 'verify') {
    const archivePath = positional[1];
    if (!archivePath) throw new Error('请指定待校验的 .curebak 文件路径，例如：cure verify backup.curebak');
    const res = await runCliVerifyBackup({ archivePath });
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (cmd === 'backup') {
    const outPath = positional[1];
    if (!outPath) throw new Error('请指定备份输出路径，例如：cure backup ./my-vault.curebak');
    const res = await runCliBackup({ outPath, dbPath: resolveDbPath(explicitDb) });
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (cmd === 'export') {
    const deskIdOrTitle = positional[1];
    if (!deskIdOrTitle) throw new Error('请指定要导出的白板 ID 或标题，例如：cure export "研究课题" --format docx');
    const rawFmt = (typeof flags.get('format') === 'string' ? (flags.get('format') as string) : 'md')
      .trim()
      .replace(/^\./, '')
      .toLowerCase() as CliExportFormat;
    if (!VALID_EXPORT_FORMATS.has(rawFmt)) {
      throw new Error(`不支持的导出格式 "${rawFmt}"（可选：md | html | docx | canvas | zip）`);
    }
    const outFlag = typeof flags.get('out') === 'string' ? (flags.get('out') as string) : positional[2];
    const styleFlag = flags.get('style') === 'apa7' ? 'apa7' : 'gbt7714';
    const res = await runCliExportDesk({
      deskIdOrTitle,
      format: rawFmt,
      outPath: outFlag,
      dbPath: resolveDbPath(explicitDb),
      citationStyle: styleFlag
    });
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (cmd === 'gc') {
    const apply = flags.has('apply');
    const res = await runCliGarbageCollectBlobs({
      dbPath: resolveDbPath(explicitDb),
      apply
    });
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (cmd === 'import') {
    const folderPath = positional[1];
    if (!folderPath) throw new Error('请指定待导入的 Markdown 文件夹路径，例如：cure import ./notes');
    const title = typeof flags.get('title') === 'string' ? (flags.get('title') as string) : undefined;
    const rawSub = typeof flags.get('subfolders') === 'string' ? (flags.get('subfolders') as string) : undefined;
    const subfolderMode = rawSub === 'subdesks' ? 'subdesks' : 'folios';
    const dbPath = explicitDb ? path.resolve(explicitDb) : resolveDbPath(undefined);
    const res = await runCliImportFolder({ folderPath, dbPath, title, subfolderMode });
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  const state: { headless: { adapter: OperationAdapter; close: () => void } | null } = { headless: null };
  const getAdapter = async (actor: 'user' | 'ai' = 'user'): Promise<OperationAdapter> => {
    if (!explicitDb) {
      const bridge = await discoverLiveBridge();
      if (bridge) return createBridgeAdapter(bridge, actor);
    }
    if (!state.headless) {
      state.headless = createHeadlessSqliteAdapter(resolveDbPath(explicitDb));
    }
    return state.headless.adapter;
  };

  try {
    if (cmd === 'call') {
      const opName = positional[1];
      if (!opName) throw new Error('请提供操作名，例如：cure call list_desks');
      const rawJson = positional[2] ?? '{}';
      const args = JSON.parse(rawJson);
      const actor = flags.get('actor') === 'ai' ? 'ai' : 'user';
      const adapter = await getAdapter(actor);
      const res = await invokeOperation(opName, args, { actor, adapter });
      console.log(JSON.stringify(res, null, 2));
      return;
    }

    if (cmd === 'screenshot') {
      const outPath = path.resolve(positional[1] ?? 'cure-screenshot.png');
      const adapter = await getAdapter('user');
      const res = await adapter.captureScreenshot();
      if (!res.available || !res.base64) {
        throw new Error(res.note || '无法截取窗口画面');
      }
      fs.writeFileSync(outPath, Buffer.from(res.base64, 'base64'));
      console.log(`Saved screenshot to ${outPath}`);
      return;
    }

    if (cmd === 'mcp') {
      if (flags.has('http')) {
        const port = typeof flags.get('port') === 'string' ? Number(flags.get('port')) : 8791;
        const tokenFile =
          typeof flags.get('token-file') === 'string'
            ? (flags.get('token-file') as string)
            : path.join(os.tmpdir(), `cure-mcp-${process.pid}.token`);
        const srv = await startMcpHttp({ getAdapter: () => getAdapter('ai'), port, tokenFile });
        console.error(`[cure-mcp] HTTP listening on http://127.0.0.1:${srv.port}/mcp (token file: ${srv.tokenFile})`);
        await new Promise<void>((resolve) => {
          const stop = () => {
            void srv.close().finally(resolve);
          };
          process.once('SIGINT', stop);
          process.once('SIGTERM', stop);
        });
        return;
      }
      console.error('[cure-mcp] stdio server ready');
      await startMcpStdio(() => getAdapter('ai'));
      return;
    }

    throw new Error(`未知命令：${cmd}`);
  } finally {
    state.headless?.close();
  }
}

main().catch((err) => {
  console.error(`[cure-cli] ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
