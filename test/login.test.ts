import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { CookieJar, cookieFromDevtools, type StoredCookie } from '../src/login.ts'

const dir = mkdtempSync(join(tmpdir(), 'bvp-login-'))
afterAll(() => { rmSync(dir, { recursive: true, force: true }) })

const jar = (name: string): CookieJar => new CookieJar(join(dir, `${name}.json`))

const cookie = (name: string, value: string, extra: Partial<StoredCookie> = {}): StoredCookie => ({
  name, value, domain: '.bilibili.com', path: '/', secure: true, httpOnly: false, ...extra,
})

describe('cookieFromDevtools', () => {
  it('takes Bilibili cookies and normalises the domain', () => {
    const got = cookieFromDevtools({ name: 'buvid3', value: 'x', domain: 'www.bilibili.com', path: '/', secure: true, httpOnly: false, expires: -1 })
    expect(got).toMatchObject({ name: 'buvid3', domain: '.www.bilibili.com', secure: true })
    expect(got?.expires).toBeUndefined()
  })

  it('drops other sites, empty names and cookies Chrome already treats as gone', () => {
    const base = { value: 'x', domain: '.bilibili.com', path: '/', secure: true, httpOnly: false, expires: -1 }
    expect(cookieFromDevtools({ ...base, name: 'a', domain: '.zhihu.com' })).toBeNull()
    expect(cookieFromDevtools({ ...base, name: '' })).toBeNull()
    expect(cookieFromDevtools({ ...base, name: 'SESSDATA', expires: 1_000 }, 2_000)).toBeNull()
  })

  it('keeps httpOnly sign-in cookies', () => {
    const got = cookieFromDevtools({ name: 'SESSDATA', value: 'v', domain: '.bilibili.com', path: '/', secure: true, httpOnly: true, expires: 9_999_999_999 })
    expect(got?.httpOnly).toBe(true)
    expect(got?.expires).toBe(9_999_999_999)
  })
})

describe('CookieJar.merge', () => {
  it('adds what the browser has and replaces the same cookie', () => {
    const j = jar('merge')
    j.save([cookie('SESSDATA', 'old'), cookie('bili_jct', 'keep')])
    j.merge([cookie('SESSDATA', 'new'), cookie('buvid3', 'fresh')])
    const byName = Object.fromEntries(j.load().map((c) => [c.name, c.value]))
    expect(byName).toEqual({ SESSDATA: 'new', bili_jct: 'keep', buvid3: 'fresh' })
  })

  it('only deletes when asked to take the browser as the truth', () => {
    const j = jar('replace')
    j.save([cookie('SESSDATA', 'stale'), cookie('buvid3', 'keep'), cookie('other', 'x', { domain: '.zhihu.com' })])
    j.merge([cookie('bili_jct', 'new')], { replace: true })
    const names = j.load().map((c) => c.name).sort()
    expect(names).toEqual(['bili_jct', 'other'])
  })

  it('does nothing when the browser gave nothing', () => {
    const j = jar('empty')
    j.save([cookie('SESSDATA', 'keep')])
    j.merge([], { replace: true })
    expect(j.session()).toBe('keep')
  })
})

describe('CookieJar.header', () => {
  it('sends only cookies that apply to api.bilibili.com, once per name', () => {
    const j = jar('header')
    j.save([
      cookie('SESSDATA', 's', { httpOnly: true }),
      cookie('buvid3', 'wide', { domain: '.bilibili.com' }),
      cookie('buvid3', 'host', { domain: '.www.bilibili.com' }),
      cookie('buvid4', 'api', { domain: 'api.bilibili.com' }),
      cookie('buvid3', 'elsewhere', { domain: '.bilibili.cn' }),
    ])
    expect(j.header()).toBe('SESSDATA=s; buvid3=wide; buvid4=api')
  })
})
