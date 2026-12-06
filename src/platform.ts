/**
 * 跨平台路径解析（2026-12-03）：浏览器与 ffmpeg 的候选路径按平台切换。
 *
 * 设计参考了 @niuzhi/cortico-world-bili-video-pro（MIT，fork 自本扩展的 macOS 兼容版），
 * 感谢其先趟过 mac 路径与 ffmpeg 架构探测的坑。实现为本扩展重写。
 *
 * 规则：
 *   - 绝不使用用户的默认浏览器 profile（只找程序本体，不碰他的登录态）。
 *   - 显式配置 > 自带 ffmpeg（@ffmpeg-installer）> 平台常见路径 > PATH。
 *   - ffmpeg 用「真跑 -version」探测，而不是只查文件存在——架构不对的二进制也能发现。
 */
import { accessSync, constants, existsSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);

/** 各平台浏览器候选路径：Chromium 系（Chrome/Edge/Brave/Vivaldi）都能开 CDP 调试端口。 */
export function browserCandidates(platform: string = process.platform, env: NodeJS.ProcessEnv = process.env, home = homedir()): string[] {
  if (platform === 'win32') return [
    `${env.PROGRAMFILES ?? 'C:\\Program Files'}\\Google\\Chrome\\Application\\chrome.exe`,
    `${env['PROGRAMFILES(X86)'] ?? 'C:\\Program Files (x86)'}\\Google\\Chrome\\Application\\chrome.exe`,
    ...(env.LOCALAPPDATA ? [`${env.LOCALAPPDATA}\\Google\\Chrome\\Application\\chrome.exe`] : []),
    `${env['PROGRAMFILES(X86)'] ?? 'C:\\Program Files (x86)'}\\Microsoft\\Edge\\Application\\msedge.exe`,
    `${env.PROGRAMFILES ?? 'C:\\Program Files'}\\Microsoft\\Edge\\Application\\msedge.exe`,
    `${env['PROGRAMFILES(X86)'] ?? 'C:\\Program Files (x86)'}\\BraveSoftware\\Brave-Browser\\Application\\brave.exe`,
    `${env.PROGRAMFILES ?? 'C:\\Program Files'}\\BraveSoftware\\Brave-Browser\\Application\\brave.exe`,
    `${env.LOCALAPPDATA ?? ''}\\BraveSoftware\\Brave-Browser\\Application\\brave.exe`,
    `${env.LOCALAPPDATA ?? ''}\\Vivaldi\\Application\\vivaldi.exe`,
  ];
  // 注意：darwin/linux 分支用字符串拼接而不是 join()——这些平台只认 /，
  // 用 join() 在 Windows 测试/开发环境下会产出反斜杠，路径形不一致。
  if (platform === 'darwin') return ['/Applications', join(home, 'Applications')].flatMap((dir) => [
    `${dir.replace(/\/$/, '')}/Google Chrome.app/Contents/MacOS/Google Chrome`,
    `${dir.replace(/\/$/, '')}/Microsoft Edge.app/Contents/MacOS/Microsoft Edge`,
    `${dir.replace(/\/$/, '')}/Brave Browser.app/Contents/MacOS/Brave Browser`,
    `${dir.replace(/\/$/, '')}/Vivaldi.app/Contents/MacOS/Vivaldi`,
  ]);
  if (platform === 'linux') return ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/microsoft-edge', '/usr/bin/brave-browser', '/usr/bin/vivaldi'];
  return [];
}

