# Workers 层规范

> 独立 Cloudflare Worker / Node CLI 工具（`workers/`），与 Next.js 前端分离部署、各自管理依赖。

## 文档索引

| 文档 | 说明 |
|------|------|
| [feishu-sync-incremental.md](./feishu-sync-incremental.md) | 飞书→R2 同步器增量判断契约（检查点口径、索引落盘、超时告警） |
| [infra-hostnames.md](./infra-hostnames.md) | R2 / Workers 自定义域的主机名、代码落点、存量 URL 改写与 DNS / 证书约束 |
