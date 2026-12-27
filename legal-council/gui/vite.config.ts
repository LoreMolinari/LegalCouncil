import path from 'path';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

const frameHeaders = {
  'X-Frame-Options': 'DENY',
  'Content-Security-Policy': "frame-ancestors 'none'",
};

/** Splits vendor code into named chunks so no single chunk grows past the size warning. */
function vendorChunk(id: string): string | undefined {
  if (!id.includes('node_modules')) return undefined;
  const pkg = (names: string[]) =>
    names.some((n) => new RegExp(`[\\\\/]node_modules[\\\\/]${n}[\\\\/]`).test(id));
  if (pkg(['react', 'react-dom', 'scheduler'])) return 'vendor-react';
  if (pkg(['react-router', 'react-router-dom', '@remix-run', 'history'])) return 'vendor-router';
  if (pkg(['i18next', 'react-i18next', 'html-parse-stringify', 'void-elements']))
    return 'vendor-i18n';
  if (pkg(['@headlessui', '@floating-ui', 'lucide-react'])) return 'vendor-ui';
  if (pkg(['react-hot-toast', 'zustand', 'use-sync-external-store', 'goober']))
    return 'vendor-state';
  return 'vendor-misc';
}

export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: {
      '@': path.resolve(__dirname, './src'),
    },
  },
  publicDir: 'public',
  server: {
    port: 5173,
    strictPort: true,
    // Serve mocks here, never the live API. `lc serve --gui` serves the watch build.
    headers: frameHeaders,
  },
  build: {
    outDir: 'dist',
    rollupOptions: {
      output: {
        manualChunks: vendorChunk,
      },
    },
  },
});
