# Cure 架构与设计说明

本文档记录 Cure 的数据模型、配色与排版参数、二维白板与一维长文的同步投影机制、自托管增量同步协议以及本地 SQLite 存储结构。

---

## 一、核心概念与设计原则

### 1.1 领域模型

项目命名源自书籍装帧术语 *Quire*（书帖，即由若干散页 *Leaf* 编次、折叠、装订而成的成书单元），对应“二维散页排布”与“一维连续文稿”之间的转换关系。

| 内部简称 | 代码实体 | 界面文案 | 职责与数据约束 |
| :--- | :--- | :--- | :--- |
| **笺** | `Leaf` | 卡片 | 最小内容单元，作为正文的唯一数据源，不直接隶属于单一案台 |
| **落笺** | `Placement` | 画布卡片 | 一张 `Leaf` 在某张 `Desk` 上的空间投影，独立记录坐标、宽高、底色、折叠态与 `flowRole` |
| **案** | `Desk` | 案台 | 二维无限白板，用于卡片排布、分组、比对与连线 |
| **帙** | `Folio` | 分组 / 章节 | 案台上的可折叠容器，支持嵌套，投影为长文时对应章节标题层级 |
| **脉** | `Thread` | 连线 | 区分 `reference`（参考关联线）与 `spine`（决定叙述先后次序的顺序线） |
| **卷** | `Manuscript` | 文卷 | 当前 `Desk` 的一维连续文稿投影视图，与案台共享同一批 `Leaf` 数据 |
| **眉批** | `Aside` | 旁注 / 眉批 | `flowRole = 'aside'` 的参考卡片，在宽屏文卷视图下排布于右侧边栏 |
| **匣** | `Vault` | 知识库 | 本地 SQLite（WAL 模式）数据库、内容寻址附件目录与导出的开放格式文件 |
| **记 / 目** | `Daybook` / `Ledger` | 日笺 / 簿目 | 按日期 `YYYY-MM-DD` 组织的日常记录流，以及基于标签和属性的结构化表格与看板视图 |

### 1.2 基本设计取舍

1. **内容实体与空间位置分离**：笔记正文仅存放在 `Leaf` 表中，画布上的 `Placement` 只记录空间位置与展示属性。同一张卡片可放入多张案台复用，任意一处编辑都会同步反映在所有引用位置。
2. **空间排布与连续写作共用状态**：在案台整理好卡片、分组与顺序线后，切换到“对览”或“文卷”即可直接以连续文稿的形式修改正文、补充过渡段落并导出成品，无需在白板工具与长文编辑器之间手工搬运文本。
3. **本地优先与自托管同步**：桌面端数据默认保存在本地 SQLite 数据库中，断网状态下可正常读写与检索；多设备同步采用 `Yjs CRDT`（富文本）加 `HLC`（结构化字段级合并），服务端可以单容器形式部署在自有服务器上。
4. **可读性与运行边界**：全部可读文本与卡片底色均通过 WCAG 2.1 AA/AAA 对比度校验；内置无衬线与衬线两套中文字体栈；Electron 渲染进程默认开启沙箱与上下文隔离。

---

## 二、配色与排版规范

配色全部在 OKLCH 色彩空间内定义并校验落入 sRGB 色域：
- 界面壳层保持低彩度，减少对正文阅读的干扰；
- 暗色主题避免使用纯黑背景，从偏暖深底色（`h=72°`）过渡到微冷纸面色（`h=255°`），浮层辅以 `1px` 内高光区分层级；
- 六种彩色卡片底色固定相同的 OKLCH 明度 `L`，使不同底色上的正文对比度保持接近（极差小于 `0.31`）。

### 2.1 五级表面层级（Surfaces）

