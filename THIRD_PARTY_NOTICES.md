# 第三方许可声明（THIRD_PARTY_NOTICES）

本扩展本体以 MIT 许可发布（见 [`LICENSE`](./LICENSE)）。下面这份声明列出扩展里**改写过或直接引用**的
第三方代码，以及它们各自的版权与许可。发布、分发或再修改本扩展时，请把这份文件一起带上。

---

## cortico-world-surfing

- 项目：`cortico-world-surfing`（Coopanion 的冲浪扩展）
- 版权：Copyright (c) 2026 Phantivia；Copyright (c) 2026 DTMosken
- 许可：MIT
- 许可全文：见本文件末尾「MIT License（cortico-world-surfing）」

### 本扩展用到了它的什么

`bvp_read_page`（读任意网页）的实现参考了 surfing 的这两个文件：

- `src/network.ts` —— 公开地址校验、按 DNS 解析结果判断公网/内网、逐跳重定向校验的思路；
- `src/page-reader.ts` —— 「先取正文、取不到再渲染」的读页流程，以及失败分类的划分。

### 我们改了什么

- **不再用 playwright**：网页读取改为复用本扩展已有的 `puppeteer-core` 和那只已经开着的浏览器，
  在独立浏览器上下文里开临时页签，读完即关；surfing 的 `Renderer` 与它起的 Chromium 没有搬过来。
- **网络层重写**：没有搬 surfing 自带的 HTTP 客户端；地址校验、DNS 解析、逐跳校验按同样的规则用
  Node 的 `dns` / `net` 重写（`src/read-page.ts`）。
- **正文提取重写**：surfing 用 worker 里的提取引擎；这里改成在页面内执行的 readability 风格启发式
  （标题/列表/段落/表格走 Markdown，取不到就退回 `body.innerText`）。
- **回执形态不同**：surfing 返回它自己的 `Material` 结构；这里返回 `PageDigest`
  （`url` / `title` / `text` / `bytes` / `truncated`）。
- **没有搬的东西**：B 站视频特判、材料缓存、快照体系、`surfing_*` 工具名与配置项。

原项目与本扩展都以 MIT 发布，因此这些改动同样以 MIT 提供，不附加额外限制。

---

## MIT License（cortico-world-surfing）

```
MIT License

Copyright (c) 2026 Phantivia
Copyright (c) 2026 DTMosken

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```


## @niuzhi/cortico-world-bili-video-pro

- 项目：@niuzhi/cortico-world-bili-video-pro（本扩展的 macOS 兼容 fork）
- 许可：MIT
- 参考内容：跨平台路径解析（browserCandidates/ffmpegCandidates/probe 探测）的设计思路与 darwin 候选路径清单。platform.ts 为本扩展重写实现。
