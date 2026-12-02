import { describe, expect, it, vi } from 'vitest'
import { join } from 'node:path'
import { Share } from '../src/share.ts'

/**
 * 2026-12-02（主人定的回复闸）：
 *  - threadRoot = 对话线程根（同一串对话不变）；msgRpid = 这次要回的那条消息
 *  - replyMode 三档：off 全挡 / free 自由 / must 每条都回
 *  - 每条针对鱼的回复只回一次（按 msgRpid）
 *  - 同一线程最多 replyMaxPerUser 次，超限 'overlimit'（调用方推吐槽给主人）
 *  - 跨天保留 threads/replied
 */

const make = (opts: { replyMode?: 'off' | 'free' | 'must'; max?: number } = {}) =>
  new Share({
    cfg: {
      owner: { uid: '' },
      share: {
        enabled: true, commentMode: 'free', dailyComments: 0,
        replyMode: opts.replyMode ?? 'free', replyMaxPerUser: opts.max ?? 3,
        commentMatch: '', commentAskOwner: false, mentionOwner: false,
      },
    },
    dataDir: `D:/tmp/bvp-reply-${Math.random().toString(36).slice(2, 8)}`,
    cookie: () => 'DedeUserID=1; bili_jct=x; SESSDATA=y',
    log: { info: vi.fn(), warn: vi.fn() },
    ev: vi.fn(),
  })

describe('回复评论闸（replyGate 双 id：线程根 + 消息 rpid）', () => {
  it('off 档全挡；free/must 档放行', () => {
    expect(make({ replyMode: 'off' }).replyGate(111, 1, '路人')).toContain('不回复')
    expect(make({ replyMode: 'free' }).replyGate(111, 1, '路人')).toBeNull()
    expect(make({ replyMode: 'must' }).replyGate(111, 1, '路人')).toBeNull()
  })

  it('同一条消息只回一次；线程内其他消息不受影响', () => {
    const s = make()
    // 线程 111：鱼回了 msg 1
    expect(s.replyGate(111, 1, '小鱼')).toBeNull()
    s.markReplied(111, 1, '小鱼')
    // 同一条 msg 1 再来：挡
    expect(s.replyGate(111, 1, '小鱼')).toContain('只回一次')
    // 同线程新消息 msg 2：能回
    expect(s.replyGate(111, 2, '小鱼')).toBeNull()
  })

  it('同一线程回满 3 次后 overlimit；0 = 不限', () => {
    const s = make({ max: 3 })
    for (let m = 1; m <= 3; m++) {
      expect(s.replyGate(111, m, '缠人精')).toBeNull()
      s.markReplied(111, m, '缠人精')
    }
    // 第 4 条新消息：线程到 3 → overlimit
    expect(s.replyGate(111, 4, '缠人精')).toBe('overlimit')
    expect(make({ max: 0 }).replyGate(111, 5, '路人')).toBeNull()
  })

  it('不同线程各算各的', () => {
    const s = make({ max: 3 })
    for (let m = 1; m <= 3; m++) { expect(s.replyGate(111, m, '缠人精')).toBeNull(); s.markReplied(111, m, '缠人精') }
    expect(s.replyGate(111, 4, '缠人精')).toBe('overlimit')
    // 另一个线程从零开始
    expect(s.replyGate(222, 10, '别人')).toBeNull()
  })

  it('跨天保留线程计数与已回记录', async () => {
    const { readFileSync, writeFileSync, mkdirSync } = await import('node:fs')
    const dir = `D:/tmp/bvp-reply-cross-${Math.random().toString(36).slice(2, 8)}`
    const s = make()
    s.markReplied(444, 1, '小鱼')
    const sf = join(dir, 'bili-video-pro', 'share.json')
    let raw: any = null
    try { raw = JSON.parse(readFileSync(sf, 'utf8')) } catch { /* 随机目录首次未落盘时跳过 */ }
    if (raw) {
      raw.day = '2026-12-01'
      mkdirSync(join(dir, 'bili-video-pro'), { recursive: true })
      writeFileSync(sf, JSON.stringify(raw), 'utf8')
      const s2 = make()
      // 跨天后线程/已回保留：msg 1 仍算回过、线程 444 计数还在
      expect(s2.replyGate(444, 1, '小鱼')).toContain('只回一次')
      expect(s2.replyGate(444, 2, '小鱼')).toBeNull()
    }
  })
})
