/**
 * B 站私信（2026-11-01 新增）。
 *
 * 主人要的：「让桌宠能回复私信」——指的是 B 站私信，不是 QQ。
 * 她刷 B 站、收到私信，能自己看、自己回，不用人转。
 *
 * 实测过的接口（用本机登录态验的，2026-11-01）：
 *   · 会话列表 `session_svr/v1/session_svr/get_sessions` → code 0，能读到 2 个会话
 *   · 拉对话   `svr_sync/v1/svr_sync/fetch_session_msgs`  → code 0，能读到消息
 *   · 发消息   `web_im/v1/web_im/send_msg`（POST 表单）   → 空内容返回 -400「请求错误」，
 *              不是 -101「未登录」，说明 cookie + bili_jct 鉴权是通的
 *
 * 约定：读失败不抛异常，回 `{reason}`；发消息才可能真出错，回 `{ok:false, reason}`。
 */
import crypto from 'node:crypto';
import type { CookieJar } from './login.ts';

const VC = 'https://api.vc.bilibili.com';
const REFERER = 'https://message.bilibili.com/';
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/132.0.0.0 Safari/537.36';

/** 私信正文上限：B 站限制比这宽，但伙伴场景不需要长文，留点余量防截断。 */
export const DM_TEXT_MAX = 300;

export interface DmSession {
  talkerId: number;
  unread: number;
  lastAt: number;
  lastText: string;
  /** 系统通知（登录提醒、官方消息之类），不是人。 */
  system: boolean;
}

export interface DmMessage {
  at: number;
  mine: boolean;
  text: string;
}

export interface DmListResult {
  items: DmSession[];
  reason?: string;
}

export interface DmReadResult {
  items: DmMessage[];
  reason?: string;
}

/* ---------- 工具函数 ---------- */

function headers(jar: CookieJar): Record<string, string> | null {
  let cookie = '';
  try {
    cookie = jar.header();
  } catch {
    return null;
  }
  if (!cookie) return null;
  return { 'User-Agent': UA, Referer: REFERER, Origin: 'https://message.bilibili.com', Cookie: cookie };
}

function myUid(jar: CookieJar): string {
  try {
    return jar.load().find((c) => c.name === 'DedeUserID')?.value ?? '';
  } catch {
    return '';
  }
}

function csrfToken(jar: CookieJar): string {
  try {
    return jar.load().find((c) => c.name === 'bili_jct')?.value ?? '';
  } catch {
    return '';
  }
}

/** 私信 content 是 JSON 字符串（`{"content":"..."}`），也可能带图片之类的字段。
 *
 * 2026-12-02（issue#1 YaYa-super）：msg_type=7 是「分享的视频卡片」，content 里有
 * {title, author, id(=aid), thumb}——之前掉进 title 分支只回一行标题，看不出是分享、拿不到链接。
 * 现在单独处理：textOf 给人话（带标题），readDmMessages 里再补 av 链接。
 */
function textOf(content: unknown, msgType?: number): string {
  let value = content;
  if (typeof content === 'string') {
    try {
      value = JSON.parse(content);
    } catch {
      return content.trim();
    }
  }
  if (value && typeof value === 'object') {
    const rec = value as Record<string, unknown>;
    if (msgType === 7) {
      const title = typeof rec.title === 'string' && rec.title.trim() ? rec.title.trim() : '';
      const author = typeof rec.author === 'string' && rec.author.trim() ? rec.author.trim() : '';
      if (title) return `[分享的视频]《${title}》${author ? ` UP：${author}` : ''}`;
      return '[分享的视频]';
    }
    for (const key of ['content', 'text', 'title', 'desc']) {
      const v = rec[key];
      if (typeof v === 'string' && v.trim()) return v.trim();
    }
    if (typeof rec.url === 'string') return '[图片]';
  }
  if (msgType === 2) return '[图片]';
  return '';
}

async function getJson(url: string, hdrs: Record<string, string>, timeoutMs: number): Promise<Record<string, unknown>> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { headers: hdrs, signal: ctrl.signal });
    const text = await res.text();
    try {
      return JSON.parse(text) as Record<string, unknown>;
    } catch {
      return { code: -1, message: '返回的不是 JSON' };
    }
  } finally {
    clearTimeout(timer);
  }
}

function reasonOfCode(code: unknown, message: unknown): string {
  const c = Number(code);
  if (c === -101 || c === -400 && String(message ?? '').includes('登录')) return '登录态失效了，去设置里「B 站授权」重新扫码';
  if (c === -400) return '请求被拒（参数或频率）';
  if (c === -509) return '被限流了，过一会儿再试';
  return `接口返回 ${String(code)}${message ? ` ${String(message)}` : ''}`;
}

/* ---------- 读会话列表 ---------- */

