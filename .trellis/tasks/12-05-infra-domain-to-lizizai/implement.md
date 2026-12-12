# 执行计划：基础设施域名迁移

> **顺序硬约束**：R2 / Workers 自定义域要求 zone 已 Active；生产构建会在构建期从 `R2_PUBLIC_URL` 拉 `articles.json`，所以 `cdn.lizizai.xyz` 必须先可用，再改 Vercel 环境变量、再推代码。
>
> 标注：【用户】= 必须手动；【主会话】= 基础设施操作；【子代理】= 走 trellis-implement / trellis-check。
>
> 2026-12-12 更正：`lizizai.xyz` 是 Vercel 注册的域名（底层是 Name.com，但用户没有 Name.com 的管理入口）。改 NS 走 Vercel API，不需要用户手动操作。

## Stage 0 — 凭据就绪

- [x] 【用户】创建 Cloudflare API Token 并写入 `~/.zshrc`（2026-12-12 完成）
- [x] 【主会话】校验 Token：`/user/tokens/verify` → active；`GET /zones`、`GET /accounts`、R2 桶列表均成功
- [x] 【主会话】校验 R2 S3 凭据：对 `blog-data/` 的 `ListObjectsV2` 成功
- [x] 【用户】用博客所在账号登录 Vercel CLI（账号 `741311791`，团队 `louies-projects-dbfd71aa`）
- [x] 【主会话】`vercel project ls` 看到 `lizizai-blog-rzyx`；`vercel link --project lizizai-blog-rzyx --scope louies-projects-dbfd71aa --yes` 关联成功（副作用：CLI 在本地 `.env.local` 末尾追加了 `VERCEL_OIDC_TOKEN`，原文件备份在 `.env.local.pre-migration.bak`）

## Stage 1 — Cloudflare 建 zone 并镜像 DNS 记录

- [x] 【主会话】迁移前基线：`research/baseline-dns.txt`（apex 200、www 307 → apex、无 DS）
- [x] 【主会话】探测 Vercel DNS 现有记录，另探测 15 个常见记录名；证书透明日志无其它子域
- [x] 【主会话】`POST /zones`（`type: full`、`jump_start: false`）→ zone `pending`，NS `crystal.ns.cloudflare.com` / `rene.ns.cloudflare.com`
- [x] 【主会话】录入 10 条记录：`@` A ×2、`www` A ×2（`216.198.79.1` / `64.29.17.1`，灰云）、SPF、`_dmarc` ×2、CAA ×3
- [x] 【主会话】`vercel dns ls` 导出（`research/vercel-dns-export.txt`）并与 Cloudflare 逐条比对；补上探测漏掉的 3 条：`resend._domainkey` TXT（Resend DKIM）、`send` TXT（Amazon SES SPF）、`send` MX。Cloudflare 现有 13 条记录
- [x] 【主会话】比对结论：Vercel 侧用户管理的记录里，只剩 `_acme-challenge` TXT ×2 没有对应（取决于下方决策）。`_domainconnect` CNAME 是 Vercel DNS 的系统记录，切走后无意义，不迁
- [x] 【用户】确认泛域名归属：2026-12-12 回复「按建议」
- [x] 【主会话】向用户说明 Cloudflare 上记录已核对完毕

**回滚点 RP1**：尚未切 NS，线上无任何变化；如需放弃，`DELETE /zones/{id}`。

## Stage 2 — 切 NS（Vercel API，无需手动）

- [x] 【主会话】2026-12-12 06:23 UTC `PATCH /v1/registrar/domains/lizizai.xyz/nameservers`，body `{"nameservers":["crystal.ns.cloudflare.com","rene.ns.cloudflare.com"]}`，成功返回 204
- [x] 【主会话】`PUT /zones/{id}/activation_check`（POST 会报 7001，正确方法是 PUT），轮询 `GET /zones/{id}` 直到 `status: active`
- [x] 【主会话】DoH（1.1.1.1、8.8.8.8）确认 NS 已切换；`https://lizizai.xyz/` 200、`https://www.lizizai.xyz/` 307，与基线一致
- [x] 【主会话】`vercel domains verify lizizai.xyz` 确认 Vercel 侧配置仍有效

**回滚点 RP2**：若切 NS 后主站异常，用同一 API 把 NS 改回 `["ns1.vercel-dns.com","ns2.vercel-dns.com"]`（传空数组即恢复 Vercel 默认）；Vercel DNS 记录未被改动。

## Stage 3 — Cloudflare 自定义域改绑

- [x] 【主会话】R2：绑定 `cdn.lizizai.xyz`；移除仍挂在桶上的 `lizizai-blog.lihehua.xyz`；轮询到证书就绪
- [x] 【主会话】Workers：`PUT /accounts/{acct}/workers/domains` 绑定 `like` → `lizizai-emaction`、`view` → `lizizai-webviso`、`comment` → `lizizai-comments`、`sync` → `feishu-blog-sync`
- [ ] 【主会话】验证 AC2、AC3：`cdn.lizizai.xyz/blog-data/articles.json` 200；`like / view / comment / sync` 各端点可访问
- [x] 【主会话】用不同 UA（curl 默认、`node`、空 UA）请求 `cdn.lizizai.xyz`，确认无 403；如被拦且影响 Vercel 拉取，用 `zone_settings` 权限调整并记录

