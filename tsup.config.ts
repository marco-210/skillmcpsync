import { defineConfig } from 'tsup';

export default defineConfig({
  entry: {
    index: 'src/index.ts',
    bin: 'src/bin.ts',
  },
  format: ['esm'],
  platform: 'node',
  noExternal: ['commander', 'picocolors'],
  banner: {
    js: "import { createRequire as __agenthubCreateRequire } from 'node:module'; const require = __agenthubCreateRequire(import.meta.url);",
  },
  dts: false,
  clean: true,
  sourcemap: true,
  target: 'node20',
});
