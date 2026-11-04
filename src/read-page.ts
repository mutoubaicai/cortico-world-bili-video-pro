/**
 * 读任意公开网页的正文。
 *
 * 复用扩展已经开着的那只浏览器：默认在同一个进程里开一个独立的浏览器上下文（隐身、不带 cookie），
 * 新开一页读完就关，窗口里正在播放的那一页一下都不碰。开了 `useLogin` 就改用浏览器的默认上下文，
 * 以这只浏览器里登录的账号身份去读：仍然只新开一个页签，读完只关那一页，不关上下文。
 * 代价是读到的内容可能是「她自己的账号」视角的，登录站点也可能因为反爬照样给验证页。
 *
 * 网络这一侧是 SSRF 的地界：只认 http/https，域名必须先解析，解析出来的每个地址都得是公网；
 * 重定向由浏览器自己跟，但每次跳转都会经过请求拦截，所以每一跳都重新校验一遍。
 * （不去看响应的 remoteAddress：很多人的浏览器走本机代理，那里只会是 127.0.0.1。）
 *
 * 正文提取是 readability 风格的启发式（src/read-page.ts 里的 EXTRACT_TEXT）：先挑最像正文的
 * 容器，再把 heading / li / p / table 走成 Markdown；挑不出来就退回 body.innerText。
 *
 * 参考了 cortico-world-surfing 的 network.ts / page-reader.ts（MIT，见 THIRD_PARTY_NOTICES.md），
 * 这里改成复用 puppeteer-core，不再起 playwright。
 */
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import type { BrowserContext, Page } from 'puppeteer-core';
import { fetchImage, MAX_TOTAL_IMAGE_BYTES } from './images.ts';

/** 浏览器路径带回来的一张图（封面 / 首屏截图）。 */
export interface PageBlob {
  bytes: Uint8Array;
  mime: string;
  name: string;
}

export interface PageDigest {
  /** 最终地址（跟随重定向后）。 */
  url: string;
  title: string;
  /** 正文，Markdown 或纯文本。 */
  text: string;
  /** 页面 HTML 的字节数（序列化后的 DOM）。 */
  bytes: number;
  truncated: boolean;
  /** 页面里的视频封面 / 首屏截图；只在要图时才有。 */
  blobs?: PageBlob[];
  /** 页面里有 <video>（视频本身不下载）。 */
  hasVideo?: boolean;
  /** blobs 里有一张视频封面。 */
  videoCover?: boolean;
  /** blobs 里有一张首屏截图。 */
  screenShot?: boolean;
}

/** 能开独立浏览上下文的东西；`VideoBrowser` 和 puppeteer 的 `Browser` 都满足它。 */
export interface BrowserRef {
  createBrowserContext(options?: { proxyServer?: string }): Promise<BrowserContext>;
  /** 带登录态读时用的默认上下文（里面的 cookie 是这只浏览器登录过的）。没有就退不回登录态。 */
  defaultBrowserContext?(): Promise<BrowserContext>;
}

export type PageReadFailure =
  | 'invalid_input'
  | 'address_denied'
  | 'timeout'
  | 'network_error'
  | 'protocol_error'
  | 'content_unavailable'
  | 'browser_unavailable';

/** 读不到时抛它；`message` 是给模型看的人话。 */
export class PageReadError extends Error {
  constructor(readonly kind: PageReadFailure, message: string) {
    super(message);
    this.name = 'PageReadError';
  }
}

const MAX_URL_LENGTH = 8192;
const LOCAL_SUFFIX = /(^|\.)(localhost|local|localdomain|internal|intranet|lan|home|corp|onion)$/;

/* ---------- 地址校验 ---------- */

function isPublicV4(address: string): boolean {
  const parts = address.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  const [a = 0, b = 0, c = 0] = parts;
  if (a === 0 || a === 10 || a === 127) return false;
  if (a === 169 && b === 254) return false;
  if (a === 172 && b >= 16 && b <= 31) return false;
  if (a === 192 && b === 168) return false;
  // 运营商级 NAT、链路本地以外的保留段，一并按内网处理
  if (a === 100 && b >= 64 && b <= 127) return false;
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return false;
  if (a === 198 && (b === 18 || b === 19)) return false;
  if (a === 198 && b === 51 && c === 100) return false;
  if (a === 203 && b === 0 && c === 113) return false;
  if (a >= 224) return false;
  return true;
}

