/**
 * 分享与评论：桌宠看到有意思的视频，可以在评论区留一句，并在桌面上跟主人说一声。
 *
 * 两条出口分开：
 *   - comment：走 B 站评论接口（要用登录 cookie + csrf），每天有次数上限
 *   - tell：不碰网络，只往桌宠那边推一条事件，让她自己用 desktop-pet 的工具说一句（不带链接）
 *
 * @ 主人：B 站评论的 @ 不是纯文本，需要 at 段；接口只收文本，所以这里写成「@UID」字样，
 * 能不能变成真 @ 取决于服务端；要保证圈到人，配置里关掉 mention，改由桌面那句话说清楚。
 */
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import type { LogFields } from './log.ts'

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
const REFERER = 'https://www.bilibili.com'
const MIXIN = [46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35, 27, 43, 5, 49, 33, 9, 42, 19, 29, 28, 14, 39, 12, 38, 41, 13, 37, 48, 7, 16, 24, 55, 40, 61, 26, 17, 0, 1, 60, 51, 30, 4, 22, 25, 54, 21, 56, 59, 6, 63, 57, 62, 11, 36, 20, 34, 44, 52]
const md5 = (s: string) => createHash('md5').update(s).digest('hex')

/** 上传图片时按后缀猜 mime，B 站接口靠它判格式。 */
const MIME_OF: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  bmp: 'image/bmp',
}

export interface ShareConfig {
  owner: { uid: string }
  share: {
    enabled: boolean
    commentMode: 'off' | 'free' | 'must'
    dailyComments: number
    /** 只在特定内容下评论：空=不匹配；关键词或自然语言描述。 */
    commentMatch?: string
    /** 评论前请示主人。 */
    commentAskOwner?: boolean
    /** 回复评论档位：off=不回复；free=自由；must=每条都回。 */
    replyMode?: 'off' | 'free' | 'must'
    /** 同一线程最多回复几次，0=不限。 */
    replyMaxPerUser?: number
    mentionOwner: boolean
  }
}

export interface ShareDeps {
  cfg: ShareConfig
  dataDir: string
  cookie: () => string
  log: { info: (m: string, o?: unknown) => void; warn: (m: string, o?: unknown) => void }
  /** 巡检日志：只记步骤、状态码和结果，不记评论正文。 */
  ev: (f: LogFields) => void
  /** 本地时区（评论历史的时间按它显示；缺省用 Asia/Shanghai）。 */
  timezone?: string
}

interface ShareState {
  day: string
  comments: number
  /** 2026-12-02：今天已评过的 bvid（含请示待批的），同一视频永远最多一条。 */
  done?: string[]
  /** 2026-12-02：请示主人、等待批准的评论（bvid -> 想评的内容）。主人 bvp_approve 后发出。 */
  pending?: Record<string, string>
  /**
   * 2026-12-02：回复对话线程（跨天保留）。
   * key = 线程标识（root rpid），value = { who, count }——count 是鱼在这个线程里已经回过的次数。
   * 每条针对鱼的回复鱼只回一次：回过的 rpid 记进 replied，再来同一条不重复回。
   */
  threads?: Record<string, { who: string; count: number }>
  replied?: string[]
  /** 2026-12-08：评论历史（她评过什么）——跨天保留，避免回复旧 @ 时重复评论。 */
  history?: Array<{ bvid: string; text: string; at: number; reply?: boolean }>
}

export class Share {
  private readonly file: string
  private state: ShareState

  constructor(private readonly deps: ShareDeps) {
    this.file = join(deps.dataDir, 'bili-video-pro', 'share.json')
    this.state = this.load()
  }

