/**
 * per-IP 内存令牌桶（isolate 级软限流）
 *
 * /wiki/search（10 次/分钟）与 /wiki/ask（5 次/分钟）各持一个独立桶实例——两个端点的额度互不挤占：
 * 搜索被刷满不应拖累问答，反之亦然。抽成工厂而不是复制函数，补桶/清理规则只维护一处。
 *
 * 精确配额需要 Durable Object；这里是「简单防刷」：isolate 重启/多 isolate 各自计数，可接受。
 */

export interface TokenBucket {
  /** 取走 1 个令牌；不足返回 false（调用方回 429） */
  check(key: string): boolean;
  /** 清空全部桶（单测隔离用；线上不调用——isolate 重生自然清零） */
  reset(): void;
}

export function createTokenBucket(limit: number, windowMs: number, maxBuckets = 5_000): TokenBucket {
  const buckets = new Map<string, { tokens: number; updated: number }>();
  const refillPerMs = limit / windowMs;

  return {
    check(key: string): boolean {
      const now = Date.now();

      // 桶数超限则清理「满桶且一个窗口没动过」的条目，防 Map 无界增长
      if (buckets.size > maxBuckets) {
        for (const [k, b] of buckets) {
          if (b.tokens >= limit && now - b.updated > windowMs) buckets.delete(k);
        }
      }

      const bucket = buckets.get(key);
      if (!bucket) {
        // 首次访问消耗 1 个令牌
        buckets.set(key, { tokens: limit - 1, updated: now });
        return true;
      }
      bucket.tokens = Math.min(limit, bucket.tokens + (now - bucket.updated) * refillPerMs);
      bucket.updated = now;
      if (bucket.tokens < 1) return false;
      bucket.tokens -= 1;
      return true;
    },

    reset(): void {
      buckets.clear();
    },
  };
}
