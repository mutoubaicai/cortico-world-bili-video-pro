import { describe, expect, it } from 'vitest'
import type { Cookie } from 'puppeteer-core'
import { cookieHeaderFor, httpRead } from '../src/http-read.ts'
import { downloadImages, imageFailureText, ImageFetchError } from '../src/images.ts'

/** 只认一个地址的假 fetch：记下每次请求的头，按顺序回响应。 */
const fakeFetch = (responses: Array<Response | ((init: RequestInit) => Response)>) => {
  const calls: Array<{ url: string; init: RequestInit }> = []
  let i = 0
  const f = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    calls.push({ url: String(input), init: init ?? {} })
    const next = responses[Math.min(i, responses.length - 1)]
    i += 1
    if (!next) throw new Error('no response')
    return typeof next === 'function' ? next(init ?? {}) : next
  }
  return { calls, fetch: f as unknown as typeof fetch }
}

const html = (body: string, title = '测试页') => new Response(
  `<!doctype html><html><head><title>${title}</title><meta property="og:title" content="${title}"></head><body>${body}</body></html>`,
  { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } },
)

const longText = '这是一段正文，'.repeat(40)

describe('httpRead 后台读', () => {
  it('抽正文时去掉导航、脚本和页脚，保留段落和列表', async () => {
    const { fetch } = fakeFetch([html(`
      <nav>首页 分类 登录</nav>
      <article><h1>真正的标题</h1><p>${longText}</p><ul><li>第一点</li><li>第二点</li></ul>
      <table><tr><td>姓名</td><td>年龄</td></tr></table></article>
      <script>window.secret = '不要这段'</script>
      <footer>版权所有</footer>
    `)])
    const d = await httpRead('https://1.1.1.1/a', { maxChars: 8000, timeoutMs: 5000, fetchImpl: fetch })
    expect(d.ok).toBe(true)
    expect(d.status).toBe(200)
    expect(d.title).toBe('测试页')
    expect(d.text).toContain('真正的标题')
    expect(d.text).toContain('第一点')
    expect(d.text).toContain('| 姓名 | 年龄')
    expect(d.text).not.toContain('首页 分类')
    expect(d.text).not.toContain('不要这段')
    expect(d.text).not.toContain('版权所有')
  })

  it('403 + 百度安全验证 判成要登录', async () => {
    const { fetch } = fakeFetch([new Response(
      '<html><head><title>百度安全验证</title></head><body><p>请完成安全验证</p></body></html>',
      { status: 403, headers: { 'content-type': 'text/html; charset=utf-8' } },
    )])
    const d = await httpRead('https://1.1.1.1/tieba', { maxChars: 8000, timeoutMs: 5000, fetchImpl: fetch })
    expect(d.ok).toBe(false)
    expect(d.status).toBe(403)
    expect(d.needLogin).toBe(true)
    expect(d.reason).toContain('登录')
  })

  it('正文太少判成需要 JS', async () => {
    const { fetch } = fakeFetch([html('<div id="app"></div><script>render()</script>')])
    const d = await httpRead('https://1.1.1.1/spa', { maxChars: 8000, timeoutMs: 5000, fetchImpl: fetch })
    expect(d.ok).toBe(false)
    expect(d.needsJs).toBe(true)
    expect(d.reason).toContain('JavaScript')
  })

  it('带 cookie 请求，并按 maxChars 截断', async () => {
    const { calls, fetch } = fakeFetch([html(`<article><p>${longText}</p></article>`)])
    const d = await httpRead('https://1.1.1.1/a', { maxChars: 200, timeoutMs: 5000, cookies: 'SESSDATA=abc; bili_jct=xyz', fetchImpl: fetch })
    expect(d.ok).toBe(true)
    expect(calls[0]?.init.headers).toMatchObject({ Cookie: 'SESSDATA=abc; bili_jct=xyz' })
    expect(Array.from(d.text)).toHaveLength(200)
  })

  it('跳转到另一个站时不再带原来的 cookie', async () => {
    const { calls, fetch } = fakeFetch([
      new Response(null, { status: 302, headers: { location: 'https://8.8.8.8/next' } }),
      html(`<article><p>${longText}</p></article>`),
    ])
    const d = await httpRead('https://1.1.1.1/a', { maxChars: 8000, timeoutMs: 5000, cookies: 'a=1', fetchImpl: fetch })
    expect(d.ok).toBe(true)
    expect(d.url).toBe('https://8.8.8.8/next')
    expect(calls).toHaveLength(2)
    expect(calls[0]?.init.headers).toMatchObject({ Cookie: 'a=1' })
    expect((calls[1]?.init.headers as Record<string, string>).Cookie).toBeUndefined()
  })

  it('拒绝跳到内网地址', async () => {
    const { fetch } = fakeFetch([
      new Response(null, { status: 302, headers: { location: 'http://127.0.0.1/secret' } }),
    ])
    const d = await httpRead('https://1.1.1.1/a', { maxChars: 8000, timeoutMs: 5000, fetchImpl: fetch })
    expect(d.ok).toBe(false)
    expect(d.reason).toContain('内网')
  })

  it('把超时换成一句人话', async () => {
    const f = (async () => {
      const err = new Error('This operation was aborted')
      err.name = 'AbortError'
      throw err
    }) as unknown as typeof fetch
    const d = await httpRead('https://1.1.1.1/slow', { maxChars: 8000, timeoutMs: 1000, fetchImpl: f })
    expect(d.ok).toBe(false)
    expect(d.reason).toContain('1 秒')
  })
})