| 层级 | CSS 变量 | 浅色（OKLCH / sRGB） | 暗色（OKLCH / sRGB） | 用途 |
| :--- | :--- | :--- | :--- | :--- |
| **L-1 凹槽** | `--surface-sunken` | `oklch(0.936 0.012 82)` · `#eee9e1` | `oklch(0.162 0.005 72)` · `#0f0d0b` | 输入框底、分段控件槽、深底代码块 |
| **L0 案台** | `--surface-canvas` | `oklch(0.954 0.011 84)` · `#f3efe8` | `oklch(0.190 0.006 72)` · `#151311` | 二维案台画布与文卷外侧背景 |
| **L1 壳层** | `--surface-shell` | `oklch(0.971 0.008 84)` · `#f8f5ef` | `oklch(0.222 0.005 72)` · `#1d1b19` | 侧边栏、顶部栏、窗口初始背景色 |
| **L2 纸面** | `--surface-paper` | `oklch(0.990 0.005 86)` · `#fdfcf8` | `oklch(0.256 0.007 255)` · `#212326` | 默认卡片底色、文卷稿纸、主编辑区 |
| **L3 浮层** | `--surface-elevated` | `oklch(0.996 0.003 86)` · `#fffefb` | `oklch(0.308 0.009 255)` · `#2d3034` | 下拉菜单、命令面板、对话框 |

### 2.2 文本与语义色（WCAG 2.1 对比度实测）

主强调色采用低饱和朱砂色，链接、选区与参考关联采用花青色。

| 角色 | CSS 变量 | 浅色（OKLCH / Hex / 相对纸面对比度） | 暗色（OKLCH / Hex / 相对纸面对比度） | 等级 |
| :--- | :--- | :--- | :--- | :---: |
| **主文本** | `--ink-primary` | `oklch(0.250 0.011 68)` · `#25211c` · **15.58:1** | `oklch(0.915 0.009 85)` · `#e6e3dc` · **12.29:1** | AAA |
| **次级文本** | `--ink-secondary` | `oklch(0.415 0.012 72)` · `#504b45` · **8.41:1** | `oklch(0.765 0.009 84)` · `#b5b2ac` · **7.45:1** | AAA |
| **辅助说明** | `--ink-muted` | `oklch(0.525 0.010 76)` · `#6e6a64` · **5.23:1** | `oklch(0.670 0.008 82)` · `#989590` · **5.28:1** | AA（相对案台 ≥ 4.69:1） |
| **占位提示** | `--ink-faint` | `oklch(0.650 0.008 78)` · `#928f8a` · 3.14:1 | `oklch(0.515 0.007 80)` · `#6a6763` · 2.80:1 | 仅用于装饰线与空行占位 |
| **主强调色** | `--accent-seal` | `oklch(0.490 0.162 26)` · `#a92c2b` · **6.64:1** | `oklch(0.710 0.140 28)` · `#ec7c6f` · **5.76:1** | AA（实心按钮反白 6.64 / 7.09:1） |
| **链接与关联** | `--accent-indigo` | `oklch(0.460 0.102 248)` · `#205b8e` · **6.94:1** | `oklch(0.745 0.095 240)` · `#72b5e3` · **7.08:1** | AA–AAA |
| **成功状态** | `--sem-success` | `oklch(0.475 0.092 162)` · `#1c6c4c` · **6.20:1** | `oklch(0.745 0.092 162)` · `#74bf9b` · **7.25:1** | AA–AAA |
| **警告状态** | `--sem-warning` | `oklch(0.505 0.098 72)` · `#875a17` · **5.84:1** | `oklch(0.775 0.105 78)` · `#dbad65` · **7.63:1** | AA–AAA |
| **危险操作** | `--sem-danger` | `oklch(0.485 0.172 20)` · `#ab2134` · **6.82:1** | `oklch(0.720 0.148 22)` · `#f37b7a` · **5.95:1** | AA |

交互状态叠层统一使用 `color-mix(in oklch, var(--ink-primary) <pct>%, transparent)`，悬停态包裹在 `@media (hover: hover)` 中：浅底纹 `3%`、悬停 `5.5%`、细边框 `10%`、按压与强边框 `16%`、滚动条 `14%`。

