import { describe, expect, it, vi, beforeEach } from 'vitest'
import { join } from 'node:path'

/**
 * 2026-11-27：主动互动提醒的内部测试。
 * mock 掉 inbox/dm 的真实请求，只验证 Notifier 的：
 *  - 新 reply/dm 推 interaction 事件、文案带强引导
 *  - 点赞、系统私信被过滤
 *  - 第二轮同数据不重复（游标去重）
 *  - 没登录态静默跳过
 */

const replyItems = vi.hoisted(() => ({ value: [] as any[] }))
const dmItems = vi.hoisted(() => ({ value: [] as any[] }))

vi.mock('../src/inbox.ts', () => ({
  readInbox: vi.fn(async () => ({ items: replyItems.value, unread: replyItems.value.length })),
  renderInbox: vi.fn(() => ''),
}))
vi.mock('../src/dm.ts', () => ({
  listDmSessions: vi.fn(async () => ({ items: dmItems.value, unread: 0 })),
  readDmMessages: vi.fn(async () => ({ items: [], reason: undefined })),
  renderDmList: vi.fn(() => ''),
  renderDmMessages: vi.fn(() => ''),
  sendDm: vi.fn(async () => ({ ok: true })),
}))

import { Notifier } from '../src/notify.ts'

const makeNotifier = (dir: string, cookie: string, pushes: any[]) => new Notifier({
  jar: { header: () => cookie } as any,
  dataDir: dir,
  timeoutMs: 5000,
  ev: vi.fn(),
  push: async (e) => { pushes.push(e) },
})

const reply = (who: string, text: string, kind: 'reply' | 'at' | 'like' = 'reply', when = 1700000000) => ({
  kind, who, when, text, isReplyToMe: kind === 'reply', link: 'https://www.bilibili.com/video/av1#reply2',
})

describe('Notifier 主动互动提醒', () => {
  beforeEach(() => {
    replyItems.value = []
    dmItems.value = []
  })

  it('新回复和私信推送，点赞和系统私信不推；第二轮不重复', async () => {
    const dir = join('D:/tmp', `bvp-notify-${Math.random().toString(36).slice(2, 8)}`)
    replyItems.value = [
      reply('小鱼', '这条我学到了', 'reply'),
      reply('路人', '赞了你', 'like'),
      reply('阿鲸', '你好呀', 'at'),
    ]
    dmItems.value = [
      { talkerId: 123, unread: 1, lastAt: 1700000100, lastText: '在吗', system: false },
      { talkerId: 1, unread: 1, lastAt: 1700000200, lastText: '系统通知', system: true },
    ]
    const pushes: any[] = []
    const n = makeNotifier(dir, 'DedeUserID=1; SESSDATA=x', pushes)

    const first = await n.run()
    expect(first).toBe(3) // reply + at + dm（like 和 system 被过滤）
    expect(pushes).toHaveLength(3)
    expect(pushes.map((e) => e.meta.kind).sort()).toEqual(['at', 'dm', 'reply'])
    expect(pushes.every((e) => e.type === 'bili-video-pro.interaction')).toBe(true)
    expect(pushes[0].text).toContain('大概率要回')
    // 多条时每条文案要带「一共 N 条 / 第 i 条 / 逐条回」，确保鱼一条条回完不漏
    expect(pushes.every((e) => e.text.includes('一共 3 条'))).toBe(true)
    expect(pushes.every((e) => /第 [123] 条/.test(e.text))).toBe(true)
    expect(pushes.every((e) => e.text.includes('每一条都要单独回'))).toBe(true)

    // 同一批数据再跑一轮，游标去重，一条都不推
    const n2 = makeNotifier(dir, 'DedeUserID=1; SESSDATA=x', pushes)
    const second = await n2.run()
    expect(second).toBe(0)
    expect(pushes).toHaveLength(3)
  })

  it('没登录态时静默跳过', async () => {
    const dir = join('D:/tmp', `bvp-notify-${Math.random().toString(36).slice(2, 8)}`)
    replyItems.value = [reply('小鱼', '在')]
    const pushes: any[] = []
    const n = makeNotifier(dir, '', pushes)
    expect(await n.run()).toBe(0)
    expect(pushes).toHaveLength(0)
  })
})
