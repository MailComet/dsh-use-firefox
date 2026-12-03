/**
 * Feature-level e2e tests for the content script. Run explicitly (Chromium):
 *   node test/e2e/features.e2e.mjs
 */
import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { findChromium, startHarness } from './harness.mjs'

const chromiumPath = findChromium()
const skip = chromiumPath ? false : '未找到 Chromium/Chrome；设置 DSHUF_CHROMIUM 后重跑'
const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='

let harnessPromise = null
let harness = null

async function ensureHarness() {
  if (skip) return null
  harnessPromise ??= startHarness({ chromiumPath })
  harness = await harnessPromise
  return harness
}

async function openPage(t, path) {
  const current = await ensureHarness()
  const page = await current.newPage(path)
  t.after(() => page.close())
  return page
}

after(async () => {
  if (!harnessPromise) return
  const started = await harnessPromise.catch(() => null)
  await started?.close()
})

test('snapshot exposes options, ARIA, headings, tables, lists and Shadow DOM text', { skip }, async (t) => {
  const page = await openPage(t, '/features.html')
  const response = await page.send('snapshot', { maxChars: 5000 })
  assert.equal(response.ok, true, JSON.stringify(response))
  const snapshot = response.data

  assert.ok(snapshot.headings.some((heading) => heading.text.includes('结构化标题')))
  assert.ok(snapshot.tables.some((table) => table.rows.some((row) => row.includes('列一'))))
  assert.ok(snapshot.lists.some((list) => list.items.includes('列表一')))
  assert.match(snapshot.shadowText, /Shadow 标题/)
  assert.match(snapshot.shadowText, /Shadow 按钮/)

  const select = snapshot.elements.find((element) => element.tag === 'select')
  assert.ok(select, 'select should be in the snapshot')
  assert.deepEqual(select.options.map((option) => option.value), ['red', 'green', 'blue'])
  assert.equal(select.options.find((option) => option.value === 'green').selected, true)

  const multi = snapshot.elements.find((element) => element.tag === 'select' && element.multiple)
  assert.equal(multi.options.filter((option) => option.selected).length, 2)

  const toggle = snapshot.elements.find((element) => element.role === 'switch')
  assert.ok(toggle, 'role=switch should be in the snapshot')
  assert.equal(toggle.checked, true)

  const slider = snapshot.elements.find((element) => element.role === 'slider')
  assert.ok(slider, 'role=slider should be in the snapshot')
  assert.equal(slider.valueNow, 0)
  assert.equal(slider.valueMin, 0)
  assert.equal(slider.valueMax, 100)

  const plainButton = snapshot.elements.find((element) => element.name === '语义按钮')
  assert.ok(plainButton, 'plain button should be in the snapshot')
  assert.equal(plainButton.valueNow, undefined)
  assert.equal(plainButton.level, undefined)
})

test('semantic locator click, hover, double-click, context menu and select', { skip }, async (t) => {
  const page = await openPage(t, '/features.html')

  const clicked = await page.send('click', { role: 'button', name: '语义按钮' })
  assert.equal(clicked.ok, true, JSON.stringify(clicked))
  assert.equal(await page.evaluate('document.body.dataset.clicked'), 'yes')

  const hovered = await page.send('hover', { selector: '#hover-target' })
  assert.equal(hovered.ok, true, JSON.stringify(hovered))
  assert.equal(await page.evaluate("document.getElementById('hover-out').textContent"), 'hover-ok')

  const double = await page.send('dblclick', { selector: '#dbl' })
  assert.equal(double.ok, true, JSON.stringify(double))
  assert.equal(await page.evaluate("document.getElementById('dbl-out').textContent"), 'double-ok')

  const context = await page.send('contextmenu', { selector: '#ctx' })
  assert.equal(context.ok, true, JSON.stringify(context))
  assert.equal(await page.evaluate("document.getElementById('ctx-out').textContent"), 'context-ok')

  const selected = await page.send('type', { selector: '#sel', text: 'blue' })
  assert.equal(selected.ok, true, JSON.stringify(selected))
  assert.equal(await page.evaluate("document.getElementById('sel').value"), 'blue')

  const multi = await page.send('type', { selector: '#multi', values: ['b', 'c'] })
  assert.equal(multi.ok, true, JSON.stringify(multi))
  assert.deepEqual(await page.evaluate("Array.from(document.getElementById('multi').selectedOptions).map(o => o.value)"), ['b', 'c'])
})

test('upload uses DataTransfer and press moves focus', { skip }, async (t) => {
  const page = await openPage(t, '/features.html')
  const uploaded = await page.send('upload', {
    selector: '#file',
    files: [{ name: 'hello.txt', type: 'text/plain', data: Buffer.from('hello').toString('base64') }],
  })
  assert.equal(uploaded.ok, true, JSON.stringify(uploaded))
  assert.equal(await page.evaluate("document.getElementById('file').files[0]?.name"), 'hello.txt')

  await page.evaluate("document.getElementById('semantic').focus()")
  const pressed = await page.send('press', { key: 'Tab' })
  assert.equal(pressed.ok, true, JSON.stringify(pressed))
  const active = await page.evaluate('document.activeElement.id')
  assert.notEqual(active, 'semantic', 'Tab should move focus')
})

test('full-page screenshot stitches capture responses', { skip }, async (t) => {
  const page = await openPage(t, '/features.html')
  await page.evaluate(`browser.runtime.sendMessage = async () => ({ ok: true, dataUrl: ${JSON.stringify(PNG)} })`)
  const result = await page.send('screenshot', { fullPage: true })
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.match(result.data.dataUrl, /^data:image\/png;base64,/)
  assert.equal(result.data.fullPage, true)
  assert.ok(result.data.width > 0 && result.data.height > 0)
})

test('snapshot element pagination returns distinct pages with totals', { skip }, async (t) => {
  const page = await openPage(t, '/pagination.html')
  const first = await page.send('snapshot', { elementLimit: 50, maxChars: 1000 })
  assert.equal(first.ok, true, JSON.stringify(first))
  assert.equal(first.data.elements.length, 50)
  assert.equal(first.data.interactiveTotal, 300)
  assert.equal(first.data.nextElementOffset, 50)
  assert.equal(first.data.hasMoreElements, true)

  const second = await page.send('snapshot', { elementLimit: 50, elementOffset: 50, maxChars: 1000 })
  assert.equal(second.ok, true, JSON.stringify(second))
  assert.equal(second.data.elements.length, 50)
  assert.equal(second.data.elementOffset, 50)
  assert.notEqual(second.data.elements[0].name, first.data.elements[0].name)

  const pageText = await page.send('snapshot', { textOffset: 10, maxChars: 1000 })
  assert.equal(pageText.ok, true, JSON.stringify(pageText))
  assert.equal(pageText.data.textOffset, 10)
  assert.ok(pageText.data.text.length <= 1000)
})

test('drag, pointer and extended wait conditions', { skip }, async (t) => {
  const page = await openPage(t, '/features.html')
  const drag = await page.send('drag', { selector: '#drag-src', target_selector: '#drop', data: 'payload' })
  assert.equal(drag.ok, true, JSON.stringify(drag))
  assert.equal(await page.evaluate("document.getElementById('drop').textContent"), 'dropped-ok')

  const pointer = await page.send('pointer', { action: 'move', page_x: 10, page_y: 10 })
  assert.equal(pointer.ok, true, JSON.stringify(pointer))

  const waitValue = await page.send('wait', { selector: '#sel', value: 'green', timeoutMs: 1000 })
  assert.equal(waitValue.ok, true, JSON.stringify(waitValue))
  assert.equal(waitValue.data.found, true)
})
