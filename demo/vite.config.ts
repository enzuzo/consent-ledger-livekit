import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// The browser app only. In development Vite serves the page and forwards /api to the backend
// on 127.0.0.1:8787 (CONSENT_LEDGER_DEMO_PORT), so the page and the API share one origin and need
// no CORS. Run it from this folder: npm --prefix demo run dev.
export default defineConfig({
  root: 'client',
  plugins: [react()],
  server: {
    host: 'localhost',
    port: 5173,
    strictPort: true,
    // Serve only the client and the shared contracts: never the server code or .env files.
    fs: { strict: true, allow: ['.', '../shared'] },
    // Only /api/ paths: a plain '/api' prefix would also catch the page's own source file /api.ts,
    // and the page would load blank.
    proxy: { '^/api/': { target: 'http://127.0.0.1:8787', changeOrigin: false } },
  },
  build: { outDir: '../dist/client', emptyOutDir: true },
});
