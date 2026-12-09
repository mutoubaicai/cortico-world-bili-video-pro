import { describe, expect, it, vi } from 'vitest'
import { Share } from '../src/share.ts'

/**
 * 2026-12-08 用户实测：pending key 是 `BV…#replyN`（面板让人复制的就是它），
 * approve 只认纯 BV 永远"没有待批评论"。锁住前缀匹配行为。
 */

const make = () =>
  new Share({
    cfg: { owner: { uid: '' }, share: { enabled: true, commentMode: 'free', dailyComments: 0, commentMatch: '', commentAskOwner: false, mentionOwner: false } },
    dataDir: `D:/tmp/bvp-approve-${Math.random().toString(36).slice(2, 8)}`,
    cookie: () => 'DedeUserID=1; bili_jct=x; SESSDATA=y',
    log: { info: vi.fn(), warn: vi.fn() },
    ev: vi.fn(),
  })

describe('approve 的 key 匹配（用户实测 bug）', () => {
  it('完整 key（BV…#replyN）精确命中', () => {
    const s = make()
    s.addPending('BV1j1CezQEGQ#reply326508618224', '测试内容')
    const got = s.approve('BV1j1CezQEGQ#reply326508618224')
    expect(got).toBe('测试内容')
    expect(s.pendingList()).toHaveLength(0)
  })

  it('纯 BV 前缀匹配：该视频只有一条待批时命中', () => {
    const s = make()
    s.addPending('BV1j1CezQEGQ#reply326508618224', '测试内容')
    const got = s.approve('BV1j1CezQEGQ')
    expect(got).toBe('测试内容')
    expect(s.pendingList()).toHaveLength(0)
  })

  it('同视频多条待批：纯 BV 不该误命中（返回 null，让主人用完整 key）', () => {
    const s = make()
    s.addPending('BV1j1CezQEGQ#reply111', '第一条')
    s.addPending('BV1j1CezQEGQ#reply222', '第二条')
    expect(s.approve('BV1j1CezQEGQ')).toBeNull()
    // 完整 key 仍能精确命中
    expect(s.approve('BV1j1CezQEGQ#reply111')).toBe('第一条')
  })

  it('没有匹配 → null', () => {
    const s = make()
    s.addPending('BV1j1CezQEGQ#reply111', '内容')
    expect(s.approve('BV9999999999')).toBeNull()
  })
})
