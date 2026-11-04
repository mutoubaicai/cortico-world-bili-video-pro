import { afterEach, describe, expect, it, vi } from 'vitest'
import { BiliVideoProWorld } from '../src/world.ts'
import { BILI_VIDEO_PRO_DEFAULTS } from '../src/config.ts'

const longHtml = `<!doctype html><html><head><title>后台读到的文章</title></head><body>
<article><p>${'这是一段足够长的正文，用来证明后台读取能直接返回结果。'.repeat(12)}</p></article>
</body></html>`

const imageHtml = `<!doctype html><html><head><title>带图的文章</title><meta property="og:image" content="https://1.1.1.1/hero.png"></head><body>
<article><p>${'这是一段足够长的正文。'.repeat(30)}</p>
<img src="https://1.1.1.1/photo-1.png" alt="第一张">
<img src="https://1.1.1.1/photo-2.png" alt="第二张">
</article></body></html>`

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0])

const makeWorld = (patch?: (cfg: typeof BILI_VIDEO_PRO_DEFAULTS) => void) => {
  const cfg = structuredClone(BILI_VIDEO_PRO_DEFAULTS)
  cfg.logs.enabled = false
  patch?.(cfg)
  const world = new BiliVideoProWorld({ cfg, timezone: 'Asia/Shanghai', dataDir: 'D:/tmp/bvp-read-flow-test' })
  const events: Array<Record<string, unknown>> = []
  ;(world as unknown as { host: unknown }).host = {
    pushEvent: async (event: Record<string, unknown>) => { events.push(event); return event },
  }
  return { world, events }
}

interface ReadOutcome {
  text: string
  failed?: true
  blobs?: Array<{ bytes: Uint8Array; mime: string; name?: string; fallbackText: string }>
}

  const read = (world: BiliVideoProWorld, url: string, extra: { media?: string } = {}) =>
    (world as unknown as { readPageTool: (a: { url: string; media?: string }) => Promise<ReadOutcome> })
      .readPageTool({ url, ...extra })
afterEach(() => { vi.unstubAllGlobals() })

describe('bvp_read_page 的完整读页流程', () => {
  it('后台读成功时不开浏览器、不提醒主人', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(longHtml, {
      status: 200,
      headers: { 'content-type': 'text/html; charset=utf-8' },
    })))
    const { world, events } = makeWorld()
    const out = await read(world, 'https://1.1.1.1/article')
    expect(out.failed).toBeUndefined()
    expect(out.text).toContain('后台读到的文章')
    expect(out.text).toContain('后台读取能直接返回结果')
    expect(events).toHaveLength(0)
  })

  it('后台被 403 拦住、窗口没开时，不弹窗，推事件请她提醒主人', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('百度安全验证', {
      status: 403,
      headers: { 'content-type': 'text/html; charset=utf-8' },
    })))
    const { world, events } = makeWorld()
    const out = await read(world, 'https://1.1.1.1/tieba')
    expect(out.failed).toBe(true)
    expect(out.text).toContain('没读到')
    expect(out.text).toContain('已经推了一条提醒给你')
    expect(events).toHaveLength(1)
    const event = events[0] as { type: string; text: string }
    expect(event.type).toBe('bili-video-pro.read-page')
    expect(event.text).toContain('去跟主人说一句')
    expect(event.text).toContain('不要贴链接')
    expect(event.text).toContain('不要猜网页内容')
  })

  it('同一个地址十分钟内只提醒一次', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('百度安全验证', { status: 403 })))
    const { world, events } = makeWorld()
    await read(world, 'https://1.1.1.1/tieba')
    const again = await read(world, 'https://1.1.1.1/tieba')
    expect(events).toHaveLength(1)
    expect(again.text).toContain('刚刚已经跟主人说过了')
  })
})

describe('bvp_read_page 取页面里的图', () => {
  const pageFetch = (count?: { n: number }) => vi.fn(async () => {
    if (count) count.n += 1
    return new Response(imageHtml, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } })
  })

  it('成功时把图作为 blobs 附上，回执写清张数、alt 和来源', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.startsWith('https://1.1.1.1/hero.png')) {
        return new Response(PNG, { headers: { 'content-type': 'image/png' } })
      }
      if (url.includes('photo-')) {
        return new Response(PNG, { headers: { 'content-type': 'image/png' } })
      }
      return new Response(imageHtml, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } })
    })
    vi.stubGlobal('fetch', fetchMock)
    const { world } = makeWorld()
    const out = await read(world, 'https://1.1.1.1/post', { media: 'images' })
    expect(out.failed).toBeUndefined()
    expect(out.text).toContain('带图的文章')
    expect(out.text).toContain('（附 3 张图）')
    expect(out.text).toContain('第一张')
    expect(out.text).toContain('https://1.1.1.1/photo-1.png')
    expect(out.blobs?.map((blob) => blob.name)).toEqual(['web-image-1', 'web-image-2', 'web-image-3'])
    expect(out.blobs?.every((blob) => blob.mime === 'image/png')).toBe(true)
  })

  it('默认只给正文：不下载图，只报个数和怎么要', async () => {
    const count = { n: 0 }
    vi.stubGlobal('fetch', pageFetch(count))
    const { world } = makeWorld()
    const out = await read(world, 'https://1.1.1.1/post')
    expect(out.failed).toBeUndefined()
    expect(count.n).toBe(1) // 只有读页那一次请求，图一张都没下
    expect(out.blobs).toBeUndefined()
    expect(out.text).toContain('张图')
    expect(out.text).toContain('media: "images"')
  })

  it('全部取不到也不影响正文，并逐张说原因', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).startsWith('https://1.1.1.1/')) {
        if (String(input).endsWith('/post')) {
          return new Response(imageHtml, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } })
        }
        throw new TypeError('fetch failed')
      }
      return new Response(imageHtml, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } })
    })
    vi.stubGlobal('fetch', fetchMock)
    const { world } = makeWorld()
    const out = await read(world, 'https://1.1.1.1/post', { media: 'images' })
    expect(out.failed).toBeUndefined()
    expect(out.text).toContain('带图的文章')
    expect(out.text).toContain('（网页里有图，但一张也没取到）')
    expect(out.text).toContain('第 1 张取不到（连不上）')
    expect(out.blobs).toBeUndefined()
  })
})