/** 把 IPv6 拆成 8 个 16 位分组；认不出返回 null。IPv4 嵌在末尾的写法一并展开。 */
function parseV6(address: string): number[] | null {
  let text = address.split('%')[0] ?? '';
  const embedded = /(\d{1,3}(?:\.\d{1,3}){3})$/.exec(text);
  if (embedded) {
    const v4 = embedded[1]!.split('.').map(Number);
    if (v4.length !== 4 || v4.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
    const hi = ((v4[0]! << 8) | v4[1]!).toString(16);
    const lo = ((v4[2]! << 8) | v4[3]!).toString(16);
    text = `${text.slice(0, -embedded[1]!.length)}${hi}:${lo}`;
  }
  const halves = text.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(':') : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  if (halves.length === 1 && head.length !== 8) return null;
  const gap = 8 - head.length - tail.length;
  if (halves.length === 2 && gap < 0) return null;
  const groups = [...head, ...new Array<string>(halves.length === 2 ? gap : 0).fill('0'), ...tail].map((part) => (/^[0-9a-f]{1,4}$/i.test(part) ? parseInt(part, 16) : NaN));
  if (groups.length !== 8 || groups.some((n) => !Number.isInteger(n) || n < 0 || n > 0xffff)) return null;
  return groups;
}

function isPublicV6(address: string): boolean {
  const g = parseV6(address);
  if (!g) return false;
  const [g0 = 0, g1 = 0, g2 = 0, g3 = 0, g4 = 0, g5 = 0, g6 = 0, g7 = 0] = g;
  // ::  与 ::1
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0 && g6 === 0 && g7 <= 1) return false;
  // IPv4 映射 / IPv4 兼容 / NAT64：按里面的 v4 判
  const mapped = g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && (g5 === 0xffff || g5 === 0);
  const nat64 = g0 === 0x64 && g1 === 0xff9b && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0;
  if (mapped || nat64) return isPublicV4(`${g6 >> 8}.${g6 & 0xff}.${g7 >> 8}.${g7 & 0xff}`);
  // fc00::/7 唯一本地，fe80::/10 链路本地，ff00::/8 组播
  if ((g0 & 0xfe00) === 0xfc00) return false;
  if ((g0 & 0xffc0) === 0xfe80) return false;
  if ((g0 & 0xff00) === 0xff00) return false;
  // 2001:db8::/32 文档样例，100::/64 丢弃前缀
  if (g0 === 0x2001 && g1 === 0x0db8) return false;
  if (g0 === 0x0100 && g1 === 0 && g2 === 0 && g3 === 0) return false;
  // 只认 2000::/3 的全球单播
  return (g0 & 0xe000) === 0x2000;
}

/** 这个地址能不能读：公网单播才放行，内网、回环、链路本地、保留段一律拒。 */
export function isPublicAddress(address: string): boolean {
  const raw = address.trim().replace(/^\[|\]$/g, '').replace(/%.*$/, '');
  const version = isIP(raw);
  if (version === 4) return isPublicV4(raw);
  if (version === 6) return isPublicV6(raw);
  return false;
}

/** 只放行公开的 http/https 地址；`file:`、`data:`、带账号的地址和本机名字都在这里挡掉。 */
export function validatePublicUrl(input: string): URL {
  if (typeof input !== 'string' || input.trim() === '' || input.length > MAX_URL_LENGTH) {
    throw new PageReadError('invalid_input', '需要一条完整的 http(s) 网址。');
  }
  let url: URL;
  try {
    url = new URL(input.trim());
  } catch {
    throw new PageReadError('invalid_input', '这不像一个完整网址：要带 http:// 或 https://。');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new PageReadError('protocol_error', '只读 http/https 网页，file:// 和 data: 这类地址不读。');
  }
  if (url.username || url.password) throw new PageReadError('address_denied', '地址里带着账号密码，不读。');
  const host = url.hostname.toLowerCase().replace(/\.$/, '');
  if (!host) throw new PageReadError('invalid_input', '网址里没有主机名。');
  url.hostname = host;
  const bare = host.replace(/^\[|\]$/g, '');
  if (isIP(bare)) {
    if (!isPublicAddress(bare)) throw new PageReadError('address_denied', '这个地址指向内网或保留地址，不给读。');
    return url;
  }
  if (!host.includes('.') || LOCAL_SUFFIX.test(host)) {
    throw new PageReadError('address_denied', '只读公开域名，不读本机或内网名字。');
  }
  return url;
}