## Stage 4 — 仓库代码与配置

- [x] 【子代理 trellis-implement】按 prd.md R5 修改 Background 列出的引用；新增 `workers/feishu-blog-sync/src/rewrite-r2-host.ts`
- [x] 【主会话】同步本地 `.env.local`（未跟踪）
- [x] 【子代理 trellis-implement】后续三项：改写规则增加旧同步 Worker 域名；`wrangler.toml` 的 `routes` 移到顶层；文档示例同步
- [x] 【子代理 trellis-check】残留检查（排除改写脚本自身）、根目录 tsc、单测、脚本类型检查、改写脚本不带 `--apply` 时不写任何对象

## Stage 5 — R2 存量 URL 改写

- [x] 【主会话】首次 dry-run（只读）：6907 个对象，扫描文本对象 3527 个，命中 234 个、替换 1330 处，失败 0；残留 4 处是 `feishu-blog-sync.lihehua.xyz/blog-data/...`（路径与桶内一致，已纳入改写规则）
- [x] 【主会话】规则扩展后重跑 dry-run，确认残留为 0
- [x] 【主会话】`cdn.lizizai.xyz` 可用后 `--apply` 写入；回滚清单落盘
- [x] 【主会话】再次 dry-run：旧主机名引用为 0；`GET https://cdn.lizizai.xyz/blog-data/articles.json` 中 `lihehua.xyz` 为 0 次

**回滚点 RP4**：按清单对涉及对象做反向替换（仅在同时回滚代码与环境变量时才有意义）。

## Stage 6 — Vercel 环境变量与发布

- [x] 【主会话】`vercel env ls` 记录现状。Vercel 上共 14 个环境变量，均为开发 / 预览 / 生产共用一份；本任务相关 6 个：`R2_PUBLIC_URL`、`NEXT_PUBLIC_EMACTION_URL`、`NEXT_PUBLIC_WEBVISO_URL`、`NEXT_PUBLIC_CF_COMMENT_URL`、`NEXT_PUBLIC_SYNC_URL`、`NEXT_PUBLIC_COUNTERSCALE_URL`（后者已无代码引用，不动）
- [x] 【主会话】在所有环境里把 R4 五个变量改为新值（`env rm` + `env add`）
- [ ] 【主会话】只暂存本任务文件后提交并推送 `main`（不要带上 `templates/ai-daily/*`、`.agents/`、`home-v2-preview.png`、`videos/`）
- [ ] 【主会话】等待 Vercel 生产部署完成（`gh api repos/741311791/lizizai-blog/commits/<sha>/status`），验证 AC4、AC7

**回滚点 RP5**：`git revert` + 恢复 Vercel 环境变量旧值 + 重新部署。

## Stage 7 — 收尾验证

- [ ] 【主会话】`gh workflow run feishu-sync.yml --ref main`，确认成功且新封面 URL 为 `cdn.lizizai.xyz`（AC6）
- [ ] 【主会话】证书（AC8）：5 个新服务 HTTPS 可用；`vercel certs ls` 里为 `lizizai.xyz` / `www.lizizai.xyz` 续期成功或已签发非泛域名证书。现有证书 2027-02-01 到期，Vercel 在到期前 14–30 天续期；若届时只有泛域名证书且续期失败，需把主域从项目移除后重新添加以触发 HTTP 验证签发
- [ ] 【主会话】逐条勾选 prd.md 的 AC1–AC8
- [ ] 【主会话】Phase 3：更新 spec（记录基础设施主机名约定）、提交、归档任务

## 执行记录（2026-12-12，UTC）

| 时间 | 事件 |
|---|---|
| 05:35 | 任务启动；子代理开始 Stage 4 |
| 06:23 | `PATCH /v1/registrar/domains/lizizai.xyz/nameservers` → 204 |
| 06:26 | 注册局 WHOIS 显示 NS 已为 Cloudflare 两台 |
| 06:46 | Cloudflare zone Active |
| 06:48 | 4 个 Worker 绑定成功；R2 旧自定义域解绑 |
| 06:50 | R2 绑定 `cdn.lizizai.xyz`（`ssl` 数分钟后 active） |
| 06:58 | 1.1.1.1 与 8.8.8.8 已切到新 NS |
| 06:59 | 在 Vercel DNS 补 10 条过渡 A 记录，覆盖仍持有旧 NS 缓存的解析器 |
| 06:54–06:57 | R2 改写：236 个对象、1334 处，回滚清单落盘；复核 dry-run 为 0 |
| 07:03 | Vercel 5 个环境变量更新并核对明文 |

与原计划的偏差：

- 泛解析与 `_acme-challenge`：用户确认不建、不委派。
- 切 NS 改走 Vercel API，没有手动步骤。
- Cloudflare 记录来源：Vercel 账号一度登错，先用权威 DNS 探测录入，登录后再用 `vercel dns ls` 比对，补上 3 条邮件记录。
- Vercel DNS 加了过渡 A 记录（原计划是「全程不动」），目的是让旧缓存解析器与 Vercel 构建机也能到达 Cloudflare。
- 改写规则增加了旧同步 Worker 域名（4 处），并把 `.js` / `.svg` 纳入文本对象。
