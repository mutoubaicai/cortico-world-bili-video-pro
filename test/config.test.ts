import { describe, expect, it } from 'vitest'
import { BILI_VIDEO_PRO_CONFIG_GROUPS, BILI_VIDEO_PRO_DEFAULTS } from '../src/config.ts'

const SECTION = 'worlds.bili-video-pro.'
const at = (obj: unknown, path: string): unknown =>
  path.split('.').reduce<unknown>((cur, key) => (cur && typeof cur === 'object' ? (cur as Record<string, unknown>)[key] : undefined), obj)

describe('config section', () => {
  const declared = BILI_VIDEO_PRO_CONFIG_GROUPS.flatMap((group) => Object.keys(group.schema.properties ?? {}))

  it('declares every key under its own section', () => {
    expect(declared.filter((path) => !path.startsWith(SECTION))).toEqual([])
  })

  it('has a default for every key the WebUI can write', () => {
    // 面板能写、代码却读兜底值，是 0.1.1 那类「改了没生效」的来源
    const missing = declared.filter((path) => at(BILI_VIDEO_PRO_DEFAULTS, path.slice(SECTION.length)) === undefined)
    expect(missing).toEqual([])
  })

  it('keeps ffmpeg separate from the browser path', () => {
    expect(BILI_VIDEO_PRO_DEFAULTS.common.ffmpegPath).toBe('')
    expect(declared).toContain(`${SECTION}common.ffmpegPath`)
    expect(declared).not.toContain(`${SECTION}browser.ffmpegPath`)
  })

  it('keeps inbox off the panel but still defaulted', () => {
    // 「回复我的」是评论的附属能力，默认开、不单独成组，用户不用调
    expect(declared).not.toContain(`${SECTION}inbox.enabled`)
    expect(declared).not.toContain(`${SECTION}inbox.timeoutMs`)
    expect(BILI_VIDEO_PRO_DEFAULTS.inbox).toEqual({ enabled: true, timeoutMs: 15000, notify: false, notifyMinutes: 10 })
  })
})
