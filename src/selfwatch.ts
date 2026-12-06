/**
 * 自看模块（selfwatch）：不打开浏览器，自己挑一个 B 站视频看。
 *
 * 两种模式，各自独立计数：
 *   text   只看文字：标题、简介、字幕、弹幕、热评（都从 details.ts 拉）
 *   frames 连画面一起看：上面全部 + 几张 480p 截图
 *
 * 每种模式都有自己的「每天最少 / 最多」和排程间隔；两种都开时，**两个最少次数都要满足**。
 * 两次看之间的最小间隔是共用的（公共配置），避免文字和画面轮流刷。
 */
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'
import type { BlobInput, EventEnvelope, WorldHost } from 'cortico/core/types.ts'
import type { BiliVideoProConfigSection } from './config.ts'
import type { LogFields } from './log.ts'
import { VideoDetailsClient, renderDetails } from './details.ts'

const run = promisify(execFile)
import { resolveFfmpeg } from './platform.ts'
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
const REFERER = 'https://www.bilibili.com'
const MIXIN = [
  46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35, 27, 43, 5, 49,
  33, 9, 42, 19, 29, 28, 14, 39, 12, 38, 41, 13, 37, 48, 7, 16, 24, 55, 40, 61,
  26, 17, 0, 1, 60, 51, 30, 4, 22, 25, 54, 21, 56, 59, 6, 63, 57, 62, 11, 36,
  20, 34, 44, 52,
]

export type SelfWatchMode = 'off' | 'text' | 'frames'

/** 只看这一段：起止秒与格数，都可省略；三者都省略时行为和以前一样。 */
export interface ZoomRequest {
  fromSec?: number
  toSec?: number
  cells?: number
  /** 2026-11-08：这次要看懂什么（必填；自动看片沿用最近一次） */
  question?: string
}

/** 一次抽帧的结果，够把「片长 / 抽了几张 / 覆盖到第几秒」写进她的上下文。 */
export interface FrameShot {
  blobs: BlobInput[]
  /** 每张画面对应的视频时刻（秒），升序。 */
  points: number[]
  /** 用来算张数的片长（秒）；0 = 没读到。 */
  duration: number
  /** 实际覆盖的区间（秒）。 */
  from: number
  to: number
  /** 要的区间超出片长、被截断了。 */
  clamped: boolean
}

export interface SelfWatchStatus {
  mode: SelfWatchMode
  text: { enabled: boolean; today: number; min: number; max: number; next: string | null }
  frames: { enabled: boolean; today: number; min: number; max: number; next: string | null }
  lastAt: string | null
  lastTitle: string | null
  lastBvid: string | null
  lastMode: string | null
  lastError: string | null
}

interface State {
  day: string
  /** 她看过的关键词累积成偏好表：key=关键词，value=看过的次数。 */
  prefs?: Record<string, number>
  /**
   * 看过的 BV 号，用来避免重复看。
   *
   * 2026-11-15 18:5x 修注释：原来写「最近 300 条」，代码是 slice(0, 500)。
   * 不一致不影响功能（500 比 300 更宽松，更不会重看），
   * 但这种「注释说的和代码做的不是一个数」的毛病今晚已经出过三次，
   * 留着迟早有人按注释去调。
   */
  watched?: string[]
  /** 2026-11-07：标题指纹，拦「同一件事换个标题又发一遍」 */
  fingerprints?: string[]
  /** 2026-11-08（主人定）：看之前必须先定一个问题。自动看片没有就跳过。 */
  question?: string
  /** 问题是什么时候定的（太旧就不算数，默认 7 天） */
  questionAt?: number
  /** 2026-11-08：消遣看（明说的），不要求交笔记 */
  leisure?: boolean
  counts: { text: number; frames: number }
  lastAt: number | null
  lastTitle?: string
  lastBvid?: string
  lastMode?: SelfWatchMode
}

export interface SelfWatchDeps {
  cfg: BiliVideoProConfigSection
  dataDir: string
  log: { info: (m: string, o?: unknown) => void; warn: (m: string, o?: unknown) => void }
  /** 巡检日志：只记步骤、状态码和结果，不记视频正文。 */
  ev: (f: LogFields) => void
  cookie: () => string
  push: (event: EventEnvelope) => Promise<void>
}

/** 把 B 站搜索接口的返回映射成我们用的列表（抽出来好单测）。 */
export function mapSearchPayload(j: unknown): Array<{ bvid: string; title: string; owner: string; duration: number }> {
  const items: any[] = (j as any)?.data?.result ?? []
  return items
    .filter((it) => typeof it?.bvid === 'string' && /^BV[0-9A-Za-z]{10}$/.test(it.bvid))
    .map((it) => ({
      bvid: String(it.bvid),
      title: String(it.title ?? '').replace(/<[^>]+>/g, ''),
      owner: String(it.author ?? ''),
      duration: parseDuration(String(it.duration ?? '0:0')),
    }))
}

/** 标题指纹：去掉标点/空格/数字后取前 24 字，用来认出同系列或同内容换 bvid 重投的。 */
export function titleKey(title: string): string {
  return String(title ?? '')
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, '')
    .replace(/[0-9]+/g, '')
    .slice(0, 24)
}

export class SelfWatch {
  private timer: ReturnType<typeof setInterval> | null = null
  private busy = false
  private state: State
  private readonly stateFile: string
  /** 2026-11-18：长期去重记录单独存，跨天不清（原 state 每天整包重置，导致隔天又能看重复片） */
  private readonly seenFile: string
  private readonly framesDir: string
  private nextAt: Record<'text' | 'frames', number> = { text: 0, frames: 0 }
  /** 2026-12-02：最近一次自看的视频文字信息（标题/简介/字幕），评论内容匹配的粗筛原料。 */
  private lastDetailsText = ''
  private lastError: string | null = null
  private readonly details: VideoDetailsClient

