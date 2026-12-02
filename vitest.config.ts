import { defineConfig } from 'vitest/config';

// The library's own tests. The example app runs its tests from its own folder (pnpm -r test).
export default defineConfig({ test: { include: ['test/**/*.test.ts'] } });
