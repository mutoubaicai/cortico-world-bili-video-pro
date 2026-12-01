import { describe, it, expect, beforeEach } from 'vitest'
import { mkdtempSync, writeFileSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SelfWatch } from '../src/selfwatch.ts'

function makeDeps(dataDir: string): any {
  return {
    cfg: { common: {}, selfText: { topics: [] }, selfFrames: { topics: [] }, observe: {} },
    dataDir,
    cookie: '',
    ev: null,
    log: { info() {}, warn() {} },
    push: async () => {},
    host: {} as any,
  }
}

describe('跨天去重', () => {
  it('隔天的 watched / fingerprints / prefs 仍保留', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sw-dedupe-'))
    const bili = join(dir, 'bili-video-pro')
    const { mkdirSync } = require('node:fs')
    mkdirSync(bili, { recursive: true })
    // 昨天的 state：带长期字段
    const yesterday = new Date(Date.now() - 24 * 3600_000 + 8 * 3600_000).toISOString().slice(0, 10)
    writeFileSync(join(bili, 'selfwatch.json'), JSON.stringify({
      day: yesterday, counts: { text: 3, frames: 1 }, lastAt: null,
      watched: ['BVold1', 'BVold2'],
      fingerprints: ['旧片标题指纹'],
      prefs: { 鲸鱼娘: 5 },
      question: '看它怎么说话', questionAt: Date.now(), leisure: false,
    }), 'utf8')

    const sw = new SelfWatch(makeDeps(dir))
    const st = (sw as any).state
    expect(st.counts.text).toBe(0)                    // 每日计数跨天清零
    expect(st.watched).toContain('BVold1')            // 长期去重保留
    expect(st.fingerprints).toContain('旧片标题指纹')  // 标题指纹保留
    expect(st.prefs?.鲸鱼娘).toBe(5)                   // 偏好保留
    expect(st.question).toBe('看它怎么说话')          // 问题保留（7天内有效）
  })

  it('save 后长期字段写进独立 seen 文件，与每日计数分离', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sw-dedupe2-'))
    const bili = join(dir, 'bili-video-pro')
    const { mkdirSync } = require('node:fs')
    mkdirSync(bili, { recursive: true })
    const sw = new SelfWatch(makeDeps(dir))
    ;(sw as any).state.watched = ['BVx']
    ;(sw as any).state.fingerprints = ['标题x']
    ;(sw as any).save()
    const seen = JSON.parse(readFileSync(join(bili, 'selfwatch-seen.json'), 'utf8'))
    expect(seen.watched).toContain('BVx')
    expect(seen.fingerprints).toContain('标题x')
  })
})