/** 解析域名，要求每一个地址都是公网；返回解析结果供调用方核对。 */
export async function resolvePublicHostname(hostname: string, timeoutMs: number): Promise<string[]> {
  const bare = hostname.replace(/^\[|\]$/g, '');
  if (isIP(bare)) return [bare];
  let timer: ReturnType<typeof setTimeout> | null = null;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new PageReadError('timeout', `解析域名 ${hostname} 超时。`)), Math.max(1000, Math.min(timeoutMs, 5000)));
  });
  let list: Array<{ address: string }>;
  try {
    list = await Promise.race([lookup(hostname, { all: true, verbatim: true }), deadline]);
  } catch (err) {
    if (err instanceof PageReadError) throw err;
    throw new PageReadError('network_error', `解析不了域名 ${hostname}，可能不存在或者断网了。`);
  } finally {
    if (timer) clearTimeout(timer);
  }
  if (list.length === 0) throw new PageReadError('network_error', `解析不了域名 ${hostname}。`);
  if (list.some((entry) => !isPublicAddress(entry.address))) {
    throw new PageReadError('address_denied', `${hostname} 解析到了内网地址，不给读。`);
  }
  return list.map((entry) => entry.address);
}

/* ---------- 正文提取 ---------- */

/**
 * 页内脚本用字符串写：TS 加载器会把函数编译出页面没有的辅助函数（同 browser.ts 的约定）。
 * 只读 DOM，不发请求。
 */
