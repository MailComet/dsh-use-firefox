/**
 * End-to-end tests for extension/content/content.js in a real (headless
 * Chromium) DOM. These are intentionally NOT wired into `npm test`; run them
 * explicitly in an environment that has Chromium:
 *
 *   node test/e2e/content.e2e.mjs
 *   node --test test/e2e/content.e2e.mjs
 *
 * The harness fakes `browser.runtime` and injects the production content
 * script, so no extension packaging / Firefox is required.
 */
import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { findChromium, startHarness } from './harness.mjs'

const chromiumPath = findChromium()
const skip = chromiumPath
  ? false
  : '未找到 Chromium/Chrome；安装 chromium 或设置 DSHUF_CHROMIUM=/path/to/chrome 后重跑'

let harness = null
let harnessPromise = null

// Lazy startup keeps `node --test` from launching Chromium when a filter
// (e.g. --test-name-pattern) excludes every test in this file.
async function ensureHarness() {
  if (skip) return null
  harnessPromise ??= startHarness({ chromiumPath })
  harness = await harnessPromise
  return harness
}

after(async () => {
  if (!harnessPromise) return
  const started = await harnessPromise.catch(() => null)
  await started?.close()
})

async function openPage(t, path) {
  const current = await ensureHarness()
  const page = await current.newPage(path)
  t.after(() => page.close())
  return page
}

function findElement(snapshot, query) {
  const element = snapshot.elements.find((candidate) => {
    if (query.name !== undefined && candidate.name !== query.name) return false
    if (query.role !== undefined && candidate.role !== query.role) return false
    if (query.tag !== undefined && candidate.tag !== query.tag) return false
    if (query.placeholder !== undefined && candidate.placeholder !== query.placeholder) return false
    return true
  })
  assert.ok(
    element,
    `snapshot 里找不到 ${JSON.stringify(query)}；现有元素: ${
      snapshot.elements
        .map((item) => `${item.ref}(${item.role}/${item.tag}) ${JSON.stringify(item.name)}`)
        .join(', ')
    }`,
  )
  return element
}

