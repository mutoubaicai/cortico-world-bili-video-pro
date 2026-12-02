/**
 * B 站「回复我的」：谁在评论里回了她、@ 了她、给她的评论点了赞。
 *
 * 两个接口，都要登录态：
 *   - `GET /x/msgfeed/reply`  通知条目（`data.items[].item`）
 *   - `GET /x/msgfeed/unread` 未读数
 *
 * 这里只负责「读 + 清洗 + 拼链接」，不缓存：每次调用都是一次真实请求，
 * 未读数才不会是旧值。任何失败都回一句人话（`reason`），不抛异常。
 */
import type { CookieJar } from './login.ts';

const API = 'https://api.bilibili.com';
const REPLY_URL = `${API}/x/msgfeed/reply?platform=web&build=0&mobi_app=web`;
/** 2026-12-02（issue#1）：「@我的」是另一个接口，之前只读 reply 导致 @ 通知整栏看不到。 */
const AT_URL = `${API}/x/msgfeed/at?platform=web&build=0&mobi_app=web`;
const UNREAD_URL = `${API}/x/msgfeed/unread`;
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
/** 前台地址要 Referer，少了会被当成爬虫。 */
const REFERER = 'https://www.bilibili.com/';

/** 单条正文最多留这么多字（含末尾的省略号）。 */
const TEXT_LIMIT = 200;
/** 标题只要够认出是哪条内容。 */
const TITLE_LIMIT = 60;
/** 一次最多读这么多条，工具那头还有自己的上限。 */
const ITEM_CAP = 30;

export interface InboxItem {
  kind: 'reply' | 'at' | 'like'; // 回复我 / @我 / 给我点赞
  who: string; // 昵称
  whoMid?: number;
  when: number; // unix 秒
  text: string; // 对方说了什么（去掉表情标记，压成一行）
  title?: string; // 我评论所在的内容标题
  link?: string; // 能点回去的地址（B站前台链接，拼得出来就拼）
  isReplyToMe: boolean;
}

export interface InboxResult {
  items: InboxItem[];
  unread: number;
  /** 读不到时的人话；读到了就没有这个字段。 */
  reason?: string;
}

/** 内部失败：`reason` 直接就是给模型看的那句话。 */
class InboxError extends Error {
  constructor(readonly reason: string) {
    super(reason);
    this.name = 'InboxError';
  }
}

/* ---------- 请求 ---------- */

/**
 * 取一段 JSON。超时自己掐（不只靠 AbortSignal：假 fetch 不认 signal 时也要能退出），
 * 非 2xx、断网、超时都换成一句人话。
 */
async function getJson(url: string, headers: Record<string, string>, timeoutMs: number): Promise<unknown> {
  const ms = Math.max(500, Math.round(timeoutMs));
  const ctrl = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutReason = `B 站 ${Math.max(1, Math.round(ms / 1000))} 秒内没回话，可能网络不好，过一会儿再试`;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      ctrl.abort();
      reject(new InboxError(timeoutReason));
    }, ms);
  });
  try {
    const res = await Promise.race([fetch(url, { headers, signal: ctrl.signal }), deadline]);
    if (!res.ok) {
      if (res.status === 401 || res.status === 403) {
        throw new InboxError(`B 站不让读（HTTP ${res.status}），可能登录过期了，或者被限流了`);
      }
      throw new InboxError(`B 站回了 HTTP ${res.status}，过一会儿再试`);
    }
    return (await res.json()) as unknown;
  } catch (err) {
    if (err instanceof InboxError) throw err;
    const name = (err as { name?: string } | null)?.name;
    if (name === 'AbortError' || name === 'TimeoutError') throw new InboxError(timeoutReason);
    throw new InboxError('连不上 B 站，可能断网了，过一会儿再试');
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** 接口 code 换成人话；-101 是没登录，-412 是被拦。 */
function reasonOfCode(code: unknown, message: unknown): string {
  const n = Number(code);
  if (n === -101) return '登录过期了，读不到回复';
  if (n === -412) return 'B 站把请求拦了（-412，可能点太频繁），过一会儿再试';
  const note = typeof message === 'string' && message.trim() && message !== '0' ? `：${message.trim()}` : '';
  return `B 站返回错误（code=${Number.isFinite(n) ? n : '?'}）${note}`;
}

/* ---------- 清洗 ---------- */

const ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
};

