import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ExtLog } from '../src/log.ts'

const DAY = 24 * 60 * 60 * 1000
const dirs: string[] = []

function temp(): string {
  const dir = mkdtempSync(join(tmpdir(), 'bili-log-'))
  dirs.push(dir)
  return dir
}

type Extra = { maxBytes?: number; keepDays?: number; minLevel?: 'info' | 'error'; timezone?: string }

function make(dataDir: string, extra: Extra = {}): ExtLog {
  return new ExtLog({ dataDir, pkg: 'bili', timezone: 'UTC', ...extra })
}

function rows(file: string): Array<Record<string, unknown>> {
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => JSON.parse(line) as Record<string, unknown>)
}

function day(offsetDays = 0): string {
  return new Date(Date.now() + offsetDays * DAY).toISOString().slice(0, 10)
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('ExtLog · 落盘', () => {
  it('一行一个 JSON，文件名带日期和包前缀', () => {
    const dataDir = temp()
    const log = make(dataDir)
    log.info({ ev: 'recall.hit', where: 'mem_recall', note: '3 张' })
    log.warn({ ev: 'card.corrupt', code: 'EBADLINE' })
    log.error({ ev: 'recall.fail', code: 'ENOENT' })

    const file = log.path()
    expect(file).toBe(join(dataDir, 'logs', `bili-${day()}.jsonl`))
    const all = rows(file)
    expect(all).toHaveLength(3)
    expect(all.map((row) => row.ev)).toEqual(['recall.hit', 'card.corrupt', 'recall.fail'])
    expect(all.map((row) => row.lvl)).toEqual(['info', 'warn', 'error'])
  })

  it('字段齐全，没给的字段不出现，时间带时区', () => {
    const dataDir = temp()
    const log = make(dataDir, { timezone: 'Asia/Shanghai' })
    log.info({ ev: 'inject.done', ms: 12.6, code: 'EAPI', where: 'montage', note: '1 张' })
    log.info({ ev: 'inject.skip' })

    const all = rows(log.path())
    expect(Object.keys(all[0] ?? {})).toEqual(['t', 'lvl', 'ev', 'ms', 'code', 'where', 'note'])
    expect(all[0]).toMatchObject({ lvl: 'info', ev: 'inject.done', ms: 13, code: 'EAPI', where: 'montage', note: '1 张' })
    expect(String(all[0]?.t)).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}\+08:00$/)
    expect(Object.keys(all[1] ?? {})).toEqual(['t', 'lvl', 'ev'])
  })

  it('目录建不出来时静默失败，不抛', () => {
    const dataDir = temp()
    writeFileSync(join(dataDir, 'logs'), 'not a directory')

    const log = make(dataDir)
    expect(() => log.info({ ev: 'recall.hit' })).not.toThrow()
    expect(() => log.error({ ev: 'recall.fail', code: 'ENOENT' })).not.toThrow()
  })

  it('超过 maxBytes 轮转出一份 .1，不留更多', () => {
    const dataDir = temp()
    const log = make(dataDir, { maxBytes: 220 })
    const note = 'x'.repeat(60)
    for (let i = 0; i < 8; i++) log.info({ ev: 'recall.hit', where: 'mem_recall', note })

    const names = readdirSync(join(dataDir, 'logs')).sort()
    expect(names).toEqual([`bili-${day()}.1.jsonl`, `bili-${day()}.jsonl`])
    expect(rows(join(dataDir, 'logs', names[0]!)).length).toBeGreaterThan(0)
    expect(rows(log.path()).length).toBeGreaterThan(0)
  })

  it('启动时清掉超过 keepDays 的旧文件', () => {
    const dataDir = temp()
    const logs = join(dataDir, 'logs')
    mkdirSync(logs, { recursive: true })
    writeFileSync(join(logs, `bili-${day(-10)}.jsonl`), '{"ev":"old"}\n')
    writeFileSync(join(logs, `bili-${day(-1)}.jsonl`), '{"ev":"yesterday"}\n')
    writeFileSync(join(logs, `bili-${day(-10)}.1.jsonl`), '{"ev":"old"}\n')

    make(dataDir)

    expect(readdirSync(logs).sort()).toEqual([`bili-${day(-1)}.jsonl`])
  })

  it("minLevel='error' 时 info / warn 不写，error 照写", () => {
    const dataDir = temp()
    const log = make(dataDir, { minLevel: 'error' })
    log.info({ ev: 'recall.hit' })
    log.warn({ ev: 'inject.skip' })
    log.error({ ev: 'recall.fail', code: 'ENOENT' })

    const all = rows(log.path())
    expect(all).toHaveLength(1)
    expect(all[0]).toMatchObject({ lvl: 'error', ev: 'recall.fail' })
  })
})
