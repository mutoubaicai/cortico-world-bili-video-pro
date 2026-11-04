/**
 * WebUI panels.
 *
 * `selfwatch` — two independent switches (text / frames), each with today's count, its limit and a
 * run button. The switches write through `ctx.setConfig`, so the config tab, the running World and
 * config.json change together.
 * `player`    — the "watch together" side: is the window open, is it playing, is anyone signed in.
 * `auth`      — QR sign-in.
 *
 * Only DOM here; nothing imports Node.
 */
import type {
  WebUiCheckbox,
  WebUiClientBundle,
  WebUiPanel,
  WebUiPanelContext,
} from 'cortico/web/shared/client-panel.ts'

const GROUP = 'world:bili-video-pro'
const GROUP_TEXT = `${GROUP}:self-text`
const GROUP_FRAMES = `${GROUP}:self-frames`
const K = 'worlds.bili-video-pro'

interface AuthState {
  status: 'none' | 'pending' | 'scanned' | 'authorized' | 'expired' | 'error'
  detail: string | null
  startedAt: string | null
  uname: string | null
  isLogin: boolean
  expiresAt: string | null
  browserOpen: boolean
  cookies: number
}

interface ModeState {
  enabled: boolean
  today: number
  min: number
  max: number
  next: string | null
}

interface SelfWatchState {
  mode: 'off' | 'text' | 'frames'
  text: ModeState
  frames: ModeState
  lastAt: string | null
  lastTitle: string | null
  lastBvid: string | null
  lastMode: string | null
  lastError: string | null
}

interface PlayerState {
  mode: 'idle' | 'browsing' | 'watching' | 'paused'
  state: string
  url: string
  video: { title: string; owner: string; duration: number; bvid: string } | null
  playback: { t: number; duration: number; paused: boolean; readyState: number; width: number; height: number } | null
  samples: number
  danmaku: number
  subtitle: string | null
  scenes: number
  lastMontageAt: string | null
  lastMontageCells: number
  login: boolean
  uname: string | null
}

const AUTH_TEXT: Record<AuthState['status'], string> = {
  none: '未登录',
  pending: '等待扫码',
  scanned: '已扫码，等手机确认',
  authorized: '已登录',
  expired: '二维码过期',
  error: '出错',
}

const WINDOW_TEXT: Record<PlayerState['mode'], string> = { idle: '关着', browsing: '开着', watching: '开着', paused: '开着' }
const PLAY_TEXT: Record<PlayerState['mode'], string> = { idle: '没在放', browsing: '只开了页面', watching: '播放中', paused: '已暂停' }

const hhmm = (iso: string | null): string =>
  iso ? new Date(iso).toLocaleString('zh-CN', { hour12: false, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }) : '—'

/** 今天的排期只印时分，别把「10/27 21:51」挤进一张小卡。 */
const nextText = (iso: string | null): string => {
  if (!iso) return '—'
  const d = new Date(iso)
  const now = new Date()
  const time = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
  if (d.toDateString() === now.toDateString()) return time
  return `${d.getMonth() + 1}/${d.getDate()} ${time}`
}

const clock = (s: number): string => {
  const t = Math.max(0, Math.floor(s))
  const h = Math.floor(t / 3600)
  const m = Math.floor((t % 3600) / 60)
  const r = t % 60
  return `${h ? `${h}:` : ''}${h ? String(m).padStart(2, '0') : m}:${String(r).padStart(2, '0')}`
}

/** Two equal cards that wrap on a narrow window. */
const columns = (ctx: WebUiPanelContext): HTMLDivElement => {
  const el = ctx.ui.h('div')
  el.style.display = 'grid'
  el.style.gap = '16px'
  el.style.gridTemplateColumns = 'repeat(auto-fit, minmax(320px, 1fr))'
  el.style.alignItems = 'stretch'
  return el
}

/* ------------------------------------------------------------------ 自己看 */

