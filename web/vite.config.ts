import { readFileSync } from 'node:fs'
import preact from '@preact/preset-vite'
import { defineConfig } from 'vite'

const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))

// Vite root is web/ (see the build:web and dev:web scripts). The hub serves dist/web under a strict CSP,
// so the build must not emit inline scripts and every asset path stays relative.
export default defineConfig({
  base: './',
  plugins: [preact()],
  define: { __OFFICEMATES_VERSION__: JSON.stringify(version) },
  resolve: {
    // src/shared/ids.ts imports node:crypto for id generation the UI never calls; give the browser a tiny
    // stand-in so the shared zod schemas can be imported as-is.
    alias: { 'node:crypto': '/src/shims/node-crypto.ts' },
  },
  build: {
    outDir: '../dist/web',
    emptyOutDir: true,
    target: 'es2022',
    sourcemap: false,
    // The license texts of what is inside go with it.
    license: { fileName: 'licenses.md' },
    chunkSizeWarningLimit: 900,
  },
  server: {
    // The UI imports the shared protocol from ../src/shared.
    fs: { allow: ['..'] },
    proxy: {
      '/api': 'http://127.0.0.1:7777',
      '/ws': { target: 'ws://127.0.0.1:7777', ws: true },
    },
  },
})