const EXTRACT_TEXT = `(() => {
  const SKIP = new Set(['SCRIPT','STYLE','NOSCRIPT','TEMPLATE','SVG','CANVAS','IFRAME','NAV','HEADER','FOOTER','ASIDE','FORM','BUTTON','INPUT','SELECT','TEXTAREA','VIDEO','AUDIO','OBJECT','EMBED','DIALOG','LINK','META']);
  const text = (el) => ((el.innerText || el.textContent || '') + '').replace(/\\s+/g, ' ').trim();
  const blocks = [];
  const push = (value) => { const t = (value || '').trim(); if (t) blocks.push(t); };
  const hasBlocks = (el) => el.querySelector('p,h1,h2,h3,h4,h5,h6,ul,ol,table,pre,blockquote,div,section,article,figure') !== null;
  const listToText = (el, ordered) => {
    let n = 0;
    for (const li of Array.from(el.children)) {
      if (li.tagName !== 'LI') continue;
      n += 1;
      const t = text(li);
      if (t) push((ordered ? n + '. ' : '- ') + t);
    }
  };
  const tableToText = (el) => {
    const rows = [];
    for (const tr of Array.from(el.querySelectorAll('tr')).slice(0, 80)) {
      const cells = Array.from(tr.children).map((cell) => text(cell).replace(/\\|/g, '/')).filter((cell) => cell !== '');
      if (cells.length) rows.push('| ' + cells.join(' | ') + ' |');
    }
    if (rows.length) push(rows.join('\\n'));
  };
  const NOISE = '.mw-jump-link,#centralNotice,.vector-header,.vector-menu,.nav,.navbar,.menu,.sidebar,.breadcrumb,.footer,.advert,.ads,.share,.social,[role="navigation"],[role="banner"],[role="complementary"],[aria-hidden="true"]';
  const noise = (el) => {
    try { if (el.matches(NOISE)) return true; } catch (error) { /* 老浏览器不认选择器 */ }
    const plain = el.textContent || '';
    if (plain.length === 0 || plain.length > 400) return false;
    const links = el.querySelectorAll('a');
    if (links.length === 0) return false;
    let linkLen = 0;
    for (const a of Array.from(links)) linkLen += (a.textContent || '').length;
    return linkLen / plain.length > 0.75;
  };
  const convert = (el) => {
    for (const child of Array.from(el.children)) {
      const tag = child.tagName;
      if (SKIP.has(tag)) continue;
      if (child.getAttribute('aria-hidden') === 'true') continue;
      if (!/^H[1-6]$/.test(tag) && noise(child)) continue;
      if (/^H[1-6]$/.test(tag)) { const t = text(child); if (t) push('#'.repeat(Number(tag[1])) + ' ' + t); continue; }
      if (tag === 'PRE') { const t = (child.innerText || '').replace(/\\s+$/, ''); if (t.trim()) push(t); continue; }
      if (tag === 'TABLE') { tableToText(child); continue; }
      if (tag === 'UL' || tag === 'OL') { listToText(child, tag === 'OL'); continue; }
      if (tag === 'BLOCKQUOTE') { const t = text(child); if (t) push('> ' + t); continue; }
      if (tag === 'P' || tag === 'FIGCAPTION' || tag === 'DD' || tag === 'DT') { const t = text(child); if (t) push(t); continue; }
      if (tag === 'HR' || tag === 'BR') continue;
      if (hasBlocks(child)) { convert(child); continue; }
      const t = text(child);
      if (t) push(t);
    }
  };
  const candidates = [];
  const selectors = ['article','main','[role="main"]','#content','#main','#js_content','.article','.post','.entry-content','.markdown-body','.article-content','.post-content','.rich_media_content','.content'];
  for (const sel of selectors) {
    try { for (const el of Array.from(document.querySelectorAll(sel))) candidates.push(el); } catch (error) { /* 选择器不认识就跳过 */ }
  }
  if (document.body) candidates.push(document.body);
  let root = document.body;
  let best = -1;
  for (const el of candidates) {
    if (!el) continue;
    const plain = el.innerText || '';
    if (plain.length < 200) continue;
    const linkLen = Array.from(el.querySelectorAll('a')).reduce((sum, a) => sum + ((a.innerText || '').length), 0);
    const score = plain.length - linkLen * 0.8;
    if (score > best) { best = score; root = el; }
  }
  if (root) convert(root);
  let out = blocks.join('\\n\\n').replace(/\\n{3,}/g, '\\n\\n').trim();
  if (out.length < 80 && document.body) {
    out = (document.body.innerText || '').replace(/[ \\t]+/g, ' ').replace(/\\n{3,}/g, '\\n\\n').trim();
  }
  const meta = document.querySelector('meta[property="og:title"], meta[name="title"]');
  const title = ((document.title || '') || (meta && meta.getAttribute('content')) || '').trim();
  const bytes = new Blob([document.documentElement ? document.documentElement.outerHTML : '']).size;
  const imgs = document.querySelectorAll('img');
  const contentImages = root ? root.querySelectorAll('img').length : imgs.length;
  const videoEl = Array.from(document.querySelectorAll('video')).find((v) => {
    const r = v.getBoundingClientRect();
    return r.width >= 40 && r.height >= 40;
  }) || document.querySelector('video');
  let video = null;
  if (videoEl) {
    const r = videoEl.getBoundingClientRect();
    const rawPoster = videoEl.poster || videoEl.getAttribute('poster') || '';
    let poster = '';
    try { poster = rawPoster ? new URL(rawPoster, document.baseURI).href : ''; } catch (error) { poster = ''; }
    video = {
      poster: /^https?:/i.test(poster) ? poster : '',
      x: Math.max(0, r.x), y: Math.max(0, r.y),
      width: r.width, height: r.height,
    };
  }
  return { title: title, text: out, bytes: bytes, images: contentImages, pageImages: imgs.length, video: video };
})()`;

interface Extracted {
  title: string;
  text: string;
  bytes: number;
  /** 正文区块里的 <img> 数。 */
  images?: number;
  /** 整页的 <img> 数。 */
  pageImages?: number;
  /** 页面里的第一个 <video>；没有就是 null。 */
  video?: { poster?: string; x?: number; y?: number; width?: number; height?: number } | null;
}

/* ---------- 读页 ---------- */

function remaining(deadline: number): number {
  return Math.max(500, deadline - Date.now());
}

