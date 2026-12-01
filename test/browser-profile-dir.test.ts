/**
 * 2026-11-18 用户反馈回归：Edge 136+ 拒绝在「默认配置」下开调试端口。
 * 只要用户把「浏览器资料目录」填成相对路径（如截图里的 "nnnnnnnnnnnnnnnnnnn"），
 * 就必须被解析成绝对路径并真实建出来，否则 Edge 退回默认配置、端口永远开不出来。
 */
import { describe, it, expect } from 'vitest'
import { mkdtempSync, existsSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, isAbsolute } from 'node:path'
import { resolveProfileDir } from '../src/browser.ts'

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), 'bvp-profile-'))
}

describe('resolveProfileDir（Edge 136+ 要独立配置目录）', () => {
  it('空值 → 数据目录下的默认位置，且目录被建出来', () => {
    const dataDir = tempDir()
    const dir = resolveProfileDir('', dataDir)
    expect(isAbsolute(dir)).toBe(true)
    expect(dir).toBe(join(dataDir, 'bili-video-pro', 'browser'))
    expect(existsSync(dir)).toBe(true)
    expect(statSync(dir).isDirectory()).toBe(true)
  })

  it('相对路径（截图里的 nnnn…）→ 解析成数据目录下的绝对路径并建出来', () => {
    const dataDir = tempDir()
    const dir = resolveProfileDir('nnnnnnnnnnnnnnnnnnn', dataDir)
    expect(isAbsolute(dir)).toBe(true)
    expect(dir).toBe(join(dataDir, 'nnnnnnnnnnnnnnnnnnn'))
    expect(existsSync(dir)).toBe(true)
  })

  it('绝对路径 → 原样采用（建出来）', () => {
    const dataDir = tempDir()
    const abs = join(dataDir, 'custom-profile')
    const dir = resolveProfileDir(abs, dataDir)
    expect(dir).toBe(abs)
    expect(existsSync(abs)).toBe(true)
  })

  it('undefined → 同样回退默认位置（不会拼出 "undefined"）', () => {
    const dataDir = tempDir()
    const dir = resolveProfileDir(undefined, dataDir)
    expect(dir).toBe(join(dataDir, 'bili-video-pro', 'browser'))
    expect(isAbsolute(dir)).toBe(true)
    expect(dir.includes('undefined')).toBe(false)
  })
})