### 2.3 六种卡片底色与高亮色

| 色名 | 浅色底（`L=0.938`） | 浅色边框 | 浅色对比度 | 暗色底（`L=0.280`） | 暗色边框 | 暗色对比度 |
| :--- | :--- | :--- | :---: | :--- | :--- | :---: |
| **鹅黄 `ginkgo`** | `oklch(0.938 0.044 92)` · `#f5eaca` | `#c1ad6f` | **13.33** | `oklch(0.280 0.028 92)` · `#2e2919` | `#6f623d` | **11.32** |
| **浅绯 `camellia`** | `oklch(0.938 0.025 24)` · `#fbe4e2` | `#cda29e` | **13.17** | `oklch(0.280 0.034 24)` · `#382221` | `#865450` | **11.55** |
| **竹青 `bamboo`** | `oklch(0.938 0.032 154)` · `#dbf1e1` | `#90ba9d` | **13.47** | `oklch(0.280 0.026 154)` · `#1f2d23` | `#4c6c56` | **11.24** |
| **天缥 `celadon`** | `oklch(0.938 0.026 232)` · `#daeef9` | `#8fb4c8` | **13.39** | `oklch(0.280 0.028 232)` · `#1a2b34` | `#41697e` | **11.39** |
| **藕荷 `wisteria`** | `oklch(0.938 0.032 304)` · `#efe6fd` | `#b6a5ce` | **13.26** | `oklch(0.280 0.030 304)` · `#2c2535` | `#6b5b7f` | **11.51** |
| **胡桃 `walnut`** | `oklch(0.938 0.030 60)` · `#fae6d7` | `#caa68a` | **13.23** | `oklch(0.280 0.022 60)` · `#31261e` | `#765e4a` | **11.49** |

文本高亮提供五种基色（常态 26% 透明度，激活态 44% 透明度）：`amber`（`#eac763` / `#cca632`）、`rose`（`#fcb6af` / `#f7857c`）、`moss`（`#95deb0` / `#65c18b`）、`lake`（`#9dd3f4` / `#5ab6e9`）、`plum`（`#dbbbf9` / `#c195e7`）。

### 2.4 字体、尺寸与无障碍细节

- **字体栈**：
  - **界面与无衬线正文**：`'IBM Plex Sans Variable', 'PingFang SC', 'Hiragino Sans GB', 'Microsoft YaHei UI', 'Noto Sans CJK SC', system-ui, sans-serif`
  - **衬线正文（可在顶部栏一键切换）**：`'Newsreader Variable', 'Songti SC', 'Noto Serif CJK SC', 'Source Han Serif SC', 'STSong', Georgia, serif`
  - **等宽代码与标尺**：`'JetBrains Mono Variable', 'Cascadia Mono', 'SF Mono', Menlo, Consolas, monospace`
  - **排版属性**：启用 `text-autospace: normal`、`line-break: strict` 与数字区域的 `font-variant-numeric: tabular-nums`，不覆盖操作系统默认字体抗锯齿策略。
- **字号与行高**：界面控件采用 `11.5 / 13 / 14px`；文卷正文为 `16px / 1.75`，画布卡片内正文为 `15px / 1.65`；标题采用 `20 / 24.5 / 31px`（行高 `1.32`），字重控制在 `400 / 500 / 600`。
- **布局与几何尺寸**：
  - 圆角阶梯为 `3px / 6px / 10px / 14px`，嵌套容器遵循内外圆角递减关系。
  - 左侧边栏默认 `240px`（可在 `200–340px` 范围内调整），对览分屏比例支持 `32%–68%` 拖拽，文卷正文列宽 `680px`（视口宽度 `≥1280px` 时右侧附加 `248px` 眉批栏），画布新建卡片默认宽 `300px`、自动增高上限 `640px`。
  - 滚动容器启用 `scrollbar-gutter: stable` 并对称补偿右内边距；态变边框优先采用 `inset 1px box-shadow` 避免布局抖动；浮层背景模糊半径限制在 `16–20px` 以降低核显开销。
  - 过渡时长控制在 `180ms`（常规控件）与 `220ms`（弹层），全局配置 `:focus-visible` 焦点环并响应 `@media (prefers-reduced-motion: reduce)`。主题初始化依次由 Electron 窗口初始底色、`index.html` 同步引导脚本与 React `useLayoutEffect` 衔接，避免首帧明暗闪烁。

