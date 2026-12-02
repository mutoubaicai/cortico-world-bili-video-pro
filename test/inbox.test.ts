import { afterEach, describe, expect, it, vi } from 'vitest'
import type { CookieJar } from '../src/login.ts'
import { cleanText, readInbox, renderInbox, type InboxItem } from '../src/inbox.ts'

/** 假 jar：只有 header() 会被念到，不碰磁盘。 */
const jarWith = (cookie: string): CookieJar => ({ header: () => cookie }) as unknown as CookieJar

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

interface Routes {
  reply: unknown | (() => Promise<unknown>)
  unread?: unknown
}

/** 按地址分流的假 fetch：reply 走 /msgfeed/reply，其余当 /msgfeed/unread。 */
function stubFetch(routes: Routes): string[] {
  const calls: string[] = []
  vi.stubGlobal('fetch', async (input: unknown) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : String((input as Request).url)
    calls.push(url)
    if (url.includes('/x/msgfeed/reply')) {
      if (typeof routes.reply === 'function') return await (routes.reply as () => Promise<unknown>)()
      return json(routes.reply)
    }
    return json(routes.unread ?? { code: 0, data: { unread: 0 } })
  })
  return calls
}

const entry = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  user: { nickname: '木头白菜', mid: 1234 },
  reply_time: 1_750_000_000,
  item: {
    type: 'reply',
    source_content: '你上次说的那个我也试了',
    title: '视频标题',
    business_id: 170001,
    target_id: 123456,
    root_id: 0,
    native_uri: 'bilibili://video/170001?reply_id=123456',
    ...over,
  },
})

const feed = (items: unknown[], extra: Record<string, unknown> = {}): unknown => ({ code: 0, data: { items, ...extra } })

afterEach(() => vi.unstubAllGlobals())