describe('httpRead 抽正文里的图', () => {
  it('og:image 在前，正文 <img> 按出现顺序，重复只留第一次', async () => {
    const page = `<!doctype html><html><head><title>带图页</title>
      <meta property="og:image" content="https://img.example.com/hero.jpg"></head>
      <body><article><h1>标题</h1><p>${longText}</p>
      <img src="https://img.example.com/a.png" alt="图 A">
      <img src="https://img.example.com/a.png">
      <img src="/local.png" alt="本地图">
      </article></body></html>`
    const { fetch } = fakeFetch([new Response(page, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } })])
    const d = await httpRead('https://1.1.1.1/post/1', { maxChars: 8000, timeoutMs: 5000, fetchImpl: fetch })
    expect(d.images?.map((image) => image.url)).toEqual([
      'https://img.example.com/hero.jpg',
      'https://img.example.com/a.png',
      'https://1.1.1.1/local.png',
    ])
    expect(d.images?.[1]?.alt).toBe('图 A')
  })

  it('跳过 data:、1px 占位、图标和 logo', async () => {
    const page = html(`<article><p>${longText}</p>
      <img src="data:image/gif;base64,R0lGODlhAQABAAAAACw=" width="1" height="1">
      <img src="https://img.example.com/spacer.gif" width="1" height="1">
      <img src="https://img.example.com/icons/share.png">
      <img src="https://static.example.com/logo.svg">
      <img src="https://img.example.com/photo.jpg" alt="真图">
    </article>`)
    const { fetch } = fakeFetch([page])
    const d = await httpRead('https://1.1.1.1/a', { maxChars: 8000, timeoutMs: 5000, fetchImpl: fetch })
    expect(d.images?.map((image) => image.url)).toEqual(['https://img.example.com/photo.jpg'])
  })

  it('候选图最多 12 个', async () => {
    const imgs = Array.from({ length: 20 }, (_, i) => `<img src="https://img.example.com/${i}.jpg">`).join('')
    const { fetch } = fakeFetch([html(`<article><p>${longText}</p>${imgs}</article>`)])
    const d = await httpRead('https://1.1.1.1/a', { maxChars: 8000, timeoutMs: 5000, fetchImpl: fetch })
    expect(d.images).toHaveLength(12)
  })
})

