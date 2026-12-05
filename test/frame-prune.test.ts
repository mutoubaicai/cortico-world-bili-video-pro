import { describe, expect, it, vi } from 'vitest'
import { writeFileSync, mkdirSync, existsSync, rmSync, utimesSync } from 'node:fs'
import { join } from 'node:path'
import { SelfWatch } from '../src/selfwatch.ts'
import { BILI_VIDEO_PRO_DEFAULTS } from '../src/config.ts'

/**
 * 2026-12-05：抽帧临时图清理。frames 目录里超过 frameKeepDays 的 jpg 要按 mtime 删掉，
 * 新的留着、frameKeepDays=0 全不删、非帧文件不碰。
 */

const DAY = 86400_000

const make = (dir: string, keepDays: number) => {
  const cfg = structuredClone(BILI_VIDEO_PRO_DEFAULTS)
  cfg.selfFrames.frameKeepDays = keepDays
  return new SelfWatch({
    cfg,
    timezone: 'Asia/Shanghai',
    dataDir: dir,
    log: { info: vi.fn(), warn: vi.fn() } as never,
    ev: vi.fn() as never,
    jar: { header: () => '' } as never,
    browser: {} as never,
    host: null as never,
  } as never) as unknown as { pruneFrames(): void }
}

const seed = (dir: string, name: string, ageDays: number) => {
  const frames = join(dir, 'bili-video-pro', 'frames')
  mkdirSync(frames, { recursive: true })
  const p = join(frames, name)
  writeFileSync(p, 'jpg')
  const t = Date.now() - ageDays * DAY
  utimesSync(p, new Date(t), new Date(t))
  return p
}

describe('抽帧临时图清理（frameKeepDays）', () => {
  it('删超过保留期的帧图、留新的、不碰非帧文件', () => {
    const dir = `D:/tmp/bvp-prune-${Math.random().toString(36).slice(2, 8)}`
    const old = seed(dir, 'BV1Lr4e64E1G-12s.jpg', 10)
    const fresh = seed(dir, 'BV1dc4i6aEbs-30s.jpg', 2)
    const other = seed(dir, 'notes.txt', 30)
    make(dir, 7).pruneFrames()
    expect(existsSync(old)).toBe(false)
    expect(existsSync(fresh)).toBe(true)
    expect(existsSync(other)).toBe(true)
    rmSync(dir, { recursive: true, force: true })
  })

  it('frameKeepDays=0 时一个都不删', () => {
    const dir = `D:/tmp/bvp-prune0-${Math.random().toString(36).slice(2, 8)}`
    const old = seed(dir, 'BV1Lr4e64E1G-12s.jpg', 100)
    make(dir, 0).pruneFrames()
    expect(existsSync(old)).toBe(true)
    rmSync(dir, { recursive: true, force: true })
  })
})