---

## 三、空间与长文同步机制（`@cure/core/flow`）

### 3.1 为什么不将多张卡片合并为单个大文档

如果把一张案台上的数十张卡片直接拼接成单个富文本文档，会破坏单张卡片的跨案台复用、独立撤销栈以及按卡片粒度的增量同步。Cure 采用按序挂载多个无边框编辑器实例、底层共享同一 `Y.Doc` 池并通过键盘接缝控制器衔接光标的做法：

```mermaid
flowchart LR
    subgraph DESK["案台视图 (2D 空间)"]
        P1["落笺 A (body)"] -->|"顺序线 spine"| P2["落笺 B (body)"]
        P3["参考笺 R (aside)"] -. "参考线 ref" .-> P2
        F1["分组: 第一章"]
    end

    subgraph CORE["@cure/core/flow + Yjs Hub"]
        YDOC["Y.Doc 实例池 (按 leafId 唯一驻留)"]
        SEQ["排序模块 (spatial 自动派生 / curated 手动锁定)"]
        MAR["眉批一维防重叠计算"]
    end

    subgraph MANU["文卷视图 (1D 连续文稿)"]
        H1["第一章 (来自分组标题)"]
        E1["无边框编辑器 A"]
        BR["可选过渡句 bridgeNote (仅属当前案台)"]
        E2["无边框编辑器 B"]
        AS["右侧眉批 R (对齐编辑器 B 顶部)"]
        H1 --> E1 --> BR --> E2
        E2 -.-> AS
    end

    P1 & E1 <-->|"共享同一 Y.Doc (保留各自选区与撤销栈)"| YDOC
    P2 & E2 <-->|"共享同一 Y.Doc"| YDOC
    DESK --> SEQ --> MANU
    P3 --> MAR --> AS
```

### 3.2 排序与编辑规则

1. **三态投影角色（`flowRole`）**：每条 `Placement` 独立持有 `'body' | 'aside' | 'excluded'`。普通卡片默认为 `'body'`（进入正文流）；设为 `'aside'` 的卡片排入文卷右侧眉批栏；设为 `'excluded'` 的草稿卡片仅保留在案台上，不进入文卷。
2. **双模文序（避免微调画布坐标打乱成稿次序）**：
   - **`flowMode = 'spatial'`（跟随案台排布）**：按优先级派生一维顺序——先对 `spine` 顺序线构成的有向图做 Kahn 拓扑排序（若存在环路则给出提示并按空间坐标破环），再按 `Folio` 分组外框位置归类，组内按行聚类 Z 字顺序（`rowTolerance = 48px`，同行从左到右、跨行从上到下）排列。
   - **`flowMode = 'curated'`（锁定文序）**：当用户在文卷大纲中拖拽调整顺序或点击“锁定文序”后，切换为显式 Fractional Indexing 字符串键（`orderKey`，如 `a0`、`a0V`、`a1`，单次移动仅更新单行）。锁定后在案台上任意移动卡片位置，文卷段落次序保持不变；需要时可手动触发按案台排布重新生成顺序。
