/**
 * Frame selection for one observation: which of the frames sampled since the last observation go
 * into the grid, and the grid's shape. Pure functions over frame metadata; pixels stay in the page.
 *
 * Positions are a geometric series measured back from the newest frame (`ratio` per step), so
 * density is highest near "now" and thin near the previous observation, which already showed that
 * end. Each position snaps to a cut inside its half-spacing; near-duplicates (dHash) and black or
 * frozen runs collapse to one frame.
 */

export interface FrameMeta {
  /** Video time in seconds. */
  t: number;
  /** 64-bit difference hash of the frame, 16 hex chars. */
  hash: string;
  /** Mean luma 0–255. */
  luma: number;
  /** Mean absolute luma difference to the previous sample, 0–255; 0 for the first. */
  diff: number;
}

export interface SelectOptions {
  frameDensity: number;
  maxFrames: number;
  ratio: number;
  dedupeHamming: number;
  cutThreshold: number;
  blackLuma: number;
  /**
   * 2026-11-07（学 dsh-see-now 的判据）：
   *   切点必须是「尖峰」——比前后几帧都高出一截，不是缓慢运动的某一帧
   */
  spikeRatio?: number;
  /** 两刀之间的不应期（秒），防止同一处换镜连切两帧 */
  refractorySec?: number;
  /** 高分候选等多久回看（秒）：画面若回落到旧场景，是前景在动，不是切镜 */
  confirmSec?: number;
  /** 回看时新旧帧的哈希距离上限：小于它就算「回到原画面」 */
  confirmReturnHamming?: number;
  /** 积分阈值：没有切点时，缓慢运动攒够这么多 diff 才出一帧 */
  integrateThreshold?: number;
}

export interface GridShape {
  cols: number;
  rows: number;
}

/** Row-major grid for n cells: 1×1, 2×1, 2×2, 3×2, 3×3. */
export function gridFor(n: number): GridShape {
  if (n <= 1) return { cols: 1, rows: 1 };
  if (n === 2) return { cols: 2, rows: 1 };
  if (n <= 4) return { cols: 2, rows: 2 };
  if (n <= 6) return { cols: 3, rows: 2 };
  return { cols: 3, rows: 3 };
}

/** Target frame count for a gap: density × gap, at least 1, at most the cap. */
export function targetCount(gapSec: number, opts: Pick<SelectOptions, 'frameDensity' | 'maxFrames'>): number {
  const n = Math.round(gapSec * opts.frameDensity);
  return Math.max(1, Math.min(opts.maxFrames, n));
}

/** Hamming distance between two 16-hex-char hashes. */
export function hamming(a: string, b: string): number {
  let d = 0;
  for (let i = 0; i < 16; i++) {
    let x = parseInt(a[i] ?? '0', 16) ^ parseInt(b[i] ?? '0', 16);
    while (x) { d += x & 1; x >>= 1; }
  }
  return d;
}

/**
 * dHash of a grayscale image: average into a 9×8 grid, 1 bit per horizontal neighbour pair.
 * `gray` is row-major, `w`×`h` values 0–255.
 */
export function dhash(gray: ArrayLike<number>, w: number, h: number): string {
  const cells: number[] = [];
  for (let gy = 0; gy < 8; gy++) {
    for (let gx = 0; gx < 9; gx++) {
      const x0 = Math.floor((gx * w) / 9), x1 = Math.max(x0 + 1, Math.floor(((gx + 1) * w) / 9));
      const y0 = Math.floor((gy * h) / 8), y1 = Math.max(y0 + 1, Math.floor(((gy + 1) * h) / 8));
      let sum = 0, n = 0;
      for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) { sum += gray[y * w + x] as number; n++; }
      cells.push(sum / n);
    }
  }
  let hex = '';
  for (let gy = 0; gy < 8; gy++) {
    let nibbleHi = 0, nibbleLo = 0;
    for (let gx = 0; gx < 8; gx++) {
      const bit = (cells[gy * 9 + gx] as number) > (cells[gy * 9 + gx + 1] as number) ? 1 : 0;
      if (gx < 4) nibbleHi = (nibbleHi << 1) | bit; else nibbleLo = (nibbleLo << 1) | bit;
    }
    hex += nibbleHi.toString(16) + nibbleLo.toString(16);
  }
  return hex;
}

/** Mean absolute difference between two equally sized gray arrays. */
export function meanAbsDiff(a: ArrayLike<number>, b: ArrayLike<number>): number {
  const n = Math.min(a.length, b.length);
  if (!n) return 0;
  let s = 0;
  for (let i = 0; i < n; i++) s += Math.abs((a[i] as number) - (b[i] as number));
  return s / n;
}

/**
 * Picks frame indices (ascending by time) from `frames`, which are the samples in `(t0, t1]`
 * sorted by time; the last one is the newest. Returns at least the newest when `frames` is
 * non-empty.
 */
