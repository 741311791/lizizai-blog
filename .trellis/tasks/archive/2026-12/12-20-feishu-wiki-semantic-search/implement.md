# 执行计划：飞书 Wiki 语义检索 + 站内 Wiki 页

阶段间是硬顺序：Phase 0（用户前置）→ 1（数据）→ 2（向量）→ 3（查询/前端）→ 4（验证收尾）。每阶段末有验证门，不过不进下一阶段。

## Phase 0 前置就绪（✅ 2026-12-20 全部完成）

- [x] 飞书侧：`wiki:wiki:readonly` 开通（v0.0.4）+ 机器人能力（v0.0.5）+ 机器人加为空间管理员 + tenant token 实测 200 + 清理误加机器人（详见 research §6）
- [x] `wrangler vectorize create lizizai-wiki --dimensions 1024 --metric cosine`（新 CF token 含 Vectorize Edit，已验证）
- [x] 嵌入选定 Workers AI bge-m3（用户确认），智谱 key 事项取消
- 经验教训：wiki 成员 API 不支持 appid；选择器会撞名别的应用的机器人（认准应用头像）；已存 memory

## Phase 1 Wiki 同步落盘（R1/R2，AC2/AC3）

- [ ] `workers/feishu-blog-sync/src/feishu.ts`：FeishuClient 增加 `listWikiSpaces()`、`listWikiNodes(spaceId, parentNodeToken?)`（tenant token，分页封装）
- [ ] 新增 `src/wiki-sync.ts`：performWikiSync（全树遍历、增量高水位、blocks→md 复用 converter、图片下载、wiki.json 落盘+中途快照、slug 持久化与冲突后缀）
- [ ] `src/cli.ts` / `.github/workflows/feishu-sync.yml`：接入 wiki 同步（`--wiki-only` 便于定向重跑；`FEISHU_WIKI_SPACE_ID` 为空跳过）
- [ ] wrangler.toml vars 增 `FEISHU_WIKI_SPACE_ID`（值待用户提供）
- [ ] 单测 `src/__tests__/wiki-sync.test.ts`：slug 冲突、增量判断（objEditTime vs checkpoint）、delta 计算、删除路径；`npx tsx` 直跑
- [ ] 验证门：手动触发同步（`--wiki-only`），核对 `blog-data/wiki.json` 与空间一致；二轮全 `[skip]`；改一篇后仅该篇重拉（Actions 日志）
- 回滚点：删除 wiki-sync.ts / cli 接线即可，articles 管线无感知

## Phase 2 向量化管线（R3，AC4）

- [ ] `src/wiki-sync.ts`：分块函数（标题边界 + 300–500 字 + 标题链前缀）→ `wiki/{slug}/chunks.json`；同步末尾写 `wiki-vector-delta.json`
- [ ] worker `src/index.ts`：`POST /wiki/reindex`（SYNC_TOKEN）——读 delta → 批量智谱 embed → Vectorize upsert / deletes；处理完清 delta 返回计数
- [ ] worker 内 `env.AI.run("@cf/baai/bge-m3", { text: [...] })` 批量 embed（1024 维，超限自动分批——不再需要独立 embeddings.ts，除非批量封装值得抽函数）
- [ ] wrangler.toml：`[ai] binding = "AI"` + `[vectorize] binding = "VECTORIZE" index_name = "lizizai-wiki"`（无新增 secret）
- [ ] `GET /debug/wiki`（SYNC_TOKEN）：空间节点数 / chunks 数 / Vectorize 向量数，供 AC4 核对
- [ ] 分块与 delta 单测并入 wiki-sync.test.ts
- [ ] 验证门：触发 reindex 后 `/debug/wiki` 三数一致；删一篇 wiki 文档再同步，向量数减少
- 回滚点：`wrangler delete` index；worker 端点下线；chunks.json 残留无害

## Phase 3 查询端点 + 前端（R4/R5/R6，AC5/AC6）

- [ ] worker `GET /wiki/search?q=&lang=`：校验、限流（per-IP 简单桶）、CORS 白名单、embed→query→按 slug 去重→R2 片段→响应契约（design.md §5）
- [ ] 前端 `lib/wiki-data.ts`：wiki.json / content.md 访问层（fetchWithRetry 对齐 blog-data 模式）
- [ ] `app/[locale]/wiki/page.tsx`（树导航）+ `app/[locale]/wiki/[slug]/page.tsx`（SSG，渲染复用文章页 prose 样式与 renderMarkdown，面包屑 path 链）
- [ ] `components/search/WikiSearchResults.tsx` + SearchDialogV2 集成「知识库」分组（200ms 防抖共用，Enter 跳转）
- [ ] sitemap 追加 wiki 路由
- [ ] 验证门：本地 dev（cover.localhost:3000）截图验证 wiki 列表页/详情页/搜索分组（IAB 截图流程：先截丢弃帧）；生产部署后水合约 40s 属已知
- 回滚点：前端独立分支合并；异常时去掉分组与路由即回现状，worker 端点保留无害

## Phase 4 收尾（AC7/AC8 + Trellis Phase 3）

- [ ] 全量验证命令通过（见下）
- [ ] 凭证审计：grep 确认 ZHIPU/FEISHU secret 不入前端 bundle 与 git
- [ ] CF 面板核对 Vectorize 用量在免费层；Actions 日志核对 embed 调用量级
- [ ] spec 更新（trellis-update-spec）：workers 层新增 wiki 同步与向量检索契约文档；index.md 挂链
- [ ] 提交（3.4）：按阶段分 commit（feat(wiki-sync) / feat(vectorize) / feat(frontend)）
- [ ] 任务归档

## 验证命令

```bash
# workers 单测与类型
cd workers/feishu-blog-sync && npx tsc --noEmit && npx tsx src/__tests__/wiki-sync.test.ts
# 手动定向同步（本地，需 .env 或导出 secrets）
npx tsx src/cli.ts --wiki-only
# worker 端点（部署后）
curl -s https://sync.lizizai.xyz/health
curl -s -X POST https://sync.lizizai.xyz/wiki/reindex -H "Authorization: Bearer $SYNC_TOKEN"
curl -s "https://sync.lizizai.xyz/wiki/search?q=…&lang=zh"
# 前端
npm run build && npm run dev  # 截图验证 cover.localhost:3000/zh/wiki
```

## 高风险文件（改动需格外谨慎）

- `workers/feishu-blog-sync/src/sync.ts` —— **不改**（wiki 走独立文件）；若必须动，回归 sync-incremental.test.ts
- `workers/feishu-blog-sync/src/feishu.ts` —— 只加方法，不动既有方法签名
- `.github/workflows/feishu-sync.yml` —— 接线处保持现有 secrets 引用与告警条件（`failure() || cancelled()`）不动
