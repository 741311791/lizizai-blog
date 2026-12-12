# 调研记录：环境、凭据与 Cloudflare API 操作手册（2026-12-05）

## 1. 旧 → 新主机名映射

| 旧主机名（已失效） | 新主机名 | 承载 |
|---|---|---|
| `lizizai-blog.lihehua.xyz` | `cdn.lizizai.xyz` | R2 桶 `lizizai-blog` 自定义域 |
| `like.lihehua.xyz` | `like.lizizai.xyz` | emaction Worker |
| `view.lihehua.xyz` | `view.lizizai.xyz` | Webviso Worker |
| `comment.lihehua.xyz` | `comment.lizizai.xyz` | cf-comment Worker |
| `feishu-blog-sync.lihehua.xyz` | `sync.lizizai.xyz` | `feishu-blog-sync` Worker（只剩只读端点） |

字符串替换规则：`https://lizizai-blog.lihehua.xyz/` → `https://cdn.lizizai.xyz/`（路径布局不变，只换主机名）。

## 2. 线上与 DNS 现状

- `lihehua.xyz`：WHOIS `autoRenewPeriod`，NS = `launch1/launch2.spaceship.net`，所有子域 NXDOMAIN。
- `lizizai.xyz`：Name.com，到期 2027-10-30，NS = `ns1/ns2.vercel-dns.com`，DNSSEC 未签名（无 DS / DNSKEY）。
- `lizizai.xyz` 公开记录（DoH 观察，精确值以 Vercel 导出为准）：`@` A、`www` A、`*` A（泛解析存在，任意子域都返回 Vercel IP）、`@` TXT `v=spf1 include:_spf.resend.com ~all`、`_dmarc` TXT ×2、`@` CAA ×3（letsencrypt.org / pki.goog / sectigo.com），无 MX。Vercel 的 A 记录在 `64.29.17.x` / `216.198.79.x` 间轮换。
- `https://lizizai.xyz/` 200；`https://www.lizizai.xyz/` 307 → apex。
- Vercel 生产环境里 `R2_PUBLIC_URL` = `https://pub-7fc5ed7acc9844ab99297fa6b47f55e6.r2.dev`（首页 `slidesBaseUrl` 佐证）；`NEXT_PUBLIC_EMACTION_URL` / `NEXT_PUBLIC_WEBVISO_URL` / `NEXT_PUBLIC_CF_COMMENT_URL` 已烘进线上 bundle，值为旧域名。
- R2 桶 `lizizai-blog`，前缀 `blog-data/`，共 6596 个对象：png 2168 / html 2153 / json 808 / mp3 585 / md 261 / webp 220 / jpg 201 / css 200。

## 3. Cloudflare API 操作手册