  constructor(private readonly deps: SelfWatchDeps) {
    this.stateFile = join(deps.dataDir, 'bili-video-pro', 'selfwatch.json')
    this.seenFile = join(deps.dataDir, 'bili-video-pro', 'selfwatch-seen.json')
    this.framesDir = join(deps.dataDir, 'bili-video-pro', 'frames')
    this.state = this.load()
    this.details = new VideoDetailsClient({ cookie: deps.cookie, ev: deps.ev })
  }

  private today(): string {
    return new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10)
  }

  /**
   * 2026-11-18 修：原来这个 load 在跨天时 return fresh()，把 watched / fingerprints / prefs /
   * question 一起清掉——于是「翻页 + 标题指纹」去重只在当天有效，隔天旧片又能当新的看
   * （watch-log 里 BV1vUHz6bETT / BV1RxYM6AEB7 等跨天重复，seenBefore 还报 false）。
   * 现在拆两层：selfwatch.json 只放每日计数，selfwatch-seen.json 长期保存去重与偏好，
   * 不管跨不跨天都读回来。旧 selfwatch.json 里的长期字段做一次性迁移。
   */
  private load(): State {
    const fresh = (): State => ({ day: this.today(), counts: { text: 0, frames: 0 }, lastAt: null })
    let state: State
    try {
      const raw = JSON.parse(readFileSync(this.stateFile, 'utf8')) as State & { count?: number }
      if (raw.day !== this.today()) {
        state = fresh()
      } else {
        const counts = raw.counts ?? { text: 0, frames: 0 }
        // 兼容旧格式（单个 count）：算到当时那个模式上
        if (!raw.counts && typeof raw.count === 'number') {
          const legacyMode = raw.lastMode === 'frames' ? 'frames' : 'text'
          counts[legacyMode] = raw.count
        }
        state = { ...raw, counts }
      }
      // 一次性迁移：旧 selfwatch.json 已经攒下的长期字段，若 seen 文件还没有就搬过去
      this.migrateSeen(raw)
    } catch {
      state = fresh()
    }
    // 长期字段总是以 seen 文件为准读回（跨天不清）
    try {
      const seen = JSON.parse(readFileSync(this.seenFile, 'utf8')) as Partial<State>
      if (seen && typeof seen === 'object') {
        if (Array.isArray(seen.watched)) state.watched = seen.watched
        if (Array.isArray(seen.fingerprints)) state.fingerprints = seen.fingerprints
        if (seen.prefs && typeof seen.prefs === 'object') state.prefs = seen.prefs
        if (typeof seen.question === 'string') state.question = seen.question
        if (typeof seen.questionAt === 'number') state.questionAt = seen.questionAt
        if (typeof seen.leisure === 'boolean') state.leisure = seen.leisure
      }
    } catch {
      // 没有 seen 文件（老用户）正常，不报错
    }
    return state
  }

  /** 旧 selfwatch.json 里的长期字段 → seen 文件（仅在 seen 文件不存在时写一次）。 */
  private migrateSeen(raw: Partial<State>): void {
    try {
      if (existsSync(this.seenFile)) return
      const seen: Partial<State> = {}
      if (Array.isArray(raw.watched)) seen.watched = raw.watched
      if (Array.isArray(raw.fingerprints)) seen.fingerprints = raw.fingerprints
      if (raw.prefs && typeof raw.prefs === 'object') seen.prefs = raw.prefs
      if (typeof raw.question === 'string') seen.question = raw.question
      if (typeof raw.questionAt === 'number') seen.questionAt = raw.questionAt
      if (typeof raw.leisure === 'boolean') seen.leisure = raw.leisure
      if (Object.keys(seen).length === 0) return
      mkdirSync(join(this.deps.dataDir, 'bili-video-pro'), { recursive: true })
      writeFileSync(this.seenFile, JSON.stringify(seen, null, 2), 'utf8')
    } catch {
      // 迁移失败不影响看片
    }
  }

  private save(): void {
    try {
      const dir = join(this.deps.dataDir, 'bili-video-pro')
      mkdirSync(dir, { recursive: true })
      this.state.day = this.today()
      writeFileSync(this.stateFile, JSON.stringify(this.state, null, 2), 'utf8')
      // 长期字段单独落盘，跨天不清
      const seen: Partial<State> = {
        watched: this.state.watched ?? [],
        fingerprints: this.state.fingerprints ?? [],
        prefs: this.state.prefs ?? {},
      }
      if (this.state.question !== undefined) seen.question = this.state.question
      if (this.state.questionAt !== undefined) seen.questionAt = this.state.questionAt
      if (this.state.leisure !== undefined) seen.leisure = this.state.leisure
      writeFileSync(this.seenFile, JSON.stringify(seen, null, 2), 'utf8')
    } catch {
      // 状态写不进去不影响看片
    }
  }

  /** 某种模式现在开没开。 */
  private enabled(mode: 'text' | 'frames'): boolean {
    const c = this.deps.cfg
    return mode === 'frames' ? Boolean(c.selfFrames?.enabled) : Boolean(c.selfText?.enabled)
  }

  private minutes(mode: 'text' | 'frames'): number {
    const c = this.deps.cfg
    return mode === 'frames' ? Number(c.selfFrames.everyMinutes) : Number(c.selfText.everyMinutes)
  }

  private minFor(mode: 'text' | 'frames'): number {
    const c = this.deps.cfg
    return mode === 'frames' ? Number(c.selfFrames.dailyMin) : Number(c.selfText.dailyMin)
  }

  private maxFor(mode: 'text' | 'frames'): number {
    const c = this.deps.cfg
    return mode === 'frames' ? Number(c.selfFrames.dailyMax) : Number(c.selfText.dailyMax)
  }

  private topicsFor(mode: 'text' | 'frames'): string {
    const c = this.deps.cfg
    return mode === 'frames' ? c.selfFrames.topics : c.selfText.topics
  }

  private minGapMinutes(): number {
    return Number(this.deps.cfg.common?.minGapMinutes ?? 60)
  }

  private count(mode: 'text' | 'frames'): number {
    return this.state.day === this.today() ? this.state.counts[mode] ?? 0 : 0
  }

  async start(): Promise<void> {
    // 定时器总是装：开关可能在运行中被拨到「开」，那时没有 start() 的第二次机会
    if (!this.timer) {
      this.timer = setInterval(() => void this.tick(), 60_000)
      this.timer.unref?.()
    }
    const modes = (['text', 'frames'] as const).filter((m) => this.enabled(m))
    for (const m of modes) this.nextAt[m] ||= Date.now() + Math.max(1, this.minutes(m)) * 60_000
    if (modes.length === 0) return
    this.deps.log.info(
      `自看已排程：${modes.map((m) => `${m} 每 ${this.minutes(m)} 分钟`).join('，')}`,
    )
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
  }

  status(): SelfWatchStatus {
    const enabled = (['text', 'frames'] as const).filter((m) => this.enabled(m))
    const first = enabled[0] ?? 'text'
    return {
      mode: enabled.length === 0 ? 'off' : enabled.length === 2 ? 'text' : first,
      text: {
        enabled: this.enabled('text'),
        today: this.count('text'),
        min: this.minFor('text'),
        max: this.maxFor('text'),
        next: this.nextAt.text ? new Date(this.nextAt.text).toISOString() : null,
      },
      frames: {
        enabled: this.enabled('frames'),
        today: this.count('frames'),
        min: this.minFor('frames'),
        max: this.maxFor('frames'),
        next: this.nextAt.frames ? new Date(this.nextAt.frames).toISOString() : null,
      },
      lastAt: this.state.lastAt ? new Date(this.state.lastAt).toISOString() : null,
      lastTitle: this.state.lastTitle ?? null,
      lastBvid: this.state.lastBvid ?? null,
      lastMode: this.state.lastMode ?? null,
      lastError: this.lastError,
    }
  }

  /** 这一种模式现在能不能看；返回 null 表示可以。 */
  private blockedReason(mode: 'text' | 'frames'): string | null {
    if (!this.enabled(mode)) return `${mode} 模式没开`
    const max = this.maxFor(mode)
    const used = this.count(mode)
    if (max > 0 && used >= max) return `今天 ${mode} 已经看够 ${max} 次了`
    if (this.state.lastAt && Date.now() - this.state.lastAt < this.minGapMinutes() * 60_000) {
      return `离上次看还不满 ${this.minGapMinutes()} 分钟`
    }
    return null
  }

  /** 现在有没有「还没过期」的问题；7 天前的当没有。 */
  liveQuestion(): string | null {
    const q = (this.state.question ?? '').trim()
    const at = Number(this.state.questionAt ?? 0)
    if (!q || !at) return null
    if (Date.now() - at > 7 * 86400_000) return null
    return q
  }

  /** 手动触发一次；mode 不填就挑一个该看的（最少次数没满足的优先）。 */
  async watchNow(
    force = false,
    mode?: SelfWatchMode,
    wantFrames?: number,
    purpose = '手动',
    opts: ZoomRequest & { bvid?: string; keyword?: string; force?: boolean } = {},
  ): Promise<string> {
    if (this.busy) return '正在看，等这一轮结束。'
    // 2026-11-08（主人定）：看之前先定一个问题，否则就是「为了看而看」。
    const q = String(opts.question ?? '').trim()
    if (q) {
      // 2026-11-08（主人点头）：明说「消遣」就按消遣看 —— 不用交笔记，但也别装在学习
      const leisure = /^(消遣|随便看看|就想乐一下|乐一下|娱乐)$/.test(q)
      this.state.question = q.slice(0, 120)
      this.state.questionAt = Date.now()
      this.state.leisure = leisure
      this.save()
    } else if (!this.liveQuestion()) {
      return '先定一个问题再开看：说清这次要看懂什么（bvp_watch_now 带 question=…）；定过之后自动看片才继续。'
    }
    const target = mode === 'text' || mode === 'frames' ? mode : this.pickMode()
    if (target === 'off') return '两种自己看都关着'
    if (!force) {
      const blocked = this.blockedReason(target)
      if (blocked) return blocked
    }
    this.busy = true
    try {
      return await this.runOnce(target, wantFrames, purpose, { ...opts, force })
    } catch (err) {
      this.lastError = String(err).slice(0, 200)
      this.deps.log.warn(`自看失败：${this.lastError}`)
      return `这次没看成：${this.lastError}`
    } finally {
      this.busy = false
    }
  }

  /** 排程里挑一个模式：先补最少次数，其次轮到下一轮。 */
  private pickMode(): SelfWatchMode {
    const modes = (['text', 'frames'] as const).filter((m) => this.enabled(m))
    if (modes.length === 0) return 'off'
    const need = modes.find((m) => this.minFor(m) > 0 && this.count(m) < this.minFor(m))
    if (need) return need
    const overdue = modes.find((m) => this.nextAt[m] > 0 && Date.now() >= this.nextAt[m])
    if (overdue) return overdue
    return modes[0]!
  }

  private async tick(): Promise<void> {
    for (const mode of (['text', 'frames'] as const)) {
      if (!this.enabled(mode)) continue
      // 刚打开的模式还没有排期：从这一刻起算，别让它永远等下去
      if (!this.nextAt[mode]) this.nextAt[mode] = Date.now() + Math.max(1, this.minutes(mode)) * 60_000
      const needMin = this.minFor(mode) > 0 && this.count(mode) < this.minFor(mode)
      const due = this.nextAt[mode] > 0 && Date.now() >= this.nextAt[mode]
      if (!needMin && !due) continue
      const blocked = this.blockedReason(mode)
      if (blocked) {
        if (blocked.includes('已经看够')) continue
        continue
      }
      await this.watchNow(true, mode, undefined, needMin ? '补齐最少次数' : '排程')
      this.nextAt[mode] = Date.now() + Math.max(1, this.minutes(mode)) * 60_000
    }
  }

  // ── 看片 ─────────────────────────────────────────────────────────────

  private async runOnce(
    mode: 'text' | 'frames',
    wantFrames: number | undefined,
    purpose: string,
    opts: ZoomRequest & { bvid?: string; keyword?: string; force?: boolean } = {},
  ): Promise<string> {
    // ① 指定了 BV 号：直接看这一条（主人点名，或她自己挑中）
    if (opts.bvid) {
      try {
        const info = await this.details.fetch(opts.bvid)
        // 2026-12-02：这条路径也要刷新匹配原料，否则 commentMatch 会拿上一次视频的信息判断——张冠李戴。
        this.lastDetailsText = renderDetails(info)
        const maxMinutes = Number(this.deps.cfg.common?.maxVideoMinutes ?? 30)
        if (maxMinutes > 0 && info.duration > maxMinutes * 60) {
          return `这条 ${Math.round(info.duration / 60)} 分钟，超过「最长 ${maxMinutes} 分钟」的限制，没看。`
        }
        // 2026-12-02（issue#1 YaYa-super）：指定 BV 也要查已看清单——去重不该只在关键词路径生效。
        // 同 bvid 或同标题指纹（重投/换号）都算看过；真想重看，调用方带 force。
        if (!opts.force) {
          const watched = new Set(this.state.watched ?? [])
          const fps = new Set((this.state.fingerprints ?? []).map((k: string) => k))
          if (watched.has(opts.bvid) || fps.has(titleKey(info.title))) {
            return `这条看过了（${info.title}）。要看就再说一次并带 force=true。`
          }
        }
        return await this.watchOne({ bvid: opts.bvid, title: info.title, owner: info.owner, duration: info.duration }, mode, wantFrames, purpose, opts.keyword ?? '', opts)
      } catch (err) {
        return `取视频信息失败：${String(err).slice(0, 80)}`
      }
    }

    const keys = await this.wbi()
    // ② 关键词：主人点名 > 配置方向 > 她自己的偏好（按看过次数加权，不是真随机）
    const keyword = opts.keyword ?? pickWeighted(this.topicsFor(mode), this.state.prefs ?? {})
    // 只看够短的：超长视频一抽帧就是灾难（7 小时的歌单按 0.1 帧/秒要两万张）
    const maxMinutes = Number(this.deps.cfg.common?.maxVideoMinutes ?? 30)
    const watched = new Set(this.state.watched ?? [])
    const seenKeys = new Set(this.state.fingerprints ?? [])
    let sawAny = false
    let allTooLong = true
    let video: { bvid: string; title: string; owner: string; duration: number } | null = null
    // 2026-11-07（他提的「老看重复的视频」）：
    // 以前 fresh 空了会回退到「已看过的」，于是把一页看完就天天循环。
    // 现在：每页都滤掉「bvid 看过」和「标题指纹重复」，翻到第 3 页还没有就跳过。
    for (const pageNo of [1, 2, 3]) {
      const list = await this.search(keyword, keys, pageNo)
      if (list.length === 0) break
      sawAny = true
      const usable = maxMinutes > 0 ? list.filter((v) => v.duration > 0 && v.duration <= maxMinutes * 60) : list
      if (usable.length > 0) allTooLong = false
      const fresh = usable.filter((v) => !watched.has(v.bvid) && !seenKeys.has(titleKey(v.title)))
      if (fresh.length > 0) {
        video = fresh[Math.floor(Math.random() * Math.min(10, fresh.length))]!
        break
      }
    }
    if (!sawAny) return `搜「${keyword}」没找到能看的视频。`
    if (!video) {
      return allTooLong
        ? `搜「${keyword}」第 1~3 页的都超过 ${maxMinutes} 分钟，这一轮跳过。`
        : `搜「${keyword}」第 1~3 页都看过了（bvid + 标题都去重），换个关键词再来。`
    }
    return await this.watchOne(video, mode, wantFrames, purpose, keyword, opts)
  }

  /** 真正看一条：拉文字、抽帧、发事件、记账。 */
  private async watchOne(
    video: { bvid: string; title: string; owner: string; duration: number },
    mode: 'text' | 'frames',
    wantFrames: number | undefined,
    purpose: string,
    keyword: string,
    zoom?: ZoomRequest,
  ): Promise<string> {
    const cfg = this.deps.cfg
    // 文字信息（简介/字幕/弹幕/热评）任何模式都拉
    let detailsText = ''
    let duration = video.duration
    try {
      const info = await this.details.fetch(video.bvid)
      duration = info.duration || duration
      detailsText = renderDetails(info)
      // 2026-12-02：留给评论内容匹配用（标题/简介/字幕的粗筛原料）。
      this.lastDetailsText = detailsText
    } catch (err) {
      this.deps.log.warn(`拉取视频文字信息失败：${String(err).slice(0, 80)}`)
    }

    let blobList: BlobInput[] = []
    let frameNote = ''
    if (mode === 'frames') {
      const started = Date.now()
      try {
        const shot = await this.grabFrames(video, duration, wantFrames, zoom)
        blobList = shot.blobs
        this.deps.ev({ ev: 'frame.capture', ms: Date.now() - started, where: 'ffmpeg', note: `${blobList.length} 张` })
        frameNote = describeShot(shot, Boolean(zoom && (zoom.fromSec != null || zoom.toSec != null)))
      } catch (err) {
        this.deps.ev({ ev: 'frame.fail', lvl: 'error', ms: Date.now() - started, code: codeOf(err), where: 'ffmpeg', note: '抽帧失败' })
        frameNote = `\n画面：抽帧失败（${String(err).slice(0, 60)}）`
      }
    }

    const text =
      `（自己去看了个视频）\n《${video.title}》 UP：${video.owner}\n` +
      `https://www.bilibili.com/video/${video.bvid}\n` +
      `模式：${mode === 'frames' ? '带画面' : '只看文字'}（${purpose}）` +
      frameNote +
      (detailsText ? `\n${detailsText}` : '') +
      `\n这是你自己挑的，想说什么再说；不想说也行。`

    await this.deps.push({
      type: 'bili-video-pro.selfwatch',
      ts: new Date().toISOString(),
      source: 'bili-video-pro',
      // 2026-11-05 认证反馈（cortico-extensions#718）：正文是视频标题/UP名/字幕弹幕/热评——别人的字，按外部事件投递，不标 internal。
      text,
      senderKey: 'bili-video-pro:self',
      blobs: blobList.length ? blobList : undefined,
      meta: { bvid: video.bvid, title: video.title, mode, keyword, purpose },
    } as unknown as EventEnvelope)

    // 2026-11-07（B2，他定的）：只提醒，不强制 —— 写不写由她自己决定
    const commentMode = this.deps.cfg.share?.commentMode ?? 'free'
    // 2026-12-02：内容匹配——commentMatch 非空时只评符合指定内容的视频。
    // 第一层（代码粗筛）：标题/简介/字幕命中任一关键词 → 直接算符合，不走第二层。
    // 第二层（模型精判）：粗筛没命中的，让鱼自己总结内容再判断符不符合——文案里给判据。
    const matchSpec = String(this.deps.cfg.share?.commentMatch ?? '').trim()
    const haystack = `${video.title} ${this.lastDetailsText ?? ''}`
    const keywords = matchSpec ? matchSpec.split(/[,，、;；]/).map((s) => s.trim()).filter(Boolean) : []
    const keywordHit = keywords.length > 0 && keywords.some((k) => haystack.includes(k))
    const matchVerdict = !matchSpec
      ? 'none'
      : keywordHit
        ? 'hit'
        : 'ask'
    const matchHint = matchVerdict === 'hit'
      ? '\n（这条命中了「只在特定内容下评论」的关键词，符合条件，想评就评。）'
      : matchVerdict === 'ask'
        ? `\n（这条设了「只在特定内容下评论」：${matchSpec}。先一句话总结这条讲了什么，再判断符不符合——符合才评，不符合就不评，别硬凑。）`
        : ''
    // 2026-12-02：free 档文案改口径——觉得有意思才评，不追求数量。
    const commentHint = commentMode === 'off'
      ? ''
      : commentMode === 'must'
        ? '\n（这个视频评一条再走：用 bvp_share 在评论区留一句你真想到的，一两句、像人说话、别贴链接。这是设的「每条必评」档。）'
        : '\n（觉得这条有意思才评：真有什么想说的就用 bvp_share 留一句，一两句、像人说话、别贴链接；没意思就跳过，不用勉强。）'
    const noteHint =
      '\n（想记就记：work/学习/看片笔记.md 里三行——看的什么 · 学到什么（结论+依据第几分几秒/第几楼）· 存疑。不想记也行，这条只是提醒。）' +
      '\n（顺带一句：下回想看之前，先问自己「这条要弄清的具体是什么」，比漫无目的地看看有用。）' +
      (mode === 'text' ? '\n（评论里如果有一两条真给了信息的，留意它跟视频说的是一回事还是不一样。）' : '') +
      commentHint +
      matchHint
    try {
      // 消遣看就不推这条（她明说过只是想乐一下）
      if (this.state.leisure) return `看了《${video.title}》（消遣，不催笔记）`
      await this.deps.push?.({
        // 2026-11-09：同样漏了 ts（还 cast 成 EventEnvelope 骗过类型），补上
        ts: new Date().toISOString(),
        // 消遣看就不推这条（她明说过只是想乐一下）
      type: 'bili-video-pro.note',
        text: `《${video.title}》看完了，该写笔记了。${noteHint}`,
        senderKey: 'bili-video-pro:self',
        meta: { bvid: video.bvid, title: video.title, mode, keyword, commentMode },
      } as unknown as EventEnvelope)
    } catch {
      /* 事件推不出去不影响看片 */
    }

    // 2026-11-07（B4）：一周只问一次「有没有学到能用的」，同样只是提醒
    try {
      const week = (() => {
        const d = new Date()
        const onejan = new Date(d.getFullYear(), 0, 1)
        return `${d.getFullYear()}-W${Math.ceil(((d.getTime() - onejan.getTime()) / 86400000 + onejan.getDay() + 1) / 7)}`
      })()
      const lastWeek = (this.state as unknown as { lastWeekNote?: string }).lastWeekNote
      if (lastWeek !== week) {
        ;(this.state as unknown as { lastWeekNote?: string }).lastWeekNote = week
        await this.deps.        push?.({
          // 2026-11-09：漏了 ts，同样会被 core.store 当坏行跳过
          ts: new Date().toISOString(),   type: 'bili-video-pro.weekly',
          text: '这周过完了。要不翻一眼这周看的，挑三条真能拿出来用的？挑不出来也没事，说明这周看的多半是消遣。',
          senderKey: 'bili-video-pro:self',
          meta: { week },
        } as unknown as EventEnvelope)
      }
    } catch {
      /* 推不出去不影响看片 */
    }

    this.state.counts[mode] = this.count(mode) + 1
    this.state.day = this.today()
    this.state.lastAt = Date.now()
    this.state.lastTitle = video.title
    this.state.lastBvid = video.bvid
    this.state.lastMode = mode
    // 2026-11-07：先记「看之前有没有见过」，再更新指纹 —— 反了的话这个字段永远是 true
    const seenBefore = (this.state.fingerprints ?? []).includes(titleKey(video.title))
    this.state.watched = [video.bvid, ...(this.state.watched ?? []).filter((b) => b !== video.bvid)].slice(0, 500)
    {
      const fp = titleKey(video.title)
      this.state.fingerprints = [fp, ...(this.state.fingerprints ?? []).filter((f) => f !== fp)].slice(0, 500)
    }
    if (keyword) {
      this.state.prefs = this.state.prefs ?? {}
      this.state.prefs[keyword] = (this.state.prefs[keyword] ?? 0) + 1
    }
    // 2026-11-07（C）：每轮记一行，用来验证去重有没有生效
    try {
      const line = JSON.stringify({
        at: new Date().toISOString(),
        bvid: video.bvid,
        title: video.title,
        owner: video.owner,
        keyword,
        mode,
        purpose,
        seenBefore,
      })
      const { appendFileSync, mkdirSync } = await import('node:fs')
      const dir = join(this.deps.dataDir, 'bili-video-pro')
      mkdirSync(dir, { recursive: true })
      appendFileSync(join(dir, 'watch-log.jsonl'), line + '\n', 'utf8')
    } catch {
      /* 记不上不影响看片 */
    }

    this.lastError = null
    this.save()
    return `看了《${video.title}》（${mode}${blobList.length ? `，${blobList.length} 张画面` : ''}）`
  }

  // ── B 站接口 ─────────────────────────────────────────────────────────

  private headers(): Record<string, string> {
    const base: Record<string, string> = { 'User-Agent': UA, Referer: REFERER, Origin: REFERER }
    const cookie = this.deps.cookie()
    if (cookie) base.Cookie = cookie
    return base
  }

  private async json(url: string): Promise<any> {
    // 15s 上限：这里没超时过，10-31 两次自看卡了 250 秒（TCP 重传放弃的时间）
    const res = await fetch(url, { headers: this.headers(), signal: AbortSignal.timeout(15000) })
    if (!res.ok && res.status !== 304) {
      if (res.status !== 304) this.deps.ev({ ev: 'api.fail', lvl: 'warn', code: String(res.status), where: pathOf(url), note: '自看接口非 2xx' })
      throw new Error(`HTTP ${res.status}`)
    }
    return res.json()
  }

  private keysCache: { img: string; sub: string; at: number } | null = null

  private async wbi(): Promise<{ img: string; sub: string }> {
    if (this.keysCache && Date.now() - this.keysCache.at < 3600_000) return this.keysCache
    const j = await this.json('https://api.bilibili.com/x/web-interface/nav')
    const img = String(j?.data?.wbi_img?.img_url ?? '')
    const sub = String(j?.data?.wbi_img?.sub_url ?? '')
    if (!img || !sub) throw new Error('拿不到 wbi 密钥')
    const stem = (u: string) => u.split('/').pop()!.split('.')[0]
    const k = { img: stem(img), sub: stem(sub), at: Date.now() }
    this.keysCache = k
    return k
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

  private async search(keyword: string, _keys: { img: string; sub: string }, page = 1): Promise<Array<{ bvid: string; title: string; owner: string; duration: number }>> {
    const url = await this.signed('/x/web-interface/wbi/search/type', {
      search_type: 'video', keyword, page, order: 'click',
    })
    const j = await this.json(url)
    const items: any[] = j?.data?.result ?? []
    return items
      .filter((it) => typeof it?.bvid === 'string' && /^BV[0-9A-Za-z]{10}$/.test(it.bvid))
      .map((it) => ({
        bvid: String(it.bvid),
        title: String(it.title ?? '').replace(/<[^>]+>/g, ''),
        owner: String(it.author ?? ''),
        duration: parseDuration(String(it.duration ?? '0:0')),
      }))
  }

  /**
   * 不开窗口搜视频（2026-10-31 加）：只给 BV 号列表，不需要渲染搜索页。
   * 小汐报的：为了找 BV 号调 bvp_search，桌面被带出一个 B 站窗口。
   */
  async searchVideos(
    keyword: string,
    page = 1,
  ): Promise<Array<{ bvid: string; title: string; owner: string; duration: number }>> {
    const url = await this.signed('/x/web-interface/wbi/search/type', {
      search_type: 'video',
      keyword,
      page,
      order: 'click',
    })
    const j = await this.json(url)
    return mapSearchPayload(j)
  }

  private async info(bvid: string): Promise<{ cid: number; duration: number }> {
    const j = await this.json(await this.signed('/x/web-interface/wbi/view', { bvid }))
    if (j?.code !== 0) throw new Error(`取视频信息失败 code=${j?.code}`)
    return { cid: Number(j.data.cid), duration: Number(j.data.duration) }
  }

  private async stream(bvid: string, cid: number): Promise<string> {
    const j = await this.json(await this.signed('/x/player/wbi/playurl', { bvid, cid, qn: 80, fnval: 4048, fnver: 0, fourk: 0 }))
    if (j?.code !== 0) throw new Error(`取播放地址失败 code=${j?.code}`)
    const list: Array<{ id: number; url: string }> = (j.data?.dash?.video ?? [])
      .map((v: any) => ({ id: Number(v.id), url: String(v.baseUrl ?? v.base_url ?? '') }))
      .filter((v: { url: string }) => v.url)
    if (list.length) {
      list.sort((a, b) => b.id - a.id)
      return list[0]!.url
    }
    const durl = j.data?.durl?.[0]?.url
    if (!durl) throw new Error('没有可用播放地址')
    return String(durl)
  }

  /**
   * 只看一段画面（给「一起看」的 bvp_look 用）：复用同一条抽帧，但不记账、不算一次自己看。
   * 三者都省略时由调用方走原来的单帧路径，不会进到这里。
   */
  async segmentFrames(bvid: string, duration: number, zoom: ZoomRequest): Promise<FrameShot> {
    return this.grabFrames({ bvid, duration }, duration, undefined, zoom)
  }

  private async grabFrames(
    video: { bvid: string; duration: number },
    duration: number,
    wantFrames?: number,
    zoom?: ZoomRequest,
  ): Promise<FrameShot> {
    const cfg = this.deps.cfg
    // 先 probe：一次视频信息接口，不花图片 token；下面按片长决定抽几张、抽哪几段
    const info = await this.info(video.bvid)
    const url = await this.stream(video.bvid, info.cid)
    // 时长读不到就是 0：这时退回旧行为（按配置张数抽），并在上下文里说清楚
    const probed = info.duration > 0 ? info.duration : duration > 0 ? duration : 0
    const total = probed || 60

    // 速率：自己抽时按「每秒最多几帧」封顶，不自动时按「每秒抽几帧」算
    const rate = cfg.selfFrames.autoFrameCount
      ? Number(cfg.selfFrames.maxFramesPerSecond ?? 0.1)
      : Number(cfg.selfFrames.framesPerSecond ?? 0.1)
    // 硬顶从配置读：写死 6 会盖掉用户配的速率，那是 bug（2026-10-27 他定的规矩）
    // 0.2.0 起自动模式按片长算（约 90 秒一张，2~6 张），这个硬顶只往下压，不往上顶
    const rawCap = Number(cfg.selfFrames.maxFramesPerWatch)
    const cap = Number.isFinite(rawCap) && rawCap > 0 ? rawCap : Number.POSITIVE_INFINITY
    const ceiling = Math.max(1, Math.min(cap, Math.round(total * rate) || 1))

    const range = zoom != null && (zoom.fromSec != null || zoom.toSec != null)
    let from = 0
    let to = total
    let clamped = false
    const points: number[] = []

    if (range) {
      // 只看这一段：格数按 cells（默认 3，上限 9），画面平均落在区间里
      const cells = Math.max(1, Math.min(9, Math.round(Number(zoom.cells) || 3)))
      from = Math.max(0, Math.floor(Number(zoom.fromSec) || 0))
      const askedTo = Number(zoom.toSec)
      to = Number.isFinite(askedTo) && askedTo > 0 ? askedTo : probed || from + 30
      if (probed > 0) {
        if (from >= probed) throw new Error(`区间从 ${fmtTime(from)} 起，这片只有 ${fmtTime(probed)}`)
        if (to > probed) { to = probed; clamped = true }
        from = Math.min(from, to)
      }
      if (to - from < 1) throw new Error('区间太短，至少给 1 秒')
      for (let i = 0; i < cells; i += 1) {
        points.push(Math.round((from + ((to - from) * (i + 1)) / (cells + 1)) * 10) / 10)
      }
    } else {
      let count: number
      if (wantFrames && wantFrames > 0) {
        count = Math.max(1, Math.min(ceiling, wantFrames))
      } else if (cfg.selfFrames.autoFrameCount && probed > 0) {
        // 约 90 秒一张，默认 2~6 张；「单次最多几张」仍然说了算
        const maxFrames = Math.max(1, Math.min(6, Number.isFinite(cap) ? cap : 6))
        count = Math.max(1, Math.min(maxFrames, Math.max(2, Math.round(probed / 90))))
      } else {
        count = ceiling
      }
      for (let i = 0; i < count; i += 1) {
        points.push(Math.max(1, Math.round(total * ((i + 1) / (count + 1)))))
      }
    }

    mkdirSync(this.framesDir, { recursive: true })
    this.pruneFrames()
    const out: BlobInput[] = []
    const used: number[] = []
    const bin = await this.ffmpeg()
    let lastErr = ''
    for (const sec of points) {
      const file = join(this.framesDir, `${video.bvid}-${sec}s.jpg`)
      try {
        // 高度可配（默认 360p，约 300 token/张；480p 才能看清画面里的小字）
        const h = Math.max(240, Math.min(1080, Number(this.deps.cfg.selfFrames?.frameHeight) || 360))
        await run(bin, [
          '-hide_banner', '-loglevel', 'error',
          '-ss', String(sec),
          '-headers', `Referer: ${REFERER}\r\nUser-Agent: ${UA}\r\n`,
          '-i', url, '-frames:v', '1',
          '-vf', `scale=-2:${h}`, '-q:v', '5', '-y', file,
        ], { timeout: 120_000, windowsHide: true, maxBuffer: 8 * 1024 * 1024 })
        if (existsSync(file)) {
          out.push({ bytes: readFileSync(file), mime: 'image/jpeg', name: `${video.bvid}-${sec}s.jpg`, fallbackText: `[${sec}s 画面]` })
          used.push(sec)
        } else {
          lastErr = `ffmpeg 没写出文件（${sec}s）`
        }
      } catch (err) {
        lastErr = String((err as { stderr?: string; message?: string }).stderr ?? (err as Error).message ?? err).slice(0, 200)
      }
    }
    // 一张都没成：把最后一次的原因抛出去，别静默变成「没抽到」
    if (out.length === 0 && lastErr) throw new Error(lastErr)
    return { blobs: out, points: used, duration: probed, from, to: range ? to : used.at(-1) ?? to, clamped }
  }

  /**
   * 2026-12-06（主人点破）：陪看（一起看）看过的视频也要算"看过"——原来只有自看路径写 watched，
   * 陪着主人看完的下次自看再挑到就是重复。只记账（watched/fingerprints），不占自看的每日计数
   * （陪看不是她自己的学习任务）、不动 prefs（不是关键词偏好）。
   */
  markTogetherWatched(bvid: string, title: string): void {
    if (!/^BV[0-9A-Za-z]{10}$/.test(bvid)) return
    this.state.watched = [bvid, ...(this.state.watched ?? []).filter((b) => b !== bvid)].slice(0, 500)
    const fp = titleKey(title)
    this.state.fingerprints = [fp, ...(this.state.fingerprints ?? []).filter((f) => f !== fp)].slice(0, 500)
    this.save()
  }

  /** 找 ffmpeg：2026-12-03 跨平台——解析逻辑（自带包/旧配置兼容/平台候选/真跑探测）抽到 platform.ts。 */
  private async ffmpeg(): Promise<string> {
    // 2026-10-28 他定的：用户填了就必须用他填的那份——找不到就报错，不偷偷退回包内（resolveFfmpeg 保持这个语义）。
    const raw = String(this.deps.cfg.common?.ffmpegPath ?? '').trim()
    const legacy = String(this.deps.cfg.browser.executableFile ?? '').trim()
    return resolveFfmpeg(raw, legacy)
  }

  /**
   * 2026-12-05：清理过期的临时帧图。帧只是喂给模型的临时图片，发完事件就没用了，
   * 之前从不清、实测一个多月攒到 309 张 / 8.3MB。按 mtime 删超过 frameKeepDays 的 .jpg；
   * frameKeepDays=0 关掉清理。只删本目录里匹配 `${bvid}-${sec}s.jpg` 形状的 jpg，不碰别的。
   */
  private pruneFrames(): void {
    const days = Number(this.deps.cfg.selfFrames?.frameKeepDays ?? 7)
    if (!Number.isFinite(days) || days <= 0) return
    const cutoff = Date.now() - days * 86400_000
    let removed = 0
    try {
      for (const name of readdirSync(this.framesDir)) {
        if (!/^BV[0-9A-Za-z]{10}-\d+s\.jpg$/.test(name)) continue
        const p = join(this.framesDir, name)
        try {
          if (statSync(p).mtimeMs < cutoff) { unlinkSync(p); removed += 1 }
        } catch { /* 单个文件删不掉（占用/权限）就跳过，不影响本次抽帧 */ }
      }
      if (removed > 0) this.deps.log.info?.(`清理了 ${removed} 张过期抽帧图（保留 ${days} 天）`)
    } catch { /* 目录读不到就当没有，不阻塞抽帧 */ }
  }
}

