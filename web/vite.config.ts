import { defineConfig } from 'vite';
import preact from '@preact/preset-vite';

// `npm run dev` proxies the server paths to the mock (or a real server via
// CORDUROY_API=https://...).
const api = process.env.CORDUROY_API || 'http://localhost:8787';

export default defineConfig({
  plugins: [preact()],
  build: {
    outDir: 'dist',
    target: 'es2020',
    chunkSizeWarningLimit: 1200,
  },
  server: {
    port: 5173,
    proxy: {
      '/api': { target: api, changeOrigin: true },
      '/packages': { target: api, changeOrigin: true },
      '/dev/avatars': { target: api, changeOrigin: true },
    },
  },
});
