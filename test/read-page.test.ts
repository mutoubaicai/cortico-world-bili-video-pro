import { describe, expect, it } from 'vitest'
import { isPublicAddress, PageReadError, readPage, resolveUseLogin, validatePublicUrl, type BrowserRef } from '../src/read-page.ts'

const kindOf = (run: () => unknown): string => {
  try {
    run()
    return 'ok'
  } catch (err) {
    return err instanceof PageReadError ? err.kind : `unexpected:${String(err)}`
  }
}

/** 记下调了哪个方法的最小假浏览器：读页只要一个页签、一个上下文。 */
const fakeBrowser = () => {
  const calls: string[] = []
  const page = {
    setDefaultTimeout: () => {},
    setDefaultNavigationTimeout: () => {},
    setRequestInterception: async () => {},
    on: () => {},
    mainFrame: () => ({}),
    goto: async () => ({ status: () => 200 }),
    waitForSelector: async () => null,
    waitForNetworkIdle: async () => {},
    url: () => 'https://1.1.1.1/',
    evaluate: async () => ({ title: '假页面', text: '正文'.repeat(80), bytes: 240 }),
    isClosed: () => false,
    close: async () => { calls.push('page.close') },
  }
  const context = {
    newPage: async () => page,
    close: async () => { calls.push('context.close') },
  }
  const browser = {
    createBrowserContext: async () => { calls.push('createBrowserContext'); return context },
    defaultBrowserContext: async () => { calls.push('defaultBrowserContext'); return context },
  }
  return { calls, browser: browser as unknown as BrowserRef }
}

describe('validatePublicUrl', () => {
  it('accepts plain public http(s) pages', () => {
    expect(validatePublicUrl('https://example.com/a?b=1#c').href).toBe('https://example.com/a?b=1#c')
    expect(validatePublicUrl('http://news.ycombinator.com/').hostname).toBe('news.ycombinator.com')
    // 公网 IP 直连也是公网地址，照读
    expect(validatePublicUrl('https://1.1.1.1/').hostname).toBe('1.1.1.1')
  })

  it('refuses non-http schemes', () => {
    expect(kindOf(() => validatePublicUrl('file:///C:/Windows/win.ini'))).toBe('protocol_error')
    expect(kindOf(() => validatePublicUrl('data:text/html,<p>x</p>'))).toBe('protocol_error')
    expect(kindOf(() => validatePublicUrl('javascript:alert(1)'))).toBe('protocol_error')
  })

  it('refuses local names and private addresses', () => {
    for (const url of [
      'http://localhost:8080/',
      'http://localhost./',
      'http://machine.local/',
      'http://router.lan/',
      'http://intranet/',
      'http://127.0.0.1/',
      'http://10.1.2.3/',
      'http://172.16.0.1/',
      'http://172.31.255.255/',
      'http://192.168.0.1/',
      'http://169.254.169.254/latest/meta-data/',
      'http://[::1]/',
      'http://[fc00::1]/',
      'http://[fe80::1]/',
      'http://0.0.0.0/',
    ]) {
      expect(kindOf(() => validatePublicUrl(url)), url).toBe('address_denied')
    }
  })

  it('refuses credentials in the address', () => {
    expect(kindOf(() => validatePublicUrl('https://user:pass@example.com/'))).toBe('address_denied')
  })

  it('refuses garbage', () => {
    expect(kindOf(() => validatePublicUrl(''))).toBe('invalid_input')
    expect(kindOf(() => validatePublicUrl('example.com'))).toBe('invalid_input')
    expect(kindOf(() => validatePublicUrl(`https://example.com/${'a'.repeat(9000)}`))).toBe('invalid_input')
  })
})

describe('isPublicAddress', () => {
  it('lets public unicast through', () => {
    for (const ip of ['8.8.8.8', '1.1.1.1', '203.0.114.7', '2001:4860:4860::8888', '2606:4700::1111']) {
      expect(isPublicAddress(ip), ip).toBe(true)
    }
  })

  it('blocks private, loopback, link-local and reserved ranges', () => {
    for (const ip of [
      '0.0.0.0',
      '10.0.0.1',
      '100.64.0.1',
      '127.0.0.1',
      '169.254.169.254',
      '172.16.0.1',
      '172.31.1.1',
      '192.168.1.1',
      '192.0.2.1',
      '198.18.0.1',
      '198.51.100.7',
      '203.0.113.9',
      '224.0.0.1',
      '255.255.255.255',
      '::',
      '::1',
      'fc00::1',
      'fd12:3456::1',
      'fe80::1',
      'ff02::1',
      '2001:db8::1',
      '100::1',
    ]) {
      expect(isPublicAddress(ip), ip).toBe(false)
    }
  })

  it('reads the embedded IPv4 of mapped and NAT64 addresses', () => {
    expect(isPublicAddress('::ffff:10.0.0.1')).toBe(false)
    expect(isPublicAddress('::ffff:8.8.8.8')).toBe(true)
    expect(isPublicAddress('[::1]')).toBe(false)
    expect(isPublicAddress('64:ff9b::7f00:1')).toBe(false)
  })

  it('refuses things that are not addresses', () => {
    expect(isPublicAddress('example.com')).toBe(false)
    expect(isPublicAddress('')).toBe(false)
    expect(isPublicAddress('999.1.1.1')).toBe(false)
  })
})

