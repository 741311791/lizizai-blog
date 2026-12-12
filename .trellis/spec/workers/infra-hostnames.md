# 基础设施主机名契约

> R2 自定义域与互动服务 Worker 的主机名、代码落点和迁移步骤。2026-12-12 自失效的 `lihehua.xyz` 迁到主域子域后建立。

## Scenario: 更换 R2 或互动服务的主机名

### 1. Scope / Trigger

- 触发：更换或迁移 R2 自定义域、Worker 自定义域（基础设施集成 + 跨层契约）。
- 代价参考：2026-11-20 旧基础设施域名到期后，图片、点赞、浏览量、评论全部断服三周。R2 索引里存量的是绝对 URL，不会自愈。

### 2. Signatures

主机名 → 承载：

| 主机名 | 承载 | Cloudflare 脚本 |
|---|---|---|
| `cdn.lizizai.xyz` | R2 桶 `lizizai-blog` 自定义域 | — |
| `like.lizizai.xyz` | 点赞 | `lizizai-emaction` |
| `view.lizizai.xyz` | 浏览量 | `lizizai-webviso` |
| `comment.lizizai.xyz` | 评论 | `lizizai-comments` |
| `sync.lizizai.xyz` | 同步 Worker 只读端点 | `feishu-blog-sync` |

改主机名时必须一起改的落点：

| 落点 | 内容 |
|---|---|
| `lib/blog-data-utils.ts` | `R2_BASE` 默认值 |
| `lib/utils/image.ts` | `isR2CdnImage` 的域名字符串 |
| `next.config.ts` | `images.remotePatterns` |
| `.github/workflows/feishu-sync.yml` | `R2_PUBLIC_URL`（写侧） |
| `workers/feishu-blog-sync/src/cli.ts` | `R2_PUBLIC_URL` 默认值 |
| `workers/feishu-blog-sync/wrangler.toml` | `R2_PUBLIC_URL`、顶层 `routes` |
| Vercel 环境变量 | `R2_PUBLIC_URL`、`NEXT_PUBLIC_EMACTION_URL`、`NEXT_PUBLIC_WEBVISO_URL`、`NEXT_PUBLIC_CF_COMMENT_URL`、`NEXT_PUBLIC_SYNC_URL` |
| `workers/feishu-blog-sync/src/rewrite-r2-host.ts` | `REWRITE_RULES`（存量 URL 改写） |

存量改写：

```bash
# 在 workers/feishu-blog-sync 下；默认 dry-run，全程只读
npx tsx src/rewrite-r2-host.ts
npx tsx src/rewrite-r2-host.ts --apply   # 写回并落盘回滚清单
```

### 3. Contracts

- `R2_PUBLIC_URL`：服务端读取，构建期与 ISR 用它拉取 `blog-data/articles.json` 等数据，必须是构建时可达的地址。
- `NEXT_PUBLIC_*`：构建期烘入 bundle，改完必须重新部署。
- 改写脚本环境变量（与 `cli.ts` 同名）：必填 `R2_ENDPOINT` / `R2_ACCESS_KEY_ID` / `R2_SECRET_ACCESS_KEY`；可选 `R2_BUCKET_NAME`（默认 `lizizai-blog`）、`R2_REGION`（默认 `auto`）、`R2_BASE_PATH`（默认 `blog-data`）。
- 改写清单：`workers/feishu-blog-sync/.rewrite-manifests/manifest-<时间戳>.json`，每条含 key、总替换次数、按规则次数、写前/写后字节数。目录已 gitignore。
- DNS 约束：`lizizai.xyz` 以 Full Setup 托管在 Cloudflare；主域与 `www` 的 A 记录指向 Vercel，必须保持灰云；不建泛解析 `*`；`_acme-challenge` 必须留在 Cloudflare。
- 证书：Vercel 对非泛域名走 HTTP 验证，不需要 DNS 记录；Cloudflare 用 `_acme-challenge` TXT 自动验证泛域名证书。把 `_acme-challenge` 委派给 Vercel，Cloudflare 就无法签发泛域名证书。
- NS 切换：`lizizai.xyz` 是 Vercel 注册的域名，改 NS 走 `PATCH /v1/registrar/domains/lizizai.xyz/nameservers`（body `{"nameservers":[...]}`，成功返回 204），没有注册商后台入口。

### 4. Validation & Error Matrix

| 条件 | 结果 |
|---|---|
| 漏改 `isR2CdnImage` | R2 图片走 Vercel 图片优化器，超时 500 |
| 漏改 `remotePatterns` | 优化器拒绝该主机名，400 |
| 只改代码、不改 Vercel 环境变量 | 线上仍使用旧值 |
| 构建时 `cdn.lizizai.xyz` 不可达 | 生产构建失败，上一版部署继续服务 |
| 改写脚本缺必填环境变量 | stderr 列出缺失项，退出码 1 |
| 改写脚本遇到非 UTF-8 文本对象 | 跳过不写，列入失败，退出码 1 |
| 改写脚本不带 `--apply` | 不发出任何写请求，不创建清单目录 |
| `wrangler.toml` 的 `routes` 写在某个表头之后 | 被解析成该表的变量，部署时不会绑定自定义域 |

### 5. Good/Base/Bad Cases

- Good：代码落点、workflow、Vercel 环境变量、存量 URL 一次改齐；先 dry-run 再 apply；推送后复核线上。
- Base：只迁移增量内容，存量 URL 用改写脚本补齐。
- Bad：只改代码默认值；或用 force 全量同步重写存量（240 篇约 2 小时，期间每日同步与改写会互相覆盖）。

### 6. Tests Required

- 残留检查（改写脚本自身含旧主机名，需排除），无输出：
  `rg -n --hidden "<旧域名>" -g '!node_modules' -g '!.git' -g '!blog-series/**' -g '!.trellis/**' -g '!workers/feishu-blog-sync/src/rewrite-r2-host.ts'`
- `pnpm exec tsc --noEmit`；`npx tsx lib/__tests__/blog-data.test.ts`
- 改写脚本类型检查（在 `workers/feishu-blog-sync` 下）：
  `node ../../node_modules/typescript/bin/tsc --noEmit --strict --target ES2022 --module commonjs --moduleResolution node --esModuleInterop --skipLibCheck --lib es2022 --types node src/rewrite-r2-host.ts`
- 不提供 R2 环境变量运行脚本：退出码 1，且没有创建清单目录
- 线上：改写后再跑一次 dry-run，命中数为 0；`https://cdn.lizizai.xyz/blog-data/articles.json` 中旧域名为 0 处；五个主机名均返回 200

### 7. Wrong vs Correct

#### Wrong

```toml
[vars]
R2_PUBLIC_URL = "https://cdn.lizizai.xyz"

routes = [                                   # 落在 [vars] 内，实际是 vars.routes
  { pattern = "sync.lizizai.xyz", custom_domain = true }
]
```

#### Correct

```toml
routes = [                                   # 顶层：位于所有表头之前
  { pattern = "sync.lizizai.xyz", custom_domain = true }
]

[vars]
R2_PUBLIC_URL = "https://cdn.lizizai.xyz"
```

#### Wrong

只把 `lib/blog-data-utils.ts` 的默认值改成新域名，然后 force 全量同步。

#### Correct

按 §2 的落点表逐项改，Vercel 环境变量同步，再用 `rewrite-r2-host.ts` 先预演后写回。
