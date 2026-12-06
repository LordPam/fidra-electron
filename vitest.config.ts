import { defineConfig } from 'vitest/config';
import path from 'node:path';

/**
 * Vitest previously ran on bare defaults, which meant no `@/` alias — so any
 * renderer module importing through it could not be tested at all. Mirrors the
 * alias in vite.renderer.config.ts.
 */
export default defineConfig({
  test: {
    // Hosted Windows key derivation and native I/O exceed existing per-test
    // limits when workers contend. Keep every assertion and deadline, but run
    // Windows files serially; macOS retains its accepted bounded concurrency.
    maxWorkers: process.env.CI ? (process.platform === 'win32' ? 1 : 2) : undefined,
  },
  resolve: {
    alias: {
      '@': path.resolve(__dirname, 'src/renderer'),
    },
  },
});