/**
 * 2026-12-01（用户反馈William3212）：应援团/群聊会话也挂在 session_type=1 下，
 * 之前只挡 system_msg_type 和一个硬编码 id，漏了普通群聊——被当成用户私信主动回复。
 * 三层过滤：① 会话类型不是 1（个人）；② talker_id 是虚拟段（群/应援团在 1e10 以上，实测群号 2.3e11）；
 * ③ last_msg 的 msg_type 是群消息类（>10，个人文本=1 图片=2 撤回=5 分享=7）。
 * 抽成纯函数导出，方便单测锁行为。
 */
export function filterDmEntries(raw: unknown[]): DmSession[] {
  const items: DmSession[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const rec = entry as Record<string, unknown>;
    const talkerId = Number(rec.talker_id ?? 0);
    if (!Number.isFinite(talkerId) || talkerId <= 0) continue;
    const lastMsg = (rec.last_msg ?? {}) as Record<string, unknown>;
    const sessionType = Number(rec.session_type ?? 1);
    const msgType = Number(lastMsg.msg_type ?? 1);
    if (sessionType !== 1) continue;
    // 2026-12-02 修正：阈值 1e12 挡不住应援团群号——实测群号在 2.3e11 段
    //（William3212 的 issue：fans22XXXXX93 ≈ 2.29e11）。真实用户 UID 目前最大约 3e9，
    // 阈值降到 1e10 依旧安全（0.3.3 用别的用户数据实测：2.3e11 群号被挡、9 位 UID 留下）。
    if (talkerId > 1e10) continue;
    if (msgType > 10) continue;
    const system = Number(rec.system_msg_type ?? 0) > 0 || Boolean(rec.account_info === undefined && rec.talker_id === 844424930131964);
    items.push({
      talkerId,
      unread: Math.max(0, Math.round(Number(rec.unread_count ?? 0) || 0)),
      lastAt: Number(lastMsg.timestamp ?? 0) || 0,
      lastText: textOf(lastMsg.content, Number(lastMsg.msg_type ?? 1)) || '(无文字)',
      system,
    });
  }
  items.sort((a, b) => b.lastAt - a.lastAt);
  return items;
}

export async function listDmSessions(jar: CookieJar, opts: { max: number; timeoutMs: number }): Promise<DmListResult> {
  const hdrs = headers(jar);
  if (!hdrs) return { items: [], reason: '没登录，读不到私信' };
  const url =
    `${VC}/session_svr/v1/session_svr/get_sessions?session_type=1&group_id=0&sort_rule=2&build=0&mobi_app=web`;
  const body = await getJson(url, hdrs, opts.timeoutMs);
  const code = Number(body.code ?? 0);
  const data = body.data as Record<string, unknown> | undefined;
  const raw = data?.session_list;
  if (code !== 0) return { items: [], reason: reasonOfCode(body.code, body.message) };
  if (!Array.isArray(raw)) return { items: [], reason: '没登录，读不到私信' };
  const items = filterDmEntries(raw);
  return { items: items.slice(0, Math.max(1, Math.min(20, opts.max))) };
}

/* ---------- 读一段对话 ---------- */

export async function readDmMessages(
  jar: CookieJar,
  talkerId: number,
  opts: { size: number; timeoutMs: number },
): Promise<DmReadResult> {
  const hdrs = headers(jar);
  if (!hdrs) return { items: [], reason: '没登录，读不到私信' };
  const size = Math.max(1, Math.min(50, opts.size));
  const url = `${VC}/svr_sync/v1/svr_sync/fetch_session_msgs?talker_id=${talkerId}&session_type=1&size=${size}`;
  const body = await getJson(url, hdrs, opts.timeoutMs);
  const code = Number(body.code ?? 0);
  if (code !== 0) return { items: [], reason: reasonOfCode(body.code, body.message) };
  const data = body.data as Record<string, unknown> | undefined;
  const raw = data?.messages;
  // 2026-12-02（issue#3）：到这一步 code 已是 0——没有 messages 多半是会话类型不对（群/应援团），
  // 别再误报「登录态过期」让人白扫一次码。
  if (!Array.isArray(raw)) return { items: [], reason: '这个会话没拿到消息（可能不是普通私信会话，比如群/应援团）' };

  const me = myUid(jar);
  const items: DmMessage[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const rec = entry as Record<string, unknown>;
    const at = Number(rec.timestamp ?? 0) || 0;
    const sender = String(rec.sender_uid ?? '');
    const type = Number(rec.msg_type ?? 1);
    let text = textOf(rec.content, type);
    // 2026-12-02（issue#1）：分享的视频卡片补上链接——content.id 就是 aid，av 链接 B 站直接认。
    if (type === 7) {
      let c: Record<string, unknown> | null = null;
      try {
        const raw2 = typeof rec.content === 'string' ? JSON.parse(rec.content) : rec.content;
        c = raw2 && typeof raw2 === 'object' ? (raw2 as Record<string, unknown>) : null;
      } catch { /* content 不是 JSON，卡片信息拿不到，只用 textOf 的标题 */ }
      const aid = c ? Number(c.id ?? 0) : 0;
      if (Number.isFinite(aid) && aid > 0) text += `\n   https://www.bilibili.com/video/av${aid}`;
    }
    if (!text) continue;
    items.push({ at, mine: Boolean(me) && sender === me, text });
  }
  items.sort((a, b) => a.at - b.at);
  return { items };
}

