/**
 * 主动互动提醒（2026-11-27）：定时查 B 站「回复我的」和私信，发现新的就推一条
 * `bili-video-pro.interaction` 事件给宿主，桌宠看到后主动判断是否回复。
 *
 * - 只推新增：游标写 notify-cursor.json，跨重启保留；reply 用 who+when+text 的哈希，dm 用 talkerId+lastAt。
 * - 点赞（like）不推：通常没正文、没意义。
 * - 系统私信（system）不推：登录提醒、官方消息不是人。
 * - 失败（没登录 / -412 / 超时）静默跳过这轮，只记一条巡检 warn，绝不推「没登录」刷屏。
 *
 * 本模块只负责「查 + 去重 + 推出去」，回复动作仍由桌宠用 bvp_share / bvp_dm 做。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { LogFields } from './log.ts'
import type { CookieJar } from './login.ts'
import { readInbox } from './inbox.ts'
import { listDmSessions } from './dm.ts'
import { createHash } from 'node:crypto'

export interface NotifyDeps {
  jar: CookieJar
  dataDir: string
  timeoutMs: number
  ev: (f: LogFields) => void
  push: (event: Record<string, unknown>) => Promise<void>
  /** 2026-12-08：用户自定义的回复写法提示词（replyStyleHint），附加到引导里；空=用默认。 */
  styleHint?: string
}

interface Cursor {
  /** reply/at 的指纹集合（最近一批），保留最近 100 个防重。 */
  seen: string[]
  /** talkerId -> 已推过的最新私信时间戳（秒）。 */
  dm: Record<string, number>
}

const CURSOR_CAP = 500

function hash(s: string): string {
  return createHash('sha1').update(s).digest('hex').slice(0, 16)
}

export class Notifier {
  private readonly file: string
  private cursor: Cursor

  constructor(private readonly deps: NotifyDeps) {
    this.file = join(deps.dataDir, 'bili-video-pro', 'notify-cursor.json')
    this.cursor = this.load()
  }

  private load(): Cursor {
    try {
      const raw = JSON.parse(readFileSync(this.file, 'utf8')) as Cursor
      return { seen: Array.isArray(raw.seen) ? raw.seen.slice(-CURSOR_CAP) : [], dm: raw.dm && typeof raw.dm === 'object' ? raw.dm : {} }
    } catch {
      return { seen: [], dm: {} }
    }
  }

  private save(): void {
    try {
      mkdirSync(join(this.deps.dataDir, 'bili-video-pro'), { recursive: true })
      writeFileSync(this.file, JSON.stringify(this.cursor, null, 2), 'utf8')
    } catch {
      /* 游标写不进去只会导致重复提醒，不影响看片 */
    }
  }

  /** 跑一轮。返回本轮推出去的条数。失败静默。 */
  async run(): Promise<number> {
    const started = Date.now()
    // 先收集这一轮所有待推的，再逐条推、带上「第 i/N 条」——让鱼明确知道有几条、要一条条回完。
    type Item = Parameters<Notifier['pushOne']>[0]
    const pending: Item[] = []
    // 没有登录态就别发请求，静默跳过（cookie 里至少要有 SESSDATA 之类，这里只粗判 DedeUserID）。
    const cookie = this.deps.jar.header()
    if (!cookie || !/DedeUserID|SESSDATA/.test(cookie)) return 0

    try {
      // ---- 评论回复 / @ ----
      const r = await readInbox(this.deps.jar, { max: 20, timeoutMs: this.deps.timeoutMs })
      if (r.reason) {
        this.deps.ev({ ev: 'notify.fail', lvl: 'warn', ms: Date.now() - started, where: 'inbox', note: r.reason.slice(0, 60) })
      } else {
        for (const it of r.items) {
          if (!it.isReplyToMe && it.kind === 'like') continue
          const fp = hash(`${it.kind}|${it.who}|${it.when}|${it.text}`)
          if (this.cursor.seen.includes(fp)) continue
          this.cursor.seen.push(fp)
          // 2026-12-08（主人抓的重复推送）：指纹立刻落盘——原来只在 pending>0 时 save，
          // 推送抛错或进程重启就丢指纹，同一条旧评论反复推。宁可漏推不可重推。
          this.save()
          pending.push({
            kind: it.kind === 'at' ? 'at' : 'reply',
            who: it.who,
            when: it.when,
            text: it.text,
            link: it.link,
            title: it.title,
          })
        }
        if (this.cursor.seen.length > CURSOR_CAP) this.cursor.seen = this.cursor.seen.slice(-CURSOR_CAP)
      }
    } catch (err) {
      this.deps.ev({ ev: 'notify.fail', lvl: 'warn', ms: Date.now() - started, where: 'inbox', note: String((err as Error)?.message ?? err).slice(0, 60) })
    }

    try {
      // ---- 私信 ----
      const r = await listDmSessions(this.deps.jar, { max: 20, timeoutMs: this.deps.timeoutMs })
      if (r.reason) {
        this.deps.ev({ ev: 'notify.fail', lvl: 'warn', ms: Date.now() - started, where: 'dm', note: r.reason.slice(0, 60) })
      } else {
        for (const s of r.items) {
          if (s.system || s.unread <= 0) continue
          const old = this.cursor.dm[String(s.talkerId)] ?? 0
          if (s.lastAt <= old) continue
          this.cursor.dm[String(s.talkerId)] = s.lastAt
          pending.push({
            kind: 'dm',
            talkerId: s.talkerId,
            when: s.lastAt,
            text: s.lastText,
          })
        }
      }
    } catch (err) {
      this.deps.ev({ ev: 'notify.fail', lvl: 'warn', ms: Date.now() - started, where: 'dm', note: String((err as Error)?.message ?? err).slice(0, 60) })
    }

    // 逐条推，带上第几条/共几条；这一批一共 N 条就推 N 条事件，鱼要一条条回完。
    for (let i = 0; i < pending.length; i++) {
      await this.pushOne(pending[i]!, i + 1, pending.length)
    }
    if (pending.length > 0) this.save()
    return pending.length
  }

