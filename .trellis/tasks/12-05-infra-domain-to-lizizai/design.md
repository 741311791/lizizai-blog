# 技术设计：基础设施域名迁移（lihehua.xyz → *.lizizai.xyz）

## 1. 边界

本次只改两件事：`lizizai.xyz` 的 DNS 托管方（Vercel DNS → Cloudflare），以及各服务的主机名映射。不改任何服务的代码与数据存储，不改主站在 Vercel 的部署方式。

## 2. 目标拓扑

| 主机名 | 指向 | Cloudflare 代理 | 替代的旧主机名 |
|---|---|---|---|
| `lizizai.xyz`（apex） | Vercel（A 记录） | DNS Only | 不变 |
| `www.lizizai.xyz` | Vercel（A 记录，307 → apex） | DNS Only | 不变 |
| `*.lizizai.xyz`（泛解析） | 不创建（待用户确认） | — | 原泛解析指向 Vercel；与证书验证冲突，见 §3 |
| `cdn.lizizai.xyz` | R2 桶 `lizizai-blog` 自定义域 | 自动 | `lizizai-blog.lihehua.xyz` |
| `like.lizizai.xyz` | Worker `lizizai-emaction` Custom Domain | 自动 | `like.lihehua.xyz` |
| `view.lizizai.xyz` | Worker `lizizai-webviso` Custom Domain | 自动 | `view.lihehua.xyz` |
| `comment.lizizai.xyz` | Worker `lizizai-comments` Custom Domain | 自动 | `comment.lihehua.xyz` |
| `sync.lizizai.xyz` | Worker `feishu-blog-sync` Custom Domain | 自动 | `feishu-blog-sync.lihehua.xyz` |

## 3. DNS 迁移

- **为什么必须切 NS**：R2 Custom Domain 与 Workers Custom Domain 要求 zone 以 Full Setup 托管在同一账户；Partial（CNAME）接入是 Business 及以上功能。
- **建区**：`POST /zones`，`type: full`、`jump_start: false`。关掉自动扫描，改用探测得到的精确记录集，避免扫出近似记录或默认开启代理。
- **记录来源**：2026-12-12 向 Vercel 权威 DNS 探测的结果（非 A 类型可得完整记录；A 用公共 DoH 交叉核对）；Vercel 重新登录后再用 `vercel dns ls` 导出逐条比对。Vercel 的 A 记录在 `216.198.79.1/.65`、`64.29.17.1/.65` 间轮转应答，Cloudflare 侧用文档推荐值 `216.198.79.1` / `64.29.17.1`。
- **灰云**：apex / www 全部 `proxied: false`。证书签发与边缘路由仍由 Vercel 负责；开橙云会改变 TLS 与边缘路径，不在本次范围。
- **证书**：Cloudflare Universal SSL 覆盖 apex 与一级泛域名；现有 CAA 已允许 `letsencrypt.org` 与 `pki.goog`，无需改动。
- **ACME 验证冲突**：Vercel 当前的泛域名证书（2027-02-01 到期）靠 `_acme-challenge` TXT 续期；Vercel 官方的外部 DNS 方案是把 `_acme-challenge` 用 NS 委派给 Vercel。但 Cloudflare 在 full setup 下同样用 TXT 自动完成泛域名证书的 DCV，同一名字只能归一家。委派给 Vercel 会让 Cloudflare 无法为 `*.lizizai.xyz` 签证书，新服务全部没有 HTTPS。因此建议 Vercel 放弃泛域名：项目里移除 `*.lizizai.xyz`，Cloudflare 不建 `*` 记录；主域与 `www` 由 Vercel 走 HTTP 验证，不需要任何 DNS 记录。
- **切换与回滚**：在 Name.com 改 NS 后调 `POST /zones/{id}/activation_check`。两套 DNS 在传播期间内容一致，预期无中断。回滚是把 NS 改回 Vercel，Vercel DNS 记录全程不动。
- **DNSSEC**：当前未启用、无 DS 记录，切换不涉及 DS 同步。

## 4. 自定义域改绑

- R2：`PUT /accounts/{acct}/r2/buckets/lizizai-blog/domains/custom` 绑定 `cdn.lizizai.xyz`，之后轮询到证书就绪；同时移除仍挂在桶上的 `lizizai-blog.lihehua.xyz`。桶内对象路径不变，仅主机名变化。
- Workers：旧 zone 已被 Cloudflare 删除，自定义域名列表现在是空的。直接逐个 `PUT /accounts/{acct}/workers/domains`：`like` → `lizizai-emaction`、`view` → `lizizai-webviso`、`comment` → `lizizai-comments`、`sync` → `feishu-blog-sync`。`lizizai-counterscale` 不再绑定（Counterscale 已下线）。不重新部署任何 Worker：它们的源码仓库本机不可访问，且数据（D1 / KV）与主机名无关。
- CORS：三个互动服务的调用方 Origin 是 `https://lizizai.xyz`，保持不变，不受影响。
- feishu-blog-sync：Worker 只剩 `/health`、`/status`、`/debug/feishu` 只读端点；`wrangler.toml` 的 route 同步改成 `sync.lizizai.xyz`，保证将来重新部署时与线上一致。

## 5. 仓库改动契约

