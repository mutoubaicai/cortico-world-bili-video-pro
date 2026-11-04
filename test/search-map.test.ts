import { describe, expect, it } from 'vitest'
import { mapSearchPayload } from '../src/selfwatch.ts'

/**
 * 2026-10-31：小汐报「只是查一下 BV 号，桌面被弹出一个 B 站窗口」。
 * search 现在默认走接口不开窗，这条锁住接口返回的映射。
 */

describe('搜索接口 → BV 列表（不开窗那条路）', () => {
  it('正常返回：过滤掉非 BV、去掉标题里的 <em> 高亮标签', () => {
    const list = mapSearchPayload({
      data: {
        result: [
          { bvid: 'BV1aa411c7dd', title: '<em class="keyword">鬼灭</em> 第一集', author: '张三', duration: '12:34' },
          { bvid: 'not-a-bv', title: '垃圾数据', author: 'x', duration: '0:1' },
          { bvid: 'BV1bb411c7ee', title: '第二条', author: '李四', duration: '1:02:03' },
        ],
      },
    })

    expect(list.map((v) => v.bvid)).toEqual(['BV1aa411c7dd', 'BV1bb411c7ee'])
    expect(list[0].title).toBe('鬼灭 第一集')
    expect(list[0].owner).toBe('张三')
    expect(list[0].duration).toBe(12 * 60 + 34)
    expect(list[1].duration).toBe(3600 + 2 * 60 + 3)
  })

  it('接口报错 / 没有 result → 空数组，不抛', () => {
    expect(mapSearchPayload({ code: -412, message: '请求被拦截' })).toEqual([])
    expect(mapSearchPayload(null)).toEqual([])
    expect(mapSearchPayload({ data: null })).toEqual([])
  })
})
