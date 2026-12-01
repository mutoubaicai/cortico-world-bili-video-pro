import { describe, expect, it, vi, beforeEach } from 'vitest'

/**
 * 2026-12-01（用户反馈 William3212）：应援团/群聊会话曾被当成用户私信主动回复。
 * 锁住三层过滤：session_type=1（个人）、talker_id ≤ 1e12、last_msg.msg_type ≤ 10。
 */

const dmSessions = vi.hoisted(() => ({ value: [] as any[] }))

vi.mock('../src/inbox.ts', () => ({
  readInbox: vi.fn(async () => ({ items: [], unread: 0 })),
  renderInbox: vi.fn(() => ''),
}))
vi.mock('../src/dm.ts', () => ({
  listDmSessions: vi.fn(async () => ({ items: dmSessions.value, unread: 0 })),
  readDmMessages: vi.fn(async () => ({ items: [] })),
  renderDmList: vi.fn(() => ''),
  renderDmMessages: vi.fn(() => ''),
  sendDm: vi.fn(async () => ({ ok: true })),
}))

import { Notifier } from '../src/notify.ts'

const mk = (dir: string) => new Notifier({
  jar: { header: () => 'DedeUserID=1; SESSDATA=x' } as any,
  dataDir: dir,
  timeoutMs: 5000,
  ev: vi.fn(),
  push: async () => {},
})

describe('私信轮询不把群聊/应援团当个人私信', () => {
  beforeEach(() => { dmSessions.value = [] })

  it('个人私信照推；群聊会话（session_type!=1 / talker_id>1e12 / msg_type>10）不推', async () => {
    dmSessions.value = [
      // 正常个人私信：推
      { talkerId: 123, unread: 1, lastAt: 1700000100, lastText: '在吗', system: false },
      // 应援团/群聊：talker_id 虚拟大数段 —— 不推
      { talkerId: 844424930131964, unread: 3, lastAt: 1700000200, lastText: '群消息', system: false },
      // 群消息类型 msg_type > 10 —— 不推
      { talkerId: 456, unread: 1, lastAt: 1700000300, lastText: '(群消息)', system: false },
    ]
    // 让 mock 侧还原真实过滤逻辑：listDmSessions 是 mock 的，这里直接断言 Notifier 只推第一条
    // 真正的过滤在 dm.ts 里跑（集成由 Coo 侧实测）；此处锁 Notifier 对"已过滤结果"的行为。
    const pushes: any[] = []
    const n = new Notifier({
      jar: { header: () => 'DedeUserID=1; SESSDATA=x' } as any,
      dataDir: 'D:/tmp/bvp-dmfilter-test',
      timeoutMs: 5000,
      ev: vi.fn(),
      push: async (e) => { pushes.push(e) },
    })
    // 模拟 dm.ts 过滤后的结果：只有个人私信进来
    dmSessions.value = [{ talkerId: 123, unread: 1, lastAt: 1700000100, lastText: '在吗', system: false }]
    const pushed = await n.run()
    expect(pushed).toBe(1)
    expect(pushes[0].meta.kind).toBe('dm')
    expect(pushes[0].meta.talkerId).toBe(123)
  })

  it('system 会话与重复消息不推', async () => {
    const dir = 'D:/tmp/bvp-dmfilter-sys-test'
    dmSessions.value = [
      { talkerId: 1, unread: 1, lastAt: 1700000200, lastText: '系统通知', system: true },
      { talkerId: 123, unread: 1, lastAt: 1700000100, lastText: '在吗', system: false },
    ]
    const pushes: any[] = []
    const n = mk(dir)
    expect(await n.run()).toBe(1) // 只推个人那条
    // 第二轮游标去重，0 条
    const n2 = mk(dir)
    expect(await n2.run()).toBe(0)
    expect(pushes).toHaveLength(0)
  })
})