/**
 * 判断哪些帧是真「切镜」（2026-11-07 从 dsh-see-now 搬来的三条判据，改成只看元数据）：
 *   ① 绝对地板：diff ≥ cutThreshold
 *   ② 尖峰：比前后邻居都高出 spikeRatio 倍（缓慢运动不切）
 *   ③ 不应期：两刀之间至少 refractorySec
 *   ④ 未来帧确认：这一帧之后画面又回到旧样子（哈希接近切之前的帧）→ 是前景在动，不切
 * 返回与 frames 同长的布尔数组。
 */
export function detectCuts(frames: readonly FrameMeta[], opts: SelectOptions): boolean[] {
  const n = frames.length;
  const out = new Array<boolean>(n).fill(false);
  if (n === 0) return out;
  const floor = opts.cutThreshold;
  const spike = opts.spikeRatio ?? 2.5;
  const refractory = opts.refractorySec ?? 0.4;
  const confirmSec = opts.confirmSec ?? 0.5;
  const returnHam = opts.confirmReturnHamming ?? 6;
  let lastCutT = -Infinity;
  for (let i = 0; i < n; i += 1) {
    const f = frames[i];
    if (f.diff < floor) continue;
    if (f.t - lastCutT < refractory) continue;
    const prev = frames[i - 1]?.diff ?? 0;
    const next = frames[i + 1]?.diff ?? 0;
    const local = Math.max(1, prev, next);
    if (f.diff <= spike * local) continue;
    // 未来帧确认：之后 confirmSec 内的帧如果又回到切之前的画面，就不算切
    const before = frames[i - 1];
    if (before) {
      let returned = false;
      for (let j = i + 1; j < n && frames[j].t - f.t <= confirmSec; j += 1) {
        if (hamming(frames[j].hash, before.hash) <= returnHam) {
          returned = true;
          break;
        }
      }
      if (returned) continue;
    }
    out[i] = true;
    lastCutT = f.t;
  }
  return out;
}

/** 没有切点时的积分：把 diff 累起来，攒够阈值就取这一段里最显著的一帧。 */
export function integratedPick(frames: readonly FrameMeta[], startT: number, endT: number, threshold: number): number {
  let sum = 0;
  let best = -1;
  let bestDiff = -1;
  for (let i = 0; i < frames.length; i += 1) {
    const f = frames[i];
    if (f.t < startT || f.t > endT) continue;
    sum += f.diff;
    if (f.diff > bestDiff) {
      bestDiff = f.diff;
      best = i;
    }
  }
  return sum >= threshold ? best : -1;
}

export function selectFrames(frames: readonly FrameMeta[], gapSec: number, opts: SelectOptions): number[] {
  if (frames.length === 0) return [];
  const last = frames.length - 1;
  const t1 = frames[last].t;
  const n = targetCount(gapSec, opts);
  if (n === 1 || frames.length === 1) return [last];

  // geometric positions back from t1
  const picked = new Set<number>([last]);
  const positions: number[] = [];
  let d = gapSec;
  for (let k = 0; k < n - 1; k++) {
    d *= opts.ratio;
    positions.push(t1 - d);
  }
  // snap: cut frames (diff over threshold) inside the half-spacing win over the nominal frame
  const spacingAt = (i: number) => {
    const prev = i === 0 ? t1 - gapSec : positions[i - 1];
    const next = i === positions.length - 1 ? t1 : positions[i + 1];
    return Math.min(positions[i] - prev, next - positions[i]) / 2;
  };
  const nearest = (t: number) => {
    let best = 0, bestD = Infinity;
    for (let i = 0; i < frames.length; i++) {
      const dd = Math.abs(frames[i].t - t);
      if (dd < bestD) { bestD = dd; best = i; }
    }
    return best;
  };
  // 2026-11-07：切点走 detectCuts（尖峰 + 不应期 + 未来帧确认），不再裸比 diff
  const cuts = detectCuts(frames, opts);

  positions.forEach((p, i) => {
    const half = spacingAt(i);
    let choice = nearest(p);
    let bestCut = 0;
    for (let j = 0; j < frames.length; j++) {
      if (Math.abs(frames[j].t - p) > half) continue;
      if (cuts[j] && frames[j].diff > bestCut) { bestCut = frames[j].diff; choice = j; }
    }
    picked.add(choice);
  });

  // positions closer together than the sampling period land on the same frame; fill the
  // remaining slots with the frames farthest in time from everything picked so far
  // 2026-11-07：一镜到底/慢运动没有切点时，靠积分补一帧（取这段里最显著的那张）
  if (!cuts.some(Boolean)) {
    const pick = integratedPick(frames, t1 - gapSec, t1, opts.integrateThreshold ?? 120);
    if (pick >= 0) picked.add(pick);
  }

  while (picked.size < n) {
    let best = -1, bestGap = 0;
    for (let j = 0; j < frames.length; j++) {
      if (picked.has(j)) continue;
      let gap = Infinity;
      for (const k of picked) gap = Math.min(gap, Math.abs(frames[j].t - frames[k].t));
      if (gap > bestGap) { bestGap = gap; best = j; }
    }
    if (best < 0 || bestGap < 0.25) break;
    picked.add(best);
  }

  // dedupe newest-first; black runs keep one frame
  const order = [...picked].sort((a, b) => b - a);
  const kept: number[] = [];
  for (const i of order) {
    const f = frames[i];
    const dup = kept.some((k) => {
      const g = frames[k];
      if (f.luma < opts.blackLuma && g.luma < opts.blackLuma) return true;
      return hamming(f.hash, g.hash) < opts.dedupeHamming;
    });
    if (!dup) kept.push(i);
  }
  if (!kept.includes(last)) kept.push(last);
  return kept.sort((a, b) => a - b);
}