3. **局部过渡句（`bridgeNote`）与标题层级偏移（`headingShift`）**：同一张卡片在不同文章中所需的衔接语不同。`Placement` 可附加仅属于当前案台的 `bridgeNote` 与 `headingShift`，参与文卷渲染与导出，不会修改原 `Leaf` 正文。
4. **跨卡片编辑体验与眉批防重叠**：
   - 支持在文卷中使用键盘方向键跨越相邻卡片边界，或使用 `Ctrl/Cmd + Shift + Enter` 在当前位置拆分为两张相邻卡片；
   - 右侧眉批按锚点纵坐标排序，依次计算 `actualY = max(anchorY, prevBottom + 16px)`，避免多条批注在垂直方向重叠；对览视图下悬停一侧段落时，另一侧对应卡片同步高亮提示；
   - 支持将整卷导出为单文件 Markdown（按分组深度调整标题层级，眉批转为引用块或注脚）、JSON Canvas 1.0（`.canvas`）或打印版 PDF。

---

## 四、本地存储与自托管同步

### 4.1 `Yjs CRDT` 与 `HLC` 字段级合并

针对多设备离线编辑与个人自托管服务器场景，存储与同步按数据类型拆分为两条路径，避免对象级编辑锁在离线并发修改时产生整卡覆盖：

| 数据类别 | 覆盖对象 | 合并方式 | 效果 |
| :--- | :--- | :--- | :--- |
| **富文本正文** | `leaf.content` | **`Yjs` CRDT**（`y-prosemirror` 增量二进制更新 + 定期状态快照） | 多设备断网同时修改同一张卡片正文，恢复连接后自动按字符/块级合并；同一窗口的案台与文卷视图直接共享内存中的 `Y.Doc` |
| **结构化字段与空间关系** | `leaf.title`、`desk`、`placement`（坐标、尺寸、底色、`flowRole`、`orderKey`）、`folio`、`thread`、`tags`、`blobs` | **HLC（混合逻辑时钟）字段级 LWW**（按 `wallMs:counter:deviceId` 字典序比较） | 设备 A 拖动卡片坐标、设备 B 离线修改卡片标题与底色，同步后两项修改同时保留；删除操作通过 `deleted_at_hlc` 墓碑字段防止旧数据复活 |

### 4.2 端云拓扑与同步接口（`apps/sync-server`）

```mermaid
flowchart TD
    subgraph DEV1["设备 A (Electron 桌面端)"]
        UI1["React 19 + Zustand + 编辑器/Yjs"]
        SE1["SyncEngine (自适应批提交 / 增量拉取 / WS / 附件)"]
        CR1["凭据与可选加密层 (safeStorage / WebCrypto)"]
        DB1[("本地 SQLite WAL (2 Reader + 1 Writer)")]
        BL1[("本地内容寻址附件目录")]
        MIR["开放格式导出 (Markdown + JSON Canvas)"]
        UI1 <--> SE1
        UI1 <--> DB1
        SE1 <--> CR1
        SE1 <--> DB1 & BL1
        DB1 -.-> MIR
    end

    subgraph VPS["个人服务器 (单 Docker 容器 + Caddy/Nginx HTTPS)"]
        API["@cure/sync-server (Fastify HTTP + WebSocket)"]
        AUTH["scrypt 口令哈希 + 短期 JWT + 轮换 Refresh Token"]
        SDB[("服务端 SQLite WAL (追加式 oplog + 单调 seq)")]
        SBL[("内容寻址 Blob 目录 (支持 206 Range)")]
        API --> AUTH & SDB & SBL
    end

    subgraph DEV2["设备 B"]
        SE2["SyncEngine"]
    end

    CR1 -- "HTTPS POST /push, GET /pull, PUT/GET /blobs" --> API
    CR1 -. "WSS 推送最新 seq 唤醒拉取" .-> API
    API <--> SE2
```