function decodeEntities(text: string): string {
  return text.replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (whole, body: string) => {
    if (body[0] === '#') {
      const code = body[1] === 'x' || body[1] === 'X' ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    }
    return ENTITIES[body.toLowerCase()] ?? whole;
  });
}

/**
 * 把一段评论洗成一行：剥 HTML、去 `[doge]` 这类表情标记、换行压成空格，超长截断。
 * 导出来是给测试和别的地方复用，逻辑只有这一份。
 */
export function cleanText(raw: unknown, limit = TEXT_LIMIT): string {
  if (typeof raw !== 'string' || raw === '') return '';
  let text = decodeEntities(raw);
  // 标签先换成空格，免得「前半<b>后半」粘成一词
  text = text.replace(/<[^>]*>/g, ' ');
  // B 站表情就是方括号包一段短名：[doge]、[笑哭]、[tv_微笑]
  text = text.replace(/\[[^[\]]{1,24}\]/g, ' ');
  text = text.replace(/\s+/g, ' ').trim();
  const max = Math.max(1, Math.round(limit));
  // 按码点截：B 站评论里 emoji 很多，按 UTF-16 切会把代理对砍成半个（回执里就是 `�`）
  const chars = Array.from(text);
  if (chars.length > max) text = `${chars.slice(0, max - 1).join('')}…`;
  return text;
}

/* ---------- 解析 ---------- */

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function num(value: unknown): number | undefined {
  const n = Number(value);
  return value !== null && value !== undefined && value !== '' && Number.isFinite(n) ? n : undefined;
}

function kindOf(raw: unknown): InboxItem['kind'] {
  const text = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (text === 'at' || text === 'mention') return 'at';
  if (text === 'like' || text === 'thumb') return 'like';
  return 'reply';
}

/**
 * `bilibili://video/170001?reply_id=123` 这种 app 内地址换成前台网页地址。
 * 认不出就不拼（宁可没有链接，也别给一条点不开的）。
 */