function humanize(error: unknown, timeoutMs: number): PageReadError {
  if (error instanceof PageReadError) return error;
  const err = error as { name?: string; message?: string } | null;
  const message = String(err?.message ?? '');
  if (err?.name === 'TimeoutError' || /timeout/i.test(message)) {
    return new PageReadError('timeout', `网页 ${Math.round(timeoutMs / 1000)} 秒内没打开，可能太慢或者被拦住了。`);
  }
  if (/ERR_NAME_NOT_RESOLVED|ERR_NAME_RESOLUTION_FAILED/i.test(message)) {
    return new PageReadError('network_error', '域名解析不了，检查一下网址有没有写错。');
  }
  if (/ERR_INTERNET_DISCONNECTED|ERR_NETWORK_CHANGED|ERR_CONNECTION/i.test(message)) {
    return new PageReadError('network_error', '连不上这个网页，可能断网了或者站点拒绝连接。');
  }
  if (/ERR_CERT|ERR_SSL/i.test(message)) {
    return new PageReadError('network_error', '这个站点的 HTTPS 证书有问题，不读。');
  }
  if (/ERR_BLOCKED_BY_CLIENT|ERR_FAILED/i.test(message)) {
    return new PageReadError('address_denied', '请求被拦下了：目标不是允许公开读取的地址。');
  }
  return new PageReadError('network_error', `打不开这个网页${message ? `：${message.replace(/^net::/, '')}` : ''}。`);
}

/**
 * 这一次用不用登录态：单次调用的 `asLogin` 优先，没给就按配置；两边都不是 true 就当隐身。
 * 配置和参数都可能是脏值（旧配置、模型瞎填），这里只认布尔。
 */
export function resolveUseLogin(configured: unknown, override?: unknown): boolean {
  if (typeof override === 'boolean') return override;
  return configured === true;
}

/* ---------- 浏览器路径的图：视频封面 / 首屏截图 ---------- */

interface MediaResult {
  blobs: PageBlob[];
  hasVideo: boolean;
  videoCover: boolean;
  screenShot: boolean;
}

/** 截视频元素那块；元素句柄截不到就按 DOMRect 裁一块。 */
async function videoElementShot(
  page: Page,
  video: { x?: number; y?: number; width?: number; height?: number },
): Promise<Uint8Array | null> {
  try {
    const handle = typeof page.$ === 'function' ? await page.$('video') : null;
    if (handle) {
      const shot = await handle.screenshot({ type: 'jpeg', quality: 85 });
      if (shot && shot.byteLength > 0) return shot;
    }
    const width = Number(video.width ?? 0);
    const height = Number(video.height ?? 0);
    if (typeof page.screenshot !== 'function' || !(width >= 40) || !(height >= 40)) return null;
    const x = Number.isFinite(Number(video.x)) ? Math.max(0, Math.round(Number(video.x))) : 0;
    const y = Number.isFinite(Number(video.y)) ? Math.max(0, Math.round(Number(video.y))) : 0;
    return await page.screenshot({
      type: 'jpeg',
      quality: 85,
      clip: { x, y, width: Math.round(width), height: Math.round(height) },
    });
  } catch {
    return null;
  }
}

/** 首屏截图：正文里几乎没图、但页面有图时补一张，让她看得见版面。 */
async function firstScreenShot(page: Page): Promise<Uint8Array | null> {
  try {
    if (typeof page.screenshot !== 'function') return null;
    return await page.screenshot({ type: 'jpeg', quality: 80 });
  } catch {
    return null;
  }
}

/**
 * 浏览器读到正文之后顺手取两张图（都在页面对象还活着的时候做）：
 *   - 页面有 `<video>`：先试 `poster`，取不到就截视频元素那块，叫 `web-video-cover`；
 *   - 正文里的 `<img>` 少于 1 张、但整页有图：截首屏，叫 `web-screen`。
 * 视频本身不下载。任何一张失败都只是少一张，不影响正文。
 */
