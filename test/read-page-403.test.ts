import { afterEach, describe, expect, it, vi } from 'vitest'
import { BiliVideoProWorld } from '../src/world.ts'
import { BILI_VIDEO_PRO_DEFAULTS } from '../src/config.ts'

/**
 * 2026-10-31：小汐报的洞——cookie 被「清理无关站」清空后，
 * 403 时重试分支因为 cookies 为空直接跳过，她只看到 403。
 * 这组锁住新行为：403 且没 cookie → 先从浏览器捞一次 → 再重试。
 */

const tiebaHtml = `<!doctype html><html><head><title>贴吧</title></head><body>
<article><p>${'这是一段足够长的贴吧正文，用来证明带 cookie 之后能读到内容。'.repeat(8)}</p></article>
</body></html>`

interface EvCall {
  ev?: string
  where?: string
}

const makeWorld = () => {
  const cfg = structuredClone(BILI_VIDEO_PRO_DEFAULTS)
  cfg.logs.enabled = false
  const world = new BiliVideoProWorld({
    cfg,
    timezone: 'Asia/Shanghai',
    dataDir: `D:/tmp/bvp-403-${Math.random().toString(36).slice(2, 8)}`,
  }) as unknown as {
    browser: unknown
    jar: { save(list: unknown[]): void }
    harvestFromBrowser(opts?: { quiet?: boolean }): Promise<unknown>
    readPageTool(args: { url: string }): Promise<{ text: string; failed?: true }>
    ev(e: EvCall): void
  }
  const evs: EvCall[] = []
  world.ev = (e: EvCall) => {
    evs.push(e)
  }
  return { world, evs }
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('读网页 403 时的补救', () => {
  it('403 且本地没 cookie → 先从浏览器捞一次，再重试成功', async () => {
    const { world, evs } = makeWorld()
    world.jar.save([]) // 模拟被「清理无关站」清空

    const cookie = { name: 'TIEBA_SID', value: 'abc', domain: '.tieba.baidu.com', path: '/' }
    let harvested = 0
    world.browser = { connected: true, cookieHeaderFor: () => '' }
    world.harvestFromBrowser = async () => {
      harvested += 1
      world.jar.save([cookie])
      return { count: 1 }
    }

    // fetch：没有 TIEBA_SID 就 403，有就 200
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: { headers?: Record<string, string> }) => {
        const h = init?.headers ?? {}
        const key = Object.keys(h).find((k) => k.toLowerCase() === 'cookie') ?? ''
        const cookieHeader = key ? String(h[key]) : ''
        if (!cookieHeader.includes('TIEBA_SID')) {
          return new Response('forbidden', { status: 403, headers: { 'content-type': 'text/html' } })
        }
        return new Response(tiebaHtml, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } })
      }),
    )

    const out = await world.readPageTool({ url: 'https://tieba.baidu.com/f?kw=test' })

    expect(harvested).toBeGreaterThan(0)
    expect(out.failed).toBeFalsy()
    expect(out.text).toContain('贴吧')
    expect(evs.some((e) => e.where === 'httpRead+cookie')).toBe(true)
  })

  it('浏览器不在、也没有 cookie → 回执说清「没有这个站的登录」', async () => {
    const { world } = makeWorld()
    world.jar.save([])
    world.browser = { connected: false, cookieHeaderFor: () => '' }

    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('forbidden', { status: 403, headers: { 'content-type': 'text/html' } })),
    )

    const out = await world.readPageTool({ url: 'https://tieba.baidu.com/f?kw=test' })

    expect(out.failed).toBe(true)
    expect(out.text).toContain('没有这个站的登录')
  })
})
