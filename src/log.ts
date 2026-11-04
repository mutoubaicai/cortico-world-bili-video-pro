/**
 * 结构化本地日志：一行一个 JSON，只落在本机，不上报、不联网。
 *
 * 三条底线：
 * - 目录不存在就建；建不出来、写不进去都只是静默放弃——日志不能把主流程带崩。
 * - 单文件超过 maxBytes 就轮转到 `<pkg>-YYYY-MM-DD.1.jsonl`，只留一份。
 * - 只写事件名、耗时、错误码、步骤和一句人话；不写消息正文、cookie、token、密钥、文件内容。
 *
 * 同步写入：一条日志就几十字节，换来的是调用方不用 await，写失败也不会变成未处理的 rejection。
 */
import { appendFileSync, mkdirSync, readdirSync, renameSync, statSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';

export interface LogFields {
  ev: string;
  lvl?: 'info' | 'warn' | 'error';
  ms?: number;
  code?: string;
  where?: string;
  note?: string;
}

const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_MAX_BYTES = 2 * 1024 * 1024;
const DEFAULT_KEEP_DAYS = 3;
/** 单个字段最多留这么多字：日志是索引，不是正文。 */
const FIELD_LIMIT = 160;

/** 时区格式化器很贵，按名字缓存一份。 */
const FORMATTERS = new Map<string, Intl.DateTimeFormat>();

function pad(n: number, width = 2): string {
  return String(n).padStart(width, '0');
}

function formatter(timezone: string): Intl.DateTimeFormat | null {
  const hit = FORMATTERS.get(timezone);
  if (hit) return hit;
  try {
    const fmt = new Intl.DateTimeFormat('sv-SE', {
      timeZone: timezone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    });
    FORMATTERS.set(timezone, fmt);
    return fmt;
  } catch {
    // 时区名不认识：调用方会退回本机时区
    return null;
  }
}

function offsetOf(timezone: string, date: Date): string {
  try {
    const parts = new Intl.DateTimeFormat('en-US', { timeZone: timezone, timeZoneName: 'longOffset' }).formatToParts(date);
    const name = parts.find((p) => p.type === 'timeZoneName')?.value ?? 'GMT';
    const m = /GMT([+-])(\d{2}):(\d{2})/.exec(name);
    return m ? `${m[1]}${m[2]}:${m[3]}` : '+00:00';
  } catch {
    return '+00:00';
  }
}

/** 某一天在该时区里的日期，和带偏移的 ISO 时间。 */
function stamp(date: Date, timezone: string): { day: string; iso: string } {
  const fmt = formatter(timezone);
  if (fmt) {
    const [datePart = '', timePart = ''] = fmt.format(date).split(' ');
    const iso = `${datePart}T${timePart}:${pad(date.getSeconds())}.${pad(date.getMilliseconds(), 3)}${offsetOf(timezone, date)}`;
    return { day: datePart, iso };
  }
  // 时区名不认时退回本机时区：至少时间点和日期是对的
  const offset = -date.getTimezoneOffset();
  const sign = offset >= 0 ? '+' : '-';
  const abs = Math.abs(offset);
  const day = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
  const iso = `${day}T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.${pad(date.getMilliseconds(), 3)}${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
  return { day, iso };
}

/** 备注类字段只留一行、掐到上限，杜绝把正文或整段报错倒进日志。 */
function clean(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const one = value.replace(/[\r\n\t]+/g, ' ').trim();
  if (one === '') return undefined;
  return one.length > FIELD_LIMIT ? `${one.slice(0, FIELD_LIMIT)}…` : one;
}

function record(lvl: 'info' | 'warn' | 'error', f: LogFields, timezone: string): string {
  const rec: Record<string, unknown> = {
    t: stamp(new Date(), timezone).iso,
    lvl,
    ev: clean(f.ev) ?? 'unknown',
  };
  if (typeof f.ms === 'number' && Number.isFinite(f.ms)) rec.ms = Math.max(0, Math.round(f.ms));
  const code = clean(f.code);
  if (code !== undefined) rec.code = code;
  const where = clean(f.where);
  if (where !== undefined) rec.where = where;
  const note = clean(f.note);
  if (note !== undefined) rec.note = note;
  return `${JSON.stringify(rec)}\n`;
}

function sizeOf(file: string): number {
  try {
    return statSync(file).size;
  } catch {
    return 0;
  }
}

/**
 * 本地巡检日志。`pkg` 是文件名前缀（潮是 tide，B站是 bili），不是 npm 包名。
 * `minLevel` 是公开字段：主流程每次打点前会用活配置覆盖它，改配置立刻生效。
 */
export class ExtLog {
  minLevel: 'info' | 'error';

  private readonly dir: string;
  private readonly prefix: string;
  private readonly timezone: string;
  private readonly maxBytes: number;
  private readonly keepDays: number;
  /** 当前文件已写字节数；-1 表示还没和磁盘对齐。 */
  private size = -1;
  private sizeDay = '';

  constructor(opts: {
    dataDir: string;
    pkg: string;
    timezone?: string;
    maxBytes?: number;
    keepDays?: number;
    minLevel?: 'info' | 'error';
  }) {
    this.dir = join(opts.dataDir, 'logs');
    this.prefix = `${String(opts.pkg ?? 'ext').replace(/[\\/:*?"<>|]/g, '-')}-`;
    this.timezone = opts.timezone?.trim() || Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
    this.maxBytes = Number.isFinite(opts.maxBytes) && Number(opts.maxBytes) > 0 ? Math.floor(Number(opts.maxBytes)) : DEFAULT_MAX_BYTES;
    const keep = Number(opts.keepDays);
    this.keepDays = Number.isFinite(keep) && keep >= 1 ? Math.floor(keep) : DEFAULT_KEEP_DAYS;
    this.minLevel = opts.minLevel === 'error' ? 'error' : 'info';
    this.cleanup();
  }

  /** 今天这一份的完整路径。 */
  path(): string {
    return join(this.dir, `${this.prefix}${stamp(new Date(), this.timezone).day}.jsonl`);
  }

  info(f: LogFields): void {
    this.emit('info', f);
  }

  warn(f: LogFields): void {
    this.emit('warn', f);
  }

  error(f: LogFields): void {
    this.emit('error', f);
  }

  private emit(lvl: 'info' | 'warn' | 'error', f: LogFields): void {
    try {
      if (this.minLevel === 'error' && lvl !== 'error') return;
      this.append(record(lvl, f, this.timezone));
    } catch {
      // 日志写不动就算了：绝不把异常抛回主流程
    }
  }

  private append(line: string): void {
    const day = stamp(new Date(), this.timezone).day;
    const file = join(this.dir, `${this.prefix}${day}.jsonl`);
    const bytes = Buffer.byteLength(line, 'utf8');

    mkdirSync(this.dir, { recursive: true });
    if (this.size < 0 || this.sizeDay !== day) {
      this.size = sizeOf(file);
      this.sizeDay = day;
    }
    if (this.size > 0 && this.size + bytes > this.maxBytes) {
      this.rotate(file, join(this.dir, `${this.prefix}${day}.1.jsonl`));
      this.size = 0;
    }
    appendFileSync(file, line, 'utf8');
    this.size += bytes;
  }

  /** 轮转只留一份：旧的 .1 直接盖掉，不无限堆积。 */
  private rotate(from: string, to: string): void {
    try {
      unlinkSync(to);
    } catch {
      // 还没有 .1，正常
    }
    try {
      renameSync(from, to);
    } catch {
      // 盖不动就继续写同一个文件，总比丢日志好
    }
  }

  /** 启动时清一次：文件名里的日期比保留期还旧的，删掉。 */
  private cleanup(): void {
    try {
      const cutoff = stamp(new Date(Date.now() - (this.keepDays - 1) * DAY_MS), this.timezone).day;
      for (const name of readdirSync(this.dir)) {
        if (!name.startsWith(this.prefix) || !name.endsWith('.jsonl')) continue;
        const m = /^(\d{4}-\d{2}-\d{2})(?:\.\d+)?\.jsonl$/.exec(name.slice(this.prefix.length));
        if (!m) continue;
        if (m[1] < cutoff) unlinkSync(join(this.dir, name));
      }
    } catch {
      // 目录还不存在、或删不动：都不影响日志本身
    }
  }
}