  /** 2026-12-08（主人提的缺口）：通知里要说清这条互动是多久以前的——
   *  小汐曾回复了一条很久以前的 @ 评论却不知道它是什么时候的。 */
  private ago(when: number): string {
    if (!when) return '时间不明'
    const diff = Date.now() / 1000 - when
    if (diff < 60) return '刚刚'
    if (diff < 3600) return `${Math.floor(diff / 60)} 分钟前`
    if (diff < 86400) return `${Math.floor(diff / 3600)} 小时前`
    if (diff < 7 * 86400) return `${Math.floor(diff / 86400)} 天前`
    return new Date(when * 1000).toISOString().slice(0, 10)
  }

  /** 推一条 interaction 事件。文案强引导：大概率回复、逐条回完，小概率无意义可跳过。 */
  private async pushOne(m: {
    kind: 'reply' | 'at' | 'dm'; who?: string; when: number; text: string;
    link?: string; title?: string; talkerId?: number
  }, index: number, total: number): Promise<number> {
    const label = m.kind === 'dm' ? '私信' : m.kind === 'at' ? '@ 了你' : '回了你'
    const from = m.kind === 'dm' ? `UID ${m.talkerId}` : (m.who ?? '有人')
    const where = m.title ? `《${String(m.title).slice(0, 40)}》` : ''
    const when = m.when ? `（${this.ago(m.when)}）` : ''
    const oldHint = m.when && Date.now() / 1000 - m.when > 86400
      ? '这条是很久以前的了——先想想现在回还合不合适，不合适就不回。'
      : ''
    const link = m.link ? `\n回去看：${m.link}` : m.kind === 'dm' ? `\n回他：bvp_dm {action:"send", talkerId:${m.talkerId}, text:"..."}` : ''
    // 多条时明确告知总数和序号，要求一条条分别回，不许合并成一条或只挑一条。
    const batch = total > 1 ? `\n【这批一共 ${total} 条互动，这是第 ${index} 条——每一条都要单独回，别只回一条就完，也别把几条合成一句。】` : ''
    const text = `有人${label}${when}：${from}${where}——「${String(m.text).slice(0, 120)}」${link}${batch}` +
      (oldHint ? `\n${oldHint}` : '') +
      // 2026-12-09（主人定）：回复按鱼自己的喜好写，不加写法提示词——styleHint 只给自主评论用。
      '\n（这是别人专门找你说的，大概率要回一句：视频下的回 bvp_share 评论，私信用 bvp_dm 回。**一条对应一条地回**，只有广告、纯表情、明显没意义的才可跳过——别当没看见。）'
    await this.deps.push({
      type: 'bili-video-pro.interaction',
      ts: new Date().toISOString(),
      source: 'bili-video-pro',
      origin: 'internal',
      text,
      senderKey: 'bili-video-pro:notify',
      meta: m,
    })
    return 1
  }
}
