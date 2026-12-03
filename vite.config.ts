import { defineConfig } from 'vite';

// The web page lives in web/ and builds to dist/web, which the hub serves.
// `npm run dev:web` serves it with live reload and passes API calls to a hub
// on port 8080 (override with TEMP_SENSE_HUB).
const outDir = process.env.TEMP_SENSE_WEB_OUT ?? '../dist/web';
export default defineConfig({
  root: 'web',
  build: { outDir, emptyOutDir: true },
  server: {
    proxy: {
      '/api': { target: process.env.TEMP_SENSE_HUB ?? 'http://localhost:8080', changeOrigin: true },
    },
  },
});
