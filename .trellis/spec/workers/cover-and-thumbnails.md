# 封面识别与缩略图规格（cover-image）契约

来源：2026-12-16 任务 `12-14-cover-thumbnail-no-crop`（带日期封面名不被识别 → 12-13 起文章无封面、4:3 缩略图被框二次裁切的根因修复）。

## 1. Scope / Trigger

`workers/feishu-blog-sync` 从飞书文章文件夹识别封面、生成缩略图、上传 R2，并支持 `--only` 定向强制同步与存量缩略图回填；前端按 16:9 封面框显示。涉及存储集成与 CLI 契约，属基础设施契约。改封面识别正则、缩略图规格、`--only`、回填脚本或前端封面框类名前必读本文件。

## 2. Signatures

- 识别与生成：`src/lib/cover-image.ts`
  - `findCoverFile(files: FeishuFile[]): FeishuFile | undefined`（非文件夹项内先取 `cover.<ext>`，否则取带后缀名中 `modified_time` 最新的）
  - `buildCoverThumbnail(cover: ArrayBuffer): Promise<ArrayBuffer>`（800×450 WebP q80）
  - 常量 `COVER_THUMB_WIDTH = 800` / `COVER_THUMB_HEIGHT = 450` / `COVER_THUMB_QUALITY = 80`——回填脚本与同步器共用，不另写一份
- 定向同步：`performSync(env, forceSync = false, only: string[] = [])`；`isForcedTarget(name, only)`（sync.ts）
- CLI：`src/cli.ts` 解析 `--only a,b` / `--only=a,b`；`src/backfill-cover-thumb.ts` 默认预演、`--apply` 才写

## 3. Contracts

- **封面文件名正则**（`cover-image.ts`）：`/^cover(?:[-_ ].*?)?\.(png|jpe?g|webp|gif)$/i`。`cover.png`、`cover-2026-12-13.png`、`cover_v2.jpg`、`Cover.JPG`、`cover 2026.png` 命中；`coverimage.png`、`cover2.png`（`cover` 后必须紧跟 `.`/`-`/`_`/空格）、`my-cover.png`、非图片、子文件夹不命中。飞书侧自动化自 2026-12-13 起按 `cover-YYYY-MM-DD.png` 命名封面，改回只认 `cover.png` 会再次丢全部封面。
- **R2 对象名与索引字段不变**：封面统一上传为 `cover.<ext>`，缩略图固定 `cover-thumb.webp`；索引字段 `coverImage` / `coverThumbnail`（全 URL）。
- **缩略图规格**：800×450 WebP（质量 80），`sharp().resize(800, 450, { fit: 'cover', position: 'centre' })`——16:9 封面等比缩不裁切；其它比例居中裁满不留边。
- **前端封面框约定**（16:9，组件层引用同一份约定）：
  - 列表行缩略图框：`w-32 aspect-video self-start sm:w-56`（移动 128×72、桌面 224×126）。`self-start` 必须保留——行是 flex，默认 `align-items: stretch` 会把 `width+aspect-ratio` 的图框拉高变形。
  - 主视觉 `aspect-video`（不得回 16:10）；卡片 `aspect-video`（原有）。
  - 骨架屏与真实布局逐框一致；列表骨架文字列 `min-h-24 sm:min-h-40`（首页骨架屏只需 `sm:min-h-40`）用于保持行高不变——缩略图占位改 16:9 后行高靠文字列兜住。
- **`--only` 用法**：关键字对文章文件夹名做子串匹配，命中者跳过增量判断强制同步；其余文章照常增量，检查点口径不变。新文章天然走常规增量，不需要 `--only`。GitHub Actions 手动触发传 `only` 输入（`SYNC_ONLY` 环境变量，空值展开为空参数）。
- 环境变量：同步必填 `R2_ENDPOINT` / `R2_ACCESS_KEY_ID` / `R2_SECRET_ACCESS_KEY`；回填脚本可选 `R2_BUCKET_NAME`（默认 `lizizai-blog`）、`R2_BASE_PATH`（默认 `blog-data`）。
- **边缘缓存**：`cdn.lizizai.xyz` 区域 `cache_level=aggressive`，图片会被 Cloudflare 边缘缓存约 2 小时；原地覆盖 R2 图片后最长 2 小时才全网换新。带唯一 `?t=` 查询串是新缓存键，可核对源站，但**不代表访客看到的内容**；`.json` 仍是 `DYNAMIC` 不缓存。

