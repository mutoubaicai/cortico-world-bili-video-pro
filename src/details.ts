/**
 * 一个视频的「文字信息」：简介、字幕、弹幕、前 50 条热评。
 *
 * 为什么不靠画面：6 张截图只能看出画面怎么变，说不清视频讲了什么。
 * 文字便宜到可以全要（几千字 ≈ 1~2k token），画面才要掐着用。
 *
 * 全部走 B 站公开接口，带登录 cookie 时能拿到更多；失败的部分静默跳过，不影响整条视频。
 */
import { createHash } from 'node:crypto'
import { decodeDanmakuSegment } from './danmaku.ts'
import type { LogFields } from './log.ts'

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
const REFERER = 'https://www.bilibili.com'
const MIXIN = [
  46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35, 27, 43, 5, 49,
  33, 9, 42, 19, 29, 28, 14, 39, 12, 38, 41, 13, 37, 48, 7, 16, 24, 55, 40, 61,
  26, 17, 0, 1, 60, 51, 30, 4, 22, 25, 54, 21, 56, 59, 6, 63, 57, 62, 11, 36,
  20, 34, 44, 52,
]

export interface VideoDetails {
  title: string
  owner: string
  desc: string
  duration: number
  cid: number
  aid: number
  subtitles: string
  danmaku: string
  comments: string
}

export interface DetailDeps {
  cookie: () => string
  /** 巡检日志：只记接口路径和状态码。 */
  ev: (f: LogFields) => void
}

export class VideoDetailsClient {
  private keys: { img: string; sub: string; at: number } | null = null

  constructor(private readonly deps: DetailDeps) {}

  private headers(): Record<string, string> {
    const base: Record<string, string> = { 'User-Agent': UA, Referer: REFERER, Origin: REFERER }
    const cookie = this.deps.cookie()
    if (cookie) base.Cookie = cookie
    return base
  }

  private async json(url: string): Promise<any> {
    const res = await fetch(url, { headers: this.headers(), signal: AbortSignal.timeout(15000) })
    if (!res.ok && res.status !== 304) {
      if (res.status !== 304) this.deps.ev({ ev: 'api.fail', lvl: 'warn', code: String(res.status), where: pathOf(url), note: '文字信息接口非 2xx' })
      throw new Error(`HTTP ${res.status}`)
    }
    return res.json()
  }

  private async wbi(): Promise<{ img: string; sub: string }> {
    if (this.keys && Date.now() - this.keys.at < 3600_000) return this.keys
    const j = await this.json('https://api.bilibili.com/x/web-interface/nav')
    const img = String(j?.data?.wbi_img?.img_url ?? '')
    const sub = String(j?.data?.wbi_img?.sub_url ?? '')
    if (!img || !sub) throw new Error('拿不到 wbi 密钥')
    const stem = (u: string) => u.split('/').pop()!.split('.')[0]
    this.keys = { img: stem(img), sub: stem(sub), at: Date.now() }
    return this.keys
  }

  private async signed(path: string, params: Record<string, string | number>): Promise<string> {
    const k = await this.wbi()
    const raw = k.img + k.sub
    const mixin = MIXIN.map((i) => raw[i]).join('').slice(0, 32)
    const wts = Math.floor(Date.now() / 1000)
    const all: Record<string, string> = {}
    for (const [key, value] of Object.entries({ ...params, wts })) all[key] = String(value)
    const query = Object.keys(all).sort().filter((key) => all[key] !== '')
      .map((key) => `${encodeURIComponent(key)}=${encodeURIComponent(all[key]!)}`).join('&')
    const rid = createHash('md5').update(query + mixin).digest('hex')
    return `https://api.bilibili.com${path}?${query}&w_rid=${rid}`
  }

  /** 一次拿齐：简介、字幕、弹幕、热评。任何一块失败都不影响其它块。 */
  async fetch(bvid: string): Promise<VideoDetails> {
    const view = await this.json(await this.signed('/x/web-interface/wbi/view', { bvid }))
    if (view?.code !== 0) throw new Error(`取视频信息失败 code=${view?.code}`)
    const d = view.data
    const cid = Number(d.cid)
    const aid = Number(d.aid)

    const [subtitles, danmaku, comments] = await Promise.all([
      this.subtitleText(bvid, cid).catch(() => ''),
      this.danmakuText(cid, aid).catch(() => ''),
      this.commentText(aid).catch(() => ''),
    ])

    return {
      title: String(d.title ?? ''),
      owner: String(d.owner?.name ?? ''),
      desc: String(d.desc ?? '').replace(/\s+/g, ' ').slice(0, 400),
      duration: Number(d.duration ?? 0),
      cid,
      aid,
      subtitles,
      danmaku,
      comments,
    }
  }

