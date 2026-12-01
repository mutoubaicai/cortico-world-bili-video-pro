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
  share: { enabled: boolean; commentMode: 'off' | 'free' | 'must'; dailyComments: number; mentionOwner: boolean }
}

export interface ShareDeps {
  cfg: ShareConfig
  dataDir: string
  cookie: () => string
  log: { info: (m: string, o?: unknown) => void; warn: (m: string, o?: unknown) => void }
  /** 巡检日志：只记步骤、状态码和结果，不记评论正文。 */
  ev: (f: LogFields) => void
}

interface ShareState {
  day: string
  comments: number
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
      return raw.day === this.today() ? raw : { day: this.today(), comments: 0 }
    } catch {
      return { day: this.today(), comments: 0 }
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

  /** 当前评论档位。off=不评论；free=自由（强引导不强制）；must=每条必评。 */
  commentMode(): 'off' | 'free' | 'must' {
    return this.deps.cfg.share.commentMode ?? 'free'
  }

  /** 今天还能不能评论。返回 null 表示可以。 */
  blockReason(): string | null {
    const cfg = this.deps.cfg
    if (!cfg.share?.enabled) {
      return '分享/评论没开：请到「设置 → 陪看(公共)」打开「允许分享/评论视频」开关（share.enabled）'
    }
    if (this.commentMode() === 'off') {
      return '评论档位是「不评论」：到「设置 → 陪看(公共) → 评论档位」改成 自由评论/每条必评 才能评（commentMode=off）'
    }
    // dailyComments 是兼容旧配置的保留字段，已不再作为档位；仅当有人仍填了正数时留作安全阀。
    const used = this.state.day === this.today() ? this.state.comments : 0
    if (cfg.share.dailyComments > 0 && used >= cfg.share.dailyComments) {
      return `今天评论数到了旧上限（${cfg.share.dailyComments} 次）。这个"每天最多评论几次"已不再使用：到「设置 → 陪看(公共) → 评论档位」选 自由评论/每条必评，或把「每天最多评论几次」改回 0`
    }
    if (!this.deps.cookie().includes('bili_jct')) return '没有登录态（缺 bili_jct）：请先在陪看里登录 B 站再评论'
    return null
  }

  /**
   * 发一条评论。imagePath 给了就先把图传上去，再把图挂进评论里。
   * 传图失败不挡文字评论：照常发文字，返回值里说明图没带上。
   */
  async comment(bvid: string, text: string, imagePath?: string, mentionOwner?: boolean): Promise<string> {
    const started = Date.now()
    const blocked = this.blockReason()
    if (blocked) {
      this.deps.ev({ ev: 'share.fail', lvl: 'warn', code: 'EBLOCKED', where: 'reply/add', note: blocked })
      return blocked
    }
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
      this.state.comments = (this.state.day === this.today() ? this.state.comments : 0) + 1
      this.save()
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