- **单容器部署**：`apps/sync-server` 基于 Node.js 24 内置 `node:sqlite` 运行，只需单个 Docker 容器与一个持久化数据卷（附带 `Dockerfile`、`docker-compose.yml`、`Caddyfile.example` 与 `.env.example`），不依赖外部 MySQL 或 Redis。
- **HTTPS + WSS 同步协议（`@cure/sync-protocol`，双向 Zod 校验）**：
  - 认证与设备接口：`POST /v1/auth/register`（支持通过环境变量 `CURE_ALLOW_SIGNUP=false` 关闭公开注册）、`POST /v1/auth/login`、`POST /v1/auth/refresh`（Refresh Token 仅存 SHA-256 哈希并在轮换重放时吊销令牌链）、`POST /v1/auth/logout`、`GET /v1/devices`。
  - `POST /v1/vaults/:vaultId/push`：批量提交变更记录；服务端按 `(vault_id, client_op_id)` 幂等去重，在单事务内分配严格递增的整数 `seq`。客户端采用 AIMD 自适应批大小（默认每批 50 条，遇到 `413/5xx` 或超时自动减半，连续成功 20 批后翻倍恢复）。
  - `GET /v1/vaults/:vaultId/pull?sinceSeq=N&limit=500`：按游标增量拉取变更。
  - `WSS /v1/vaults/:vaultId/stream`：仅用于实时推送 `{ type: 'seq', latestSeq }` 唤醒在线客户端发起 HTTP `pull`，数据完整性与顺序完全由 HTTP `push` / `pull` 保证，断线重连后不会丢失增量变更。
  - `HEAD / PUT / GET /v1/vaults/:vaultId/blobs/:blobId`：内容寻址附件接口，支持 HTTP `206 Partial Content` 区间读取。
- **加密模式说明**：知识库默认使用明文同步（`encryptionMode = "none"`，传输层由 HTTPS/WSS 保护，本地同步令牌经 Electron `safeStorage` 加密存储），协议层同时保留 `keyId`、`nonce` 与密文载荷字段以便按需启用客户端端到端加密。

### 4.3 本地 SQLite WAL 表结构

主进程通过 `node:worker_threads` 维护固定读写线程池（2 个只读线程 + 1 个写入线程），连接初始化时设置：

```sql
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 5000;
PRAGMA temp_store = MEMORY;
PRAGMA cache_size = -32000;
```

核心表均启用 SQLite `STRICT` 类型检查：
- `vault_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)` — 保存 `vault_id`、`device_id`、`encryption_mode`、`last_pulled_seq`、`schema_version` 等元数据。
- `field_clocks (entity_type TEXT, entity_id TEXT, field TEXT, hlc TEXT NOT NULL, PRIMARY KEY (entity_type, entity_id, field))` — 记录各字段最新 HLC 时间戳，用于 LWW 比较。
- `leaves (id TEXT PK, title TEXT, plain_text TEXT, content_md TEXT, created_at INT, updated_at INT, deleted_at_hlc TEXT)` — 卡片主表（含标签、状态、来源与日期等扩展列）。
- `yjs_updates (id INT PK, leaf_id TEXT, update_blob BLOB, client_op_id TEXT UNIQUE, created_at INT)` 与 `yjs_snapshots (leaf_id TEXT PK, snapshot_blob BLOB, state_vector BLOB, updated_at INT)` — Yjs 增量更新日志与合并快照。
- `desks (id TEXT PK, title TEXT, icon TEXT, flow_mode TEXT, parent_desk_id TEXT, viewport_json TEXT, created_at INT, updated_at INT, deleted_at_hlc TEXT)` — 案台表。
- `folios (id TEXT PK, desk_id TEXT, parent_folio_id TEXT, title TEXT, tint TEXT, x REAL, y REAL, width REAL, height REAL, is_collapsed INT, order_key TEXT, z_index REAL, deleted_at_hlc TEXT)` — 可折叠分组表。
- `placements (id TEXT PK, desk_id TEXT, leaf_id TEXT, folio_id TEXT, x REAL, y REAL, width REAL, height REAL, is_auto_height INT, is_folded INT, tint TEXT, flow_role TEXT, order_key TEXT, bridge_note TEXT, heading_shift INT, z_index REAL, deleted_at_hlc TEXT)` — 卡片在案台上的空间投影表。
- `threads (id TEXT PK, desk_id TEXT, kind TEXT, from_type TEXT, from_id TEXT, from_side TEXT, to_type TEXT, to_id TEXT, to_side TEXT, route_style TEXT, label TEXT, tint TEXT, control_points_json TEXT, deleted_at_hlc TEXT)` — 连线表（`kind` 取 `'reference'` 或 `'spine'`）。
- `blobs (blob_id TEXT PK, mime TEXT, size INT, filename TEXT, is_uploaded INT, local_present INT, created_at INT)` — 本地附件索引表。
- `sync_outbox (id INT PK, client_op_id TEXT UNIQUE, hlc TEXT, entity_type TEXT, entity_id TEXT, kind TEXT, payload BLOB, attempts INT, created_at INT)` — 待上传的离线变更队列。
- `search_fts` — FTS5 全文检索虚表，采用 `tokenize="unicode61 separators 'ㅤ'"`（写入时在中日韩字符两侧插入 `U+3164` 实现单字级索引，生成摘要时移除分隔符，无需额外分词词典）。

