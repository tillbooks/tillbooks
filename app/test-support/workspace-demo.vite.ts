/**
 * Builds the demo of the workspace kit alone: `npx vite build -c test-support/workspace-demo.vite.ts --outDir <somewhere>`.
 * No engine and no book: the Studio's own config mounts the API bridge, this one does not.
 */
import { fileURLToPath } from 'node:url';

import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

export default defineConfig({
  define: { __TILL_VERSION__: JSON.stringify('demo') },
  plugins: [react()],
  build: { emptyOutDir: true, rollupOptions: { input: fileURLToPath(new URL('./workspace-demo.html', import.meta.url)) } },
});
