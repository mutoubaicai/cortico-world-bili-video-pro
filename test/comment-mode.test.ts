import { describe, expect, it, vi } from 'vitest'
import { Share } from '../src/share.ts'

/**
 * 2026-11-27：评论三档（off / free / must）锁住 blockReason 的档位判断。
 * dailyComments 是兼容字段，不再作为主档位。
 */
const makeShare = (mode: 'off' | 'free' | 'must') => {
  let cookie = 'DedeUserID=1; bili_jct=csrf-token; SESSDATA=x'
  return new Share({
    cfg: {
      owner: { uid: '' },
      share: { enabled: true, commentMode: mode, dailyComments: 0, mentionOwner: false },
    },
    dataDir: `D:/tmp/bvp-cm-${mode}-${Math.random().toString(36).slice(2, 8)}`,
    cookie: () => cookie,
    log: { info: vi.fn(), warn: vi.fn() },
    ev: vi.fn(),
  })
}

describe('评论三档', () => {
  it('off 档一律挡住评论', () => {
    const s = makeShare('off')
    expect(s.commentMode()).toBe('off')
    expect(s.blockReason()).toMatch(/关着|off/)
  })

  it('free / must 档不挡（有登录态时）', () => {
    for (const mode of ['free', 'must'] as const) {
      const s = makeShare(mode)
      expect(s.commentMode()).toBe(mode)
      expect(s.blockReason()).toBeNull()
    }
  })

})