## 4. Validation & Error Matrix

| 条件 | 行为 |
|------|------|
| `--only` 给了但一个都没命中 | 打警告并以退出码 2 结束 |
| `--only` 与 `--force` 同时给 | 全量同步本来就发生，只打印警告，不按 2 退出 |
| 回填脚本缺必填环境变量 | 退出码 1，不发任何请求 |
| 回填单对象读写失败 | 不中断其余对象，结束列出失败项并退出码 1 |
| 文章文件夹无合规封面 | 跳过封面步骤，文章其余内容照常同步 |

## 5. Good/Base/Bad Cases

- Good：`cover-2026-12-13.png` → 上传为 `cover.png` + `cover-thumb.webp`（800×450），索引带两个 URL。
- Base：`cover.png` 与 `cover-2026-12-14.png` 并存 → 取 `cover.png`；只有多个带后缀的 → 取 `modified_time` 最新。
- Bad（历史教训，2026-12-13 事故）：正则只认 `cover.png` 精确名 → 带日期封面全部丢失 → 前端回退深色默认封面，观感「缩略图全变黑」；已入库的文章检查点是新的，普通增量永远跳过它们，必须 `--only` 定向补同步。
- Bad：去掉列表缩略图框的 `self-start` → flex stretch 把 224×126 拉成 224×178。

## 6. Tests Required

`workers/feishu-blog-sync/src/__tests__/cover-image.test.ts`（`npx tsx` 直跑，56 断言）：

- 文件名命中/不命中矩阵（AC1：`cover-2026-12-13.png`、`Cover.JPG` 命中；`cover2.png`、`coverimage.png`、子文件夹不命中）
- 并存优先级（先 `cover.<ext>`，否则最新 `modified_time`）
- `buildCoverThumbnail`：1200×675 → 800×450 WebP 不裁切；1000×1000 → 800×450 居中裁满（AC2）
- `isForcedTarget`：未给 `--only` 不强制任何文章；关键字子串匹配；空串与空白项忽略（AC3）

回归：`sync.test.ts`（48 断言）、`sync-incremental.test.ts`（15 断言）。回填脚本：严格 tsc 全绿（`node ../../node_modules/typescript/bin/tsc --noEmit --strict … src/backfill-cover-thumb.ts`）+ 缺环境变量退出码 1。前端：`pnpm exec tsc --noEmit`；eslint 允许 `ArticleListItemV2.tsx:35` 既有 1 警告；残留检查无 `aspect-[16/10]`、无方形缩略图类名、sync.ts 无 `400, 300`。

## 7. Wrong vs Correct

### Wrong

```ts
// 只认精确名；飞书改名后封面静默丢失，且已入库文章的检查点是新的，普通增量救不回来
const COVER_RE = /^cover\.(png|jpe?g|webp|gif)$/i;
// 4:3 居中裁切 + 前端方形框再裁 → 列表里只看到封面中间 56% 宽度
sharp(buf).resize(400, 300, { fit: 'cover', position: 'centre' });
```

### Correct

```ts
// cover 后面跟 . - _ 或空格再接后缀都算（飞书自动化 2026-12-13 起用带日期名）
const COVER_RE = /^cover(?:[-_ ].*?)?\.(png|jpe?g|webp|gif)$/i;
// 缩略图与前端 16:9 框同比例：16:9 封面不裁切，其它比例居中裁满
sharp(buf).resize(800, 450, { fit: 'cover', position: 'centre' }).webp({ quality: 80 });
```