import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { BILI_VIDEO_PRO_DEFAULTS } from '../src/config.ts'
import type { StoredCookie } from '../src/login.ts'
import { BiliVideoProWorld } from '../src/world.ts'

const dirs: string[] = []
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }) })

interface Harness {
  world: BiliVideoProWorld
  events: Array<Record<string, unknown>>
  jar: { session(): string; load(): StoredCookie[]; save(c: StoredCookie[]): void }
  /** What the browser will hand back on the next harvest. */
  browserCookies: StoredCookie[]
}

const harness = (): Harness => {
  const dataDir = mkdtempSync(join(tmpdir(), 'bvp-harvest-'))
  dirs.push(dataDir)
  const cfg = structuredClone(BILI_VIDEO_PRO_DEFAULTS)
  cfg.logs.enabled = false
  const world = new BiliVideoProWorld({ cfg, timezone: 'Asia/Shanghai', dataDir })
  const w = world as unknown as {
    host: unknown
    qr: { whoami: () => Promise<{ isLogin: boolean; uname?: string }> }
    browser: { connected: boolean; harvestCookies: () => Promise<StoredCookie[]> }
    harvestFromBrowser: (o?: { replace?: boolean; quiet?: boolean }) => Promise<{ count: number; login: boolean; changed: boolean }>
    jar: Harness['jar']
  }
  const events: Array<Record<string, unknown>> = []
  w.host = { pushEvent: async (e: Record<string, unknown>) => { events.push(e); return e } }
  const state = { browserCookies: [] as StoredCookie[] }
  Object.defineProperty(w.browser, 'connected', { get: () => true, configurable: true })
  w.browser.harvestCookies = async () => state.browserCookies
  // 真实的 nav 就是看 jar 里有没有登录 cookie
  w.qr.whoami = async () => (w.jar.session() ? { isLogin: true, uname: '小汐' } : { isLogin: false })
  return {
    world, events, jar: w.jar,
    get browserCookies() { return state.browserCookies },
    set browserCookies(v) { state.browserCookies = v },
  }
}

const sess = (value: string): StoredCookie => ({ name: 'SESSDATA', value, domain: '.bilibili.com', path: '/', secure: true, httpOnly: true })

describe('从浏览器回收登录', () => {
  it('把窗口里的登录态收回来,并认出账号', async () => {
    const h = harness()
    h.browserCookies = [sess('window'), { name: 'buvid3', value: 'b', domain: '.bilibili.com', path: '/', secure: true, httpOnly: false }]
    const r = await (h.world as unknown as { harvestFromBrowser: (o?: object) => Promise<{ login: boolean; changed: boolean }> })
      .harvestFromBrowser({ quiet: false })
    expect(r.login).toBe(true)
    expect(r.changed).toBe(true)
    expect(h.jar.session()).toBe('window')
    // 认出新登录要告诉她一次,别让字幕/热评静悄悄失效
    expect(h.events.some((e) => String(e.text ?? '').includes('从浏览器里认出登录态'))).toBe(true)
  })

  it('窗口里没有登录时不把本地已有的 cookie 冲掉', async () => {
    const h = harness()
    h.jar.save([sess('kept')])
    h.browserCookies = [{ name: 'buvid3', value: 'b', domain: '.bilibili.com', path: '/', secure: true, httpOnly: false }]
    await (h.world as unknown as { harvestFromBrowser: (o?: object) => Promise<unknown> }).harvestFromBrowser()
    expect(h.jar.session()).toBe('kept')
  })

  it('手动回收时才按浏览器的现状删', async () => {
    const h = harness()
    h.jar.save([sess('stale')])
    // 先按本地那份算一次身份（扩展启动时就是这样），再回收
    await (h.world as unknown as { refreshIdentity: () => Promise<void> }).refreshIdentity()
    h.browserCookies = [{ name: 'buvid3', value: 'b', domain: '.bilibili.com', path: '/', secure: true, httpOnly: false }]
    const r = await (h.world as unknown as { harvestFromBrowser: (o?: object) => Promise<{ changed: boolean }> })
      .harvestFromBrowser({ replace: true, quiet: true })
    expect(h.jar.session()).toBe('')
    expect(r.changed).toBe(true)
  })
})
