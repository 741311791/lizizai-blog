# Workers 层规范

> 独立 Cloudflare Worker / Node CLI 工具（`workers/`），与 Next.js 前端分离部署、各自管理依赖。

## 文档索引

| 文档 | 说明 |
|------|------|
| [feishu-sync-incremental.md](./feishu-sync-incremental.md) | 飞书→R2 同步器增量判断契约（检查点口径、索引落盘、超时告警） |
| [cover-and-thumbnails.md](./cover-and-thumbnails.md) | 封面文件名识别正则、800×450 缩略图规格、`--only` 定向同步、存量回填脚本与前端 16:9 封面框约定 |
| [infra-hostnames.md](./infra-hostnames.md) | R2 / Workers 自定义域的主机名、代码落点、存量 URL 改写与 DNS / 证书约束；主域不在 Vercel DNS 时给 Vercel 补证书 |
| [wiki-search-vectorize.md](./wiki-search-vectorize.md) | Wiki 语义检索契约：同步落盘 / delta 中断恢复 / Workers AI embed / Vectorize 分批 / 搜索端点安全；时间戳秒级与 Date.parse 陷阱；`/wiki/ask` AI 问答端点（provider failover 链、作答步恢复、来源 data part 顺序、混合思维链必须关） |