async function readPageMedia(
  page: Page,
  digest: Extracted,
  opts: { deadline: number; maxImageBytes: number },
): Promise<MediaResult> {
  const out: MediaResult = { blobs: [], hasVideo: Boolean(digest?.video), videoCover: false, screenShot: false };
  let used = 0;
  const video = digest?.video;

  if (video) {
    if (video.poster) {
      try {
        const got = await fetchImage(video.poster, {
          maxBytes: Math.min(opts.maxImageBytes, MAX_TOTAL_IMAGE_BYTES),
          timeoutMs: Math.max(1000, Math.min(remaining(opts.deadline), 6000)),
        });
        out.blobs.push({ bytes: got.bytes, mime: got.mime, name: 'web-video-cover' });
        out.videoCover = true;
        used += got.bytes.byteLength;
      } catch {
        // poster 没有/被拦：下面截元素
      }
    }
    if (!out.videoCover && used < MAX_TOTAL_IMAGE_BYTES) {
      const shot = await videoElementShot(page, video);
      if (shot && used + shot.byteLength <= MAX_TOTAL_IMAGE_BYTES) {
        out.blobs.push({ bytes: shot, mime: 'image/jpeg', name: 'web-video-cover' });
        out.videoCover = true;
        used += shot.byteLength;
      }
    }
  }

  const contentImages = Number(digest?.images ?? 0);
  const pageImages = Number(digest?.pageImages ?? 0);
  if (contentImages < 1 && pageImages > 0 && used < MAX_TOTAL_IMAGE_BYTES) {
    const shot = await firstScreenShot(page);
    if (shot && used + shot.byteLength <= MAX_TOTAL_IMAGE_BYTES) {
      out.blobs.push({ bytes: shot, mime: 'image/jpeg', name: 'web-screen' });
      out.screenShot = true;
    }
  }
  return out;
}

/**
 * 在 `browser` 里开一个临时上下文读一页，读完关掉。返回截断后的正文。
 *
 * 不动窗口里现成的 page；浏览器本来就是共用的，不另外起进程。
 * `opts.useLogin` 为真时借默认上下文（带登录 cookie）：只新开一个页签，读完只关这个页签，
 * 上下文和别的页签一概不动。
 */
