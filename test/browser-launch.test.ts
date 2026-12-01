import { describe, it, expect, vi, afterEach } from 'vitest'
import { waitForDevtools } from '../src/browser.ts'

const realFetch = globalThis.fetch
afterEach(() => { globalThis.fetch = realFetch; vi.useRealTimers() })

describe('waitForDevtools（Edge fork 首进程退出）', () => {
  it('首进程已退出但调试端口后来通了 → 算成功，不提前抛「浏览器进程已退出」', async () => {
    let calls = 0
    globalThis.fetch = (async () => {
      calls += 1
      if (calls < 2) throw new Error('not up yet')
      return { ok: true } as Response
    }) as any
    // launcherExited 恒为 true：模拟 Windows 上 spawn 的首进程早就退了
    await expect(waitForDevtools('http://127.0.0.1:1', 3000, () => true)).resolves.toBeUndefined()
    expect(calls).toBeGreaterThanOrEqual(2)
  })

  it('首进程已退出且端口一直不通 → 超时后仍报错（不会无限等）', async () => {
    globalThis.fetch = (async () => { throw new Error('not up') }) as any
    await expect(waitForDevtools('http://127.0.0.1:1', 600, () => true)).rejects.toThrow(/没有开出调试端口/)
  })
})