describe('downloadImages 取图', () => {
  const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0])

  it('maxImages 生效：12 个候选只取前 3 张', async () => {
    // 每次都给一个新的 Response：body 只能读一次
    let calls = 0
    const png = async () => { calls += 1; return new Response(PNG, { headers: { 'content-type': 'image/png' } }) }
    const list = Array.from({ length: 12 }, (_, i) => ({ url: `https://1.1.1.1/${i}.png` }))
    const got = await downloadImages(list, {
      maxImages: 3, maxImageBytes: 1024 * 1024, timeoutMs: 3000, fetchImpl: png as unknown as typeof fetch,
    })
    expect(got.picked).toHaveLength(3)
    expect(got.picked.map((image) => image.url)).toEqual(['https://1.1.1.1/0.png', 'https://1.1.1.1/1.png', 'https://1.1.1.1/2.png'])
    expect(calls).toBe(3)
    expect(got.bytes).toBe(PNG.byteLength * 3)
  })

  it('超过单张上限的跳过，后面的照取', async () => {
    const big = new Response(PNG, { headers: { 'content-type': 'image/png', 'content-length': '900000' } })
    const small = new Response(PNG, { headers: { 'content-type': 'image/png' } })
    const { fetch } = fakeFetch([big, small])
    const got = await downloadImages(
      [{ url: 'https://1.1.1.1/big.png' }, { url: 'https://1.1.1.1/ok.png', alt: '小图' }],
      { maxImages: 2, maxImageBytes: 1000, timeoutMs: 3000, fetchImpl: fetch },
    )
    expect(got.picked.map((image) => image.url)).toEqual(['https://1.1.1.1/ok.png'])
    expect(got.misses).toEqual([{ index: 1, url: 'https://1.1.1.1/big.png', alt: undefined, reason: '太大' }])
  })

  it('content-type 说图片但内容是 HTML 的不收', async () => {
    const { fetch } = fakeFetch([new Response('<html>404</html>', { headers: { 'content-type': 'image/png' } })])
    const got = await downloadImages([{ url: 'https://1.1.1.1/fake.png' }], {
      maxImages: 1, maxImageBytes: 1024 * 1024, timeoutMs: 3000, fetchImpl: fetch,
    })
    expect(got.picked).toHaveLength(0)
    expect(got.misses[0]?.reason).toBe('不是图片')
  })

  it('网络失败说「连不上」，不是异常', async () => {
    const boom = (async () => { throw new TypeError('fetch failed') }) as unknown as typeof fetch
    const got = await downloadImages([{ url: 'https://1.1.1.1/x.png' }], {
      maxImages: 1, maxImageBytes: 1024 * 1024, timeoutMs: 3000, fetchImpl: boom,
    })
    expect(got.picked).toHaveLength(0)
    expect(got.misses[0]?.reason).toBe('连不上')
    expect(imageFailureText(new ImageFetchError('timeout', 'x'))).toBe('超时')
  })
})

describe('cookieHeaderFor', () => {
  const cookie = (patch: Partial<Cookie>): Cookie => ({
    name: 'a', value: '1', domain: 'example.com', path: '/', secure: false, httpOnly: false,
    ...patch,
  } as Cookie)

  it('按域名、路径、secure 和过期时间筛', () => {
    const list = [
      cookie({ name: 'host', domain: 'example.com' }),
      cookie({ name: 'sub', domain: '.example.com' }),
      cookie({ name: 'other', domain: 'other.com' }),
      cookie({ name: 'path', domain: 'example.com', path: '/docs' }),
      cookie({ name: 'secure', domain: 'example.com', secure: true }),
      cookie({ name: 'old', domain: 'example.com', expires: 1 }),
    ]
    const https = cookieHeaderFor(list, 'https://example.com/docs/a').split('; ')
    expect(https).toHaveLength(4)
    expect(https).toContain('host=1')
    expect(https).toContain('sub=1')
    expect(https).toContain('path=1')
    expect(https).toContain('secure=1')
    expect(https).not.toContain('other=1')
    expect(https).not.toContain('old=1')

    const http = cookieHeaderFor(list, 'http://example.com/docs/a').split('; ')
    expect(http).toHaveLength(3)
    expect(http).not.toContain('secure=1')

    // host-only cookie 不发给子域；带前导点的域 cookie 才发给子域
    expect(cookieHeaderFor(list, 'https://www.example.com/')).toBe('sub=1')
    expect(cookieHeaderFor(list, 'https://example.com/')).toBe('host=1; sub=1; secure=1')
  })
})
