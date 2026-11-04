/**
 * 后台读网页：只用 node 内置 fetch，不起浏览器，也不开窗口。
 *
 * 这是 `bvp_read_page` 的第一档。普通文章、新闻、文档直接在这里读完；
 * 要登录、要过验证、或者正文靠 JS 渲染的页面会回一个 `ok: false` 的结果，
 * 再由调用方决定要不要退回浏览器（`read-page.ts`）。
 *
 * 安全边界和浏览器那档一致：只认 http/https，域名先解析、每个地址都必须是公网，
 * 重定向自己跟、每一跳重新校验。跳转到另一个站时不再带原来的 Cookie。
 */
import type { Cookie } from 'puppeteer-core';
import { resolvePublicHostname, validatePublicUrl } from './read-page.ts';
import type { PageImage } from './images.ts';

export type { PageImage } from './images.ts';

export interface HttpDigest {
  ok: boolean;
  status: number;
  title: string;
  text: string;
  bytes: number;
  /** 跟完重定向后的最终地址；失败时可能没有。 */
  url?: string;
  needLogin?: boolean;
  needsJs?: boolean;
  reason?: string;
  /** 正文里和 og:image 抽到的候选图（最多 12 个，去重、保持出现顺序）；取不取由上层决定。 */
  images?: PageImage[];
}

export interface HttpReadOptions {
  maxChars: number;
  timeoutMs: number;
  /** `name=value; ...`；调用方按目标站挑好再传，别把别的站的 cookie 混进来。 */
  cookies?: string;
  /** 测试用；生产不传。 */
  fetchImpl?: typeof fetch;
}

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const MAX_REDIRECTS = 5;
const MAX_BYTES = 4 * 1024 * 1024;
const MIN_TEXT = 200;

/* ---------- 小工具 ---------- */

function remaining(deadline: number): number {
  return Math.max(500, deadline - Date.now());
}

