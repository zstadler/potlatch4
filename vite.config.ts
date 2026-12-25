import { readFileSync } from 'node:fs';
import { defineConfig } from 'vite';

export default defineConfig({
  base: './',
  clearScreen: false,
  define: { __APP_VERSION__: JSON.stringify(JSON.parse(readFileSync(new URL('package.json', import.meta.url), 'utf8')).version) },
  server: { host: '127.0.0.1', port: 1420, strictPort: true },
  build: { target: 'es2022', chunkSizeWarningLimit: 2000 }
});