describe('readInbox', () => {
  it('reads reply items with nickname, time, title and a clickable link', async () => {
    stubFetch({ reply: feed([entry()]), unread: { code: 0, data: { unread: 3 } } })
    const r = await readInbox(jarWith('SESSDATA=abc'), { max: 10, timeoutMs: 2000 })

    expect(r.reason).toBeUndefined()
    expect(r.items).toHaveLength(1)
    const item = r.items[0]!
    expect(item.kind).toBe('reply')
    expect(item.who).toBe('木头白菜')
    expect(item.whoMid).toBe(1234)
    expect(item.when).toBe(1_750_000_000)
    expect(item.title).toBe('视频标题')
    expect(item.link).toBe('https://www.bilibili.com/video/av170001#reply123456')
    expect(item.isReplyToMe).toBe(true)
    expect(r.unread).toBe(3)
  })

  it('cleans emoji markers, html tags and newlines into one line', async () => {
    stubFetch({
      reply: feed([entry({ source_content: '[doge]<b>第一行</b>\n第二行\n\n第三行 [笑哭] &amp; 完' })]),
    })
    const r = await readInbox(jarWith('SESSDATA=abc'), { max: 10, timeoutMs: 2000 })
    expect(r.items[0]!.text).toBe('第一行 第二行 第三行 & 完')
    // cleanText 本身的行为也钉一下
    expect(cleanText('  a\n b  [doge]  ')).toBe('a b')
  })

  it('reads the unread count, and falls back to the feed when the unread call fails', async () => {
    stubFetch({ reply: feed([entry()]), unread: { code: 0, data: { unread: 7 } } })
    expect((await readInbox(jarWith('SESSDATA=abc'), { max: 10, timeoutMs: 2000 })).unread).toBe(7)

    vi.unstubAllGlobals()
    stubFetch({ reply: feed([entry()], { unread: 5 }), unread: { code: -101, message: '账号未登录' } })
    expect((await readInbox(jarWith('SESSDATA=abc'), { max: 10, timeoutMs: 2000 })).unread).toBe(5)
  })

  it('says the login expired when bilibili answers -101', async () => {
    stubFetch({ reply: { code: -101, message: '账号未登录' } })
    const r = await readInbox(jarWith('SESSDATA=abc'), { max: 10, timeoutMs: 2000 })
    expect(r.items).toEqual([])
    expect(r.unread).toBe(0)
    expect(r.reason).toContain('登录过期')
    // 人话，不是 code 原文
    expect(r.reason).not.toContain('-101')
  })

  it('treats code 0 with an empty body as not signed in', async () => {
    stubFetch({ reply: { code: 0, data: {} } })
    const r = await readInbox(jarWith('SESSDATA=abc'), { max: 10, timeoutMs: 2000 })
    expect(r.items).toEqual([])
    expect(r.reason).toBe('没登录，读不到回复')
  })

  it('does not even hit the network without a cookie', async () => {
    const calls = stubFetch({ reply: feed([entry()]) })
    const r = await readInbox(jarWith(''), { max: 10, timeoutMs: 2000 })
    expect(r.reason).toContain('没登录')
    expect(calls).toHaveLength(0)
  })

  it('turns a timeout into plain words instead of hanging', async () => {
    stubFetch({ reply: () => new Promise(() => {}) })
    const started = Date.now()
    const r = await readInbox(jarWith('SESSDATA=abc'), { max: 10, timeoutMs: 60 })
    expect(r.reason).toContain('秒内没回话')
    expect(r.items).toEqual([])
    expect(Date.now() - started).toBeLessThan(3000)
  })

  it('prefers the web link, anchors the reply, and ignores a title that is really the root comment', async () => {
    stubFetch({
      reply: feed([entry({
        uri: 'https://www.bilibili.com/video/BV1GinR6fEP4',
        native_uri: 'bilibili://video/117506933002673?page=0&comment_root_id=1&comment_secondary_id=318501338353',
        source_id: 318501338353,
        title: '我原来那条评论',
        root_reply_content: '我原来那条评论',
      })]),
    })
    const r = await readInbox(jarWith('SESSDATA=abc'), { max: 10, timeoutMs: 2000 })
    expect(r.items[0]!.link).toBe('https://www.bilibili.com/video/BV1GinR6fEP4#reply318501338353')
    expect(r.items[0]!.title).toBeUndefined()
  })

  it('clamps max above 30 down to 30', async () => {
    const many = Array.from({ length: 35 }, (_, i) => entry({ source_content: `第 ${i} 条` }))
    stubFetch({ reply: feed(many) })
    const r = await readInbox(jarWith('SESSDATA=abc'), { max: 999, timeoutMs: 2000 })
    expect(r.items).toHaveLength(30)
  })

  it('cuts long text to 200 characters with an ellipsis', async () => {
    stubFetch({ reply: feed([entry({ source_content: '字'.repeat(500) })]) })
    const r = await readInbox(jarWith('SESSDATA=abc'), { max: 10, timeoutMs: 2000 })
    const text = r.items[0]!.text
    expect(text.length).toBe(200)
    expect(text.endsWith('…')).toBe(true)
  })

  it('does not split an emoji in half when cutting', async () => {
    stubFetch({ reply: feed([entry({ source_content: '🍚'.repeat(300) })]) })
    const r = await readInbox(jarWith('SESSDATA=abc'), { max: 10, timeoutMs: 2000 })
    const text = r.items[0]!.text
    expect(Array.from(text)).toHaveLength(200)
    // 半个代理对会剩下 U+FFFD 或孤立代理项
    expect(text.includes('\ufffd')).toBe(false)
    expect(text.slice(0, -1)).toBe('🍚'.repeat(199))
  })

  it('survives items with missing fields', async () => {
    stubFetch({ reply: feed([null, {}, { item: {} }, entry({ title: '', native_uri: 'bilibili://unknown/1' })]) })
    const r = await readInbox(jarWith('SESSDATA=abc'), { max: 10, timeoutMs: 2000 })
    expect(r.reason).toBeUndefined()
    expect(r.items).toHaveLength(3)
    // 2026-12-02：加了按时间倒序（0 = 时间不明排最后）——正常条目（有 reply_time）排前
    expect(r.items[0]!.who).toBe('木头白菜')
    expect(r.items[0]!.kind).toBe('reply')
    const broken = r.items.find((it) => it.who === '有人')
    expect(broken).toBeTruthy()
    expect(broken!.text).toBe('')
    expect(broken!.link).toBeUndefined()
  })
})

describe('renderInbox', () => {
  it('lays the items out the way the tool reports them', () => {
    const items: InboxItem[] = [{
      kind: 'reply',
      who: '木头白菜',
      when: 1_750_000_000,
      text: '你上次说的那个我也试了',
      title: '视频标题',
      link: 'https://www.bilibili.com/video/BV1xx411c7mD#reply123456',
      isReplyToMe: true,
    }]
    const text = renderInbox({ items, unread: 3 }, (1_750_000_000 + 2 * 3600) * 1000)
    expect(text.split('\n')).toEqual([
      '回复我的（未读 3）',
      '1. 木头白菜 · 2 小时前 · 《视频标题》',
      '   「你上次说的那个我也试了」',
      '   https://www.bilibili.com/video/BV1xx411c7mD#reply123456',
    ])
  })

  it('says so when there is nothing to read', () => {
    expect(renderInbox({ items: [], unread: 0 }).split('\n')[1]).toBe('没有新的回复。')
  })
})
