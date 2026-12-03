# Content-script e2e harness

真实浏览器（headless Chromium + CDP）下验证 `extension/content/content.js` 的
DOM 行为。**不新增 npm 依赖**（只用包内已有的 `ws`），**不改生产代码**。

它不模拟 Firefox：在页面主世界注入一个 fake `window.browser`，再注入生产
content script 源码，因此足够验证与浏览器无关的 DOM 操作（snapshot / click /
type / wait 等）。

## 运行

环境要求：能启动 headless Chromium。默认自动查找 `/usr/bin/chromium`、
`/usr/bin/google-chrome` 等；也可用环境变量指定：

```bash
DSHUF_CHROMIUM=/path/to/chrome node test/e2e/content.e2e.mjs
```

```bash
# 在 packages/dsh-use-firefox 下
node test/e2e/content.e2e.mjs
node test/e2e/features.e2e.mjs
# 或
npm run test:e2e
```

有意**没有**挂到 `npm test`（`node --test test/*.test.js`）上，避免没有
Chromium 的环境默认失败。找不到 Chromium 时用例会显式 skip 并给出原因。

## 文件

```
test/e2e/
  harness.mjs          # CDP chromium 启动 + fixture HTTP server + fake browser + content.js 注入
  content.e2e.mjs      # 基础 node:test 用例
  features.e2e.mjs     # 新功能（iframe/分页/语义定位/上传/截图/拖拽）
  fixtures/            # 测试页面
  fixtures/            # 测试页面（snapshot/click/type/wait/iframe）
```

## harness 工作方式

1. `spawn` headless Chromium：`--remote-debugging-port=0`、临时
   `--user-data-dir`、`--no-sandbox`、`--disable-dev-shm-usage` 等；
   从 `<user-data-dir>/DevToolsActivePort` 解析端口，用 `ws` 连 browser
   endpoint。
2. 起一个绑定 `127.0.0.1:0` 的 HTTP server，静态服务 `fixtures/`。
3. 每个 page 通过 `Target.createTarget` + `Target.attachToTarget(flatten)`
   创建；`Page.addScriptToEvaluateOnNewDocument` 注入 fake
   `browser.runtime`（`onMessage.addListener`、`sendMessage`、`getURL`），
   并在每次导航后注入 `extension/content/content.js`。
4. `globalThis.__dshufSend(command, params)` 把
   `{ type: 'dshuf:command', command, params }` 交给 fake listener，返回
   `{ ok, data } | { ok: false, error }`，与真实 background 的调用路径一致。
5. `harness.close()` 关闭所有 page、WebSocket、Chromium 进程、HTTP server，
   并删除临时 user-data-dir。

### API 摘要

```js
import { startHarness, findChromium } from './harness.mjs'

const harness = await startHarness()          // 可传 { chromiumPath, viewport, timeoutMs }
const page = await harness.newPage('/snapshot.html')
await page.send('snapshot', { maxChars: 4000 }) // 返回 { ok, data } / { ok:false, error }
await page.send('wait', { text: '...', timeoutMs: 1000 })
const value = await page.evaluateFn(() => document.title)
await page.evaluate('1 + 1')
await page.waitForSelector('#late-button')
await page.waitForText('Delayed greeting')
await page.navigate('/click.html')            // 重新注入 content.js
await page.close()
await harness.close()                         // 必须在 after() 里调用
```

## 覆盖的现有行为

- `snapshot` 返回 url/title/text、interactive 元素、`e1...` ref、rect、
  sensitive 字段、隐藏元素不出现。
- `click` 通过 CDP 真实页面事件驱动按钮，页面 `pointerdown`/`mousedown`/
  `click` 监听器都会触发。
- `type` 写入 `input.value` 并触发 `input`（`inputType: insertText`）与
  `change` 事件。
- `wait` 文本/selector 成功，以及超时返回 `{ found: false }`（不抛错）。
- 顶层 snapshot 不遍历 iframe DOM；iframe 支持在 background 的
  `snapshotTab`/`allFrames` 层完成，真实 Firefox 由 `test/firefox/e2e.mjs`
  覆盖。content harness 仍保留顶层行为用例。
- harness 自身：多页面、二次导航重新注入、关闭其中一个页面后其余页面可用。

## 已知限制 / 与 Firefox 的差异

- `browser` 只是最小 fake：annotation 流程用到的 `runtime.sendMessage` 是
  stub（会记录到 `__dshufSentMessages`）；没有 background 页、权限、CSP、
  `tabs`/`tabGroups`/`storage` 等真实扩展环境。
- content script 注入在页面主世界（而非 Firefox content-script isolated
  world）；只用于验证 DOM 行为，页面脚本理论上可观察到注入的 globals。
- harness 只注入顶层 frame；真实扩展的 allFrames/frameId 路由由
  `test/firefox/e2e.mjs` 覆盖。
- 仅按当前实现记录行为；headless Chromium 在滚动/可见性/输入法事件等细节
  可能与 Firefox 不同。如果某条用例出现 Chromium/Firefox 差异导致不稳定，
  应 `skip` 并说明原因，不要伪造通过。
- 生产 `content.js` 可能正被并行修改：harness 在 `startHarness()` 时读取一次
  源码，所以单次运行内是自洽的；但改动 iframe/snapshot 语义后需同步更新用例。
- 读取的是工作区文件（不是构建产物），不需要先 `npm run build`。