### 4.4 白板渲染与 Electron 安全基线

- **DOM + 局部 SVG 画布渲染**：
  - **状态组织**：使用 Zustand v5 维护归一化实体映射与按案台划分的二级索引（`placementIdsByDesk`、`folioIdsByDesk`、`threadIdsByDesk`）；高频拖拽位移存放在独立的瞬态 Store 中，仅正在移动的卡片订阅位移增量，避免触发静止卡片重渲染。
  - **合成与文字清晰度**：持久化坐标写入 `style.transform: translate(x, y)`，拖拽过程中的临时偏移写入独立 CSS 属性 `style.translate`；画布视口变换采用 2D `translate(x, y) scale(z)` 且不添加常驻 `will-change`，防止浏览器将缩放后的文本栅格化为低分辨率纹理。
  - **空间索引与视口裁剪**：借助 `rbush` R-tree 执行视口相交查询、框选命中与对齐参考线搜索；远离当前视口且超出驻留上限的非焦点卡片退回轻量占位骨架，控制常驻 DOM 数量。
  - **画布交互**：支持曲线/折线/直线连线（两端同时被框选拖动时直接平移连线层，跳过路径重算）、对齐与等距吸附、可折叠分组、手动层级调整、`potpack` 网格整理、缩略导航图（拖拽视口框期间固定坐标映射比例）与事务型撤销重做栈。
- **Electron 安全边界**：
  - 主窗口强制开启 `sandbox: true`、`contextIsolation: true`、`nodeIntegration: false`、`nodeIntegrationInWorker: false`、`webSecurity: true`，并配置严格的 Content-Security-Policy。
  - 自定义本地附件协议校验文件路径位于当前知识库目录内，限制允许的 MIME 类型并附加 `X-Content-Type-Options: nosniff`。
  - 出站网页抓取请求仅允许 `http/https` 公网单播地址：解析全部 DNS 记录逐一校验 IP 范围，使用自定义 Agent 固定已校验 IP（防范 DNS Rebinding），关闭自动重定向逐跳复验（最多 5 跳），并限制响应体大小。

---

## 五、仓库目录与模块划分

```text
cure/
├── package.json                  # npm workspaces 根配置与统一脚本
├── docs/
│   └── architecture.md           # 架构与设计说明（本文档）
├── packages/
│   ├── design-tokens/            # OKLCH tokens.css、基础重置样式、主题引导脚本与对比度校验脚本
│   ├── core/                     # 数据模型 Zod Schema、HLC、Fractional Indexing、二维转一维文序投影、rbush 空间索引、FTS 分词与开放格式转换
│   └── sync-protocol/            # 同步接口 Zod 契约与 AIMD 客户端增量同步状态机
└── apps/
    ├── desktop/                  # Electron 桌面应用：main（SQLite WAL 工作池、协议与网页剪藏）、preload、renderer（React 19 + Tailwind v4）
    └── sync-server/              # 单容器自托管同步服务端（Fastify + WebSocket + SQLite WAL + CAS 附件存储 + Docker Compose 配置）
```
