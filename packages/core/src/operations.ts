/**
 * Unified `defineOperation` capability layer shared across:
 * - In-app BYOK / local-model AI assistant (OpenAI-compatible tool calling)
 * - `cure` CLI (`packages/cli`)
 * - MCP JSON-RPC 2.0 server (`stdio` + HTTP)
 * - Electron main-process local bridge (`127.0.0.1`, `0o600` token + `timingSafeEqual`)
 */

import { z } from 'zod';
import {
  FlowRoleSchema,
  LeafStatusSchema,
  LeafTintSchema,
  ThreadKindSchema,
  type LeafActor
} from './types';

/* ---------- Hard Budget Guard (Steps / Tokens / Writes / Duration) ---------- */

export interface AgentBudgetLimits {
  maxSteps: number;
  maxTotalTokens: number;
  maxWriteOps: number;
  maxDurationMs: number;
}

export const DEFAULT_BUDGET_LIMITS: AgentBudgetLimits = {
  maxSteps: 8,
  maxTotalTokens: 32_000,
  maxWriteOps: 12,
  maxDurationMs: 90_000
};

export interface BudgetSnapshot {
  steps: number;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  writeOps: number;
  elapsedMs: number;
  limits: AgentBudgetLimits;
}

export class BudgetExceededError extends Error {
  readonly reason: 'steps' | 'tokens' | 'writes' | 'duration';
  readonly snapshot: BudgetSnapshot;
  constructor(reason: 'steps' | 'tokens' | 'writes' | 'duration', snapshot: BudgetSnapshot) {
    const labels = {
      steps: `已达到最大推理步数上限（${snapshot.limits.maxSteps} 步）`,
      tokens: `已达到 Token 预算上限（${snapshot.totalTokens} / ${snapshot.limits.maxTotalTokens}）`,
      writes: `已达到单次最大写入操作上限（${snapshot.limits.maxWriteOps} 次）`,
      duration: `已达到最大执行时长上限（${Math.round(snapshot.limits.maxDurationMs / 1000)} 秒）`
    };
    super(`预算熔断：${labels[reason]}，已自动中止。`);
    this.name = 'BudgetExceededError';
    this.reason = reason;
    this.snapshot = snapshot;
  }
}

export class AgentBudget {
  private readonly limits: AgentBudgetLimits;
  private readonly startedAt: number;
  private readonly now: () => number;
  private steps = 0;
  private promptTokens = 0;
  private completionTokens = 0;
  private writeOps = 0;

  constructor(limits: Partial<AgentBudgetLimits> = {}, now: () => number = Date.now) {
    this.limits = { ...DEFAULT_BUDGET_LIMITS, ...limits };
    this.now = now;
    this.startedAt = now();
  }

  snapshot(): BudgetSnapshot {
    return {
      steps: this.steps,
      promptTokens: this.promptTokens,
      completionTokens: this.completionTokens,
      totalTokens: this.promptTokens + this.completionTokens,
      writeOps: this.writeOps,
      elapsedMs: Math.max(0, this.now() - this.startedAt),
      limits: { ...this.limits }
    };
  }

  private checkDuration(): void {
    if (this.now() - this.startedAt > this.limits.maxDurationMs) {
      throw new BudgetExceededError('duration', this.snapshot());
    }
  }

  consumeStep(): void {
    this.checkDuration();
    if (this.steps >= this.limits.maxSteps) {
      throw new BudgetExceededError('steps', this.snapshot());
    }
    if (this.promptTokens + this.completionTokens >= this.limits.maxTotalTokens) {
      throw new BudgetExceededError('tokens', this.snapshot());
    }
    this.steps += 1;
  }

  recordTokens(prompt: number, completion: number): void {
    this.promptTokens += Math.max(0, Math.floor(prompt || 0));
    this.completionTokens += Math.max(0, Math.floor(completion || 0));
    if (this.promptTokens + this.completionTokens > this.limits.maxTotalTokens) {
      throw new BudgetExceededError('tokens', this.snapshot());
    }
  }

  consumeWrite(): void {
    this.checkDuration();
    if (this.writeOps >= this.limits.maxWriteOps) {
      throw new BudgetExceededError('writes', this.snapshot());
    }
    this.writeOps += 1;
  }
}

/* ---------- Lightweight Zod v3 -> JSON Schema Converter ---------- */

