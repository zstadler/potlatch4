/// <reference types="vitest/config" />
import { readFileSync } from 'node:fs';
import { defineConfig } from 'vite';

/** Vitest's replacement for import.meta.env, whose fallback the unit tests never use. */
const META_ENV = 'globalThis.__vitest_worker__?.metaEnv ?? import.meta.env';

export default defineConfig({
  plugins: [{
    name: 'meta-env-without-fallback',
    apply: () => !!process.env.VITEST,
    // Without the fallback, the coverage report has no branch that is not in the source; the padding keeps the source map right.
    transform: code => ({ code: code.replaceAll(META_ENV, 'globalThis.__vitest_worker__.metaEnv'.padEnd(META_ENV.length)), map: null })
  }],
  base: './',
  clearScreen: false,
  define: { __APP_VERSION__: JSON.stringify(JSON.parse(readFileSync(new URL('package.json', import.meta.url), 'utf8')).version) },
  server: { host: '127.0.0.1', port: 1420, strictPort: true },
  build: { target: 'es2022', chunkSizeWarningLimit: 2000 },
  test: {
    coverage: {
      provider: 'custom',
      customProviderModule: 'vitest-monocart-coverage',
      include: ['src/**'],
      reportsDirectory: 'coverage/unit',
      coverageReportOptions: { outputDir: 'coverage/unit', reports: [['raw', { outputDir: 'raw' }]] }
    }
  }
});
