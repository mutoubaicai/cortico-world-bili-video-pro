import { describe, expect, it, vi } from 'vitest'
import { BiliVideoProWorld } from '../src/world.ts'
import { BILI_VIDEO_PRO_DEFAULTS } from '../src/config.ts'

/**
 * 2026-12-03（issue#4 JohnYuXY）：0.3.2 重构时自主评论分支丢失——
 * bvp_share 不带 root 只执行桌面提醒、comment() 从未被调用，评论发不出去。
 * 锁住：不带 root 必须调 comment()；带 root 走回复闸、不调 comment 的自主路径。
 */

const makeWorld = () => {
  const cfg = structuredClone(BILI_VIDEO_PRO_DEFAULTS)
  cfg.logs.enabled = false
  cfg.share.enabled = true
  cfg.share.commentAskOwner = false
  const world = new BiliVideoProWorld({
    cfg,
    timezone: 'Asia/Shanghai',
    dataDir: `D:/tmp/bvp-share-${Math.random().toString(36).slice(2, 8)}`,
  }) as unknown as {
    share?: { comment: ReturnType<typeof vi.fn>; commentMode: () => string; replyGate: ReturnType<typeof vi.fn>; markReplied: ReturnType<typeof vi.fn> }
    host: unknown
  }
  world.share = {
    comment: vi.fn(async () => '已评论（今天第 1 次）'),
    commentMode: () => 'free',
    replyGate: vi.fn(() => null),
    markReplied: vi.fn(),
  }
  return world
}

describe('bvp_share 自主评论分支（issue#4 回归）', () => {
  it('不带 root：必须调 comment() 并把回执带进 notes', async () => {
    const w = makeWorld()
    const out = await (w as any).shareVideo({ bvid: 'BV1Lr4e64E1G', text: '这条有意思', tell: false })
    expect(w.share!.comment).toHaveBeenCalledTimes(1)
    expect(w.share!.comment.mock.calls[0]![0]).toBe('BV1Lr4e64E1G')
    expect(out.text).toContain('已评论')
    expect(out.text).not.toContain('已在桌面提醒')
  })

  it('带 root：走回复闸后经 comment(root) 发送，但不受自主档位拦截', async () => {
    const w = makeWorld()
    await (w as any).shareVideo({ bvid: 'BV1Lr4e64E1G', text: '接一句', root: 777, replyTo: '小鱼', tell: false })
    expect(w.share!.replyGate).toHaveBeenCalled()
    // root 路径放行后仍调 comment()，但第 6 参（root）带上——区别于自主评论
    expect(w.share!.comment).toHaveBeenCalledTimes(1)
    expect(w.share!.comment.mock.calls[0]![5]).toBe(777)
  })
})