export function zodToJsonSchema(schema: z.ZodTypeAny): Record<string, unknown> {
  const def = schema._def as Record<string, unknown>;
  const typeName = String(def.typeName ?? '');
  const description = typeof schema.description === 'string' ? schema.description : undefined;
  const wrap = (obj: Record<string, unknown>): Record<string, unknown> =>
    description ? { ...obj, description } : obj;

  if (typeName === 'ZodOptional') return zodToJsonSchema(def.innerType as z.ZodTypeAny);
  if (typeName === 'ZodDefault') {
    const inner = zodToJsonSchema(def.innerType as z.ZodTypeAny);
    return wrap({ ...inner, default: (def.defaultValue as () => unknown)() });
  }
  if (typeName === 'ZodNullable') {
    const inner = zodToJsonSchema(def.innerType as z.ZodTypeAny);
    return wrap({ ...inner, nullable: true });
  }
  if (typeName === 'ZodString') return wrap({ type: 'string' });
  if (typeName === 'ZodNumber') return wrap({ type: 'number' });
  if (typeName === 'ZodBoolean') return wrap({ type: 'boolean' });
  if (typeName === 'ZodLiteral') return wrap({ enum: [def.value] });
  if (typeName === 'ZodEnum') return wrap({ type: 'string', enum: [...(def.values as string[])] });
  if (typeName === 'ZodArray') return wrap({ type: 'array', items: zodToJsonSchema(def.type as z.ZodTypeAny) });
  if (typeName === 'ZodRecord') return wrap({ type: 'object', additionalProperties: true });
  if (typeName === 'ZodObject') {
    const shape = (def.shape as () => Record<string, z.ZodTypeAny>)();
    const properties: Record<string, unknown> = {};
    const required: string[] = [];
    for (const [k, v] of Object.entries(shape)) {
      properties[k] = zodToJsonSchema(v);
      const vn = String((v._def as Record<string, unknown>).typeName ?? '');
      if (vn !== 'ZodOptional' && vn !== 'ZodDefault') {
        required.push(k);
      }
    }
    return wrap({
      type: 'object',
      properties,
      ...(required.length > 0 ? { required } : {}),
      additionalProperties: false
    });
  }
  return wrap({});
}

/* ---------- Operation Adapter & `defineOperation` ---------- */

export interface OperationContext {
  actor: LeafActor;
  adapter: OperationAdapter;
}

export interface OperationAdapter {
  listDesks: () => Promise<Array<{ id: string; title: string; flowMode: string; cardCount: number }>>;
  getDeskOverview: (deskId: string) => Promise<Record<string, unknown>>;
  readManuscript: (deskId: string, asideStyle: 'footnotes' | 'blockquote' | 'omit') => Promise<{ title: string; markdown: string }>;
  searchLeaves: (query: string, limit: number) => Promise<Array<{ leafId: string; title: string; snippet: string }>>;
  getLeaf: (leafId: string) => Promise<Record<string, unknown> | null>;
  createLeaf: (input: {
    deskId?: string;
    contentMd: string;
    title?: string;
    folioId?: string | null;
    flowRole?: 'body' | 'aside' | 'excluded';
    tint?: string;
    x?: number;
    y?: number;
    tags?: string[];
    status?: 'inbox' | 'note' | 'draft' | 'done';
    createdBy: LeafActor;
    kind?: 'note' | 'widget';
    widgetCode?: string;
    widgetData?: Record<string, unknown>;
  }) => Promise<{ leafId: string; placementId?: string; title: string }>;
  updateLeaf: (input: {
    leafId: string;
    contentMd?: string;
    title?: string;
    tags?: string[];
    status?: 'inbox' | 'note' | 'draft' | 'done';
  }) => Promise<{ ok: boolean; leafId: string }>;
  createFolio: (input: {
    deskId: string;
    title: string;
    tint?: string;
    x?: number;
    y?: number;
  }) => Promise<{ folioId: string; title: string }>;
  connectNodes: (input: {
    deskId: string;
    kind: 'reference' | 'spine';
    fromPlacementId: string;
    toPlacementId: string;
    label?: string;
  }) => Promise<{ threadId: string }>;
  listSources: () => Promise<Array<{ id: string; kind: string; title: string; pageCount: number; annotationCount: number }>>;
  captureScreenshot: () => Promise<{ available: boolean; mime?: string; base64?: string; note?: string }>;
}

export interface CureOperation<TInput extends z.ZodTypeAny = z.ZodTypeAny, TOutput = unknown> {
  name: string;
  title: string;
  description: string;
  kind: 'read' | 'write';
  inputSchema: TInput;
  execute: (input: z.infer<TInput>, ctx: OperationContext) => Promise<TOutput>;
}