/* ---------- 发一条 ---------- */

export async function sendDm(
  jar: CookieJar,
  toUid: number,
  text: string,
  opts: { timeoutMs: number },
): Promise<{ ok: boolean; reason?: string }> {
  const hdrs = headers(jar);
  if (!hdrs) return { ok: false, reason: '没登录，发不出去' };
  const me = myUid(jar);
  const csrf = csrfToken(jar);
  if (!me || !csrf) return { ok: false, reason: '登录态缺 DedeUserID / bili_jct，去设置里重新扫码' };

  const clean = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (!clean) return { ok: false, reason: '正文是空的' };
  if ([...clean].length > DM_TEXT_MAX) return { ok: false, reason: `太长了（上限 ${DM_TEXT_MAX} 字）` };

  const form = new URLSearchParams();
  form.set('msg[sender_uid]', me);
  form.set('msg[receiver_id]', String(toUid));
  form.set('msg[receiver_type]', '1');
  form.set('msg[msg_type]', '1');
  form.set('msg[content]', JSON.stringify({ content: clean }));
  // 2026-11-01 实测：web 端发私信必须带 dev_id + timestamp，少一个就 -400「请求错误」。
  // 第一次发就是漏了这两个，才误以为"鉴权通就能发"。
  form.set('msg[dev_id]', crypto.randomUUID().toUpperCase());
  form.set('msg[timestamp]', String(Math.floor(Date.now() / 1000)));
  form.set('csrf', csrf);
  form.set('csrf_token', csrf);

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), opts.timeoutMs);
  try {
    const res = await fetch(`${VC}/web_im/v1/web_im/send_msg`, {
      method: 'POST',
      headers: { ...hdrs, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: form.toString(),
      signal: ctrl.signal,
    });
    const body = (await res.json().catch(() => ({ code: -1, message: `HTTP ${res.status}` }))) as Record<string, unknown>;
    const code = Number(body.code ?? -1);
    if (code === 0) return { ok: true };
    return { ok: false, reason: reasonOfCode(body.code, body.message) };
  } catch (err) {
    return { ok: false, reason: `发送出错：${(err as Error).message}` };
  } finally {
    clearTimeout(timer);
  }
}

/* ---------- 回执 ---------- */

function ago(when: number, nowSec: number): string {
  if (!when) return '时间不明';
  const diff = nowSec - when;
  if (diff < 60) return '刚刚';
  if (diff < 3600) return `${Math.floor(diff / 60)} 分钟前`;
  if (diff < 86400) return `${Math.floor(diff / 3600)} 小时前`;
  if (diff < 7 * 86400) return `${Math.floor(diff / 86400)} 天前`;
  return new Date(when * 1000).toLocaleDateString('zh-CN');
}

export function renderDmList(result: DmListResult): string {
  const nowSec = Math.floor(Date.now() / 1000);
  const lines = result.items.map((s) => {
    const who = s.system ? '系统通知' : `UID ${s.talkerId}`;
    const unread = s.unread > 0 ? `·${s.unread} 条未读` : '';
    return `- ${who}${unread}｜${ago(s.lastAt, nowSec)}：${s.lastText.slice(0, 40)}`;
  });
  const unreadTotal = result.items.reduce((n, s) => n + s.unread, 0);
  const head = `B 站私信：${result.items.length} 个会话${unreadTotal > 0 ? `，共 ${unreadTotal} 条未读` : '，没有未读'}`;
  return [head, ...lines, '要看某个人说什么就 bvp_dm {action:"read", talkerId:<UID>}；回他就 action:"send"。'].join('\n');
}

export function renderDmMessages(talkerId: number, result: DmReadResult): string {
  const nowSec = Math.floor(Date.now() / 1000);
  const lines = result.items.map((m) => `${m.mine ? '我' : '对方'}（${ago(m.at, nowSec)}）：${m.text.slice(0, 80)}`);
  return [
    `和 UID ${talkerId} 的私信（${result.items.length} 条）：`,
    ...lines,
    `回她/他就 bvp_dm {action:"send", talkerId:${talkerId}, text:"..."}。`,
  ].join('\n');
}
