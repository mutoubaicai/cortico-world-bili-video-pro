/**
 * 版本更新提醒（2026-12-08 主人定）：向 npm registry 查陪看的最新版，
 * 比本地版本新时推一条提醒给鱼（让她跟主人说"有新版本了"），**每个版本只提醒一次**。
 *
 * 注意：这只对"装了本检查器的版本"生效——旧版本扩展里没有这段代码、触达不到。
 * 去重标记存 dataDir/bili-video-pro/update-notified.json：{ "0.3.9": true }，
 * 同一版本重启/多次查都只推一次；查不到/网络失败静默（不打扰）。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const REGISTRY = 'https://registry.npmjs.org/cortico-world-bili-video-pro'
const PKG = 'cortico-world-bili-video-pro'

/** 从扩展根目录的 package.json 读本地版本；读不到返回空串。 */
export function localVersion(): string {
  try {
    const root = dirname(dirname(fileURLToPath(import.meta.url))) // src/ -> 包根
    const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { version?: string }
    return String(pkg.version ?? '')
  } catch {
    return ''
  }
}

/** semver 粗比较（只比数字段 x.y.z，够用；带前缀的数字用 parseInt）。返回 a>b 为 1、a<b 为 -1、相等 0。 */
export function compareVersion(a: string, b: string): number {
  const pa = String(a).replace(/^v/, '').split('.').map((x) => parseInt(x, 10) || 0)
  const pb = String(b).replace(/^v/, '').split('.').map((x) => parseInt(x, 10) || 0)
  for (let i = 0; i < 3; i++) {
    const x = pa[i] ?? 0
    const y = pb[i] ?? 0
    if (x > y) return 1
    if (x < y) return -1
  }
  return 0
}

interface Notified { [version: string]: boolean }

function loadNotified(file: string): Notified {
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8')) as Notified
    return raw && typeof raw === 'object' ? raw : {}
  } catch {
    return {}
  }
}

/** 查一次；有新版本且没提醒过，返回提醒文案并写标记；否则返回 null。 */
export async function checkForUpdate(dataDir: string, opts?: {
  registry?: string
  local?: string
  timeoutMs?: number
  now?: () => number
}): Promise<string | null> {
  const local = opts?.local ?? localVersion()
  if (!local) return null
  const file = join(dataDir, 'bili-video-pro', 'update-notified.json')
  const notified = loadNotified(file)
  let latest = ''
  try {
    const res = await fetch(opts?.registry ?? REGISTRY, { signal: AbortSignal.timeout(opts?.timeoutMs ?? 8000) })
    if (!res.ok) return null
    const j = await res.json() as { 'dist-tags'?: { latest?: string } }
    latest = String(j?.['dist-tags']?.latest ?? '')
  } catch {
    return null // 网络失败静默，不打扰
  }
  if (!latest || compareVersion(latest, local) <= 0) return null
  if (notified[latest]) return null // 这个版本提醒过了
  // 写标记（先写再推，防重复）
  try {
    mkdirSync(dirname(file), { recursive: true })
    notified[latest] = true
    writeFileSync(file, JSON.stringify(notified, null, 2), 'utf8')
  } catch { /* 写不了也会返回文案，下次可能重复——但这台机器本来也不会重启频繁 */ }
  return `陪看扩展有新版本了：当前 v${local}，最新 v${latest}。跟主人说一声，问他要不要更新；更新内容的说明在扩展的更新日志里。只说这一回，别反复提。`
}
