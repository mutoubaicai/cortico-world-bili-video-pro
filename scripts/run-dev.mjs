#!/usr/bin/env node
/**
 * 开发脚本包装：doctor / tools / demo 依赖 devDependencies 里的 tsx 来跑 .ts 源码。
 * 没装依赖时给出一句人话，而不是一屏 import 报错；装了就转手交给 scripts/run.mjs。
 */
try {
  await import('tsx')
} catch {
  process.stderr.write(
    'doctor / tools / demo 这几条是开发脚本，需要先在源码仓 npm install 装 devDependencies（里面带 tsx），再重试。\n',
  )
  process.exit(1)
}
await import('./run.mjs')
