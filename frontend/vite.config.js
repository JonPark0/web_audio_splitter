import { createHash } from 'node:crypto'
import { readFileSync, readdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

// Writes dist/sw.js from sw.js with the list of built files and a version
// hashed from their contents (see sw.js). Build only: the dev server has no
// service worker.
function serviceWorker() {
  return {
    name: 'service-worker',
    apply: 'build',
    enforce: 'post',
    writeBundle({ dir }) {
      const template = readFileSync(new URL('./sw.js', import.meta.url), 'utf8')
      const files = readdirSync(dir, { recursive: true, withFileTypes: true })
        .filter((f) => f.isFile())
        .map((f) => '/' + path.relative(dir, path.join(f.parentPath, f.name)).split(path.sep).join('/'))
        .filter((f) => f !== '/sw.js' && !f.endsWith('.txt') && !f.endsWith('.map'))
        .sort()
      const hash = createHash('sha256').update(template)
      for (const f of files) hash.update(f).update(readFileSync(path.join(dir, f)))
      writeFileSync(
        path.join(dir, 'sw.js'),
        template.replace('__VERSION__', hash.digest('hex').slice(0, 12)).replace('__FILES__', JSON.stringify(files))
      )
    },
  }
}

// https://vitejs.dev/config/
export default defineConfig({
  plugins: [react(), serviceWorker()],
  build: {
    // Vite 4's default browsers; Vite 8 on its own would drop older Safari etc.
    target: ['es2020', 'edge88', 'firefox78', 'chrome87', 'safari14'],
  },
  server: {
    host: true,
    port: 3000,
    proxy: {
        '/api': {
            target: 'http://backend:8000',
            changeOrigin: true,
            rewrite: (path) => path.replace(/^\/api/, '')
        }
    }
  }
})
