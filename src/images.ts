/**
 * 网页配图的下载与校验。
 *
 * 读网页时正文里会带一串图片地址（`http-read.ts` 抽的），这里按顺序取回来：
 * 仍然走和读页一样的 SSRF 边界（只认 http/https、域名解析必须是公网、每一跳重定向重新校验），
 * 只收真图片（content-type 或文件头的魔数），单张和一次读页的总量都有上限。
 *
 * 不抛给调用方：每张图单独成败，一张取不到不影响别的，也不影响正文。
 */
import { resolvePublicHostname, validatePublicUrl } from './read-page.ts';

/** 一次读页附带的图片总量上限（含浏览器路径的封面/截图）。 */
export const MAX_TOTAL_IMAGE_BYTES = 8 * 1024 * 1024;

/** 正文里的一张候选图；`near` 是图片附近的几个字，给模型认图用。 */
export interface PageImage {
  url: string;
  alt?: string;
  near?: string;
}

export interface FetchedImage extends PageImage {
  mime: string;
  bytes: Uint8Array;
}

export interface ImageMiss {
  /** 第几张（按候选顺序，从 1 开始）。 */
  index: number;
  url: string;
  alt?: string;
  /** 给模型看的一句话：超时 / 太大 / 不是图片 …… */
  reason: string;
}

export interface ImageHarvest {
  picked: FetchedImage[];
  misses: ImageMiss[];
  bytes: number;
}

export type ImageFailureKind = 'timeout' | 'too_large' | 'not_image' | 'blocked' | 'http' | 'network';

export class ImageFetchError extends Error {
  constructor(readonly kind: ImageFailureKind, message: string) {
    super(message);
    this.name = 'ImageFetchError';
  }
}

/** 失败原因压成两三个字，塞进「第 2 张取不到（超时）」。 */
export function imageFailureText(err: unknown): string {
  if (!(err instanceof ImageFetchError)) return '取不到';
  switch (err.kind) {
    case 'timeout': return '超时';
    case 'too_large': return '太大';
    case 'not_image': return '不是图片';
    case 'blocked': return '地址不允许';
    case 'http': return '站点拒绝';
    default: return '连不上';
  }
}

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const MAX_REDIRECTS = 3;

/** 只看文件头：服务器说 image/* 但内容是 HTML 错误页的情况很常见。 */
function sniffImageMime(bytes: Uint8Array): string {
  if (bytes.length < 4) return '';
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'image/png';
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38) return 'image/gif';
  if (bytes[0] === 0x42 && bytes[1] === 0x4d) return 'image/bmp';
  if (bytes.length >= 12
    && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46
    && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) return 'image/webp';
  if (bytes.length >= 12
    && bytes[4] === 0x66 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70) {
    const brand = String.fromCharCode(bytes[8] ?? 0, bytes[9] ?? 0, bytes[10] ?? 0, bytes[11] ?? 0);
    if (brand === 'avif' || brand === 'avis') return 'image/avif';
  }
  const head = new TextDecoder('utf-8', { fatal: false }).decode(bytes.slice(0, 300)).trimStart();
  if (/^(?:<\?xml[^>]*>\s*)?<svg[\s>]/i.test(head)) return 'image/svg+xml';
  return '';
}

function remaining(deadline: number): number {
  return Math.max(500, deadline - Date.now());
}

async function readLimited(res: Response, limit: number): Promise<Uint8Array> {
  const declared = Number(res.headers.get('content-length') ?? 0);
  if (Number.isFinite(declared) && declared > limit) {
    await res.body?.cancel().catch(() => {});
    throw new ImageFetchError('too_large', `图片超过 ${limit} 字节。`);
  }
  if (!res.body) {
    const buf = new Uint8Array(await res.arrayBuffer());
    if (buf.byteLength > limit) throw new ImageFetchError('too_large', `图片超过 ${limit} 字节。`);
    return buf;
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
      throw new ImageFetchError('too_large', `图片超过 ${limit} 字节。`);
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.byteLength;
  }
  return out;
}

function failureOf(err: unknown, timeoutMs: number): ImageFetchError {
  if (err instanceof ImageFetchError) return err;
  const e = err as { name?: string; message?: string; cause?: { code?: string; message?: string } } | null;
  const text = `${e?.name ?? ''} ${e?.message ?? ''} ${e?.cause?.message ?? ''}`;
  if (/abort|timeout|timed out/i.test(text)) {
    return new ImageFetchError('timeout', `取图 ${Math.max(1, Math.round(timeoutMs / 1000))} 秒没回话。`);
  }
  return new ImageFetchError('network', '图片服务器连不上。');
}

/**
 * 取一张图。地址、每一跳重定向、体积、内容都要过一遍；
 * 失败抛 `ImageFetchError`，调用方按 `kind` 说人话。
 */
