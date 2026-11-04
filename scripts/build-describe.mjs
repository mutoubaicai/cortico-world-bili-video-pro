/**
 * 从 `src/definition.ts` 生成 describe.json（扩展市场/控制台读的那份清单）。
 *
 * 为什么改成这样：以前这里另抄了一份 SUMMARY 和 EVENTS，和定义各写各的，加事件时漏了
 * `selfwatch` / `share`，check:extension 就会因为「describe.json 与代码不一致」判失败。
 * 现在只用 Cortico 自己的 exportDescribe，定义是唯一来源。
 *
 * 用法：
 *   npm run build:describe          重写 describe.json
 *   npm run check:describe          只比对，不写
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import { exportDescribe } from 'cortico/extensions/describe-export.ts'
import { BILI_VIDEO_PRO } from '../src/definition.ts'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const OUT = join(ROOT, 'describe.json')
const check = process.argv.includes('--check')

// 干装载需要一个临时部署目录；用完就删，别在包里留东西
const scratchDir = mkdtempSync(join(tmpdir(), 'cortico-describe-'))
const describe = await exportDescribe('world', BILI_VIDEO_PRO, { packageDir: ROOT, scratchDir })
rmSync(scratchDir, { recursive: true, force: true })
if (!describe) {
  console.error('definition 没有 describe，无法生成自描述。')
  process.exit(1)
}

if (check) {
  let current
  try {
    current = JSON.parse(readFileSync(OUT, 'utf8'))
  } catch (err) {
    console.error(`读不到 ${OUT}：${err.message}`)
    process.exit(1)
  }
  if (!isDeepStrictEqual(current, describe)) {
    console.error('describe.json 与源码不一致；跑 npm run build:describe 重写。')
    process.exit(1)
  }
  console.log(`describe.json 与源码一致：${describe.tools.length} 个工具，${describe.events.length} 个事件。`)
} else {
  writeFileSync(OUT, `${JSON.stringify(describe, null, 2)}\n`)
  console.log(
    `已写 describe.json：${describe.tools.length} 个工具，${describe.events.length} 个事件，${describe.prompts?.length ?? 0} 段提示词。`,
  )
}