/** 文件存在且带可执行位（mac/linux 上关键；Windows 上 X_OK 恒过）。 */
export function executableFile(path: string): boolean {
  try {
    if (!statSync(path).isFile()) return false;
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * 解析浏览器可执行文件。
 * 显式配置优先；mac 上用户填了 .app 目录自动展开到 Contents/MacOS 内的程序。
 * 找不到抛中文错误，错误里给出发法（装浏览器或填路径）。
 */
export function resolveBrowserExecutable(configured = '', platform: string = process.platform, candidates = browserCandidates(platform)): string {
  let path = configured.trim().replace(/^["']|["']$/g, '');
  if (path && platform === 'darwin' && /\.app\/?$/i.test(path)) {
    path = path.replace(/\/$/, '');
    path = join(path, 'Contents', 'MacOS', basename(path, '.app'));
  }
  if (path) {
    if (!executableFile(path)) {
      // 2026-12-03：mac 的 .app 展开后仍不可执行时，把展开后的路径也打出来——
      // 用户能看到"填了 .app → 程序应在这个位置 → 这个位置没有可执行文件"，好定位。
      const expanded = path !== configured.trim().replace(/^["']|["']$/g, '') ? `（展开后：${path}）` : ''
      throw Error(`浏览器路径不是可执行文件：${configured}${expanded}。Mac 可选择 Chrome/Edge 的 .app 或 Contents/MacOS 内的程序。`)
    }
    return path;
  }
  const hit = candidates.find(executableFile);
  if (!hit) throw Error('这台电脑上没找到可运行的 Chrome 或 Edge；请安装浏览器或在配置里填写程序路径');
  return hit;
}

/** 各平台 ffmpeg 候选路径：mac 的 brew 三处、Windows 的历史常见路径、linux 的标准位置。 */
export function ffmpegCandidates(platform: string = process.platform): string[] {
  if (platform === 'darwin') return ['/opt/homebrew/bin/ffmpeg', '/usr/local/bin/ffmpeg', '/opt/local/bin/ffmpeg'];
  if (platform === 'win32') return ['C:/ffmpeg/bin/ffmpeg.exe', 'D:/ffmpeg/bin/ffmpeg.exe', 'D:/app/ffmpeg/bin/ffmpeg.exe', 'D:/app/WB工作区/temp/ffmpeg_bin/ffmpeg.exe'];
  return ['/usr/bin/ffmpeg', '/usr/local/bin/ffmpeg'];
}

/** 真跑一次 -version：文件存在但架构/权限不对时在这里暴露。 */
export async function probeFfmpeg(path: string): Promise<void> {
  await run(path, ['-version'], { timeout: 10_000, windowsHide: true, maxBuffer: 256 * 1024 });
}

/**
 * 解析 ffmpeg。显式配置是权威选择（配了就用，坏了明确报错，绝不悄悄替换成别的）；
 * 未配置时按 自带包(@ffmpeg-installer) → 旧配置兼容（browser.executableFile 里误填的 ffmpeg 路径）
 * → 平台常见路径 → PATH 的顺序逐个探测。
 */
export async function resolveFfmpeg(configured = '', legacy = '', platform: string = process.platform,
  probe: (path: string) => Promise<void> = probeFfmpeg): Promise<string> {
  const raw = configured.trim().replace(/^["']|["']$/g, '');
  if (raw) {
    let file = raw;
    if (existsSync(file) && statSync(file).isDirectory()) file = join(file, platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg');
    if (!executableFile(file)) throw Error(`配置里的 ffmpeg 路径不是可执行文件：${configured}`);
    try { await probe(file); } catch { throw Error(`配置的 ffmpeg 无法运行，请检查系统架构、权限或文件完整性：${file}`); }
    return file; // 用户显式选择是权威的；绝不悄悄换成别的。
  }
  let bundled = '';
  try {
    const mod = await import('@ffmpeg-installer/ffmpeg');
    bundled = String(mod.path ?? (mod as { default?: { path?: string } }).default?.path ?? '');
  } catch { /* 平台可选依赖可能缺席；退回验证过的系统候选 */ }
  const compatibleLegacy = /ffmpeg(\.exe)?$/i.test(legacy) ? legacy : '';
  for (const candidate of [bundled, compatibleLegacy, ...ffmpegCandidates(platform), 'ffmpeg'].filter(Boolean)) {
    if (candidate !== 'ffmpeg' && !executableFile(candidate)) continue;
    try { await probe(candidate); return candidate; } catch { /* 架构不对或坏掉的二进制；试下一个候选 */ }
  }
  throw Error('找不到可运行的 ffmpeg；请在「ffmpeg 路径」选择程序，或安装对应系统架构的 ffmpeg。');
}
