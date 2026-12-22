# 贡献指南 / Contributing

感谢您对 Cure 的关注与贡献。开始修改代码前，请先阅读 [AGENTS.md](./AGENTS.md)、[docs/ENGINEERING_CONSTITUTION.md](./docs/ENGINEERING_CONSTITUTION.md) 与 [docs/decisions/](./docs/decisions/) 中的历史架构决策。

## 开发环境要求

- Node.js `>=24.0.0`（需要内置稳定的 `node:sqlite` 模块）
- 安装依赖：`npm ci`

## 提交前必跑门禁

所有涉及数据存储、同步协议、画布投影或主题配色的修改都必须附带自动化测试，并通过以下全部检查：

```bash
npm run typecheck
npm test
npm run build
npm run verify:release
```

## 工程红线

- **SQLite 迁移只增不毁**：只允许在 `apps/desktop/src/main/db/migrations.ts` 追加新版本号，严禁修改已发布的旧版本迁移脚本。
- **数据安全优先**：修复同步或存储问题时，先用临时 SQLite 数据库复现再修改。
- **脱敏与中立文档**：严禁提交真实密钥、个人本机路径或在代码与文档中引用第三方商业竞品名；中文文档与界面文案请保持平实准确，不使用表情符号或夸大宣传词。
