import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// The dashboard is a pure client of the UAS native API (IP-004). In dev, Vite
// proxies /api and /health to the local UAS server so the dashboard can use
// relative URLs (no CORS, no hardcoded port). In production the built app is
// served by `uas serve`, which hosts the API and the static files on one origin.
export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    proxy: {
      '/api': { target: 'http://127.0.0.1:8787', changeOrigin: true },
      '/health': { target: 'http://127.0.0.1:8787', changeOrigin: true },
      '/auth': { target: 'http://127.0.0.1:8787', changeOrigin: true },
    },
  },
  build: {
    outDir: 'dist',
    sourcemap: false,
  },
});