const selfwatchPanel: WebUiPanel = {
  mount(ctx: WebUiPanelContext) {
    const { ui, root } = ctx
    const err = ui.msgline()

    const summary = ui.sheet({
      title: '自己看',
      en: 'self watch',
      desc: '不开浏览器，按排期自己挑视频看。下面两个开关互相独立，只开一个也能用。',
    })
    root.appendChild(summary.el)
    const summaryStats = ui.statgrid()
    const last = ui.msgline()
    summary.body.append(summaryStats, last, err)

    const cards = columns(ctx)
    root.appendChild(cards)

    interface Card {
      toggle: WebUiCheckbox
      pill: HTMLSpanElement
      stats: HTMLDivElement
      run: (frames?: number) => Promise<void>
      apply: (m: ModeState) => void
    }

    const makeCard = (mode: 'text' | 'frames'): Card => {
      const zh = mode === 'text' ? '只看文字' : '带画面'
      const box = ui.sheet({
        title: zh,
        en: mode === 'text' ? 'text only' : 'with frames',
        desc:
          mode === 'text'
            ? '读简介、字幕、弹幕和热评。几乎不花 token。'
            : '再抽几张 480p 截图一起看。每张约 425～550 token，看得越多越贵。',
      })
      cards.appendChild(box.el)
      // the kit's sheets are flat on a tabbed page; make each mode read as one card
      box.el.style.background = 'var(--sheet-2)'
      box.el.style.border = '1px solid var(--line)'
      box.el.style.borderRadius = '12px'
      box.el.style.padding = '16px 18px'
      box.el.style.display = 'flex'
      box.el.style.flexDirection = 'column'
      box.el.style.height = '100%'
      box.el.style.boxSizing = 'border-box'

      const bar = ui.rowbar()
      const toggle = ui.checkbox('开启', {
        title: mode === 'text' ? '按排期自己看视频，只读文字' : '按排期自己看视频，并带几张截图',
        onChange: (checked) => void save(mode, checked),
      })
      const statePill = ui.pill('未启用', 'off')
      bar.append(toggle.el, statePill)
      box.body.append(bar)

      const stats = ui.statgrid()
      box.body.append(stats)

      const foot = ui.rowbar()
      foot.style.marginTop = 'auto'
      foot.style.marginBottom = '0'
      const runBtn = ui.button('现在看一次', { variant: 'primary', size: 'sm', onClick: () => void card.run() })
      foot.append(ui.h('span', 'grow'))
      if (mode === 'frames') foot.append(ui.button('看 2 张', { size: 'sm', onClick: () => void card.run(2) }))
      foot.append(runBtn)
      box.body.append(foot)

      const cost = ui.h('div', null, mode === 'text' ? '一次约 1～2k token' : '2 张约 0.9k · 9 张约 4.5k token')
      cost.style.color = 'var(--ink-dim)'
      cost.style.fontSize = '12px'
      cost.style.marginTop = '10px'
      box.body.append(cost)

      const card: Card = {
        toggle,
        pill: statePill,
        stats,
        run: async (frames?: number) => {
          const hold = ui.busy(mode === 'text' ? '正在看一个视频…' : '正在看，抽帧要一会儿…')
          const dis = ui.disable(toggle.input, runBtn)
          try {
            const r = await ctx.invoke<{ message: string }>('run', [{ mode, frames }])
            ui.toast(r.message, 'ok')
            await load()
            await ctx.refresh()
          } catch (e) {
            err.textContent = String(e)
            err.classList.add('bad')
          } finally {
            dis.dispose()
            hold.dispose()
          }
        },
        apply: (m: ModeState) => {
          toggle.setChecked(m.enabled)
          statePill.className = m.enabled ? 'pill on' : 'pill off'
          statePill.textContent = m.enabled ? '已启用' : '未启用'
          stats.replaceChildren(
            ui.stat({ k: '今天', v: m.today, unit: '次' }),
            ui.stat({ k: '每天上限', v: m.max > 0 ? m.max : '不限', unit: m.max > 0 ? '次' : undefined }),
            ui.stat({ k: '下次排期', v: m.enabled ? nextText(m.next) : '—' }),
          )
        },
      }
      return card
    }

    const textCard = makeCard('text')
    const framesCard = makeCard('frames')

    async function save(mode: 'text' | 'frames', on: boolean): Promise<void> {
      err.textContent = ''
      err.classList.remove('bad')
      try {
        const key = mode === 'text' ? `${K}.selfText.enabled` : `${K}.selfFrames.enabled`
        const message = await ctx.setConfig(mode === 'text' ? GROUP_TEXT : GROUP_FRAMES, { [key]: on })
        if (message) ui.toast(message, 'ok')
        await load()
        await ctx.refresh()
      } catch (e) {
        err.textContent = String(e)
        err.classList.add('bad')
        await load()
      }
    }

    async function load(): Promise<void> {
      const s = await ctx.invoke<SelfWatchState>('state')
      if (ctx.signal.aborted) return
      textCard.apply(s.text)
      framesCard.apply(s.frames)

      const on = [s.text.enabled ? '文字开' : '文字关', s.frames.enabled ? '画面开' : '画面关']
      summaryStats.replaceChildren(
        ui.stat({ k: '今天·文字', v: s.text.today, unit: '次' }),
        ui.stat({ k: '今天·画面', v: s.frames.today, unit: '次' }),
        ui.stat({ k: '开关', v: on.join(' · '), accent: s.text.enabled || s.frames.enabled }),
      )
      last.textContent = s.lastTitle
        ? `上次 ${hhmm(s.lastAt)}《${s.lastTitle.slice(0, 28)}》${s.lastMode === 'frames' ? '（带画面）' : '（只看文字）'}`
        : '还没自己看过。'
      err.textContent = s.lastError ? `上次出错：${s.lastError}` : ''
      err.classList.toggle('bad', Boolean(s.lastError))
    }

    ctx.interval(() => {
      void load().catch((e: unknown) => { err.textContent = String(e); err.classList.add('bad') })
    }, 3000)
    void load().catch((e: unknown) => { err.textContent = String(e); err.classList.add('bad') })
  },
}