describe('readPage 读页用的上下文', () => {
  const read = (useLogin?: boolean) => {
    const { calls, browser } = fakeBrowser()
    const run = readPage(browser, 'https://1.1.1.1/', { maxChars: 8000, timeoutMs: 5000, useLogin })
    return { calls, run }
  }

  it('useLogin 关着时开一个独立的隐身上下文，读完连上下文一起关', async () => {
    const { calls, run } = read(false)
    const digest = await run
    expect(digest.title).toBe('假页面')
    expect(calls).toContain('createBrowserContext')
    expect(calls).not.toContain('defaultBrowserContext')
    expect(calls).toEqual(['createBrowserContext', 'page.close', 'context.close'])
  })

  it('useLogin 开着时借默认上下文', async () => {
    const { calls, run } = read(true)
    await run
    expect(calls).toContain('defaultBrowserContext')
    expect(calls).not.toContain('createBrowserContext')
  })

  it('单次参数 asLogin 覆盖配置：配置关着也能带登录态读', async () => {
    expect(resolveUseLogin(false, true)).toBe(true)
    expect(resolveUseLogin(false, undefined)).toBe(false)
    expect(resolveUseLogin(true, false)).toBe(false)
    expect(resolveUseLogin(undefined, undefined)).toBe(false)
    // 和工具那条路径一样：配置 false + 单次 true
    const { calls, run } = read(resolveUseLogin(false, true))
    await run
    expect(calls).toContain('defaultBrowserContext')
  })

  it('useLogin 开着时只关自己那个页签，绝不关默认上下文', async () => {
    const { calls, run } = read(true)
    await run
    expect(calls).toContain('page.close')
    expect(calls).not.toContain('context.close')
  })
})

describe('readPage 浏览器路径的图', () => {
  const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xd9])

  /** 只重写 evaluate / screenshot 的假页；其余和上面那只一样。 */
  const pageWith = (patch: Record<string, unknown>, calls: string[] = []) => {
    const page = {
      setDefaultTimeout: () => {},
      setDefaultNavigationTimeout: () => {},
      setRequestInterception: async () => {},
      on: () => {},
      mainFrame: () => ({}),
      goto: async () => ({ status: () => 200 }),
      waitForSelector: async () => null,
      waitForNetworkIdle: async () => {},
      url: () => 'https://1.1.1.1/video',
      evaluate: async () => ({ title: '有视频的页面', text: '正文'.repeat(80), bytes: 240, images: 2, pageImages: 2, video: null }),
      screenshot: async (opts?: { clip?: unknown }) => { calls.push(opts?.clip ? 'video-shot' : 'screen-shot'); return JPEG },
      isClosed: () => false,
      close: async () => {},
      ...patch,
    }
    const browser = {
      createBrowserContext: async () => ({ newPage: async () => page, close: async () => {} }),
    }
    return browser as unknown as BrowserRef
  }

  it('有 <video> 且没有 poster 时截视频元素，frame 图少再补一张首屏', async () => {
    const calls: string[] = []
    const browser = pageWith({
      evaluate: async () => ({
        title: '有视频的页面', text: '正文'.repeat(80), bytes: 240, images: 0, pageImages: 2,
        video: { poster: '', x: 10, y: 20, width: 640, height: 360 },
      }),
    }, calls)
    const digest = await readPage(browser, 'https://1.1.1.1/video', { maxChars: 8000, timeoutMs: 5000 })
    expect(calls).toEqual(['video-shot', 'screen-shot'])
    expect(digest.hasVideo).toBe(true)
    expect(digest.videoCover).toBe(true)
    expect(digest.screenShot).toBe(true)
    expect(digest.blobs?.map((blob) => blob.name)).toEqual(['web-video-cover', 'web-screen'])
    expect(digest.blobs?.every((blob) => blob.mime === 'image/jpeg')).toBe(true)
  })

  it('wantImages=false 时一张也不截', async () => {
    const calls: string[] = []
    const browser = pageWith({
      evaluate: async () => ({
        title: '有视频的页面', text: '正文'.repeat(80), bytes: 240, images: 0, pageImages: 3,
        video: { poster: '', x: 10, y: 20, width: 640, height: 360 },
      }),
    }, calls)
    const digest = await readPage(browser, 'https://1.1.1.1/video', { maxChars: 8000, timeoutMs: 5000, wantImages: false })
    expect(calls).toEqual([])
    expect(digest.blobs).toBeUndefined()
    expect(digest.screenShot).toBeUndefined()
  })

  it('正文里的图够多就不截首屏', async () => {
    const calls: string[] = []
    const browser = pageWith({
      evaluate: async () => ({
        title: '有视频的页面', text: '正文'.repeat(80), bytes: 240, images: 3, pageImages: 9,
        video: { poster: '', width: 0, height: 0 },
      }),
    }, calls)
    const digest = await readPage(browser, 'https://1.1.1.1/video', { maxChars: 8000, timeoutMs: 5000 })
    // 视频太小时截不到封面，也不该硬塞一张乱七八糟的图
    expect(digest.videoCover).toBeUndefined()
    expect(digest.screenShot).toBeUndefined()
    expect(calls).toEqual([])
  })
})
