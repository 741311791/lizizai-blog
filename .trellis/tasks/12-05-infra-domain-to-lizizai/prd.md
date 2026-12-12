# 基础设施域名迁移：lihehua.xyz → *.lizizai.xyz

## Goal

把原本挂在 `lihehua.xyz` 下的全部 Cloudflare 服务（R2 CDN、点赞、浏览量、评论、同步 Worker）迁到主域 `lizizai.xyz` 的子域，恢复线上图片与互动功能，并让整套系统只依赖一个域名。

## Background（已核实事实，2026-12-01 ~ 12-12）

### 故障面

- `lihehua.xyz`（Spaceship 注册）2026-11-20 到期未续，WHOIS 为 `autoRenewPeriod`，NS 已回到 Spaceship 停放服务器；`lizizai-blog.` / `feishu-blog-sync.` / `like.` / `view.` / `comment.` 五个子域全部 NXDOMAIN。
- **已坏**：封面与正文图片（R2 索引 `articles.json` 240 篇、581+ 处 `https://lizizai-blog.lihehua.xyz`）；点赞 / 浏览量 / 评论（线上 JS bundle 仍烘着 `like/view/comment.lihehua.xyz`）。
- **未坏**：内容同步（GitHub Actions 每日成功）与 ISR（`/daily-news` 正常更新）。Vercel 上 `R2_PUBLIC_URL` 实际是 `https://pub-7fc5ed7acc9844ab99297fa6b47f55e6.r2.dev`（首页 `slidesBaseUrl` 可证），不是代码默认值，所以数据拉取没断。

### 目标域名 lizizai.xyz

- Vercel 注册的域名（注册商显示 Vercel，底层是 Name.com，用户没有 Name.com 的管理入口），到期 2027-10-31；NS = `ns1/ns2.vercel-dns.com`（Vercel DNS），主站托管 Vercel；DNSSEC 未启用（无 DS 记录）。
- 现有记录：`@` A、`www` A、泛解析 `*` A（Vercel 在 `216.198.79.1/.65`、`64.29.17.1/.65` 四个地址间轮转应答）、`@` TXT（SPF/Resend）、`_dmarc` TXT ×2、`resend._domainkey` TXT、`send` TXT 与 MX（Amazon SES）、`@` CAA ×3（letsencrypt.org / pki.goog / sectigo.com）、`_acme-challenge` TXT ×2（Vercel 自动维护）、`_domainconnect` CNAME（Vercel DNS 系统记录）；无 MX（apex）。
- **证书与验证冲突**：线上证书是 Let's Encrypt 泛域名证书（SAN `*.lizizai.xyz` + `lizizai.xyz`），2027-02-01 到期。Vercel 靠 `_acme-challenge` TXT 做 DNS 验证，切走 NS 后它写不了这条记录。Vercel 官方方案是把 `_acme-challenge` 用 NS 委派给 Vercel；但 Cloudflare 的泛域名证书同样靠 TXT 自动验证（Cloudflare 文档：full setup 下自动用 TXT 记录完成 DCV）。同一个名字只能归一家。
- 约束：R2 Custom Domain 与 Workers Custom Domain 都要求 zone 以 Full Setup 托管在同一 Cloudflare 账户（Partial/CNAME 接入仅 Business 及以上）→ 必须把 NS 从 Vercel DNS 切到 Cloudflare。

### Cloudflare 账户现状（2026-12-12）

- `lihehua.xyz` 的 zone 已被 Cloudflare 删除，4 个互动 Worker 的自定义域名随之清空。现存脚本：`lizizai-emaction`、`lizizai-webviso`、`lizizai-comments`、`lizizai-counterscale`（Counterscale 已从站点下线）、`feishu-blog-sync`。
- R2 桶 `lizizai-blog` 上仍挂着失效的自定义域 `lizizai-blog.lihehua.xyz`。
- `lizizai.xyz` zone 已创建（pending），分配 NS `crystal.ns.cloudflare.com` / `rene.ns.cloudflare.com`，已录入 13 条记录（见 implement.md Stage 1）。

### Vercel 侧（2026-12-12）