  /** 字幕：优先人工/CC，没有就 AI 字幕。取前 80 行，够了。 */
  private async subtitleText(bvid: string, cid: number): Promise<string> {
    const j = await this.json(await this.signed('/x/player/wbi/v2', { bvid, cid }))
    const list = j?.data?.subtitle?.subtitles ?? []
    const track = list.find((t: any) => t?.subtitle_url)?.subtitle_url
    if (!track) return ''
    const url = String(track).startsWith('//') ? `https:${track}` : String(track)
    const res = await fetch(url, { headers: this.headers(), signal: AbortSignal.timeout(15000) })
    if (!res.ok && res.status !== 304) {
      if (res.status !== 304) this.deps.ev({ ev: 'api.fail', lvl: 'warn', code: String(res.status), where: 'subtitle', note: '字幕文件非 2xx' })
      return ''
    }
    const body = (await res.json()) as { body?: Array<{ from?: number; content?: string }> }
    const lines = (body.body ?? [])
      .map((line) => String(line.content ?? '').trim())
      .filter(Boolean)
      .slice(0, 80)
    return lines.join(' / ')
  }

  /** 弹幕：用 protobuf 解码（直接读字节会混进十六进制 id）。前 3 片，取 60 条。 */
  private async danmakuText(cid: number, aid: number): Promise<string> {
    const picked: string[] = []
    for (let seg = 1; seg <= 3; seg += 1) {
      try {
        const res = await fetch(
          `https://api.bilibili.com/x/v2/dm/web/seg.so?type=1&oid=${cid}&pid=${aid}&segment_index=${seg}`,
          { headers: this.headers(), signal: AbortSignal.timeout(15000) },
        )
        if (!res.ok && res.status !== 304) {
          if (res.status !== 304) this.deps.ev({ ev: 'api.fail', lvl: 'warn', code: String(res.status), where: 'dm/web/seg.so', note: '弹幕分片非 2xx' })
          break
        }
        const items = decodeDanmakuSegment(new Uint8Array(await res.arrayBuffer()))
        for (const item of items) {
          const text = String(item.content ?? '').trim()
          if (text.length >= 2 && text.length <= 24) picked.push(text)
          if (picked.length >= 60) break
        }
        if (picked.length >= 60) break
      } catch {
        break
      }
    }
    return [...new Set(picked)].slice(0, 60).join(' / ')
  }

  /** 热评：按游标翻页凑够 50 条（pn 分页无效，接口只认 pagination_str）。 */
  private async commentText(aid: number): Promise<string> {
    const seen = new Set<string>()
    const lines: string[] = []
    let offset = ''
    for (let page = 0; page < 4 && lines.length < 50; page += 1) {
      try {
        const params: Record<string, string | number> = { oid: aid, type: 1, mode: 3, ps: 20 }
        if (offset) params.pagination_str = JSON.stringify({ offset })
        const url = await this.signed('/x/v2/reply/wbi/main', params)
        const j = await this.json(url)
        const replies: any[] = [...(j?.data?.top_replies ?? []), ...(j?.data?.replies ?? [])]
        for (const r of replies) {
          const name = String(r?.member?.uname ?? '').slice(0, 12)
          const body = String(r?.content?.message ?? '').replace(/\s+/g, ' ').slice(0, 60)
          if (!body) continue
          const key = String(r?.rpid ?? `${name}|${body.slice(0, 16)}`)
          if (seen.has(key)) continue
          seen.add(key)
          lines.push(`${name}(${Number(r?.like ?? 0)}赞)：${body}`)
          if (lines.length >= 50) break
        }
        offset = String(j?.data?.cursor?.pagination_reply?.next_offset ?? '')
        if (!offset) break
      } catch {
        break
      }
    }
    return lines.join('\n')
  }
}

/** 接口路径当 where：去掉查询串，别把参数写进日志。 */
function pathOf(url: string): string {
  try {
    return new URL(url).pathname
  } catch {
    return 'api'
  }
}

/** 把文字信息压成事件正文里的一段，控制总长度。 */
export function renderDetails(d: VideoDetails, includeDesc = true): string {  const parts: string[] = []
  if (includeDesc && d.desc) parts.push(`简介：${d.desc}`)
  if (d.subtitles) parts.push(`字幕：${d.subtitles}`)
  if (d.danmaku) parts.push(`弹幕：${d.danmaku}`)
  if (d.comments) parts.push(`热评（前 50）：\n${d.comments}`)
  return parts.join('\n')
}
