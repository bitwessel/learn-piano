import { defineConfig } from 'vitest/config';

// `base: './'` keeps every asset URL relative, so the build works unchanged on
// GitHub Pages project sites (https://user.github.io/repo/) and custom domains.
export default defineConfig({
  base: './',
  build: { target: 'es2022', chunkSizeWarningLimit: 2000 },
  test: { include: ['tests/**/*.test.ts'], environment: 'node', testTimeout: 60000 },
});