function normalizeSpace(text: string): string {
  return text
    .replace(/\r\n?/g, '\n')
    .replace(/\u00a0/g, ' ')
    .replace(/[ \t\f\v]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

const ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  hellip: '…',
  mdash: '—',
  ndash: '–',
  laquo: '«',
  raquo: '»',
  ldquo: '“',
  rdquo: '”',
  lsquo: '‘',
  rsquo: '’',
  middot: '·',
  bull: '•',
  copy: '©',
  reg: '®',
  trade: '™',
};

function decodeEntities(text: string): string {
  return text.replace(/&(#x?[0-9a-f]+|[a-z][a-z0-9]+);/gi, (whole, body: string) => {
    if (body[0] === '#') {
      const code = body[1] === 'x' || body[1] === 'X' ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    }
    return ENTITIES[body.toLowerCase()] ?? whole;
  });
}

function stripTags(text: string): string {
  return text.replace(/<[^>]*>/g, ' ');
}

/* ---------- HTML → 正文 ---------- */

/** 整棵都不要的标签：导航、页脚、脚本、表单这些。 */
const SKIP_TAGS = new Set([
  'script', 'style', 'noscript', 'template', 'svg', 'canvas', 'iframe', 'object', 'embed',
  'nav', 'header', 'footer', 'aside', 'form', 'button', 'input', 'select', 'textarea',
  'head', 'title', 'link', 'meta', 'video', 'audio', 'dialog', 'map',
]);

/** 遇到就换段；li 额外加一个短横。 */
const BLOCK_TAGS = new Set([
  'p', 'div', 'section', 'article', 'main', 'ul', 'ol', 'li', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
  'table', 'thead', 'tbody', 'tfoot', 'tr', 'td', 'th', 'blockquote', 'pre', 'figure', 'figcaption',
  'dl', 'dt', 'dd', 'br', 'hr',
]);

const VOID_TAGS = new Set(['br', 'hr', 'img', 'input', 'meta', 'link', 'source', 'area', 'base', 'col', 'embed', 'param', 'track', 'wbr']);

/** class/id 像导航、页脚、广告、评论区的，整棵跳掉。 */
function isNoiseAttrs(attrs: string): boolean {
  if (/\baria-hidden\s*=\s*["']?true/i.test(attrs)) return true;
  if (/(^|\s)hidden(?:\s|=|$)/i.test(attrs)) return true;
  if (/display\s*:\s*none/i.test(attrs)) return true;
  if (/\brole\s*=\s*["']?(navigation|banner|complementary|contentinfo)["']?/i.test(attrs)) return true;
  const m = /\b(?:class|id)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(attrs);
  const value = (m?.[1] ?? m?.[2] ?? m?.[3] ?? '').trim();
  if (!value) return false;
  return /(^|[\s_-])(nav|navigation|navbar|menu|sidebar|side-bar|footer|breadcrumb|advert|ads?|promo|share|social|cookie|modal|popup|banner|comment|comments|reply|related|recommend|pagination|pager)([\s_-]|$)/i.test(value);
}

/**
 * 扫标签，跳过整棵噪音，按块补换行。字符串里的 `<` 不当标签（只认像标签的写法），
 * 注释和 doctype 先清掉。没有第三方解析器，够读文章就行。
 */
function htmlToText(html: string): string {
  const cleaned = html
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<![^>]*>/g, ' ')
    .replace(/<\?[^>]*>/g, ' ');
  let out = '';
  let skip = 0;
  let skipTag = '';
  let last = 0;
  const tagRe = /<\/?([a-zA-Z][\w:-]*)\b([^>]*)>/g;
  for (const m of cleaned.matchAll(tagRe)) {
    const at = m.index ?? 0;
    if (!skip) out += cleaned.slice(last, at);
    last = at + m[0].length;
    const tag = (m[1] ?? '').toLowerCase();
    const closing = m[0].startsWith('</');
    const attrs = m[2] ?? '';
    const selfClosing = VOID_TAGS.has(tag) || /\/\s*>$/.test(m[0]);

    if (skip) {
      if (tag === skipTag) {
        if (closing) skip -= 1;
        else if (!selfClosing) skip += 1;
        if (skip === 0) skipTag = '';
      }
      continue;
    }

    if (closing) {
      if (tag === 'td' || tag === 'th') continue;
      if (BLOCK_TAGS.has(tag)) out += '\n';
      continue;
    }

    if (SKIP_TAGS.has(tag) || isNoiseAttrs(attrs)) {
      if (!selfClosing) {
        skip = 1;
        skipTag = tag;
      }
      continue;
    }

    if (tag === 'br' || tag === 'hr') { out += '\n'; continue; }
    if (tag === 'li') { out += '\n- '; continue; }
    if (tag === 'tr') { out += '\n'; continue; }
    if (tag === 'td' || tag === 'th') { out += ' | '; continue; }
    if (BLOCK_TAGS.has(tag)) out += '\n';
  }
  if (!skip) out += cleaned.slice(last);
  return normalizeSpace(decodeEntities(out));
}

function bodyInner(html: string): string {
  const body = /<body\b[^>]*>([\s\S]*?)<\/body>/i.exec(html);
  return body?.[1] ?? html;
}

/** 取某个标签的所有内层 HTML；同一标签嵌套时按深度配对。 */
function elementsInner(html: string, name: string): string[] {
  const out: string[] = [];
  const re = new RegExp(`<${name}\\b[^>]*>|</${name}\\s*>`, 'gi');
  let depth = 0;
  let start = -1;
  for (const m of html.matchAll(re)) {
    const at = m.index ?? 0;
    const closing = m[0].startsWith('</');
    if (!closing) {
      if (depth === 0) start = at + m[0].length;
      depth += 1;
    } else if (depth > 0) {
      depth -= 1;
      if (depth === 0 && start >= 0) out.push(html.slice(start, at));
    }
  }
  return out;
}

function pickContentHtml(body: string): string {
  const candidates = [
    ...elementsInner(body, 'article'),
    ...elementsInner(body, 'main'),
  ];
  let best = '';
  let bestLen = 0;
  for (const inner of candidates) {
    const text = htmlToText(inner);
    if (text.length > bestLen) { best = inner; bestLen = text.length; }
  }
  return bestLen >= MIN_TEXT ? best : body;
}

/* ---------- 正文里的图 ---------- */

/** 候选图上限定：交给上层按 readPage.maxImages 再筛。 */
const MAX_IMAGES = 12;
/** 明显是图标、logo、加载占位、跟踪像素的地址。 */
const IMAGE_NOISE = /(?:^|[/_.-])(?:spacer|blank|pixel|transparent|placeholder|loading|lazy|1x1|dot)(?:[/_.-]|$)|(?:^|[/_.-])(?:icons?|logos?|favicon|sprite|avatars?|badge)(?:[/_.-]|$)/i;

function resolveImageUrl(raw: string, base: string): string | null {
  const value = decodeEntities(raw).trim();
  if (!value || /^(?:data|blob|javascript|about|mailto):/i.test(value)) return null;
  let url: URL;
  try {
    url = new URL(value, base);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  url.hash = '';
  return url.href;
}

/** 1px 的间隔图、`width=0` 的占位：宽度/高度写死成 0 或 1 的不算配图。 */
function isTinyImage(tag: string): boolean {
  const w = attrValue(tag, 'width').trim();
  const h = attrValue(tag, 'height').trim();
  if (/^\d+(?:\.\d+)?$/.test(w) && Number(w) <= 1) return true;
  if (/^\d+(?:\.\d+)?$/.test(h) && Number(h) <= 1) return true;
  const style = attrValue(tag, 'style');
  return /(?:width|height)\s*:\s*[01](?:\.0+)?px/i.test(style);
}

/** 图片前面最近的一小段字（20 字），用来给模型认图；没有就省略。 */
function nearText(html: string, at: number): string {
  const before = html.slice(Math.max(0, at - 400), at)
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]*$/, ' ');
  const text = normalizeSpace(decodeEntities(stripTags(before))).replace(/\n+/g, ' ');
  const chars = Array.from(text);
  return chars.length > 20 ? chars.slice(-20).join('') : text;
}

/**
 * 抽候选图：先 og:image / twitter:image，再按文档顺序扫正文里的 `<img>`。
 * 只留 http/https，跳过 data:、1px 占位、图标/logo 和 gif 加载图；同一个地址只留第一次。
 */
function collectImages(html: string, region: string, base: string): PageImage[] {
  const out: PageImage[] = [];
  const seen = new Set<string>();

  const push = (raw: string, alt: string, near: string): void => {
    if (out.length >= MAX_IMAGES) return;
    const url = resolveImageUrl(raw, base);
    if (!url || seen.has(url) || IMAGE_NOISE.test(url)) return;
    seen.add(url);
    const image: PageImage = { url };
    const altText = Array.from(alt).slice(0, 120).join('');
    if (altText) image.alt = altText;
    if (near) image.near = near;
    out.push(image);
  };

  for (const key of ['og:image', 'og:image:url', 'twitter:image', 'twitter:image:src']) {
    const content = metaContent(html, key);
    if (content) push(content, '', '');
  }

  for (const m of region.matchAll(/<img\b[^>]*>/gi)) {
    const tag = m[0];
    if (isTinyImage(tag)) continue;
    const raw = attrValue(tag, 'src') || attrValue(tag, 'data-src') || attrValue(tag, 'data-original') || attrValue(tag, 'data-lazy-src');
    if (!raw) continue;
    const alt = normalizeSpace(decodeEntities(attrValue(tag, 'alt')));
    push(raw, alt, nearText(region, m.index ?? 0));
  }
  return out;
}

function attrValue(tag: string, name: string): string {
  const m = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i').exec(tag);
  return m?.[1] ?? m?.[2] ?? m?.[3] ?? '';
}

function metaContent(html: string, key: string): string {
  for (const m of html.matchAll(/<meta\b[^>]*>/gi)) {
    const tag = m[0];
    const name = attrValue(tag, 'property') || attrValue(tag, 'name');
    if (name.toLowerCase() !== key.toLowerCase()) continue;
    const content = attrValue(tag, 'content');
    if (content) return normalizeSpace(decodeEntities(stripTags(content)));
  }
  return '';
}

function titleOf(html: string): string {
  const title = /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1];
  const fromTitle = title ? normalizeSpace(decodeEntities(stripTags(title))) : '';
  return fromTitle || metaContent(html, 'og:title') || metaContent(html, 'twitter:title');
}

/* ---------- 需要登录 / 需要 JS ---------- */

const LOGIN_HINTS = [
  '百度安全验证',
  '安全验证',
  '访问验证',
  '人机验证',
  '请输入验证码',
  '请完成验证',
  '登录后查看',
  '登录后继续',
  '请先登录',
  '扫码登录',
  'sign in to continue',
  'log in to continue',
  'you need to sign in',
];

const JS_HINTS = [
  'enable javascript',
  'please enable javascript',
  '请开启javascript',
  '请启用javascript',
  'just a moment',
  'checking your browser',
  'cf-browser-verification',
  'challenge-platform',
  '__cf_chl',
  'ddos-guard',
];

function challengeOf(html: string, title: string, text: string, status: number): Pick<HttpDigest, 'needLogin' | 'needsJs' | 'reason'> | null {
  const titleLower = title.toLowerCase();
  const head = text.slice(0, 800).toLowerCase();
  const htmlLower = html.toLowerCase();

  if (status === 401 || status === 403) {
    return { needLogin: true, reason: `站点拒绝了这次读取（HTTP ${status}），可能要登录，或者被反爬拦住了。` };
  }
  // 百度这套验证页的标题/第一屏很固定；正文里偶尔提到「安全验证」不算
  const strongLogin = ['百度安全验证', '请输入验证码', '请完成验证', 'please log in', 'sign in to continue', 'log in to continue'];
  if (strongLogin.some((hint) => titleLower.includes(hint) || head.includes(hint) || htmlLower.includes(hint))) {
    return { needLogin: true, reason: '页面停在登录或验证页：要登录，或者先过人机验证。' };
  }
  if (LOGIN_HINTS.some((hint) => titleLower.includes(hint.toLowerCase()) || (text.length < 600 && head.includes(hint.toLowerCase())))) {
    return { needLogin: true, reason: '页面停在登录或验证页：要登录，或者先过人机验证。' };
  }
  // Cloudflare 这类挑战页正文都很短；正常文章里带了脚本不算
  if (text.length < 300 && JS_HINTS.some((hint) => htmlLower.includes(hint))) {
    return { needsJs: true, reason: '页面要等 JavaScript 才能显示正文。' };
  }
  if (title && /^(?:just a moment|安全验证|访问验证|验证码|登录|sign in|log in)/i.test(title) && text.length < 500) {
    return { needLogin: true, reason: `页面标题是「${title}」，多半是登录或验证页。` };
  }
  if (text.length < MIN_TEXT) {
    if (/captcha|验证码|challenge/i.test(htmlLower) && /captcha|验证码|challenge/i.test(head)) {
      return { needLogin: true, reason: '页面像验证页，正文只有几个字。' };
    }
    return { needsJs: true, reason: `只抽到 ${text.length} 字正文，页面可能要靠 JavaScript 才能显示。` };
  }
  return null;
}

/* ---------- 编码 ---------- */

function charsetOf(headers: Headers, bytes: Uint8Array): string {
  const fromHeader = /charset\s*=\s*["']?([^;"'\s]+)/i.exec(headers.get('content-type') ?? '')?.[1];
  let label = fromHeader ?? '';
  if (!label) {
    const head = new TextDecoder('utf-8').decode(bytes.slice(0, 4096));
    label = /<meta[^>]+charset\s*=\s*["']?([^"'\s/>]+)/i.exec(head)?.[1] ?? '';
    if (!label) label = /<meta[^>]+content\s*=\s*["'][^"']*charset\s*=\s*([^"'\s;]+)/i.exec(head)?.[1] ?? '';
  }
  const lower = label.trim().toLowerCase();
  if (!lower) return 'utf-8';
  if (lower === 'gb2312' || lower === 'gbk' || lower === 'gb18030') return 'gb18030';
  if (lower === 'utf8') return 'utf-8';
  return lower;
}

function decodeBody(headers: Headers, bytes: Uint8Array): string {
  const label = charsetOf(headers, bytes);
  try {
    return new TextDecoder(label, { fatal: false }).decode(bytes);
  } catch {
    return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
  }
}

/* ---------- 响应体 ---------- */

async function readLimited(res: Response, limit: number): Promise<{ bytes: Uint8Array; tooLarge: boolean }> {
  const declared = Number(res.headers.get('content-length') ?? 0);
  if (Number.isFinite(declared) && declared > limit) {
    await res.body?.cancel().catch(() => {});
    return { bytes: new Uint8Array(), tooLarge: true };
  }
  if (!res.body) {
    const buf = new Uint8Array(await res.arrayBuffer());
    return { bytes: buf, tooLarge: buf.byteLength > limit };
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel().catch(() => {});
      return { bytes: new Uint8Array(), tooLarge: true };
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.byteLength;
  }
  return { bytes: out, tooLarge: false };
}

/* ---------- 失败 ---------- */

function failure(status: number, reason: string, extra: Partial<HttpDigest> = {}): HttpDigest {
  return { ok: false, status, title: '', text: '', bytes: 0, reason, ...extra };
}

function fetchFailure(err: unknown, timeoutMs: number): string {
  const e = err as { name?: string; message?: string; cause?: { code?: string; message?: string } } | null;
  const name = e?.name ?? '';
  const code = e?.cause?.code ?? '';
  const message = `${e?.message ?? ''} ${e?.cause?.message ?? ''}`;
  if (name === 'AbortError' || name === 'TimeoutError' || /aborted|timeout/i.test(message)) {
    return `网页 ${Math.max(1, Math.round(timeoutMs / 1000))} 秒内没有回话。`;
  }
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN' || /getaddrinfo|name not resolved/i.test(message)) {
    return '域名解析不了，检查一下网址有没有写错。';
  }
  if (code === 'ECONNREFUSED' || code === 'ECONNRESET' || /ECONNREFUSED|ECONNRESET|socket hang up/i.test(message)) {
    return '连不上这个站点，可能断网了，或者站点拒绝连接。';
  }
  if (/cert|ssl|tls/i.test(message)) return '这个站点的 HTTPS 证书有问题，不读。';
  return `打不开这个网页${message.trim() ? `：${message.trim().replace(/^net::/, '')}` : ''}。`;
}

/* ---------- 主入口 ---------- */

/**
 * 后台 GET 一个网页，抽正文。永远不抛异常：失败也返回一个 `HttpDigest`，
 * `reason` 是给模型看的人话。
 */
export async function httpRead(input: string, opts: HttpReadOptions): Promise<HttpDigest> {
  const timeoutMs = Math.max(1000, Math.round(opts.timeoutMs));
  const maxChars = Math.max(200, Math.round(opts.maxChars));
  const deadline = Date.now() + timeoutMs;
  const fetchImpl = opts.fetchImpl ?? fetch;

  let target: URL;
  try {
    target = validatePublicUrl(input);
  } catch (err) {
    return failure(0, (err as Error).message);
  }

  let cookies = (opts.cookies ?? '').replace(/[\r\n]/g, ' ').trim();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();

  try {
    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      await resolvePublicHostname(target.hostname, remaining(deadline));

      const headers: Record<string, string> = {
        'User-Agent': UA,
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,text/plain;q=0.8,*/*;q=0.5',
        'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.7',
        'Cache-Control': 'no-cache',
        Pragma: 'no-cache',
        Referer: `${target.origin}/`,
      };
      if (cookies) headers.Cookie = cookies;

      let res: Response;
      try {
        res = await fetchImpl(target.href, {
          method: 'GET',
          headers,
          redirect: 'manual',
          signal: controller.signal,
        });
      } catch (err) {
        return failure(0, fetchFailure(err, timeoutMs));
      }

      if (res.status >= 300 && res.status < 400) {
        const location = res.headers.get('location');
        await res.body?.cancel().catch(() => {});
        if (!location) return failure(res.status, `站点返回 ${res.status}，但没有给跳转地址。`);
        let next: URL;
        try {
          next = new URL(location, target);
        } catch {
          return failure(res.status, '站点的跳转地址看不懂，不跟了。');
        }
        try {
          validatePublicUrl(next.href);
        } catch (err) {
          return failure(res.status, (err as Error).message, { needLogin: false });
        }
        if (!sameHost(target.hostname, next.hostname) || (target.protocol === 'https:' && next.protocol === 'http:')) cookies = '';
        target = next;
        continue;
      }

      const contentType = (res.headers.get('content-type') ?? '').toLowerCase();
      if (contentType && !/^(text\/|application\/xhtml\+xml)/i.test(contentType)) {
        await res.body?.cancel().catch(() => {});
        return failure(res.status, `站点返回的不是网页正文（${contentType.split(';')[0]?.trim() || '未知类型'}）。`);
      }

      if (res.status >= 400) {
        await res.body?.cancel().catch(() => {});
        if (res.status === 404) return failure(404, '网页返回 404：这个地址上没有页面。');
        if (res.status === 429) return failure(429, '网页返回 429：请求太频繁，站点限流了。');
        if (res.status === 401 || res.status === 403) {
          return failure(res.status, `站点拒绝了这次读取（HTTP ${res.status}），可能要登录，或者被反爬拦住了。`, { needLogin: true });
        }
        return failure(res.status, `网页返回 HTTP ${res.status}，没让读。`);
      }

      const body = await readLimited(res, MAX_BYTES);
      if (body.tooLarge) return failure(res.status, '网页超过 4 MB，太大了，不读。');

      const html = decodeBody(res.headers, body.bytes);
      const isPlain = /^text\/plain/i.test(contentType);
      const title = isPlain ? '' : titleOf(html);
      const region = isPlain ? '' : pickContentHtml(bodyInner(html));
      const textRaw = isPlain ? normalizeSpace(html) : htmlToText(region);
      const images = isPlain ? [] : collectImages(html, region, target.href);
      const challenge = challengeOf(html, title, textRaw, res.status);
      const chars = Array.from(textRaw);
      const text = chars.length > maxChars ? chars.slice(0, maxChars).join('') : textRaw;

      if (challenge) {
        return {
          ok: false,
          status: res.status,
          title,
          text,
          bytes: body.bytes.byteLength,
          ...(images.length ? { images } : {}),
          ...challenge,
        };
      }
      if (text.trim() === '') {
        return {
          ok: false,
          status: res.status,
          title,
          text: '',
          bytes: body.bytes.byteLength,
          ...(images.length ? { images } : {}),
          needsJs: true,
          reason: '网页打开了，但没有可读的正文（可能全是图片，或者要 JS 才能显示）。',
        };
      }
      return {
        ok: true,
        status: res.status,
        title,
        text,
        bytes: body.bytes.byteLength,
        url: target.href,
        ...(images.length ? { images } : {}),
      };
    }
    return failure(0, `跳转超过 ${MAX_REDIRECTS} 次，不跟了。`);
  } catch (err) {
    return failure(0, (err as Error).message || '读网页时出错了。');
  } finally {
    clearTimeout(timer);
  }
}

/** 同一台主机上的跳转才继续带原来的 cookie；换域名就丢掉，避免把账号 cookie 送给别处。 */
function sameHost(from: string, to: string): boolean {
  return from.toLowerCase().replace(/\.$/, '') === to.toLowerCase().replace(/\.$/, '');
}

/**
 * 从浏览器 cookie 列表里挑出会发给这个地址的那些，拼成 Cookie 头。
 * 只按域名、路径、secure、过期时间筛；不读 httpOnly 的值之外的东西。
 */
export function cookieHeaderFor(cookies: readonly Cookie[], rawUrl: string): string {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return '';
  }
  const host = url.hostname.toLowerCase().replace(/\.$/, '');
  const now = Date.now() / 1000;
  return cookies
    .filter((c) => {
      if (!c.name || c.value === undefined) return false;
      if (c.expires !== undefined && c.expires > 0 && c.expires < now) return false;
      if (c.secure && url.protocol !== 'https:') return false;
      const rawDomain = String(c.domain ?? '').toLowerCase().replace(/\.$/, '');
      const domainCookie = rawDomain.startsWith('.');
      const domain = rawDomain.replace(/^\./, '');
      if (!domain) return false;
      if (host !== domain && !(domainCookie && host.endsWith(`.${domain}`))) return false;
      const path = c.path || '/';
      if (path !== '/' && url.pathname !== path && !url.pathname.startsWith(path.endsWith('/') ? path : `${path}/`)) return false;
      return true;
    })
    .sort((a, b) => (b.path?.length ?? 0) - (a.path?.length ?? 0))
    .map((c) => `${c.name}=${c.value}`)
    .join('; ');
}
