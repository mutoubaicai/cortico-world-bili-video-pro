import { describe, expect, it } from 'vitest'
import { filterDmEntries } from '../src/dm.ts'

/**
 * 2026-12-01（用户反馈 William3212）：应援团/群聊会话曾被当成用户私信主动回复。
 * 直接测 dm.ts 导出的过滤纯函数（原始 B 站字段名）：
 *   - session_type != 1（群/应援团）→ 不留
 *   - talker_id > 1e12（虚拟大数段）→ 不留
 *   - last_msg.msg_type > 10（群消息类）→ 不留
 *   - system_msg_type > 0（系统通知）→ 留但标 system
 *   - 正常个人私信 → 留
 */

const entry = (o: Record<string, unknown>) => o

describe('应援团/群聊不当成个人私信（filterDmEntries）', () => {
  it('正常个人私信留下，群聊三类特征都被过滤', () => {
    const out = filterDmEntries([
      entry({ talker_id: 123, session_type: 1, unread_count: 1, system_msg_type: 0,
        last_msg: { timestamp: 1700000100, msg_type: 1, content: JSON.stringify({ prompt: '在吗' }) } }),
      // 应援团：虚拟大数 talker_id
      entry({ talker_id: 844424930131964, session_type: 1, unread_count: 3,
        last_msg: { timestamp: 1700000200, msg_type: 1, content: '{}' } }),
      // 群聊：session_type=2
      entry({ talker_id: 456, session_type: 2, unread_count: 1,
        last_msg: { timestamp: 1700000300, msg_type: 1, content: '{}' } }),
      // 群消息类型 msg_type=11
      entry({ talker_id: 789, session_type: 1, unread_count: 1,
        last_msg: { timestamp: 1700000400, msg_type: 11, content: '{}' } }),
    ])
    expect(out).toHaveLength(1)
    expect(out[0]!.talkerId).toBe(123)
    expect(out[0]!.system).toBe(false)
  })

  it('系统通知标 system；无文字私信给占位', () => {
    const out = filterDmEntries([
      entry({ talker_id: 1, session_type: 1, unread_count: 1, system_msg_type: 4,
        last_msg: { timestamp: 1700000200, msg_type: 1, content: '{}' } }),
      entry({ talker_id: 234, session_type: 1, unread_count: 0,
        last_msg: { timestamp: 1700000150, msg_type: 2, content: '{}' } }),
    ])
    expect(out).toHaveLength(2)
    expect(out.find((s) => s.talkerId === 1)?.system).toBe(true)
    // msg_type=2 是图片消息，textOf 给「[图片]」占位
    expect(out.find((s) => s.talkerId === 234)?.lastText).toBe('[图片]')
  })

  it('乱序输入按 lastAt 倒序排', () => {
    const out = filterDmEntries([
      entry({ talker_id: 1, session_type: 1, last_msg: { timestamp: 100, msg_type: 1, content: '{}' } }),
      entry({ talker_id: 2, session_type: 1, last_msg: { timestamp: 300, msg_type: 1, content: '{}' } }),
      entry({ talker_id: 3, session_type: 1, last_msg: { timestamp: 200, msg_type: 1, content: '{}' } }),
    ])
    expect(out.map((s) => s.talkerId)).toEqual([2, 3, 1])
  })
})