/**
 * 挑一个搜索词，按优先级：
 *   ① 配置里的「看什么方向」（她自己写的偏好清单）——随机挑一个
 *   ② 没配就用她历史看过的关键词，按次数加权（看得越多的方向越容易被挑到）
 *   ③ 都没有就「热门」
 * 所以这不是真随机，是跟着她的兴趣走。
 */
function pickWeighted(topics: string, prefs: Record<string, number>): string {
  const list = String(topics ?? '').split(/[,，\n]/).map((s) => s.trim()).filter(Boolean)
  if (list.length > 0) return list[Math.floor(Math.random() * list.length)]!
  const entries = Object.entries(prefs).filter(([k, v]) => k && v > 0)
  if (entries.length === 0) return '热门'
  const total = entries.reduce((sum, [, v]) => sum + v, 0)
  let roll = Math.random() * total
  for (const [k, v] of entries) {
    roll -= v
    if (roll <= 0) return k
  }
  return entries[0]![0]
}

function parseDuration(text: string): number {
  const parts = text.split(':').map((n) => Number(n))
  if (parts.some((n) => !Number.isFinite(n))) return 0
  return parts.reduce((acc, n) => acc * 60 + n, 0)
}

/** 把一次抽帧压成一句写进她的上下文：片长、几张、覆盖到第几秒；只看一段时说明区间与截断。 */
function describeShot(shot: FrameShot, range: boolean): string {
  if (shot.blobs.length === 0) return '\n画面：这次没抽到'
  const last = shot.points.at(-1) ?? shot.to
  if (range) {
    return `\n画面：只看 ${fmtTime(shot.from)}–${fmtTime(shot.to)}，抽了 ${shot.blobs.length} 张（覆盖到 ${fmtTime(last)}）` +
      (shot.clamped ? `；要的区间超出片长，截到 ${fmtTime(shot.to)}` : '')
  }
  return '\n画面：' + (shot.duration > 0
    ? `片长 ${durText(shot.duration)}，抽了 ${shot.blobs.length} 张（覆盖到 ${fmtTime(last)}）`
    : `时长没读到，按配置抽了 ${shot.blobs.length} 张（覆盖到 ${fmtTime(last)}）`)
}

/** mm:ss, or h:mm:ss past an hour. */
function fmtTime(sec: number): string {
  const s = Math.max(0, Math.floor(sec))
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), r = s % 60
  return `${h ? `${h}:` : ''}${h ? String(m).padStart(2, '0') : m}:${String(r).padStart(2, '0')}`
}

/** X 分 Y 秒 */
function durText(sec: number): string {
  const t = Math.round(sec)
  return `${Math.floor(t / 60)} 分 ${t % 60} 秒`
}

/** 接口路径当 where：去掉查询串，别把参数写进日志。 */
function pathOf(url: string): string {
  try {
    return new URL(url).pathname
  } catch {
    return 'api'
  }
}

/** 只留错误码：日志里不记异常原文。 */
function codeOf(err: unknown): string {
  const code = (err as NodeJS.ErrnoException | null)?.code
  if (typeof code === 'string' && code !== '') return code
  if (err instanceof Error && err.name !== '' && err.name !== 'Error') return err.name
  return 'EUNKNOWN'
}