export interface AnyCureOperation {
  name: string;
  title: string;
  description: string;
  kind: 'read' | 'write';
  inputSchema: z.ZodTypeAny;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  execute: (input: any, ctx: OperationContext) => Promise<unknown>;
}

export function defineOperation<TInput extends z.ZodTypeAny, TOutput>(
  op: CureOperation<TInput, TOutput>
): CureOperation<TInput, TOutput> {
  return op;
}

export const CURE_OPERATIONS: ReadonlyArray<AnyCureOperation> = [
  defineOperation({
    name: 'list_desks',
    title: '列出全部案台',
    description: '列出当前 Cure 书匣中所有案台（白板）的 ID、标题、排序模式与卡片数量。',
    kind: 'read',
    inputSchema: z.object({}),
    execute: (_input, ctx) => ctx.adapter.listDesks()
  }),
  defineOperation({
    name: 'get_desk_overview',
    title: '读取案台结构总览',
    description: '获取指定案台上的分组（Folio）、卡片坐标/角色/标题/摘要（Placement）及连线（Thread）。',
    kind: 'read',
    inputSchema: z.object({
      deskId: z.string().min(1).describe('案台 ID')
    }),
    execute: (input, ctx) => ctx.adapter.getDeskOverview(input.deskId)
  }),
  defineOperation({
    name: 'read_manuscript',
    title: '读取投影文卷',
    description: '将指定案台按当前文脉/分组/锁定文序投影为连续 Markdown 长文。',
    kind: 'read',
    inputSchema: z.object({
      deskId: z.string().min(1).describe('案台 ID'),
      asideStyle: z.enum(['footnotes', 'blockquote', 'omit']).default('footnotes').describe('眉批导出形式')
    }),
    execute: (input, ctx) => ctx.adapter.readManuscript(input.deskId, input.asideStyle)
  }),
  defineOperation({
    name: 'search_leaves',
    title: '全文检索卡片',
    description: '使用 CJK/英文全文检索（FTS5）查找匹配的卡片标题与上下文摘录。',
    kind: 'read',
    inputSchema: z.object({
      query: z.string().min(1).describe('检索关键词'),
      limit: z.number().int().min(1).max(50).default(15).describe('返回条数上限')
    }),
    execute: (input, ctx) => ctx.adapter.searchLeaves(input.query, input.limit)
  }),
  defineOperation({
    name: 'get_leaf',
    title: '读取单张卡片详情',
    description: '按 leafId 获取卡片完整 Markdown 正文、标签、状态、反向链接与所在案台。',
    kind: 'read',
    inputSchema: z.object({
      leafId: z.string().min(1).describe('卡片 ID')
    }),
    execute: (input, ctx) => ctx.adapter.getLeaf(input.leafId)
  }),
  defineOperation({
    name: 'create_leaf',
    title: '新建卡片',
    description: '创建一张新卡片并可选放入指定案台；由 AI 调用时会自动标记为 AI 生成（createdBy="ai"）。',
    kind: 'write',
    inputSchema: z.object({
      deskId: z.string().optional().describe('可选：放入的案台 ID'),
      contentMd: z.string().min(1).describe('Markdown 正文（建议首行使用 ## 标题）'),
      title: z.string().optional().describe('可选：显式标题'),
      folioId: z.string().nullable().optional().describe('可选：所属分组 ID'),
      flowRole: FlowRoleSchema.optional().describe('文卷角色：body 正文 / aside 眉批 / excluded 旁置'),
      tint: LeafTintSchema.optional().describe('卡片矿物笺色'),
      x: z.number().optional().describe('可选：案台 X 坐标'),
      y: z.number().optional().describe('可选：案台 Y 坐标'),
      tags: z.array(z.string()).optional().describe('标签列表'),
      status: LeafStatusSchema.optional().describe('状态：inbox / note / draft / done')
    }),
    execute: (input, ctx) => ctx.adapter.createLeaf({ ...input, createdBy: ctx.actor, kind: 'note' })
  }),
  defineOperation({
    name: 'update_leaf',
    title: '更新卡片内容或属性',
    description: '更新指定卡片的 Markdown 正文、标题、标签或状态。',
    kind: 'write',
    inputSchema: z.object({
      leafId: z.string().min(1).describe('卡片 ID'),
      contentMd: z.string().optional().describe('新的 Markdown 正文'),
      title: z.string().optional().describe('新的标题'),
      tags: z.array(z.string()).optional().describe('新的标签列表'),
      status: LeafStatusSchema.optional().describe('新的状态')
    }),
    execute: (input, ctx) => ctx.adapter.updateLeaf(input)
  }),
  defineOperation({
    name: 'create_folio',
    title: '新建分组章节',
    description: '在指定案台上创建一个可折叠分组/章节（Folio）。',
    kind: 'write',
    inputSchema: z.object({
      deskId: z.string().min(1).describe('案台 ID'),
      title: z.string().min(1).describe('分组标题'),
      tint: LeafTintSchema.optional().describe('底色'),
      x: z.number().optional(),
      y: z.number().optional()
    }),
    execute: (input, ctx) => ctx.adapter.createFolio(input)
  }),
  defineOperation({
    name: 'connect_nodes',
    title: '连接两张卡片',
    description: '在案台两张落笺间建立文脉（spine，定顺序）或考脉（reference，参考/眉批）连线。',
    kind: 'write',
    inputSchema: z.object({
      deskId: z.string().min(1).describe('案台 ID'),
      kind: ThreadKindSchema.describe('spine 或 reference'),
      fromPlacementId: z.string().min(1).describe('起点落笺 ID'),
      toPlacementId: z.string().min(1).describe('终点落笺 ID'),
      label: z.string().optional().describe('可选连线标注')
    }),
    execute: (input, ctx) => ctx.adapter.connectNodes(input)
  }),
  defineOperation({
    name: 'create_interactive_leaf',
    title: '新建活笺交互卡',
    description: '创建一张在隔离 about:srcdoc 沙箱中运行的 JSX/TSX 交互卡（可使用 useState/useEffect/useCureField/useCureComputed）。',
    kind: 'write',
    inputSchema: z.object({
      deskId: z.string().min(1).describe('案台 ID'),
      title: z.string().min(1).describe('活笺标题'),
      code: z.string().min(10).describe('JSX/TSX 源码，需定义 function App()'),
      data: z.record(z.string(), z.unknown()).optional().describe('初始 DataField 字段（支持以 = 开头的公式）'),
      x: z.number().optional(),
      y: z.number().optional()
    }),
    execute: (input, ctx) =>
      ctx.adapter.createLeaf({
        deskId: input.deskId,
        title: input.title,
        contentMd: `## ${input.title}\n\n（活笺交互卡）`,
        createdBy: ctx.actor,
        kind: 'widget',
        widgetCode: input.code,
        widgetData: input.data ?? {},
        tags: ['活笺'],
        x: input.x,
        y: input.y
      })
  }),
  defineOperation({
    name: 'list_sources',
    title: '列出书斋资料',
    description: '列出已导入的 PDF 与离线剪藏网页文章及其高亮条数。',
    kind: 'read',
    inputSchema: z.object({}),
    execute: (_input, ctx) => ctx.adapter.listSources()
  }),
  defineOperation({
    name: 'capture_desk_screenshot',
    title: '截取当前白板画面',
    description: '截取运行中 Cure 桌面窗口的 PNG 截图用于视觉自检（仅桌面端运行且连接本地桥接时可用）。',
    kind: 'read',
    inputSchema: z.object({}),
    execute: (_input, ctx) => ctx.adapter.captureScreenshot()
  })
];

export const CURE_OPERATIONS_MAP = new Map(CURE_OPERATIONS.map((op) => [op.name, op]));

export function operationsToOpenAiTools() {
  return CURE_OPERATIONS.map((op) => ({
    type: 'function' as const,
    function: {
      name: op.name,
      description: op.description,
      parameters: zodToJsonSchema(op.inputSchema)
    }
  }));
}

export function operationsToMcpTools() {
  return CURE_OPERATIONS.map((op) => ({
    name: op.name,
    description: op.description,
    inputSchema: zodToJsonSchema(op.inputSchema)
  }));
}

export async function invokeOperation(
  name: string,
  rawArgs: unknown,
  ctx: OperationContext,
  budget?: AgentBudget
): Promise<unknown> {
  const op = CURE_OPERATIONS_MAP.get(name);
  if (!op) throw new Error(`未知操作：${name}`);
  if (op.kind === 'write' && budget) {
    budget.consumeWrite();
  }
  const parsed = op.inputSchema.parse(rawArgs ?? {});
  return op.execute(parsed, ctx);
}
