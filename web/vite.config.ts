import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// 开发模式默认跑在 :5173，通过 proxy 转发到服务端 :8080
// v0.4.0：补充 /healthz 与 preview 代理，方便用 `vite preview` 联调构建产物
const proxy = {
  '/api': { target: 'http://127.0.0.1:8080', changeOrigin: true },
  '/healthz': { target: 'http://127.0.0.1:8080', changeOrigin: true },
  '/ws': { target: 'ws://127.0.0.1:8080', ws: true },
  '/collab': { target: 'ws://127.0.0.1:8080', ws: true },
};

export default defineConfig({
  plugins: [react()],
  base: './',
  server: {
    host: true,
    port: 5173,
    proxy,
  },
  preview: {
    host: true,
    port: 4173,
    proxy,
  },
  build: {
    outDir: 'dist',
    target: 'es2020',
    // 600KB：Monaco 已独立成 chunk，entry 必须保持轻量；超限即视为回归
    chunkSizeWarningLimit: 600,
    rollupOptions: {
      input: {
        index: 'index.html',
        admin: 'admin.html',
      },
      output: {
        manualChunks(id) {
          if (id.includes('vite/preload-helper') || id.includes('vite/modulepreload-polyfill')) {
            return 'vite-runtime';
          }
          // Rollup commonjs 的互操作 helper（\0commonjsHelpers.js）必须留在首屏 runtime：
          // 否则会被 Rollup 塞进含 mammoth（CJS）的 docs chunk，让 React chunk 反向依赖 docs，
          // 首屏就会预加载整个富文本栈。
          if (id.includes('commonjsHelpers')) return 'vite-runtime';
          if (!id.includes('node_modules')) return undefined;
          // worker 包装模块留在使用它的动态 chunk 内，避免影响 worker 资源定位
          if (id.includes('?worker')) return undefined;
          // 富文本文档栈：Tiptap / ProseMirror / mammoth 独立 docs chunk（仅文档视图按需加载）
          if (/[\\/]node_modules[\\/](@tiptap|y-prosemirror|mammoth)[\\/]/.test(id)) return 'docs';
          if (/[\\/]node_modules[\\/]prosemirror-/.test(id)) return 'docs';
          // Monaco 编辑器核：独立且稳定的长缓存 chunk（仅编辑器视图/预取时加载）
          if (id.includes('monaco-editor')) return 'monaco';
          // 协同编辑栈：yjs / y-protocols / y-monaco / lib0 单独打包
          if (/[\\/]node_modules[\\/](yjs|y-protocols|y-monaco|lib0)[\\/]/.test(id)) return 'collab';
          return undefined;
        },
      },
    },
  },
});