export async function readPage(
  browser: BrowserRef,
  input: string,
  opts: { maxChars: number; timeoutMs: number; useLogin?: boolean; wantImages?: boolean; maxImageBytes?: number },
): Promise<PageDigest> {
  const useLogin = opts.useLogin === true;
  const wantImages = opts.wantImages !== false;
  const maxImageBytes = Math.max(64 * 1024, Math.min(Math.round(opts.maxImageBytes ?? 2 * 1024 * 1024), MAX_TOTAL_IMAGE_BYTES));
  const timeoutMs = Math.max(1000, Math.round(opts.timeoutMs));
  const maxChars = Math.max(200, Math.round(opts.maxChars));
  const deadline = Date.now() + timeoutMs;
  const target = validatePublicUrl(input);
  const verdicts = new Map<string, Promise<string[]>>();
  let denied: string | null = null;

  const check = (hostname: string): Promise<string[]> => {
    const key = hostname.toLowerCase();
    let hit = verdicts.get(key);
    if (!hit) {
      hit = resolvePublicHostname(key, remaining(deadline));
      verdicts.set(key, hit);
    }
    return hit;
  };

  let context: BrowserContext | null = null;
  /** 只关自己开的上下文；默认上下文是浏览器的，关了窗口里那页就没了。 */
  let ownedContext = false;
  let page: Page | null = null;
  try {
    // 先核一遍入口，别为了一个注定被拒的地址把页签开出来
    await check(target.hostname);

    if (useLogin) {
      const openDefault = browser.defaultBrowserContext?.bind(browser);
      if (!openDefault) {
        throw new PageReadError('browser_unavailable', '这个浏览器不支持带登录态读网页，先用隐身模式读公开页。');
      }
      context = await openDefault().catch(() => {
        throw new PageReadError('browser_unavailable', '找不到浏览器的默认窗口，读不了带登录态的网页（把窗口关掉重开试试）。');
      });
    } else {
      context = await browser.createBrowserContext().catch(() => {
        throw new PageReadError('browser_unavailable', '浏览器不让开临时的隐身窗口，读不了网页（企业策略或浏览器版本太旧）。');
      });
      ownedContext = true;
    }
    page = await context.newPage();
    page.setDefaultTimeout(Math.min(timeoutMs, 15000));
    page.setDefaultNavigationTimeout(remaining(deadline));

    // 每一跳都会经过这里：导航必须过；页面自己发的 xhr/fetch 也过，但拦下来不至于整页失败
    const guard = async (raw: string, fatal: boolean): Promise<boolean> => {
      let url: URL;
      try {
        url = new URL(raw);
      } catch {
        if (fatal) denied ??= '网址格式不对，读不了。';
        return false;
      }
      if (url.protocol !== 'http:' && url.protocol !== 'https:') {
        if (fatal) denied ??= '只读 http/https 网页。';
        return false;
      }
      try {
        validatePublicUrl(url.href);
        await check(url.hostname);
        return true;
      } catch (err) {
        if (fatal) denied ??= (err as Error).message;
        return false;
      }
    };

    await page.setRequestInterception(true);
    page.on('request', (request) => {
      const type = request.resourceType();
      const raw = request.url();
      void (async () => {
        try {
          // 文字为主：图片、视频、字体不下了，省时间和流量
          if (type === 'image' || type === 'media' || type === 'font') return void (await request.abort('blockedbyclient'));
          if (/^(data|blob|about|chrome-extension):/i.test(raw)) return void (await request.continue());
          if (!/^https?:/i.test(raw)) return void (await request.abort('blockedbyclient'));
          const navigation = request.isNavigationRequest();
          const mainFrame = navigation && request.frame() === page!.mainFrame();
          if (navigation || type === 'xhr' || type === 'fetch') {
            const ok = await guard(raw, mainFrame);
            return void (await (ok ? request.continue() : request.abort('blockedbyclient')));
          }
          await request.continue();
        } catch {
          // 页面已经在关了；真出错就按失败处理，别把请求挂在半路
          await request.abort('failed').catch(() => {});
        }
      })();
    });

    let response;
    try {
      response = await page.goto(target.href, { waitUntil: 'domcontentloaded', timeout: remaining(deadline) });
    } catch (err) {
      if (denied) throw new PageReadError('address_denied', denied);
      throw humanize(err, timeoutMs);
    }
    if (denied) throw new PageReadError('address_denied', denied);
    if (response) {
      const status = response.status();
      if (status >= 400) {
        throw new PageReadError('content_unavailable', status === 404
          ? '网页返回 404：这个地址上没有页面。'
          : `网页返回 ${status}，没让读${status === 403 || status === 401 ? '（可能需要登录，或者拦了自动读取）' : ''}。`);
      }
    }

    // 给客户端渲染一点时间，但别把整个超时预算花在这
    await page.waitForSelector('body', { timeout: Math.min(2000, remaining(deadline)) }).catch(() => {});
    await page.waitForNetworkIdle({ idleTime: 400, timeout: Math.min(1500, remaining(deadline)) }).catch(() => {});
    if (denied) throw new PageReadError('address_denied', denied);

    const finalUrl = page.url();
    if (!/^https?:/i.test(finalUrl)) throw new PageReadError('content_unavailable', '页面没停在任何一个网页上，读不到正文。');
    const digest = await page.evaluate(EXTRACT_TEXT) as Extracted;

    const rawText = String(digest?.text ?? '');
    if (rawText.trim() === '') {
      throw new PageReadError('content_unavailable', '网页打开了，但没有可读的正文（可能是图片站，或者要登录）。');
    }
    const bytes = Number(digest?.bytes ?? 0);
    const truncated = rawText.length > maxChars;

    // 浏览器路径才拿得到页面对象：能认出 <video>，能截视频元素和首屏
    const media = wantImages
      ? await readPageMedia(page, digest, { deadline, maxImageBytes })
      : { blobs: [], hasVideo: Boolean(digest?.video), videoCover: false, screenShot: false };

    return {
      url: validatePublicUrl(finalUrl).href,
      title: String(digest?.title ?? '').trim(),
      text: truncated ? rawText.slice(0, maxChars) : rawText,
      bytes: Number.isFinite(bytes) ? bytes : 0,
      truncated,
      ...(media.blobs.length ? { blobs: media.blobs } : {}),
      ...(media.hasVideo ? { hasVideo: true } : {}),
      ...(media.videoCover ? { videoCover: true } : {}),
      ...(media.screenShot ? { screenShot: true } : {}),
    };
  } catch (err) {
    if (err instanceof PageReadError) throw err;
    throw humanize(err, timeoutMs);
  } finally {
    if (page && !page.isClosed()) await page.close().catch(() => {});
    if (context && ownedContext) await context.close().catch(() => {});
  }
}