/* --------------------------------------------------------------- 一起看 */

const playerPanel: WebUiPanel = {
  mount(ctx: WebUiPanelContext) {
    const { ui, root } = ctx
    const card = ui.sheet({
      title: '一起看',
      en: 'watch together',
      desc: '开一个真的 B 站窗口，你俩看的是同一个画面。窗口开着的时候，它每隔几秒给你一张观察帧。',
    })
    root.appendChild(card.el)

    const stats = ui.statgrid()
    card.body.append(stats)

    const bar = ui.rowbar()
    const openBtn = ui.button('打开 B 站窗口', { variant: 'primary', onClick: () => void act('browser-open') })
    const closeBtn = ui.button('关闭窗口', { variant: 'danger', onClick: () => void act('browser-close') })
    bar.append(openBtn, closeBtn)
    card.body.append(bar)

    const err = ui.msgline()
    const info = ui.h('div')
    card.body.append(info, err)

    const hint = ui.h('div', null, '窗口关着。点上面的按钮打开 B 站，之后这里会显示在放什么、进度和最近一张观察帧。')
    hint.style.color = 'var(--ink-dim)'
    hint.style.fontSize = '13px'
    hint.style.padding = '10px 0'

    const img = ui.h('img')
    img.alt = '最近一张观察帧'
    img.style.maxWidth = '100%'
    img.style.marginTop = '12px'
    img.style.borderRadius = '10px'
    img.style.cursor = 'zoom-in'
    img.hidden = true
    img.addEventListener('click', () => { if (img.src) ui.lightbox(img.src, '最近一张观察帧') })
    card.body.append(img)

    let shownAt: string | null = null
    let url: string | null = null

    async function act(method: string): Promise<void> {
      err.textContent = ''
      err.classList.remove('bad')
      const hold = ui.busy(method === 'browser-open' ? '正在打开浏览器窗口…' : '正在关闭…')
      const dis = ui.disable(openBtn, closeBtn)
      try {
        const r = await ctx.invoke<{ message: string }>(method)
        ui.toast(r.message, 'ok')
        await load()
        await ctx.refresh()
      } catch (e) {
        err.textContent = String(e)
        err.classList.add('bad')
      } finally {
        dis.dispose()
        hold.dispose()
      }
    }

    async function load(): Promise<void> {
      const s = await ctx.invoke<PlayerState>('state')
      if (ctx.signal.aborted) return
      const open = s.mode !== 'idle'
      openBtn.disabled = open
      closeBtn.disabled = !open
      openBtn.style.display = open ? 'none' : ''
      closeBtn.style.display = open ? '' : 'none'
      stats.replaceChildren(
        ui.stat({ k: '窗口', v: WINDOW_TEXT[s.mode], accent: open }),
        ui.stat({ k: '播放', v: PLAY_TEXT[s.mode] }),
        ui.stat({ k: '登录', v: s.login ? s.uname || '已登录' : '未登录' }),
      )
      info.replaceChildren(
        open
          ? ui.kv([
              { k: '页面', v: s.url || '—' },
              { k: '视频', v: s.video ? `${s.video.title}（${s.video.owner}，${clock(s.video.duration)}）` : '—' },
              {
                k: '进度',
                v: s.playback ? `${clock(s.playback.t)} / ${clock(s.playback.duration)} · ${s.playback.paused ? '暂停' : '播放'} · ${s.playback.width}×${s.playback.height}` : '—',
              },
              { k: '候选帧', v: `${s.samples} 张（每 0.5 秒取一张）` },
              { k: '字幕', v: s.subtitle ?? '没有' },
              { k: '视频弹幕', v: `${s.danmaku} 条` },
            ])
          : hint,
      )
      if (s.lastMontageAt && s.lastMontageAt !== shownAt) {
        shownAt = s.lastMontageAt
        const blob = await ctx.invokeBinary('montage')
        if (ctx.signal.aborted) return
        if (url) URL.revokeObjectURL(url)
        url = URL.createObjectURL(blob)
        img.src = url
        img.hidden = false
      } else if (!s.lastMontageAt) {
        img.hidden = true
      }
    }

    ctx.own({ dispose: () => { if (url) URL.revokeObjectURL(url) } })
    ctx.interval(() => { void load().catch((e: unknown) => { err.textContent = String(e); err.classList.add('bad') }) }, 2000)
    void load().catch((e: unknown) => { err.textContent = String(e); err.classList.add('bad') })
  },
}

