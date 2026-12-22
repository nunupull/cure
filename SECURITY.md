# 安全策略 / Security Policy

## 支持的版本

我们为最新 `main` 分支及最新发布的版本提供安全更新。

## 报告安全漏洞

如果您在 Cure 桌面端或自托管同步服务端（`@cure/sync-server`）中发现了安全隐患（例如鉴权绕过、路径穿越、SSRF、XSS、Electron IPC 越权或数据库损坏风险），请勿在公开 Issue 中披露利用细节。

请通过 GitHub Security Advisories（仓库页面 `Security -> Advisories -> Report a vulnerability`）私密提交报告，并尽量提供受影响版本、最小复现步骤与影响范围。

## 安全与数据保护基线

- **Electron IPC 边界**：主进程对所有敏感 IPC 处理器执行 `isTrustedSender` 校验，外部链接打开拦截危险可执行文件扩展名，网页剪藏内置私网地址 SSRF 防护。
- **本地数据安全**：SQLite 数据库默认启用 WAL 模式与降级保护（拒绝用旧版本客户端打开更高 `PRAGMA user_version` 的数据库），迁移前自动生成 `.bak` 备份并在异常时回滚。
- **同步服务端加固**：单容器镜像以非 root 用户（`USER node`）运行并内置 `HEALTHCHECK`，附件上传受路由级大小上限与流式 SHA-256 摘要校验约束，客户端遇到对象存储 `307` 重定向时自动剥离 `Authorization` 请求头。