/** Time range of one grid cell, seconds. */
export interface CellSpan {
  from: number;
  to: number;
}

/**
 * Splits the observed span `[start, times.at(-1)]` into one range per grid cell: each cell covers
 * from the previous cell's frame time to its own, so the ranges are contiguous and add up to what
 * the grid actually shows.
 */
export function cellSpans(times: readonly number[], start: number): CellSpan[] {
  const out: CellSpan[] = [];
  let prev = start;
  for (const t of times) {
    const to = Math.max(prev, t);
    out.push({ from: prev, to });
    prev = to;
  }
  return out;
}

export interface StoryboardCell extends CellSpan {
  /** Subtitle lines inside the cell; empty is a fact about this span, not about the video. */
  subtitles: readonly string[];
  /** Danmaku count in the cell; null when the danmaku data was not available at all. */
  danmaku: number | null;
}

export interface StoryboardOptions {
  fmt: (t: number) => string;
  /** False when no subtitle track was loaded: say the data is missing, not that nobody spoke. */
  subtitleData: boolean;
  /** Character budget; the middle cells are dropped first when it is exceeded. */
  maxChars?: number;
}

const CIRCLED = ['①', '②', '③', '④', '⑤', '⑥', '⑦', '⑧', '⑨'];

/**
 * The per-cell list delivered with a grid: time range, up to two subtitle lines and the danmaku
 * count, nothing else — what the cells show is for the reader to judge. Over budget, the middle
 * cells collapse into one `（中间省略 N 格）` line so the head and tail stay readable.
 */
export function renderStoryboard(cells: readonly StoryboardCell[], opts: StoryboardOptions): string {
  if (cells.length === 0) return '';
  const max = opts.maxChars ?? 600;
  const first = cells[0]!;
  const last = cells[cells.length - 1]!;
  const header = `【分镜清单】${cells.length} 格 · 覆盖 ${opts.fmt(first.from)}–${opts.fmt(last.to)}`;
  const line = (cell: StoryboardCell, i: number) => {
    const sub = !opts.subtitleData
      ? '（这段没有字幕数据）'
      : cell.subtitles.length
        ? cell.subtitles.map((s) => `「${s}」`).join('')
        : '（这一段没有字幕）';
    const dm = cell.danmaku === null ? '弹幕数据不全' : `弹幕 ${cell.danmaku} 条`;
    return `${CIRCLED[i] ?? `${i + 1})`} ${opts.fmt(cell.from)}–${opts.fmt(cell.to)} · 字幕：${sub} · ${dm}`;
  };
  const assemble = (omitFrom: number, omitCount: number) => {
    const body: string[] = [];
    for (let i = 0; i < cells.length; i++) {
      if (omitCount > 0 && i === omitFrom) {
        body.push(`（中间省略 ${omitCount} 格）`);
        i += omitCount - 1;
        continue;
      }
      body.push(line(cells[i]!, i));
    }
    return [header, ...body].join('\n');
  };
  let omitCount = 0;
  let text = assemble(0, 0);
  while (text.length > max && omitCount < cells.length - 2) {
    omitCount++;
    text = assemble(Math.floor((cells.length - omitCount) / 2), omitCount);
  }
  return text;
}

/** Detected picture events in `(t0, t1]` for the observation text: cuts and black runs. */
export function describeEvents(frames: readonly FrameMeta[], opts: Pick<SelectOptions, 'cutThreshold' | 'blackLuma'>, fmt: (t: number) => string): string[] {
  const out: string[] = [];
  let blackFrom: number | null = null;
  for (let i = 0; i < frames.length; i++) {
    const f = frames[i];
    const black = f.luma < opts.blackLuma;
    if (black && blackFrom === null) blackFrom = f.t;
    if (!black && blackFrom !== null) {
      const len = f.t - blackFrom;
      out.push(len >= 1 ? `${fmt(blackFrom)} 黑场 ${len.toFixed(1)} 秒` : `${fmt(blackFrom)} 短暂黑场`);
      blackFrom = null;
    }
    if (f.diff >= opts.cutThreshold && !black && !(i > 0 && frames[i - 1].luma < opts.blackLuma)) out.push(`${fmt(f.t)} 画面切换`);
  }
  if (blackFrom !== null) out.push(`${fmt(blackFrom)} 起黑场,持续中`);
  return out;
}
