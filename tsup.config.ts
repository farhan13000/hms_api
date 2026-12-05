import { defineConfig } from 'tsup';

// Builds the local / VPS server and the Vercel entry (used from D01) into dist/.
export default defineConfig({
  entry: { server: 'src/server.ts', 'api/index': 'api/index.ts' },
  format: ['esm'],
  target: 'node22',
  platform: 'node',
  outDir: 'dist',
  clean: true,
  sourcemap: true,
});