- 博客项目 `lizizai-blog-rzyx`，团队 `louies-projects-dbfd71aa`。CLI 已用正确账号登录并关联项目。
- 改 NS 用 `PATCH /v1/registrar/domains/lizizai.xyz/nameservers`，不需要手动进注册商后台。
- 项目里只挂了主域 `lizizai.xyz`（`verified`）。`www` 与 `*` 不是独立的项目域名：Vercel 文档写明非泛域名一律走 HTTP 验证，泛域名才需要 DNS 验证。现有泛解析与泛域名证书是主域使用 Vercel DNS 时的自动附带行为。
- Vercel DNS 用户管理的记录 9 条，`vercel dns ls` 导出见 `research/vercel-dns-export.txt`；其中 `_acme-challenge` TXT ×2 由 Vercel 自动维护。
- 现有证书 `cert_q84a2T8skErygjpTjXLXAV88`：`*.lizizai.xyz` + `lizizai.xyz`，2027-02-01 到期；Vercel 在到期前 14–30 天自动续期。
- 环境变量 14 个，均为开发 / 预览 / 生产共用一份。CLI 令牌无法解密读取明文。

### 本机凭据与工具

- Cloudflare：2026-12-12 新建的 API Token 已验证有效（zone / account / R2 读权限通过）。wrangler OAuth 与 `.claude/settings.local.json` 内嵌的旧 Token 均已失效。
- Vercel：CLI 已登录博客所在账号。
- R2 S3：`~/.zshrc` 的 `R2_ENDPOINT / R2_ACCESS_KEY_ID / R2_SECRET_ACCESS_KEY` 可用（已只读验证）。桶 `lizizai-blog` 的 `blog-data/` 前缀共 6907 个对象，其中文本对象 3527 个。
- 本机限制：对任意 DNS 服务器的直连查询（UDP / TCP）都会被本机代理拦截成递归解析，A 记录被改写为假地址。验证 Cloudflare zone 内容以 API 为准，端到端用公共 DoH。

### 仓库内旧域名引用（改值前已全局搜索）

运行代码与配置：

- `lib/blog-data-utils.ts:11-12`（`R2_BASE` 默认值）
- `lib/utils/image.ts:35`（`isR2CdnImage`；被 `components/home/Hero.tsx:105`、`components/article/ArticleCard.tsx:62`、`components/article/ArticlesSection.tsx:219`、`components/ui-v2/ArticleListItemV2.tsx:129` 的客户端组件引用）
- `next.config.ts:14,20`（`images.remotePatterns`）
- `.github/workflows/feishu-sync.yml:59`（`R2_PUBLIC_URL`）
- `workers/feishu-blog-sync/src/cli.ts:39`、`workers/feishu-blog-sync/wrangler.toml:21`
- `lib/services.ts:8-10`（注释）

文档与技能：`.claude/skills/tech-blog-writer/SKILL.md:81`、`docs/feishu-cms-integration.md:279`、`docs/migrate-sync-to-github-actions.md:466,469`。

本地未跟踪：`.env.local`（EMACTION / WEBVISO / CF_COMMENT / SYNC / COUNTERSCALE）。

### 已定决策

- 用户 2026-12-05 确认：不新买域名，复用 `lizizai.xyz`；子域 `cdn / like / view / comment / sync` 此前均未使用，可直接用。
- 用户偏好：能自动就自动，只有认证、注册商后台这类无法代劳的步骤才手动。
- 主站继续托管 Vercel，Cloudflare 只做 DNS 并承载 R2 / Workers；Vercel 记录保持灰云。
- 存量 URL 用一次性脚本改写（秒级），不走 force 全量同步（240 篇约 2 小时以上）。
- Cloudflare 凭据用新建的最小权限 API Token（2026-12-12 已建）。
- 沿用本仓做法：直接在 `main` 提交并推送（主站由 main 自动部署）。
- 用户 2026-12-12 确认「按建议」：Cloudflare 不建泛解析、不委派 `_acme-challenge`；主域与 `www` 由 Vercel 走 HTTP 验证；任意子域不再自动打开博客。
- A 记录用 Vercel 文档推荐值 `216.198.79.1` / `64.29.17.1`（是 Vercel 当前应答地址的子集）。

## Requirements

- **R1 Cloudflare 接入 `lizizai.xyz`**：新建 zone（Free、Full Setup）；镜像 Vercel DNS 现有记录，以 `vercel dns ls` 导出为准逐条比对；指向 Vercel 的记录必须为 DNS Only（灰云）；TXT / MX / CAA 原样复制。泛解析 `*` 与 `_acme-challenge` 按上方决策处理。
- **R2 切 NS**：`lizizai.xyz` 的 NS 改为 Cloudflare 分配的两台（经 Vercel API），zone 状态变为 Active。
- **R3 Cloudflare 自定义域改绑**：
  - R2 桶 `lizizai-blog` → `cdn.lizizai.xyz`
  - Workers：`like.lizizai.xyz`（`lizizai-emaction`）、`view.lizizai.xyz`（`lizizai-webviso`）、`comment.lizizai.xyz`（`lizizai-comments`）、`sync.lizizai.xyz`（`feishu-blog-sync`）
  - 清理旧的 `*.lihehua.xyz` 绑定（API 报不存在则忽略）
