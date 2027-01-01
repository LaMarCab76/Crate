import { defineConfig, externalizeDepsPlugin } from 'electron-vite'
import react from '@vitejs/plugin-react'
import { resolve } from 'node:path'

export default defineConfig({
  main: {
    define: {
      // Optional public application id. OAuth secrets never belong in the bundle.
      __CRATE_SPOTIFY_CLIENT_ID__: JSON.stringify(process.env.CRATE_SPOTIFY_CLIENT_ID?.trim() ?? ''),
    },
    plugins: [externalizeDepsPlugin()],
    build: {
      outDir: 'out/main',
      rollupOptions: {
        // The app forks each worker as an isolated utility process.
        input: {
          index: resolve(__dirname, 'electron/main/index.ts'),
          'library-worker': resolve(__dirname, 'electron/main/workers/library-worker.ts'),
          'comparison-worker': resolve(__dirname, 'electron/main/comparison/worker.ts'),
        },
      },
    },
    resolve: {
      alias: {
        '@main': resolve(__dirname, 'electron/main'),
        '@shared': resolve(__dirname, 'shared'),
      },
    },
  },
  preload: {
    plugins: [externalizeDepsPlugin()],
    build: {
      outDir: 'out/preload',
      rollupOptions: {
        input: {
          index: resolve(__dirname, 'electron/preload/index.ts'),
          'interface-guest': resolve(__dirname, 'electron/preload/interface-guest.ts'),
        },
        output: {
          format: 'cjs',
          entryFileNames: '[name].cjs',
        },
      },
    },
    resolve: {
      alias: {
        '@shared': resolve(__dirname, 'shared'),
      },
    },
  },
  renderer: {
    root: resolve(__dirname, 'electron/renderer'),
    server: {
      port: 6100,
      host: '127.0.0.1',
    },
    build: {
      outDir: 'out/renderer',
      rollupOptions: {
        input: resolve(__dirname, 'electron/renderer/index.html'),
        output: {
          manualChunks(id) {
            const normalized = id.replace(/\\/g, '/')
            if (!normalized.includes('/node_modules/')) return
            if (
              normalized.includes('/node_modules/react/') ||
              normalized.includes('/node_modules/react-dom/') ||
              normalized.includes('/node_modules/scheduler/')
            ) {
              return 'react-vendor'
            }
            if (normalized.includes('/node_modules/zustand/')) {
              return 'state-vendor'
            }
          },
        },
      },
    },
    plugins: [react()],
    resolve: {
      alias: {
        '@renderer': resolve(__dirname, 'electron/renderer/src'),
        '@shared': resolve(__dirname, 'shared'),
      },
    },
  },
})
