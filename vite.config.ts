import { defineConfig } from 'vitest/config';

export default defineConfig({
  base: './', // relative URLs, so the build works under any path (GitHub Pages serves /roomtone/)
  server: { port: 5183, strictPort: true },
  worker: { format: 'es' },
  test: { testTimeout: 60_000 },
});
