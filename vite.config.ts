import { defineConfig } from 'vite';

// Assets are served from the pack folders as-is (GLBs resolve Textures/ relative to themselves).
export default defineConfig({
  publicDir: 'assets',
  build: { chunkSizeWarningLimit: 1500 },
  test: { include: ['src/**/*.test.ts'] },
});
