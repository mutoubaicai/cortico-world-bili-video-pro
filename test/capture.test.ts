import { describe, expect, it } from 'vitest'
import {
  cellSpans,
  describeEvents,
  dhash,
  gridFor,
  hamming,
  renderStoryboard,
  selectFrames,
  targetCount,
  type FrameMeta,
  type StoryboardCell,
} from '../src/capture.ts'

const frame = (t: number, hash: string, luma = 100, diff = 0): FrameMeta => ({ t, hash, luma, diff })

/** 16 hex chars of a 64-bit dHash. */
const H = (n: number) => n.toString(16).padStart(16, '0')

describe('gridFor', () => {
  it('grows 1×1 → 3×3 with the frame count', () => {
    expect(gridFor(1)).toEqual({ cols: 1, rows: 1 })
    expect(gridFor(2)).toEqual({ cols: 2, rows: 1 })
    expect(gridFor(4)).toEqual({ cols: 2, rows: 2 })
    expect(gridFor(6)).toEqual({ cols: 3, rows: 2 })
    expect(gridFor(9)).toEqual({ cols: 3, rows: 3 })
  })
})

describe('targetCount', () => {
  it('is density × gap, at least 1 and at most the cap', () => {
    expect(targetCount(5, { frameDensity: 0.8, maxFrames: 9 })).toBe(4)
    expect(targetCount(60, { frameDensity: 0.8, maxFrames: 9 })).toBe(9)
    expect(targetCount(0.1, { frameDensity: 0.8, maxFrames: 9 })).toBe(1)
  })
})

describe('dhash / hamming', () => {
  it('produces 16 hex chars and zero distance to itself', () => {
    const flat = new Array(64 * 36).fill(128)
    const hash = dhash(flat, 64, 36)
    expect(hash).toMatch(/^[0-9a-f]{16}$/)
    expect(hamming(hash, hash)).toBe(0)
  })

  it('counts differing bits', () => {
    expect(hamming(H(0), H(1))).toBe(1)
    expect(hamming(H(0), 'f'.repeat(16))).toBe(64)
  })
})

describe('selectFrames', () => {
  it('always keeps the newest frame and returns ascending times', () => {
    const frames = [1, 2, 3, 4, 5].map((i) => frame(i, H(i * 0x111)))
    const picked = selectFrames(frames, 5, { frameDensity: 1, maxFrames: 9, ratio: 0.618, dedupeHamming: 6, cutThreshold: 40, blackLuma: 16 })
    expect(picked).toContain(frames.length - 1)
    expect(picked).toEqual([...picked].sort((a, b) => a - b))
  })

  it('collapses identical pictures to one cell', () => {
    const frames = [1, 2, 3, 4].map((i) => frame(i, H(0xabcd), 100, 0))
    const picked = selectFrames(frames, 5, { frameDensity: 1, maxFrames: 9, ratio: 0.618, dedupeHamming: 6, cutThreshold: 40, blackLuma: 16 })
    expect(picked).toHaveLength(1)
    expect(picked[0]).toBe(3)
  })

  it('returns nothing for an empty pool', () => {
    expect(selectFrames([], 5, { frameDensity: 1, maxFrames: 9, ratio: 0.618, dedupeHamming: 6, cutThreshold: 40, blackLuma: 16 })).toEqual([])
  })
})

describe('describeEvents', () => {
  const fmt = (t: number) => `${t.toFixed(1)}s`

  it('reports a cut and a black run', () => {
    const frames = [
      frame(1, H(1), 100, 0),
      frame(2, H(2), 100, 50),
      frame(3, H(3), 5, 0),
      frame(4, H(4), 5, 0),
      frame(5, H(5), 100, 50),
    ]
    const events = describeEvents(frames, { cutThreshold: 40, blackLuma: 16 }, fmt)
    expect(events).toEqual(['2.0s 画面切换', '3.0s 黑场 2.0 秒'])
  })

  it('does not report steady motion as a cut', () => {
    const frames = [1, 2, 3].map((i) => frame(i, H(i), 100, 5))
    expect(describeEvents(frames, { cutThreshold: 40, blackLuma: 16 }, fmt)).toEqual([])
  })
})

describe('cellSpans', () => {
  it('makes contiguous ranges from the observation start to each cell', () => {
    expect(cellSpans([10, 30, 60], 0)).toEqual([
      { from: 0, to: 10 },
      { from: 10, to: 30 },
      { from: 30, to: 60 },
    ])
  })

  it('keeps a single cell covering the whole span', () => {
    expect(cellSpans([12], 2)).toEqual([{ from: 2, to: 12 }])
  })
})

describe('renderStoryboard', () => {
  const fmt = (t: number) => `${Math.floor(t / 60)}:${String(Math.floor(t % 60)).padStart(2, '0')}`
  const cell = (from: number, to: number, subtitles: string[] = [], danmaku: number | null = 0): StoryboardCell => ({ from, to, subtitles, danmaku })

  it('writes one line per cell with time, subtitles and danmaku count', () => {
    const text = renderStoryboard([cell(0, 21, ['你好']), cell(21, 42, ['再见'], 3)], { fmt, subtitleData: true })
    expect(text.split('\n')).toEqual([
      '【分镜清单】2 格 · 覆盖 0:00–0:42',
      '① 0:00–0:21 · 字幕：「你好」 · 弹幕 0 条',
      '② 0:21–0:42 · 字幕：「再见」 · 弹幕 3 条',
    ])
  })

  it('says so when a cell has no subtitle instead of leaving it blank', () => {
    const text = renderStoryboard([cell(0, 10)], { fmt, subtitleData: true })
    expect(text).toContain('字幕：（这一段没有字幕）')
  })

  it('marks missing subtitle or danmaku data as incomplete, not as a conclusion', () => {
    const text = renderStoryboard([cell(0, 10, [], null)], { fmt, subtitleData: false })
    expect(text).toContain('（这段没有字幕数据）')
    expect(text).toContain('弹幕数据不全')
  })

  it('drops middle cells once the budget is exceeded', () => {
    const cells = Array.from({ length: 9 }, (_, i) => cell(i * 21, (i + 1) * 21, ['这一句字幕有一点长'.repeat(3)], 7))
    const text = renderStoryboard(cells, { fmt, subtitleData: true, maxChars: 260 })
    expect(text.length).toBeLessThanOrEqual(260)
    expect(text).toContain('（中间省略')
    expect(text).toContain('①')
    expect(text).toContain('⑨')
  })
})
