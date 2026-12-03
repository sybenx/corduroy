import { defineConfig } from 'vitest/config';

// The Mac this runs on is shared: few workers, and room for a busy machine.
export default defineConfig({
  test: {
    testTimeout: 30_000,
    maxWorkers: 2,
    minWorkers: 1,
  },
});
