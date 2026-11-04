/**
 * 把 src/webui/client.ts 打成 dist/webui.js（面板界面）。
 *
 * 发布前由 `npm pack` 的 prepack 自动跑；平时改了界面也可以手动跑：
 *   node scripts/build-webui.mjs
 */
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')

await build({
  entryPoints: [join(ROOT, 'src', 'webui', 'client.ts')],
  bundle: true,
  format: 'esm',
  platform: 'browser',
  target: 'es2022',
  outfile: join(ROOT, 'dist', 'webui.js'),
  logLevel: 'error',
})

console.log('dist/webui.js 已生成')