export async function fetchImage(
  input: string,
  opts: { maxBytes: number; timeoutMs: number; fetchImpl?: typeof fetch },
): Promise<{ bytes: Uint8Array; mime: string; url: string }> {
  const timeoutMs = Math.max(1000, Math.round(opts.timeoutMs));
  const maxBytes = Math.max(1, Math.round(opts.maxBytes));
  const deadline = Date.now() + timeoutMs;
  const fetchImpl = opts.fetchImpl ?? fetch;

  let target: URL;
  try {
    target = validatePublicUrl(input);
  } catch (err) {
    throw new ImageFetchError('blocked', (err as Error).message);
  }

  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    try {
      await resolvePublicHostname(target.hostname, remaining(deadline));
    } catch (err) {
      throw new ImageFetchError('blocked', (err as Error).message);
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), remaining(deadline));
    timer.unref?.();
    try {
      let res: Response;
      try {
        res = await fetchImpl(target.href, {
          method: 'GET',
          headers: {
            'User-Agent': UA,
            Accept: 'image/avif,image/webp,image/png,image/jpeg,image/gif,image/*;q=0.8,*/*;q=0.5',
            'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.7',
            Referer: `${target.origin}/`,
          },
          redirect: 'manual',
          signal: controller.signal,
        });
      } catch (err) {
        throw failureOf(err, timeoutMs);
      }

      if (res.status >= 300 && res.status < 400) {
        const location = res.headers.get('location');
        await res.body?.cancel().catch(() => {});
        if (!location) throw new ImageFetchError('http', `图片跳转没有给地址（HTTP ${res.status}）。`);
        try {
          target = new URL(location, target);
          validatePublicUrl(target.href);
        } catch (err) {
          throw err instanceof ImageFetchError ? err : new ImageFetchError('blocked', (err as Error).message);
        }
        continue;
      }
      if (res.status >= 400) {
        await res.body?.cancel().catch(() => {});
        throw new ImageFetchError('http', `图片返回 HTTP ${res.status}。`);
      }

      const declared = (res.headers.get('content-type') ?? '').toLowerCase().split(';')[0]?.trim() ?? '';
      const bytes = await readLimited(res, maxBytes);
      const sniffed = sniffImageMime(bytes);
      // content-type 说是图片还不够：错误页/防盗链页也常挂着 image/png
      const head = new TextDecoder('utf-8', { fatal: false }).decode(bytes.slice(0, 200)).trimStart();
      const looksMarkup = /^<(!doctype|html|head|body|\?xml)/i.test(head);
      const mime = sniffed || (/^image\//.test(declared) && !looksMarkup ? declared : '');
      if (!mime) throw new ImageFetchError('not_image', '取回来的不是图片。');
      return { bytes, mime, url: target.href };
    } finally {
      clearTimeout(timer);
    }
  }
  throw new ImageFetchError('http', '图片跳转太多次。');
}

/**
 * 按顺序取前 `maxImages` 张；一张失败只记一笔，继续看下一张。
 * 总量不超过 `totalBytes`（默认 8 MB），超了就不再取后面的。
 */
export async function downloadImages(
  list: readonly PageImage[],
  opts: {
    maxImages: number;
    maxImageBytes: number;
    timeoutMs: number;
    totalBytes?: number;
    fetchImpl?: typeof fetch;
  },
): Promise<ImageHarvest> {
  const wanted = list.slice(0, Math.max(0, Math.floor(opts.maxImages)));
  const totalLimit = Math.max(0, Math.min(opts.totalBytes ?? MAX_TOTAL_IMAGE_BYTES, MAX_TOTAL_IMAGE_BYTES));
  const deadline = Date.now() + Math.max(1000, Math.round(opts.timeoutMs));
  const picked: FetchedImage[] = [];
  const misses: ImageMiss[] = [];
  let bytes = 0;

  for (let i = 0; i < wanted.length; i += 1) {
    const item = wanted[i]!;
    try {
      const got = await fetchImage(item.url, {
        maxBytes: opts.maxImageBytes,
        timeoutMs: remaining(deadline),
        fetchImpl: opts.fetchImpl,
      });
      if (bytes + got.bytes.byteLength > totalLimit) {
        misses.push({ index: i + 1, url: item.url, alt: item.alt, reason: '总量超了' });
        break;
      }
      bytes += got.bytes.byteLength;
      picked.push({ ...item, url: got.url, mime: got.mime, bytes: got.bytes });
    } catch (err) {
      misses.push({ index: i + 1, url: item.url, alt: item.alt, reason: imageFailureText(err) });
      if (err instanceof ImageFetchError && err.kind === 'timeout' && remaining(deadline) <= 500) break;
    }
  }
  return { picked, misses, bytes };
}
