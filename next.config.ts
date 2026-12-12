import type { NextConfig } from "next";
import createNextIntlPlugin from 'next-intl/plugin';

// DNS ipv4first 设置移至 instrumentation.ts（SSG worker 进程不继承主进程状态）

const withNextIntl = createNextIntlPlugin();

const nextConfig: NextConfig = {
  images: {
    remotePatterns: [
      // R2 自定义域名（2026-12 随基础设施域名迁移换绑到主域子域；
      // 旧主机名已全部失效，不再保留兼容条目）
      {
        protocol: 'https',
        hostname: 'cdn.lizizai.xyz',
        pathname: '/**',
      },
    ],
    // 启用 AVIF（优先）+ WebP（兜底）图片优化，提升首屏图片加载性能
    formats: ['image/avif', 'image/webp'],
  },
  // 隐藏 X-Powered-By 响应头（安全卫生项）
  poweredByHeader: false,
  // 优化 barrel imports：让 webpack 对 lucide-react 按需打包，
  // 避免整个 barrel 文件进入构建 trace（vercel-react-best-practices: bundle-barrel-imports）
  experimental: {
    optimizePackageImports: ['lucide-react'],
    // SSG worker 数限制：本地直连 R2（Cloudflare）在高并发下连接超时频发，
    // 降低并发 + blog-data 的退避重试保证构建可完成（Vercel 构建机上无此瓶颈，
    // 但限制并发无明显代价，统一保留）
    cpus: 4,
  },
};

export default withNextIntl(nextConfig);