| 文件 | 改动 |
|---|---|
| `lib/blog-data-utils.ts:11-12` | `R2_BASE` 默认值与注释 → `https://cdn.lizizai.xyz` |
| `lib/utils/image.ts:35` | `isR2CdnImage` 判定 `cdn.lizizai.xyz`，保留 `.r2.dev`。纯字符串判断，不引入依赖（被客户端组件引用）。漏改的后果：R2 图片走 Vercel 图片优化器，此前实测会超时 500 |
| `next.config.ts:14,20` | `remotePatterns` 两台已失效主机名换成 `cdn.lizizai.xyz` |
| `.github/workflows/feishu-sync.yml:59` | `R2_PUBLIC_URL: https://cdn.lizizai.xyz`（写侧，决定新同步文章的封面 URL） |
| `workers/feishu-blog-sync/src/cli.ts:39` | 默认值与注释同步 |
| `workers/feishu-blog-sync/wrangler.toml:17,21` | route → `sync.lizizai.xyz`；`R2_PUBLIC_URL` → `https://cdn.lizizai.xyz` |
| `lib/services.ts:8-10` | 注释里的端点说明 |
| `.claude/skills/tech-blog-writer/SKILL.md:81` | 取 `articles.json` 的 curl 地址 |
| `docs/feishu-cms-integration.md:279,469`、`docs/migrate-sync-to-github-actions.md:469` | 文档里的同步端点与 route 示例 |
| `workers/feishu-blog-sync/src/rewrite-r2-host.ts`（新增） | 一次性改写脚本，见 §6 |

## 6. R2 存量 URL 改写

- **为什么需要**：同步器把绝对 URL 写进 R2 的 `articles.json` 与各文章 `meta.json` / `content.md`；增量同步不重写未变化的文章，存量不会自愈。
- **为什么用脚本而不是 force 全量同步**：force 同步 240 篇在 GitHub Actions 上约 2 小时以上；脚本只做字符串替换，秒级完成，产物与同步器在相同 `R2_PUBLIC_URL` 下的输出一致（路径布局不变，只换主机名）。
- **放在哪**：`workers/feishu-blog-sync/src/rewrite-r2-host.ts`，复用 `cli.ts` 的环境变量名与 `@aws-sdk/client-s3` 依赖，`npx tsx` 运行。凭据是项目自己的同步凭据，不出本机。
- **算法**：
  1. 分页列出 `blog-data/` 全部对象，按扩展名筛出文本类型（json / md / html / css / txt / xml / srt / vtt）。
  2. 读取正文，把 `https://lizizai-blog.lihehua.xyz/` 全部替换为 `https://cdn.lizizai.xyz/`。
  3. 统计其它 `*.lihehua.xyz` 主机名的出现次数，只报告不修改。
  4. 默认 dry-run 只输出统计；`--apply` 才写回，写回时保留原对象的 `ContentType` / `CacheControl` / `Metadata`。
  5. 写回的对象清单落盘为回滚依据；不删除、不改写二进制对象。
- **并发**：8 路。

## 7. Vercel 环境变量与发布

- 博客项目是 `lizizai-blog-rzyx`，团队 `louies-projects-dbfd71aa`。CLI 必须用这个团队所在的账号登录。
- 五个变量见 prd.md R4。`NEXT_PUBLIC_*` 在构建期烘入 bundle，必须重新构建。
- **顺序约束**：生产构建会在构建期从 `R2_PUBLIC_URL` 拉取 `articles.json`。`cdn.lizizai.xyz` 必须先可用，再改变量、再推代码；否则构建失败（旧部署继续在线，不会宕机，但发布被卡住）。
- 改环境变量本身不触发部署，随 `git push main` 一起生效。

## 8. 取舍

- **一个域名 vs 独立基础设施域名**：独立域名能把「基础设施域名到期」和「主站」隔离开，但上次事故里图片照样全裂，隔离收益有限；复用主域少一个续费项。用户已选复用。
- **泛解析与泛域名证书**：保留 Vercel 泛域名就要把 `_acme-challenge` 委派给 Vercel，Cloudflare 的泛域名证书随之失效，新服务要另买 ACM 做逐主机验证。目前没有任何子域在用，建议 Vercel 放弃泛域名。
- **新建 Token 而不是 `wrangler login`**：后者授权范围不够（无 R2 写、Zone 只读）；Token 是一次性的三分钟操作，之后全程走 API。

## 9. 回滚

| 回滚点 | 触发场景 | 动作 |
|---|---|---|
| RP1 | zone 已建、NS 未切 | 无线上影响，可 `DELETE /zones/{id}` |
| RP2 | 切 NS 后主站异常 | Name.com 把 NS 改回 `ns1/ns2.vercel-dns.com`；传播速度受上级 NS TTL 限制。若已移除 Vercel 泛域名，需要时在 Vercel 项目里加回 |
| RP3 | 自定义域改绑异常 | 用 API 改回（旧域名已失效，实际无需回退） |
| RP4 | R2 改写异常 | 按清单反向替换，仅在同时回滚代码与环境变量时有意义 |
| RP5 | 新部署异常 | `git revert` + 恢复 Vercel 环境变量旧值 + 重新部署 |