/* ---------------------------------------------------------------- 授权 */

const authPanel: WebUiPanel = {
  mount(ctx: WebUiPanelContext) {
    const { ui, root } = ctx
    const card = ui.sheet({
      title: 'B 站授权',
      en: 'bilibili sign-in',
      desc: '两种都行：在这里扫码，或直接在 B 站窗口里登录——窗口里登录的 cookie 会自动收回来，重启也还在。登录后才有字幕、高画质和评论。',
    })
    root.appendChild(card.el)
    const body = ui.h('div')
    const qrBox = ui.h('div')
    qrBox.style.margin = '12px 0'
    const err = ui.msgline()
    card.body.append(body, qrBox, err)
    let polling = false
    let shownQrAt: string | null = null
    let lastSig = ''

    const act = async (method: string) => {
      err.textContent = ''
      try {
        const r = await ctx.invoke<{ message?: string } | undefined>(method)
        if (r && typeof r === 'object' && r.message) ui.toast(r.message, 'ok')
        lastSig = ''
        await load()
      } catch (e) {
        err.textContent = String(e)
      }
    }

    const showQr = async (startedAt: string | null) => {
      if (shownQrAt === startedAt) return
      shownQrAt = startedAt
      qrBox.replaceChildren()
      if (!startedAt) return
      const blob = await ctx.invokeBinary('qr')
      if (ctx.signal.aborted) return
      const img = ui.h('img')
      img.alt = '登录二维码'
      img.width = 240
      img.height = 240
      img.style.background = '#fff'
      img.style.padding = '8px'
      img.style.borderRadius = '10px'
      img.src = URL.createObjectURL(blob)
      ctx.own({ dispose: () => URL.revokeObjectURL(img.src) })
      qrBox.append(img)
    }

    async function load() {
      const s = await ctx.invoke<AuthState>('state')
      if (ctx.signal.aborted) return
      polling = s.status === 'pending' || s.status === 'scanned'
      // 每 3 秒轮一次；状态没变就不重建，免得按钮每隔几秒闪一下
      const sig = JSON.stringify(s)
      if (sig === lastSig) return
      lastSig = sig
      body.replaceChildren()
      const state = ui.rowbar()
      state.append(ui.pill(AUTH_TEXT[s.status], s.isLogin ? 'on' : 'off'))
      if (s.uname) state.append(ui.h('span', null, s.uname))
      if (s.expiresAt) state.append(ui.h('span', null, `cookie 有效期至 ${s.expiresAt.slice(0, 10)}`))
      state.append(ui.h('span', 'grow'))
      state.append(ui.h('span', null, `cookie ${s.cookies} 个${s.browserOpen ? '' : ' · 窗口关着'}`))
      body.append(state)

      const row = ui.rowbar()
      const loginBtn = ui.button('在窗口里登录', { variant: s.isLogin ? 'plain' : 'primary', onClick: () => void act('login') })
      loginBtn.title = '打开 B 站登录页；在窗口里登录完，cookie 会自动收回来'
      const harvestBtn = ui.button('从浏览器回收', { onClick: () => void act('harvest') })
      harvestBtn.title = '现在就去窗口里读一次 cookie'
      row.append(loginBtn)
      row.append(ui.button(s.isLogin ? '重新扫码' : '扫码登录', { variant: s.isLogin ? 'plain' : 'primary', onClick: () => void act('start') }))
      row.append(harvestBtn)
      row.append(ui.button('核验登录', { onClick: () => void act('refresh') }))
      if (s.status !== 'none' || s.isLogin) row.append(ui.button('登出', { variant: 'danger', onClick: () => void act('logout') }))
      body.append(row)

      if (s.detail) body.append(ui.msgline(s.detail, s.status === 'error'))
      await showQr(polling ? s.startedAt : null)
    }

    // 自动回收在后台发生，登录态要自己刷出来，所以一直轮询（只问内存，不联网）
    ctx.interval(() => { void load().catch((e: unknown) => { err.textContent = String(e) }) }, 3000)
    void load().catch((e: unknown) => { err.textContent = String(e) })
  },
}

const bundle: WebUiClientBundle = { panels: { auth: authPanel, player: playerPanel, selfwatch: selfwatchPanel } }
export default bundle