- **R4 Vercel 环境变量**（所有环境同步更新）：
  - `R2_PUBLIC_URL=https://cdn.lizizai.xyz`
  - `NEXT_PUBLIC_EMACTION_URL=https://like.lizizai.xyz`
  - `NEXT_PUBLIC_WEBVISO_URL=https://view.lizizai.xyz`
  - `NEXT_PUBLIC_CF_COMMENT_URL=https://comment.lizizai.xyz`
  - `NEXT_PUBLIC_SYNC_URL=https://sync.lizizai.xyz/sync`
  - `NEXT_PUBLIC_*` 是构建期烘入 → 改完必须重新构建生产部署
- **R5 仓库代码/配置/文档**：Background 列出的运行代码与配置引用全部换成新主机名；`lib/utils/image.ts` 保持无依赖（客户端组件引用）；文档与技能同步；`.env.local` 同步；新增一次性改写脚本 `workers/feishu-blog-sync/src/rewrite-r2-host.ts`。
- **R6 R2 存量 URL 改写**：`blog-data/` 下文本对象里的 `https://lizizai-blog.lihehua.xyz/` 与 `https://feishu-blog-sync.lihehua.xyz/` → `https://cdn.lizizai.xyz/`（两者路径布局与桶内一致）。脚本默认 dry-run，显式 `--apply` 才写入；保留可回滚清单；只改内容发生变化的文本对象，不删不改二进制对象。
- **R7 验证**：按下方 Acceptance Criteria 逐条验证并记录结果。

## Acceptance Criteria

- [ ] **AC1 DNS**：公共解析（1.1.1.1 / 8.8.8.8）显示 `lizizai.xyz` NS 为 Cloudflare 分配的两台；`https://lizizai.xyz` 200、`https://www.lizizai.xyz` 307 → apex，与迁移前一致。
- [ ] **AC2 CDN**：`https://cdn.lizizai.xyz/blog-data/articles.json` 200，内容中 `lihehua.xyz` 出现 0 次；首页任一封面 URL（`https://cdn.lizizai.xyz/...`）200。
- [ ] **AC3 互动服务**：`https://like.lizizai.xyz/reactions?targetId=<任意>`、`https://view.lizizai.xyz/count?pageKey=<任意>`、`https://comment.lizizai.xyz/`、`https://sync.lizizai.xyz/health` 均返回 200。
- [ ] **AC4 线上页面**：生产部署的首页与文章页，封面和正文图片加载、点赞数与浏览量显示、评论区加载；线上 JS bundle 中 `lihehua.xyz` 出现 0 次。
- [ ] **AC5 仓库**：`rg -n --hidden "lihehua" -g '!node_modules' -g '!.git' -g '!blog-series/**' -g '!.trellis/**' -g '!workers/feishu-blog-sync/src/rewrite-r2-host.ts'` 无结果（改写脚本必须含旧主机名，故排除自身）；`pnpm exec tsc --noEmit` 通过；`npx tsx lib/__tests__/blog-data.test.ts` 通过。
- [ ] **AC6 同步链路**：手动触发一次 `feishu-sync.yml` 增量同步成功，新写入的封面 URL 为 `cdn.lizizai.xyz`。
- [ ] **AC7 Vercel 环境变量**：`vercel env ls` 中 R4 五个变量的值与 R4 一致。
- [ ] **AC8 证书**：Cloudflare 边缘证书覆盖 `lizizai.xyz` 与 `*.lizizai.xyz`（5 个新服务 HTTPS 可用即为证据）；Vercel 侧 `lizizai.xyz`、`www.lizizai.xyz` 配置有效，且 2027-02-01 前能拿到可续期的非泛域名证书。

## Out of Scope

- 续费或赎回 `lihehua.xyz`。
- `/api/admin/sync`（Vercel cron）调用 Worker `/sync` 的遗留问题：Worker 已无 `/sync` 路由（`workers/feishu-blog-sync/src/index.ts:1-8` 仅剩只读端点），同步早已迁到 GitHub Actions。本次只让主机名跟着改，不动这条链路。
- `_dmarc` 两条 DMARC 记录去重（本次等价复制）。
- `NEXT_PUBLIC_COUNTERSCALE_URL`（已无代码引用）不动。
- `lizizai-counterscale` Worker 不再绑定域名（Counterscale 已从站点下线）。
- emaction / Webviso / cf-comment 各自源码仓库的 wrangler 配置（本机不可访问；改绑经 Cloudflare API 完成）。
- `blog-series/` 文章正文里的域名叙述。
