import { describe, expect, it } from 'vitest'
import { browserCandidates, executableFile, resolveBrowserExecutable, ffmpegCandidates } from '../src/platform.ts'

/**
 * 2026-12-03：跨平台路径解析（win32/darwin/linux）。
 * 传假 platform 测三套分支，不依赖真机。参考了 @niuzhi fork 的路径清单（MIT）。
 */

describe('browserCandidates 三平台', () => {
  it('win32：Chrome/Edge 的 ProgramFiles 路径', () => {
    const list = browserCandidates('win32', { PROGRAMFILES: 'C:\\PF', 'PROGRAMFILES(X86)': 'C:\\PF86', LOCALAPPDATA: 'C:\\LAD' })
    expect(list).toContain('C:\\PF\\Google\\Chrome\\Application\\chrome.exe')
    expect(list).toContain('C:\\PF\\Microsoft\\Edge\\Application\\msedge.exe')
    expect(list.some((p) => p.includes('chrome.exe'))).toBe(true)
    expect(list.every((p) => p.endsWith('.exe'))).toBe(true)
  })

  it('darwin：.app 内的 MacOS 程序路径，含用户 Applications 目录', () => {
    const list = browserCandidates('darwin', {}, '/Users/other')
    // 用「按段匹配」而不是整串——Windows 上测试时 join() 会产出 \ 分隔符，真 mac 上是 /
    const norm = (p: string) => p.replace(/\\/g, '/')
    expect(list.map(norm)).toContain('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome')
    expect(list.map(norm)).toContain('/Users/other/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge')
    expect(list.every((p) => norm(p).includes('Contents/MacOS'))).toBe(true)
  })

  it('linux：chromium 家族', () => {
    const list = browserCandidates('linux', {}, '/root')
    expect(list).toContain('/usr/bin/google-chrome')
    expect(list).toContain('/usr/bin/chromium-browser')
  })

  it('未知平台：空列表', () => {
    expect(browserCandidates('sunos')).toEqual([])
  })
})

describe('resolveBrowserExecutable', () => {
  const macApp = '/Applications/Google Chrome.app'

  it('darwin：用户填 .app 目录自动展开到 Contents/MacOS', () => {
    // 用不存在的路径只验证「拼接逻辑走到哪一步」：错误信息应包含展开后的各段
    try {
      resolveBrowserExecutable(macApp, 'darwin', [])
      expect.unreachable('不该走到这')
    } catch (err) {
      const msg = (err as Error).message.replace(/\\/g, '/')
      expect(msg).toContain('Contents/MacOS/Google Chrome')
    }
  })

  it('显式配置不存在时报错且带原路径', () => {
    try {
      resolveBrowserExecutable('Z:\\nowhere\\browser.exe', 'win32', [])
      expect.unreachable()
    } catch (err) {
      expect((err as Error).message).toContain('Z:\\nowhere\\browser.exe')
    }
  })

  it('候选里有真实存在的文件（用 __filename 冒充）就选它', () => {
    // 借本测试文件自身当「存在的可执行文件」——executableFile 在 win32 上不查 X_OK
    const hit = resolveBrowserExecutable('', 'win32', [import.meta.url.replace('file:///', '')])
    expect(hit).toBeTruthy()
  })
})

describe('ffmpegCandidates', () => {
  it('darwin：brew 三处', () => {
    const list = ffmpegCandidates('darwin')
    expect(list).toContain('/opt/homebrew/bin/ffmpeg')
    expect(list).toContain('/usr/local/bin/ffmpeg')
  })
  it('win32：历史常见路径', () => {
    expect(ffmpegCandidates('win32')).toContain('C:/ffmpeg/bin/ffmpeg.exe')
  })
})