依据：[API token template URLs](https://developers.cloudflare.com/fundamentals/api/how-to/account-owned-token-template)。

Token 从 `~/.zshrc` 读取（`export CLOUDFLARE_API_TOKEN=...`），只经 HTTP 头传输，不进命令行参数、不打印。

| 用途 | 调用 |
|---|---|
| 校验 Token | `GET /user/tokens/verify` → `result.status == "active"` |
| 账户 | `GET /accounts` |
| 建 zone | `POST /zones`，body `{"account":{"id":"<acct>"},"name":"lizizai.xyz","jump_start":false,"type":"full"}` → `result.id`、`result.name_servers` |
| zone 状态 | `GET /zones/{id}`；触发检查 `POST /zones/{id}/activation_check` |
| 列记录 | `GET /zones/{id}/dns_records?per_page=200` |
| 建记录 | `POST /zones/{id}/dns_records`，body `{"type","name","content","ttl":1,"proxied":false}`；CAA 用 `data:{flags,tag,value}` |
| R2 自定义域 | `PUT /accounts/{acct}/r2/buckets/lizizai-blog/domains/custom`，body `{"hostname":"cdn.lizizai.xyz","enabled":true}`；查询同路径 `GET` |
| Workers 域 | 列表 `GET /accounts/{acct}/workers/domains`；绑定 `PUT` 同路径，body `{"hostname","service","environment":"production","zone_id"}`；解绑 `DELETE /accounts/{acct}/workers/domains/{id}` |

Token 最小权限（短键）：`zone:edit`、`dns:edit`、`workers_routes:edit`、`zone_settings:edit`、`workers_r2:edit`、`workers_scripts:edit`、`account_settings:read`。

预填创建链接（无敏感信息）：

```
https://dash.cloudflare.com/profile/api-tokens?permissionGroupKeys=%5B%7B%22key%22%3A%22zone%22%2C%22type%22%3A%22edit%22%7D%2C%7B%22key%22%3A%22dns%22%2C%22type%22%3A%22edit%22%7D%2C%7B%22key%22%3A%22workers_routes%22%2C%22type%22%3A%22edit%22%7D%2C%7B%22key%22%3A%22zone_settings%22%2C%22type%22%3A%22edit%22%7D%2C%7B%22key%22%3A%22workers_r2%22%2C%22type%22%3A%22edit%22%7D%2C%7B%22key%22%3A%22workers_scripts%22%2C%22type%22%3A%22edit%22%7D%2C%7B%22key%22%3A%22account_settings%22%2C%22type%22%3A%22read%22%7D%5D&accountId=%2A&zoneId=all&name=lizizai-domain-migration
```

## 4. 本机环境要点

- 本机代理是 fake-ip：`dig` 的 A / AAAA 结果是 `198.18.x.x` 假地址，NS 结果可信。查真实解析用 DoH：
  `curl -s -H 'accept: application/dns-json' 'https://cloudflare-dns.com/dns-query?name=<name>&type=<type>'`
- wrangler 4.81.1（全局与 `workers/feishu-blog-sync/node_modules` 各一份），OAuth 已过期；其授权范围无 R2 写、Zone 只读。
- `.claude/settings.local.json` 内嵌的 `CLOUDFLARE_API_TOKEN` 已失效；文件被全局 gitignore 排除，从未提交。
- `~/.zshrc` 导出 `R2_ENDPOINT / R2_ACCESS_KEY_ID / R2_SECRET_ACCESS_KEY / R2_BUCKET_NAME / R2_REGION`。Bash 工具的 shell 不加载 `.zshrc`，需：
  `eval "$(grep -E '^export R2_(ENDPOINT|ACCESS_KEY_ID|SECRET_ACCESS_KEY)=' ~/.zshrc)"`
  `@aws-sdk/client-s3` 必须显式传 `credentials: { accessKeyId, secretAccessKey }`（顶层传参不生效）；从仓库根运行临时脚本时用 `NODE_PATH="$PWD/workers/feishu-blog-sync/node_modules"`。
- Vercel CLI 未安装，用 `npx --yes vercel@latest`。
- 无 Name.com API 凭据。
- Bash 工具：`cd` 会带到后续命令；命令里嵌套 `$(cat <<'JS' ...)` 会让包装器解析失败，应先写临时脚本文件再执行。
- 仓库父目录 `~/Documents/Vibecoding` 不可列出，无法定位 emaction / Webviso / cf-comment 的本地源码。
- 仓库是 PUBLIC（`741311791/lizizai-blog`）。工作区已有与本任务无关的未提交改动：`templates/ai-daily/schema.json`、`templates/ai-daily/template.html`，以及未跟踪的 `.agents/`、`home-v2-preview.png`、`videos/`。提交时不要带上。

## 5. 验证命令

```bash
# 残留检查（期望无输出）
rg -n --hidden "lihehua" -g '!node_modules' -g '!.git' -g '!blog-series/**' -g '!.trellis/**'
# 类型检查
pnpm exec tsc --noEmit
# 单测
npx tsx lib/__tests__/blog-data.test.ts
# 触发 / 查看同步
gh workflow run feishu-sync.yml --ref main
gh run list --workflow=feishu-sync.yml --limit 3
```

## 6. 执行期新发现（2026-12-12）

**Vercel**

- 博客项目：`lizizai-blog-rzyx`；团队：`louies-projects-dbfd71aa`（来自 GitHub 部署状态里的 Vercel 链接，公开信息）。最近一次生产部署 2026-10-20（`683ea1a`）。
- 账号 `lianchengly-4044`（团队 `lianchengly-4044s-projects`）名下只有 `ai-learning-architect-next-app`、0 个域名，与博客无关。`vercel link --repo` 找不到关联项目并提示可新建项目——没有选中任何项目，未创建。
- Vercel DNS 上 `lizizai.xyz` 的 A 记录在 `216.198.79.1/.65`、`64.29.17.1/.65` 间轮转应答（每次返回其中两个）；`cname.vercel-dns.com` 与 `cname.vercel-dns-0.com` 解析到另一组地址（`66.33.60.x` / `76.76.21.x`），不能替代。
- 线上证书：Let's Encrypt 泛域名证书，SAN `*.lizizai.xyz` + `lizizai.xyz`，签发 2026-11-03，到期 2027-02-01。Vercel DNS 上有 2 条 `_acme-challenge` TXT（Vercel 自动维护的 DNS 验证记录）。
- Vercel 官方外部 DNS 泛域名方案：`_acme-challenge` NS → `ns1/ns2.vercel-dns.com`，`*` CNAME → `cname.vercel-dns-0.com`。文档警告这会妨碍其它托管商用同一验证名签证书。
- Cloudflare 文档：full setup 下自动用 TXT 记录完成 DCV；覆盖 `example.com` 与 `*.example.com` 的证书需要两个 DCV token。
- 参考：https://vercel.com/docs/domains/working-with-domains/add-a-domain 、https://developers.cloudflare.com/ssl/edge-certificates/changing-dcv-method/

**Cloudflare**

- 2026-12-12 用新 Token 实测：账户下只剩 `xianguocloud.win` 一个 zone，`lihehua.xyz` 已被删除。
- Worker 脚本：`feishu-blog-sync`、`lizizai-comments`、`lizizai-counterscale`、`lizizai-emaction`、`lizizai-webviso`；`GET /accounts/{acct}/workers/domains` 返回空列表。
- R2 桶：本任务只涉及 `lizizai-blog`（同账户下另有与本站无关的桶，不在此列出）。迁移前 `lizizai-blog` 上挂着 `lizizai-blog.lihehua.xyz`（zoneId `64d87882976b8c50337eda0aeeb65a8d`，ssl pending / ownership active）。R2 自定义域对象字段名是 `domain`（不是 `hostname`）。
- `lizizai.xyz` zone 已创建，pending，NS `crystal.ns.cloudflare.com` / `rene.ns.cloudflare.com`，10 条记录已录入。

**本机工具**

- 对任意 DNS 服务器的直连查询（UDP 与 TCP 都一样）会被本机代理拦截成递归解析，应答里 `aa` 标志为否。无法从本机直接验证某台权威服务器的数据；验证 Cloudflare zone 内容用 API，端到端用公共 DoH。
- zsh 默认不对变量做分词：`CF="python3 -I x.py"; $CF GET ...` 会把整串当成一个命令名。写成脚本文件调用。
- zsh 的 `for` 循环体里，双引号字符串内出现未转义的 `"` 会提前结束字符串。多步 API 调用改用 Python 脚本文件。
- 临时脚本在 `/tmp/lz-migrate/`：`cf.py`（通用 API 调用）、`stage1_records.py`；`account_id.txt`、`zone_id.txt` 保存 id。`/tmp` 重启会清空。

**Cloudflare / Vercel API 实测更正**

- Cloudflare zone 激活检查是 `PUT /zones/{id}/activation_check`（POST 报 7001）。
- R2 自定义域：新增绑定是 `POST .../domains/custom`（body 字段名 `domain`，不是 `hostname`）；`PUT .../domains/custom/{domain}` 是更新；删除是 `DELETE .../domains/custom/{domain}`。
- Workers 自定义域：`PUT /accounts/{acct}/workers/domains`，body `{hostname, service, environment, zone_id}`，zone 激活后立即带证书。
- Vercel 改 NS：`PATCH /v1/registrar/domains/lizizai.xyz/nameservers` 返回 204；注册局 WHOIS 数分钟内更新；Cloudflare zone 约 22 分钟后 Active。
- Vercel 改环境变量：`PATCH /v9/projects/{pid}/env/{envId}`（`/v1/env/{id}` 返回 404）。读取时 `decrypt=true` 仍返回密文，核对明文用 `vercel env pull <临时文件> --environment=production`，用完即删。
- Vercel CLI 登录文件 `~/Library/Application Support/com.vercel.cli/auth.json` 会在令牌刷新时被原子替换，读取时要能容忍瞬时不存在。
- zsh 里不要用 `path` 作变量名（与 `PATH` 绑定，会把命令搜索路径清空）。
- 本机是透明代理：`curl --resolve` / `--noproxy` 都绕不过代理自己的解析缓存，从本机无法验证「指定 IP」的访问；要看真实解析用公共 DoH。
