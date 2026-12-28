/**
 * Minimal, spec-compliant MCP (Model Context Protocol) JSON-RPC 2.0 server
 * supporting both `stdio` and authenticated `127.0.0.1` HTTP (`0o600` token + `timingSafeEqual`).
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import {
  invokeOperation,
  operationsToMcpTools,
  type OperationAdapter
} from '@cure/core';

export function readCliPackageVersion(): string {
  try {
    const candidates = [
      path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../package.json'),
      path.resolve(process.cwd(), 'package.json')
    ];
    for (const p of candidates) {
      if (!fs.existsSync(p)) continue;
      const parsed = JSON.parse(fs.readFileSync(p, 'utf8')) as { name?: string; version?: string };
      if (typeof parsed.version === 'string' && /^\d+\.\d+\.\d+/.test(parsed.version.trim())) {
        return parsed.version.trim();
      }
    }
  } catch {
    // fallback when bundled outside workspace tree
  }
  return '0.5.0';
}

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

const SERVER_INFO = { name: 'cure-mcp', version: readCliPackageVersion() };
const PROTOCOL_VERSION = '2024-11-05';

export function getMcpServerInfo(): { name: string; version: string } {
  return { ...SERVER_INFO, version: readCliPackageVersion() };
}

function safeTokenEqual(expected: string, actual: string): boolean {
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(actual, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

export async function handleMcpMessage(
  req: JsonRpcRequest,
  getAdapter: () => Promise<OperationAdapter>
): Promise<JsonRpcResponse | null> {
  const isNotification = req.id === undefined;
  const id = req.id ?? null;

  if (!req.method) {
    return isNotification ? null : { jsonrpc: '2.0', id, error: { code: -32600, message: 'Invalid Request' } };
  }

  try {
    if (req.method === 'initialize') {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: PROTOCOL_VERSION,
          capabilities: { tools: {}, resources: {} },
          serverInfo: SERVER_INFO
        }
      };
    }
    if (req.method === 'notifications/initialized') {
      return null;
    }
    if (req.method === 'ping') {
      return { jsonrpc: '2.0', id, result: {} };
    }
    if (req.method === 'tools/list') {
      return { jsonrpc: '2.0', id, result: { tools: operationsToMcpTools() } };
    }
    if (req.method === 'tools/call') {
      const name = String(req.params?.name ?? '');
      const args = (req.params?.arguments ?? {}) as Record<string, unknown>;
      const adapter = await getAdapter();
      const result = await invokeOperation(name, args, { actor: 'ai', adapter });

      if (
        name === 'capture_desk_screenshot' &&
        result &&
        typeof result === 'object' &&
        (result as { available?: boolean }).available &&
        typeof (result as { base64?: string }).base64 === 'string'
      ) {
        return {
          jsonrpc: '2.0',
          id,
          result: {
            content: [
              {
                type: 'image',
                data: (result as { base64: string }).base64,
                mimeType: 'image/png'
              }
            ]
          }
        };
      }

      return {
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: JSON.stringify(result, null, 2) }]
        }
      };
    }
    if (req.method === 'resources/list') {
      const adapter = await getAdapter();
      const desks = await adapter.listDesks();
      return {
        jsonrpc: '2.0',
        id,
        result: {
          resources: desks.map((d) => ({
            uri: `cure://desk/${encodeURIComponent(d.id)}/manuscript`,
            name: `${d.title}（笔记）`,
            mimeType: 'text/markdown',
            description: `白板「${d.title}」的实时同步 Markdown 笔记（${d.cardCount} 张卡片）`
          }))
        }
      };
    }
    if (req.method === 'resources/read') {
      const uri = String(req.params?.uri ?? '');
      const m = /^cure:\/\/desk\/([^/]+)\/manuscript$/.exec(uri);
      if (!m) {
        return { jsonrpc: '2.0', id, error: { code: -32602, message: `Unsupported resource URI: ${uri}` } };
      }
      const deskId = decodeURIComponent(m[1]!);
      const adapter = await getAdapter();
      const doc = await adapter.readManuscript(deskId, 'footnotes');
      return {
        jsonrpc: '2.0',
        id,
        result: {
          contents: [{ uri, mimeType: 'text/markdown', text: doc.markdown }]
        }
      };
    }
    return isNotification
      ? null
      : { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${req.method}` } };
  } catch (err) {
    if (isNotification) return null;
    return {
      jsonrpc: '2.0',
      id,
      error: { code: -32000, message: err instanceof Error ? err.message : String(err) }
    };
  }
}

export function startMcpStdio(getAdapter: () => Promise<OperationAdapter>): Promise<void> {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
    // Process pipelined JSON-RPC lines strictly in FIFO order
    let chain: Promise<void> = Promise.resolve();
    rl.on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      chain = chain.then(async () => {
        try {
          const req = JSON.parse(trimmed) as JsonRpcRequest;
          const resp = await handleMcpMessage(req, getAdapter);
          if (resp) {
            process.stdout.write(`${JSON.stringify(resp)}\n`);
          }
        } catch (err) {
          const resp: JsonRpcResponse = {
            jsonrpc: '2.0',
            id: null,
            error: { code: -32700, message: err instanceof Error ? err.message : 'Parse error' }
          };
          process.stdout.write(`${JSON.stringify(resp)}\n`);
        }
      });
    });
    rl.on('close', () => {
      void chain.finally(resolve);
    });
  });
}

export async function startMcpHttp(opts: {
  getAdapter: () => Promise<OperationAdapter>;
  port: number;
  tokenFile: string;
}): Promise<{ port: number; tokenFile: string; close: () => Promise<void> }> {
  const token = crypto.randomBytes(32).toString('hex');
  const resolvedTokenFile = path.resolve(opts.tokenFile);
  fs.mkdirSync(path.dirname(resolvedTokenFile), { recursive: true });
  // Write 0o600 token BEFORE calling listen() per RFC-001 §4.4
  fs.writeFileSync(resolvedTokenFile, `${token}\n`, { mode: 0o600 });

  const server = http.createServer(async (req, res) => {
    const send = (code: number, body: unknown): void => {
      res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(body));
    };
    if (req.headers.origin) {
      send(403, { error: 'origin_not_allowed' });
      return;
    }
    const auth = req.headers.authorization ?? '';
    const presented = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
    if (!presented || !safeTokenEqual(token, presented)) {
      send(401, { error: 'unauthorized' });
      return;
    }
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (req.method === 'GET' && url.pathname === '/health') {
      send(200, { ok: true, service: SERVER_INFO.name });
      return;
    }
    if (req.method === 'POST' && url.pathname === '/mcp') {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as JsonRpcRequest;
        const resp = await handleMcpMessage(parsed, opts.getAdapter);
        if (resp) send(200, resp);
        else {
          res.writeHead(204);
          res.end();
        }
      } catch (err) {
        send(400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: err instanceof Error ? err.message : 'Parse error' } });
      }
      return;
    }
    send(404, { error: 'not_found' });
  });

  const port = await new Promise<number>((resolve, reject) => {
    server.once('error', reject);
    server.listen(opts.port, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        reject(new Error('Failed to bind MCP HTTP port'));
        return;
      }
      resolve(addr.port);
    });
  });

  return {
    port,
    tokenFile: resolvedTokenFile,
    close: async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      fs.rmSync(resolvedTokenFile, { force: true });
    }
  };
}
