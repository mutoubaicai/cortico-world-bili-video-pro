import { describe, expect, it } from 'vitest'
import { compareVersion, checkForUpdate } from '../src/update-check.ts'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

describe('版本更新提醒', () => {
  it('版本号比较', () => {
    expect(compareVersion('0.3.9', '0.3.8')).toBe(1)
    expect(compareVersion('0.3.8', '0.3.9')).toBe(-1)
    expect(compareVersion('0.3.8', '0.3.8')).toBe(0)
    expect(compareVersion('v1.0.0', '0.9.9')).toBe(1)
  })

  it('有新版本 → 提醒一次；第二次同版本 → null', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bvp-update-'))
    const first = await checkForUpdate(dir, {
      local: '0.3.8',
      registry: 'data:application/json,{"dist-tags":{"latest":"0.3.9"}}',
    })
    expect(first).toContain('0.3.9')
    const second = await checkForUpdate(dir, {
      local: '0.3.8',
      registry: 'data:application/json,{"dist-tags":{"latest":"0.3.9"}}',
    })
    expect(second).toBeNull()
    const marked = JSON.parse(readFileSync(join(dir, 'bili-video-pro', 'update-notified.json'), 'utf8'))
    expect(marked['0.3.9']).toBe(true)
  })

  it('已是最新 → 不提醒；查不到 → 不提醒', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bvp-update-'))
    const current = await checkForUpdate(dir, {
      local: '0.3.9',
      registry: 'data:application/json,{"dist-tags":{"latest":"0.3.9"}}',
    })
    expect(current).toBeNull()
    const offline = await checkForUpdate(dir, {
      local: '0.3.8',
      registry: 'http://127.0.0.1:1/nope',
      timeoutMs: 500,
    })
    expect(offline).toBeNull()
  })
})