test('snapshot 返回元素、文本和 ref', { skip }, async (t) => {
  const page = await openPage(t, '/snapshot.html')
  const response = await page.send('snapshot', { maxChars: 4000 })
  assert.equal(response.ok, true, JSON.stringify(response))

  const snapshot = response.data
  assert.equal(snapshot.title, 'Snapshot Fixture')
  assert.equal(snapshot.readyState, 'complete')
  assert.match(snapshot.url, /\/snapshot\.html$/)
  assert.match(snapshot.text, /Harness Snapshot/)
  assert.equal(typeof snapshot.interactiveTotal, 'number')
  assert.ok(snapshot.interactiveTotal >= 4, `interactiveTotal 应至少为 4，实际 ${snapshot.interactiveTotal}`)
  assert.ok(snapshot.elements.length >= 4, `elements 应至少为 4，实际 ${snapshot.elements.length}`)

  for (const element of snapshot.elements) {
    assert.match(element.ref, /^e\d+$/)
    assert.equal(typeof element.tag, 'string')
    assert.equal(typeof element.name, 'string')
    assert.equal(typeof element.rect.width, 'number')
    assert.equal(typeof element.rect.height, 'number')
  }

  const save = findElement(snapshot, { name: 'Save changes', role: 'button' })
  assert.equal(save.tag, 'button')
  assert.equal(save.inViewport, true)
  assert.ok(save.rect.width > 0 && save.rect.height > 0, '按钮 rect 应有尺寸')

  const link = findElement(snapshot, { name: 'Details link', role: 'link' })
  assert.match(link.href, /#details$/)

  const nickname = findElement(snapshot, { role: 'textbox', placeholder: 'Nickname' })
  assert.equal(nickname.value, '')

  const secret = findElement(snapshot, { name: 'Secret code', role: 'textbox' })
  assert.equal(secret.sensitive, true)
  assert.equal(secret.value, '••••')

  assert.ok(
    !snapshot.elements.some((element) => element.name === 'Hidden button'),
    'display:none 的元素不应出现在 snapshot 中',
  )
  assert.deepEqual(snapshot.frames, [])
})

test('click 按钮会触发真实页面事件', { skip }, async (t) => {
  const page = await openPage(t, '/click.html')
  const snapshotResponse = await page.send('snapshot')
  assert.equal(snapshotResponse.ok, true, JSON.stringify(snapshotResponse))
  const button = findElement(snapshotResponse.data, { name: 'Increment', role: 'button' })

  const response = await page.send('click', { ref: button.ref })
  assert.equal(response.ok, true, JSON.stringify(response))
  assert.equal(response.data.descriptor.name, 'Increment')

  const state = await page.evaluateFn(() => ({
    count: document.getElementById('count').textContent,
    events: window.__events,
    focused: document.activeElement?.id || '',
  }))
  assert.equal(state.count, '1', '页面 click 监听器应把计数从 0 改成 1')
  assert.equal(state.events.click, 1)
  assert.equal(state.events.mousedown, 1, 'click 应派发 mousedown')
  assert.equal(state.events.pointerdown, 1, 'click 应派发 pointerdown')
  assert.equal(state.focused, 'counter-btn', 'click 应把焦点放到按钮上')
})

test('type 会写入 input.value 并触发 input 事件', { skip }, async (t) => {
  const page = await openPage(t, '/type.html')
  const snapshotResponse = await page.send('snapshot')
  assert.equal(snapshotResponse.ok, true, JSON.stringify(snapshotResponse))
  const field = findElement(snapshotResponse.data, { role: 'searchbox' })

  const response = await page.send('type', { ref: field.ref, text: 'Hello Harness' })
  assert.equal(response.ok, true, JSON.stringify(response))

  const state = await page.evaluateFn(() => ({
    value: document.getElementById('field').value,
    inputEvents: window.__inputEvents,
    changeEvents: window.__changeEvents,
    echo: document.getElementById('echo').textContent,
  }))
  assert.equal(state.value, 'Hello Harness')
  assert.equal(state.inputEvents.length, 1, '应恰好触发一次 input 事件')
  assert.equal(state.inputEvents[0].value, 'Hello Harness')
  assert.equal(state.inputEvents[0].inputType, 'insertText')
  assert.equal(state.changeEvents, 1, '应触发一次 change 事件')
  assert.equal(state.echo, 'echo:Hello Harness', '页面 input 监听器应读取到新值')
})

test('wait 能等到稍后出现的文本', { skip }, async (t) => {
  const page = await openPage(t, '/wait.html')
  await page.evaluateFn(() => window.__spawn('text', 300))

  const response = await page.send('wait', { text: 'Delayed greeting', timeoutMs: 3000 })
  assert.equal(response.ok, true, JSON.stringify(response))
  assert.equal(response.data.found, true)
  assert.ok(response.data.elapsedMs >= 0 && response.data.elapsedMs < 3000)
  await page.waitForText('Delayed greeting', { timeoutMs: 2000 })
})

test('wait 能等到稍后出现的 selector', { skip }, async (t) => {
  const page = await openPage(t, '/wait.html')
  await page.evaluateFn(() => window.__spawn('selector', 300))

  const response = await page.send('wait', { selector: '#late-button', timeoutMs: 3000 })
  assert.equal(response.ok, true, JSON.stringify(response))
  assert.equal(response.data.found, true)
  await page.waitForSelector('#late-button', { timeoutMs: 2000 })
})

test('wait 超时返回 found:false 而不是报错', { skip }, async (t) => {
  const page = await openPage(t, '/wait.html')
  const response = await page.send('wait', { text: '这段文本永远不会出现', timeoutMs: 500 })
  assert.equal(response.ok, true, JSON.stringify(response))
  assert.equal(response.data.found, false)
  assert.ok(response.data.elapsedMs >= 400, `超时等待应至少花约 500ms，实际 ${response.data.elapsedMs}ms`)
})

// Current-product behaviour, recorded on purpose: buildSnapshot() walks only
// the top document and never descends into iframe content documents, so
// iframe content is invisible to snapshot/ref-based commands. Update this
// test once iframe support is implemented.
test('现有行为：内联 iframe 内容不进入顶层 snapshot', { skip }, async (t) => {
  const page = await openPage(t, '/iframe.html')
  await page.waitForFunction(() => {
    const frame = document.getElementById('child')
    return Boolean(frame?.contentDocument && frame.contentDocument.readyState === 'complete')
  }, { timeoutMs: 5000, description: 'iframe loaded' })

  const response = await page.send('snapshot')
  assert.equal(response.ok, true, JSON.stringify(response))
  const snapshot = response.data

  // Prove the child document really rendered the content, so the negative
  // assertions below mean "excluded", not "never loaded".
  const childText = await page.evaluateFn(
    () => document.getElementById('child').contentDocument.body.innerText,
  )
  assert.match(childText, /Secret inside frame/)

  assert.match(snapshot.text, /Top level content/)
  assert.ok(
    !snapshot.text.includes('Secret inside frame'),
    '现有行为: 顶层 snapshot.text 不含 iframe 内文本（实现 iframe 支持后请更新该用例）',
  )
  assert.ok(
    !snapshot.elements.some((element) => element.name === 'Frame button'),
    '现有行为: 顶层 snapshot.elements 不遍历 iframe 内元素（实现 iframe 支持后请更新该用例）',
  )
  assert.equal(snapshot.frames.length, 1)
  assert.equal(snapshot.frames[0].src, 'iframe-child.html')
  assert.equal(snapshot.frames[0].title, 'Embedded child')
})

test('harness 支持多页面、二次导航与关闭', { skip }, async (t) => {
  await ensureHarness()
  const first = await harness.newPage('/snapshot.html')
  t.after(() => first.close())
  const second = await harness.newPage('/snapshot.html')
  t.after(() => second.close())
  assert.equal(harness.pageCount, 2)

  await first.navigate('/click.html')
  const firstSnapshot = await first.send('snapshot')
  assert.equal(firstSnapshot.ok, true, JSON.stringify(firstSnapshot))
  assert.equal(firstSnapshot.data.title, 'Click Fixture', '二次导航后应重新注入 content script')

  assert.equal(await second.evaluateFn(() => document.title), 'Snapshot Fixture')
  await second.close()
  assert.equal(harness.pageCount, 1)

  // The remaining page must still work after the other target is gone.
  const stillAlive = await first.send('ping')
  assert.equal(stillAlive.ok, true, JSON.stringify(stillAlive))
  assert.equal(stillAlive.data.pong, true)
})