  private today(): string {
    return new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10)
  }

  private load(): ShareState {
    try {
      const raw = JSON.parse(readFileSync(this.file, 'utf8')) as ShareState
      if (raw.day !== this.today()) {
        // 2026-12-02：跨天清每日计数/已评列表；pending 和回复线程保留——
        // 昨天请示的评论可能今天主人才批准，对话线程也可能跨天继续。
        return { day: this.today(), comments: 0, done: [], pending: raw.pending ?? {}, threads: raw.threads ?? {}, replied: raw.replied ?? [], history: raw.history ?? [] }
      }
      return { done: [], pending: {}, ...raw }
    } catch {
      return { day: this.today(), comments: 0, done: [], pending: {}, history: [] }
    }
  }

  private save(): void {
    try {
      mkdirSync(join(this.deps.dataDir, 'bili-video-pro'), { recursive: true })
      this.state.day = this.today()
      writeFileSync(this.file, JSON.stringify(this.state, null, 2), 'utf8')
    } catch {
      // 计数写不进去不影响分享
    }
  }

  /** 当前评论档位。off=不评论；free=自由（觉得有意思才评）；must=每条必评。 */
  commentMode(): 'off' | 'free' | 'must' {
    return this.deps.cfg.share.commentMode ?? 'free'
  }

  /** 2026-12-08：她评论过什么（最近 N 条，跨天保留）——回复旧 @ 前查一眼避免重复。 */
  commentHistory(limit = 20): string {
    const h = (this.state.history ?? []).slice(0, Math.max(1, Math.min(100, limit)))
    if (!h.length) return '还没有评过任何评论的记录。'
    const tz = this.deps.timezone || 'Asia/Shanghai'
    const fmtTime = (ms: number): string => {
      try {
        const p = new Intl.DateTimeFormat('sv-SE', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }).formatToParts(new Date(ms))
        const g = (t: string) => p.find((x) => x.type === t)?.value ?? '00'
        return `${g('year')}-${g('month')}-${g('day')} ${g('hour')}:${g('minute')}`
      } catch {
        return new Date(ms).toISOString().slice(0, 16).replace('T', ' ') // 时区非法时退回 UTC
      }
    }
    return `你评论过 ${this.state.history?.length ?? 0} 条（最近 ${h.length} 条）：\n` +
      h.map((x) => `- ${fmtTime(x.at)}${x.reply ? '（回复）' : ''} 《${x.bvid}》：${x.text.slice(0, 80)}`).join('\n')
  }

  /** 这个视频今天评过没有（含待批）。同一视频永远最多一条——硬闸，不靠模型自觉。 */
  alreadyDone(bvid: string): boolean {
    const done = this.state.done ?? []
    return done.includes(bvid) || Boolean(this.state.pending?.[bvid])
  }

  /** 记一条已评（发出成功后调）。 */
  markDone(bvid: string): void {
    const done = this.state.done ?? []
    if (!done.includes(bvid)) done.push(bvid)
    this.state.done = done.slice(-200)
    if (this.state.pending) delete this.state.pending[bvid]
    this.state.comments = (this.state.comments ?? 0) + 1
    this.save()
  }

  /** 登记一条待主人批准的评论。 */
  addPending(bvid: string, text: string): void {
    this.state.pending = this.state.pending ?? {}
    this.state.pending[bvid] = text
    this.save()
  }

  /** 待批列表（给 bvp_approve list 用）。 */
  pendingList(): Array<{ bvid: string; text: string }> {
    return Object.entries(this.state.pending ?? {}).map(([bvid, text]) => ({ bvid, text }))
  }

  /** 主人批准：取出待发内容并标记，返回要发的文本；没登记过返回 null。
   *  2026-12-08 修（用户实测卡死）：回复评论的 pending key 是 `BV…#replyN`，
   *  而面板回执让人复制的就是这个串——approve 必须支持它，同时兼容纯 BV 前缀匹配。 */
  approve(bvid: string): string | null {
    const pend = this.state.pending
    if (!pend) return null
    const key = bvid.trim()
    // 精确命中
    if (pend[key]) {
      const text = pend[key]
      delete pend[key]
      this.save()
      return text
    }
    // 前缀模糊：给纯 BV 时匹配 `BV…#replyN`（该视频只有一条待批才唯一）
    const hits = Object.keys(pend).filter((k) => k.startsWith(key))
    if (hits.length === 1) {
      const text = pend[hits[0]!]
      delete pend[hits[0]!]
      this.save()
      return text
    }
    if (hits.length > 1) return null // 多条同视频待批：让主人用完整 key（list 里有）
    return null
  }

  /**
   * 2026-12-02：回复评论的闸。返回 null = 可以回；字符串 = 挡下（回执给人话）；'overlimit' = 线程次数到顶。
   * 参数：threadRoot = 对话线程的根（鱼自己的根评论 rpid，或被回复链的顶端——同一串对话它不变）；
   *      msgRpid = 这次要回的那条消息的 rpid（每条只回一次按它记）。
   * 规则（主人定的边界）：
   *   - replyMode 三档：off 全挡；must 每条都该回；free 交给鱼自己判断。
   *   - 每条针对鱼的回复只回一次：replied 里有这条 msgRpid 的，挡。
   *   - 同一线程最多 replyMaxPerUser 次（默认 3）：超限返回 'overlimit'，由调用方推吐槽给主人。
   */
  replyGate(threadRoot: number, msgRpid: number, who: string): string | null {
    const cfg = this.deps.cfg
    if (!cfg.share?.enabled) return '分享/评论没开：请到「设置 → 陪看(公共)」打开「允许分享/评论视频」开关'
    if ((cfg.share.replyMode ?? 'free') === 'off') return '回复档位是「不回复」：到「设置 → 陪看(公共) → 回复评论档位」改成 自由/每条必回（replyMode=off）'
    if ((this.state.replied ?? []).includes(String(msgRpid))) {
      return '这条回复已经回过了（每条针对你的回复只回一次）'
    }
    const max = Number(cfg.share.replyMaxPerUser ?? 3)
    const thread = this.state.threads?.[String(threadRoot)]
    if (max > 0 && thread && thread.count >= max) return 'overlimit'
    return null
  }

  /** 回复发出后记账：线程 +1、这条消息记已回。 */
  markReplied(threadRoot: number, msgRpid: number, who: string): void {
    const tkey = String(threadRoot)
    const threads = this.state.threads ?? {}
    const t = threads[tkey] ?? { who, count: 0 }
    t.count += 1
    threads[tkey] = t
    // 只留最近 100 个线程，防无限膨胀
    const keys = Object.keys(threads)
    if (keys.length > 100) for (const k of keys.slice(0, keys.length - 100)) delete threads[k]
    this.state.threads = threads
    const replied = this.state.replied ?? []
    replied.push(String(msgRpid))
    this.state.replied = replied.slice(-300)
    this.save()
  }

  /**
   * 今天还能不能自主评论（bvid 给了就同时查"这视频评过没"）。返回 null 表示可以。
   * 2026-12-02 主人定的边界：这些限制只管「自主评论」——回复别人的评论是基本互动，不受
   * 档位/每日上限/每视频一条的约束（见 comment() 的 root 参数）。
   */
  blockReason(bvid?: string): string | null {
    const cfg = this.deps.cfg
    if (!cfg.share?.enabled) {
      return '分享/评论没开：请到「设置 → 陪看(公共)」打开「允许分享/评论视频」开关（share.enabled）'
    }
    if (this.commentMode() === 'off') {
      return '评论档位是「不评论」：到「设置 → 陪看(公共) → 评论档位」改成 自由评论/每条必评 才能评（commentMode=off）'
    }
    if (bvid && this.alreadyDone(bvid)) {
      return '这个视频已经评过/在等主人批准了（每个视频最多一条自主评论；回复别人的评论不受此限）'
    }
    // 2026-12-02：dailyComments 复活为真上限，0 = 不限。
    const used = this.state.day === this.today() ? this.state.comments : 0
    if (cfg.share.dailyComments > 0 && used >= cfg.share.dailyComments) {
      return `今天自主评论数到了上限（${cfg.share.dailyComments} 次）：到「设置 → 陪看(公共) → 每天最多评论几次」调高，或改成 0 = 不限`
    }
    if (!this.deps.cookie().includes('bili_jct')) return '没有登录态（缺 bili_jct）：请先在陪看里登录 B 站再评论'
    return null
  }

  /**
   * 发一条评论。imagePath 给了就先把图传上去，再把图挂进评论里。
   * 传图失败不挡文字评论：照常发文字，返回值里说明图没带上。
   *
   * 2026-12-02 主人定的边界：root（根评论 rpid）给了 = 这是「回复别人的评论」，
   * 不走自主评论那套限制（档位 off/每视频一条/每日上限/请示都不挡）——回复是基本互动。
   */
  async comment(bvid: string, text: string, imagePath?: string, mentionOwner?: boolean, viaApproval = false, root?: number): Promise<string> {
    const started = Date.now()
    if (!root) {
      // 只有自主评论才走档位/硬闸/每日上限/请示这一整套。
      const blocked = this.blockReason(bvid)
      if (blocked) {
        this.deps.ev({ ev: 'share.fail', lvl: 'warn', code: 'EBLOCKED', where: 'reply/add', note: blocked })
        return blocked
      }
      const trimmed0 = text.trim().slice(0, 500)
      if (!trimmed0) {
        this.deps.ev({ ev: 'share.fail', lvl: 'warn', code: 'EEMPTY', where: 'reply/add', note: '评论内容是空的' })
        return '评论内容是空的'
      }
      // 请示模式——先登记待批，等主人 bvp_approve，不直接发。
      // viaApproval=true 是主人批准后的放行路径，不再二次请示。
      if (this.deps.cfg.share?.commentAskOwner && !viaApproval) {
        this.addPending(bvid, trimmed0)
        this.deps.ev({ ev: 'share.ask', where: 'reply/add', note: bvid })
        return [
          '评论前要先问主人（commentAskOwner 开着）。想说的内容我已经记下了：',
          `《想评 ${bvid}》：${trimmed0}`,
          '把这段转给主人请示——主人同意后用 bvp_approve { bvid } 放行，那时才真正发出去。主人没同意前别再评这条。',
        ].join('\n')
      }
    }

    // 回复路径（root 给了）在这里统一 trim；自主评论路径上面已经 trim 过（trimmed0）。
    const trimmed = text.trim().slice(0, 500)
    if (!trimmed) {
      this.deps.ev({ ev: 'share.fail', lvl: 'warn', code: 'EEMPTY', where: 'reply/add', note: '评论内容是空的' })
      return '评论内容是空的'
    }

    const cookie = this.deps.cookie()
    const csrf = /bili_jct=([^;]+)/.exec(cookie)?.[1] ?? ''
    if (!csrf) {
      this.deps.ev({ ev: 'share.fail', lvl: 'warn', code: 'ENOCSRF', where: 'reply/add', note: 'cookie 里没有 bili_jct' })
      return 'cookie 里没有 bili_jct，发不了评论'
    }

    const aid = await this.aidOf(bvid)
    if (!aid) {
      this.deps.ev({ ev: 'share.fail', lvl: 'warn', code: 'ENOAID', where: 'web-interface/view', note: '拿不到 aid' })
      return `拿不到 ${bvid} 的 aid`
    }

    // B 站的 @ 认昵称不认 UID（实测：@UID 服务端 members 为空，@昵称才回填 mid），
    // 所以这里按 UID 查一次昵称再拼。
    // 2026-10-28 他定的：不做「评论时 @ 主人」那个开关——只要填了 UID，@ 不 @ 由她自己选。
    const ownerUid = this.deps.cfg.owner.uid.trim()
    let mention = ''
    if (mentionOwner === true && ownerUid) {
      const name = await this.ownerName(ownerUid)
      if (name) mention = `@${name} `
    }
    const message = `${mention}${trimmed}`

    // 先传图：拿到 image_url 才有 pictures 字段可填。
    let pictureField: string | null = null
    let uploadFailed: string | null = null
    if (imagePath) {
      const pic = await this.uploadImage(imagePath, csrf, cookie)
      if (pic) pictureField = JSON.stringify([pic])
      else uploadFailed = this.lastUploadError ?? '未知原因'
    }

    const body = new URLSearchParams({ oid: String(aid), type: '1', message, csrf, plat: '1' })
    if (pictureField) body.set('pictures', pictureField)
    // 2026-12-02：回复别人的评论——B 站接口带 root（根评论 rpid）/parent（被回复那条）。
    if (root) {
      body.set('root', String(root))
      body.set('parent', String(root))
    }
    const res = await fetch('https://api.bilibili.com/x/v2/reply/add', {
      method: 'POST',
      headers: {
        'User-Agent': UA,
        Referer: `https://www.bilibili.com/video/${bvid}`,
        Origin: REFERER,
        'Content-Type': 'application/x-www-form-urlencoded',
        Cookie: cookie,
      },
      body,
    })
    if (!res.ok && res.status !== 304) {
      if (res.status !== 304) this.deps.ev({ ev: 'api.fail', lvl: 'warn', code: String(res.status), where: 'reply/add', note: '评论接口非 2xx' })
    }
    const j = (await res.json()) as {
      code?: number
      message?: string
      data?: { rpid?: number; reply?: { content?: { members?: Array<{ mid?: string }> } } }
    }
    if (j.code === 0) {
      // 2026-12-08：记评论历史（她评过什么）——回复旧 @ 前可查，避免重复评论。
      const h = this.state.history ?? []
      h.unshift({ bvid, text: trimmed, at: Date.now(), ...(root ? { reply: true } : {}) })
      this.state.history = h.slice(0, 200)
      // 只有自主评论计入每日上限/每视频一条；回复别人的不计。
      if (!root) this.markDone(bvid)
      this.deps.ev({
        ev: 'share.comment',
        ms: Date.now() - started,
        where: 'reply/add',
        note: pictureField ? '带 1 张图' : '纯文字',
      })
      // 校验 @ 有没有被服务端认出来：认出来时 members 里会有主人的 mid
      // 只有这条评论真的要 @ 时才校验（默认不 @，不校验）。
      const members = j.data?.reply?.content?.members ?? []
      const wantMention = mentionOwner === true && !!ownerUid
      const mentioned = wantMention
        ? members.some((m) => String(m.mid ?? '') === ownerUid)
        : true
      const rpid = j.data?.rpid ? `｜rpid ${j.data.rpid}` : ''
      const picNote = pictureField ? '（带 1 张图）' : uploadFailed ? `（图片没传上去：${uploadFailed}）` : ''
      if (!mentioned) {
        this.deps.log.warn('评论发出去了，但 @ 没被识别', { uid: ownerUid })
        return `已评论（今天第 ${this.state.comments} 次），但 @ 没生效${picNote}${rpid}`
      }
      return `已评论（今天第 ${this.state.comments} 次）${mention ? `，@${mention.slice(1, -1)} 已生效` : ''}${picNote}${rpid}`
    }
    this.deps.log.warn('评论失败', { code: j.code, message: j.message })
    this.deps.ev({ ev: 'share.fail', lvl: 'warn', code: `EAPI${String(j.code ?? '')}`, where: 'reply/add', note: '评论接口返回非 0' })
    const picNote = uploadFailed ? `（图片没传上去：${uploadFailed}）` : ''
    return `评论失败：${j.message ?? `code=${j.code}`}${picNote}`
  }

  /** 上传失败的原因，给返回值里那句「图片没传上去」用。 */
  private lastUploadError: string | null = null

  /**
   * 上传一张图，返回 B 站给的图片信息（发评论时当 pictures 字段用）。
   * 失败返回 null，原因记在 lastUploadError 里。
   */
  private async uploadImage(
    path: string,
    csrf: string,
    cookie: string,
  ): Promise<{ img_src: string; img_width: number; img_height: number; img_size: number } | null> {
    this.lastUploadError = null
    const started = Date.now()
    try {
      if (!existsSync(path)) {
        this.lastUploadError = `找不到文件 ${path}`
        this.deps.ev({ ev: 'share.fail', lvl: 'warn', code: 'ENOENT', where: 'draw/upload_bfs', note: '图片不存在' })
        this.deps.log.warn('图片上传失败', { path, reason: this.lastUploadError })
        return null
      }
      const buf = readFileSync(path)
      const name = basename(path)
      const form = new FormData()
      // 带上真实 mime，接口会按它判格式
      form.append('file_up', new Blob([buf], { type: MIME_OF[name.split('.').pop()?.toLowerCase() ?? ''] ?? 'application/octet-stream' }), name)
      form.append('biz', 'new_dyn')
      form.append('category', 'daily')
      form.append('csrf', csrf)
      const res = await fetch('https://api.bilibili.com/x/dynamic/feed/draw/upload_bfs', {
        method: 'POST',
        headers: {
          'User-Agent': UA,
          Referer: REFERER,
          Origin: REFERER,
          Cookie: cookie,
        },
        body: form,
      })
      if (!res.ok && res.status !== 304) {
        if (res.status !== 304) this.deps.ev({ ev: 'api.fail', lvl: 'warn', code: String(res.status), where: 'draw/upload_bfs', note: '上传接口非 2xx' })
      }
      const j = (await res.json()) as {
        code?: number
        message?: string
        data?: { image_url?: string; image_width?: number; image_height?: number; img_size?: number }
      }
      const data = j.data
      if (j.code !== 0 || !data?.image_url) {
        this.lastUploadError = j.message ?? `code=${j.code}`
        this.deps.ev({ ev: 'share.fail', lvl: 'warn', code: `EAPI${String(j.code ?? '')}`, where: 'draw/upload_bfs', note: '上传接口返回非 0' })
        this.deps.log.warn('图片上传失败', { code: j.code, message: j.message })
        return null
      }
      this.deps.ev({ ev: 'share.upload', ms: Date.now() - started, where: 'draw/upload_bfs', note: '1 张' })
      return {
        // 发评论的 img_src 只认 https
        img_src: data.image_url.replace(/^http:\/\//, 'https://'),
        img_width: Number(data.image_width ?? 0),
        img_height: Number(data.image_height ?? 0),
        // img_size 单位是 KB，原样带过去
        img_size: Number(data.img_size ?? 0),
      }
    } catch (err) {
      this.lastUploadError = err instanceof Error ? err.message : String(err)
      this.deps.ev({ ev: 'share.fail', lvl: 'warn', code: codeOf(err), where: 'draw/upload_bfs', note: '上传请求出错' })
      this.deps.log.warn('图片上传出错', { path, error: this.lastUploadError })
      return null
    }
  }

  private async aidOf(bvid: string): Promise<number | null> {
    try {
      const res = await fetch(`https://api.bilibili.com/x/web-interface/view?bvid=${encodeURIComponent(bvid)}`, {
        headers: { 'User-Agent': UA, Referer: REFERER },
      })
      if (!res.ok && res.status !== 304) {
        if (res.status !== 304) this.deps.ev({ ev: 'api.fail', lvl: 'warn', code: String(res.status), where: 'web-interface/view', note: '取 aid 非 2xx' })
      }
      const j = (await res.json()) as { code?: number; data?: { aid?: number } }
      return j.code === 0 && j.data?.aid ? Number(j.data.aid) : null
    } catch {
      return null
    }
  }

  status(): { enabled: boolean; todayComments: number; dailyLimit: number; ownerUid: string } {
    const cfg = this.deps.cfg
    return {
      enabled: cfg.share.enabled,
      todayComments: this.state.day === this.today() ? this.state.comments : 0,
      dailyLimit: cfg.share.dailyComments,
      ownerUid: cfg.owner.uid,
    }
  }

  /** 按 UID 查昵称（@ 要用昵称）。每次都现查，不缓存——改过昵称也能立刻生效。 */
  private keysCache: { img: string; sub: string; at: number } | null = null

  private async wbiKeys(): Promise<{ img: string; sub: string }> {
    if (this.keysCache && Date.now() - this.keysCache.at < 3600_000) return this.keysCache
    const res = await fetch('https://api.bilibili.com/x/web-interface/nav', { headers: { 'User-Agent': UA, Referer: REFERER } })
    if (!res.ok && res.status !== 304) {
      if (res.status !== 304) this.deps.ev({ ev: 'api.fail', lvl: 'warn', code: String(res.status), where: 'web-interface/nav', note: '取 wbi 密钥非 2xx' })
    }
    const j = (await res.json()) as { data?: { wbi_img?: { img_url?: string; sub_url?: string } } }
    const img = String(j?.data?.wbi_img?.img_url ?? '')
    const sub = String(j?.data?.wbi_img?.sub_url ?? '')
    if (!img || !sub) {
      this.deps.ev({ ev: 'share.fail', lvl: 'warn', code: 'ENOKEY', where: 'web-interface/nav', note: '拿不到 wbi 密钥' })
      throw new Error('拿不到 wbi 密钥')
    }
    const stem = (u: string) => u.split('/').pop()!.split('.')[0]
    this.keysCache = { img: stem(img), sub: stem(sub), at: Date.now() }
    return this.keysCache
  }

  /** 昵称要用 wbi 签名的空间接口才拿得到（普通 acc/info 会返回 -352）。 */
  private async ownerName(uid: string): Promise<string> {
    try {
      const k = await this.wbiKeys()
      const raw = k.img + k.sub
      const mixin = MIXIN.map((i) => raw[i]).join('').slice(0, 32)
      const wts = Math.floor(Date.now() / 1000)
      const query = Object.keys({ mid: uid, wts })
        .sort()
        .map((key) => `${encodeURIComponent(key)}=${encodeURIComponent(String(key === 'wts' ? wts : uid))}`)
        .join('&')
      const rid = md5(query + mixin)
      const res = await fetch(`https://api.bilibili.com/x/space/wbi/acc/info?${query}&w_rid=${rid}`, {
        headers: { 'User-Agent': UA, Referer: 'https://space.bilibili.com/', Cookie: this.deps.cookie() },
      })
      if (!res.ok && res.status !== 304) {
        if (res.status !== 304) this.deps.ev({ ev: 'api.fail', lvl: 'warn', code: String(res.status), where: 'space/wbi/acc/info', note: '查昵称非 2xx' })
      }
      const j = (await res.json()) as { code?: number; data?: { name?: string } }
      const name = j.code === 0 ? String(j.data?.name ?? '') : ''
      if (name) this.deps.log.info(`主人昵称：${name}`)
      return name
    } catch (err) {
      this.deps.ev({ ev: 'share.fail', lvl: 'warn', code: codeOf(err), where: 'space/wbi/acc/info', note: '查 @ 昵称失败' })
      return ''
    }
  }
}

/** 只留错误码：日志里不记异常原文。 */
function codeOf(err: unknown): string {
  const code = (err as NodeJS.ErrnoException | null)?.code
  if (typeof code === 'string' && code !== '') return code
  if (err instanceof Error && err.name !== '' && err.name !== 'Error') return err.name
  return 'EUNKNOWN'
}