function fromNativeUri(raw: string): string | undefined {
  if (!raw) return undefined;
  if (/^https?:\/\//i.test(raw)) return raw;
  if (!/^bilibili:\/\//i.test(raw)) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return undefined;
  }
  const app = parsed.hostname.toLowerCase();
  const id = parsed.pathname.replace(/^\/+/, '').split('/')[0] ?? '';
  if (!id) return undefined;
  const reply = parsed.searchParams.get('reply_id') ?? parsed.searchParams.get('rpid') ?? '';
  const hash = /^\d+$/.test(reply) ? `#reply${reply}` : '';
  if (app === 'video') return /^\d+$/.test(id) ? `https://www.bilibili.com/video/av${id}${hash}` : undefined;
  if (app === 'dynamic') return `https://t.bilibili.com/${id}`;
  if (app === 'article' || app === 'read') return /^\d+$/.test(id) ? `https://www.bilibili.com/read/cv${id}` : undefined;
  if (app === 'live') return `https://live.bilibili.com/${id}`;
  return undefined;
}

function linkOf(item: Record<string, unknown>): string | undefined {
  const plain = typeof item.uri === 'string' ? item.uri.trim() : '';
  const native = typeof item.native_uri === 'string' ? item.native_uri.trim() : '';
  const base = /^https?:\/\//i.test(plain) ? plain : fromNativeUri(native);
  if (!base) return undefined;
  if (base.includes('#')) return base;
  // 锚点用 `source_id`（对方那条评论的 rpid）：点开直接滚到那条，跟任务例子里 `#reply…` 一致
  const rpid = num(item.source_id) ?? nativeAnchor(native);
  return rpid !== undefined ? `${base}#reply${Math.round(rpid)}` : base;
}

/** `bilibili://…?comment_secondary_id=123` 里的评论 id，`source_id` 缺席时兜底。 */
function nativeAnchor(raw: string): number | undefined {
  if (!raw || !/^bilibili:\/\//i.test(raw)) return undefined;
  try {
    const parsed = new URL(raw);
    return num(parsed.searchParams.get('comment_secondary_id')) ?? num(parsed.searchParams.get('reply_id'));
  } catch {
    return undefined;
  }
}

/** 一条通知 → 一条 InboxItem；字段缺什么都不丢，最多是某些值为空。 */
function parseItem(entry: unknown): InboxItem {
  const outer = asRecord(entry) ?? {};
  const item = asRecord(outer.item) ?? {};
  const user = asRecord(outer.user) ?? asRecord(item.user) ?? {};
  const kind = kindOf(item.type ?? outer.type);
  const when = num(outer.reply_time) ?? num(item.reply_time) ?? num(item.ctime) ?? num(outer.ctime) ?? 0;
  const mid = num(user.mid) ?? num(outer.mid);
  const text = cleanText(item.source_content ?? item.target_reply_content ?? outer.source_content);
  // 实测：视频下的回复通知里 `title` 就是原评论正文（和 root_reply_content 一模一样），
  // 不是视频标题。两者相同时不把它当标题，免得回执里冒出一大段「《…》」。
  const rawTitle = typeof item.title === 'string' ? item.title.trim() : '';
  const rootContent = typeof item.root_reply_content === 'string' ? item.root_reply_content.trim() : '';
  const title = rawTitle && rawTitle !== rootContent ? cleanText(rawTitle, TITLE_LIMIT) : '';
  const who = cleanText(user.nickname ?? user.uname ?? item.nickname, 40);
  const parsed: InboxItem = {
    kind,
    who: who || '有人',
    when,
    text,
    // 回复我的 = 回的就是我；@ 和点赞不是
    isReplyToMe: kind === 'reply',
  };
  if (mid !== undefined) parsed.whoMid = Math.round(mid);
  if (title) parsed.title = title;
  const link = linkOf(item);
  if (link) parsed.link = link;
  return parsed;
}

/* ---------- 读 ---------- */

/**
 * 读一次「回复我的」。没登录、被拦、超时、接口返回非 0 都回 `{items: [], unread: 0, reason}`，
 * 不抛异常；条数按 `max` 截断（内部再夹到 1–30）。
 */
export async function readInbox(
  jar: CookieJar,
  opts: { max: number; timeoutMs: number },
): Promise<InboxResult> {
  let cookie = '';
  try {
    cookie = jar.header();
  } catch {
    return { items: [], unread: 0, reason: '读不到本机的登录态（cookie 文件坏了），去设置里重新登录一下' };
  }
  if (!cookie) return { items: [], unread: 0, reason: '没登录，读不到回复' };
  const max = Math.max(1, Math.min(ITEM_CAP, Math.round(opts.max) || 10));
  const timeoutMs = Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0 ? Math.round(opts.timeoutMs) : 15000;
  const headers: Record<string, string> = { 'User-Agent': UA, Referer: REFERER, Origin: 'https://www.bilibili.com', Cookie: cookie };

  // 三个接口一起发：未读数不该等通知列表回来才去问
  const [feed, atFeed, unreadFeed] = await Promise.allSettled([
    getJson(REPLY_URL, headers, timeoutMs),
    getJson(AT_URL, headers, timeoutMs),
    getJson(UNREAD_URL, headers, timeoutMs),
  ]);

  if (feed.status === 'rejected') {
    const reason = feed.reason instanceof InboxError ? feed.reason.reason : '读不到回复，过一会儿再试';
    return { items: [], unread: 0, reason };
  }

  const body = asRecord(feed.value) ?? {};
  const code = num(body.code);
  if (code !== 0) return { items: [], unread: 0, reason: reasonOfCode(body.code, body.message) };

  const data = asRecord(body.data);
  const raw = data?.items;
  // code=0 但 data 是空的（连 items 都没有）：多半是登录态没带上
  if (!data || !Array.isArray(raw)) return { items: [], unread: 0, reason: '没登录，读不到回复' };

  const items = raw.filter((entry) => asRecord(entry) !== null).map(parseItem);

  // 2026-12-02（issue#1 YaYa-super）：补「@我的」——之前只请求 reply，@ 通知整栏读不到。
  // at 条目的 item.type 也常是 "reply"，不能按 type 判 kind，靠接口来源标 'at'。
  if (atFeed.status === 'fulfilled') {
    const aBody = asRecord(atFeed.value) ?? {};
    if (num(aBody.code) === 0) {
      const aData = asRecord(aBody.data);
      const aRaw = aData?.items;
      if (Array.isArray(aRaw)) {
        for (const entry of aRaw) {
          const rec = asRecord(entry);
          if (!rec) continue;
          const parsed = { ...parseItem(entry), kind: 'at' as const, isReplyToMe: true };
          // 去重：同 who+when+text 的回复条目可能和 @ 条目重复出现
          if (!items.some((it) => it.when === parsed.when && it.text === parsed.text && it.who === parsed.who)) {
            items.push(parsed);
          }
        }
      }
    } // at 接口失败不挡主列表：@ 读不到就当这次没有，别为它把整栏弄挂
  }
  items.sort((a, b) => b.when - a.when);
  const trimmed = items.slice(0, max);

  let unread: number | undefined;
  if (unreadFeed.status === 'fulfilled') {
    const uBody = asRecord(unreadFeed.value) ?? {};
    if (num(uBody.code) === 0) unread = num(asRecord(uBody.data)?.unread) ?? 0;
  }
  // 未读接口没读成才退而求其次：通知列表偶尔也带一个 unread 字段
  if (unread === undefined) unread = num(data.unread) ?? 0;
  return { items: trimmed, unread: Math.max(0, Math.round(unread)) };
}

/* ---------- 回执 ---------- */

function ago(when: number, nowSec: number): string {
  if (!when) return '时间不明';
  const diff = nowSec - when;
  if (diff < 60) return '刚刚';
  if (diff < 3600) return `${Math.floor(diff / 60)} 分钟前`;
  if (diff < 86400) return `${Math.floor(diff / 3600)} 小时前`;
  if (diff < 7 * 86400) return `${Math.floor(diff / 86400)} 天前`;
  return new Date(when * 1000).toISOString().slice(0, 10);
}

/** 一条 `木头白菜 · 2 小时前 · 《视频标题》` 这样的抬头。 */
function headLine(item: InboxItem, nowSec: number): string {
  const tag = item.kind === 'at' ? ' @了我' : item.kind === 'like' ? ' 赞了你' : '';
  const title = item.title ? ` · 《${item.title}》` : '';
  return `${item.who}${tag} · ${ago(item.when, nowSec)}${title}`;
}

/**
 * 读到的结果排成人话。条目的正文和链接各占一行，方便一眼扫完再决定点哪条回去。
 * `now` 只在测试里传，正常用当前时间。
 */
export function renderInbox(result: { items: InboxItem[]; unread: number }, now = Date.now()): string {
  const nowSec = Math.floor(now / 1000);
  const head = `回复我的（未读 ${Math.max(0, Math.round(result.unread))}）`;
  if (!result.items.length) {
    return `${head}\n${result.unread > 0 ? 'B 站说有未读，但这次没取到条目，过一会儿再看。' : '没有新的回复。'}`;
  }
  const lines: string[] = [head];
  result.items.forEach((item, i) => {
    lines.push(`${i + 1}. ${headLine(item, nowSec)}`);
    if (item.text) lines.push(`   「${item.text}」`);
    if (item.link) lines.push(`   ${item.link}`);
  });
  return lines.join('\n');
}
