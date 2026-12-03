import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createRuntime } from '../src/runtime.js'

function fakeContext() {
  return { logger: { info() {}, warn() {}, debug() {} }, get() { return undefined } }
}

async function makeRuntime(t, config = {}) {
  const home = await mkdtemp(join(tmpdir(), 'dshuf-capabilities-'))
  const runtime = await createRuntime(fakeContext(), { home, mode: 'full', bridgePort: 0, audit: false, ...config })
  t.after(async () => {
    await runtime.dispose()
    await rm(home, { recursive: true, force: true })
  })
  return runtime
}

test('per-site rules select the effective mode', async (t) => {
  const runtime = await makeRuntime(t, {
    rules: [
      { pattern: 'bank\\.example', mode: 'readonly' },
      { pattern: 'shop\\.example', mode: 'auto' },
    ],
  })
  assert.equal(runtime.modeFor('https://bank.example/pay'), 'readonly')
  assert.equal(runtime.modeFor('https://shop.example/cart'), 'auto')
  assert.equal(runtime.modeFor('https://other.example/'), 'full')
})

test('snapshot aggregates frames and passes pagination options to the bridge', async (t) => {
  const runtime = await makeRuntime(t)
  const calls = []
  runtime.bridge = {
    async close() {},
    async request(op, params) {
      calls.push({ op, params })
      if (op === 'snapshot') {
        return {
          frames: [{
            frameId: 0,
            parentFrameId: -1,
            url: 'https://example.test/',
            snapshot: {
              url: 'https://example.test/',
              elements: [{ ref: 'e1', role: 'button', name: 'Save', inViewport: true }],
              text: 'hello',
              textOffset: 0,
              textTotal: 5,
              nextTextOffset: 5,
              interactiveTotal: 1,
            },
          }],
          top: { elements: [{ ref: 'e1' }] },
        }
      }
      if (op === 'tabs.list') return [{ tabId: 1, windowId: 1, title: 'Example', url: 'https://example.test/' }]
      throw new Error(`unexpected ${op}`)
    },
  }
  const text = await runtime.snapshot({ id: 'a1' }, 1, {
    maxChars: 1000,
    textOffset: 10,
    elementOffset: 20,
    elementLimit: 30,
    frameId: 0,
    includeClickables: false,
  })
  assert.match(text, /FRAME 0 \(top\)/)
  assert.match(text, /\[e1\] button "Save"/)
  const snapshotCall = calls.find((call) => call.op === 'snapshot')
  assert.equal(snapshotCall.params.max_chars, 1000)
  assert.equal(snapshotCall.params.text_offset, 10)
  assert.equal(snapshotCall.params.element_offset, 20)
  assert.equal(snapshotCall.params.element_limit, 30)
  assert.equal(snapshotCall.params.include_clickables, false)
})

test('upload reads bytes and sends a base64 file payload', async (t) => {
  const runtime = await makeRuntime(t)
  const home = await mkdtemp(join(tmpdir(), 'dshuf-upload-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const file = join(home, 'hello.txt')
  await writeFile(file, 'hello upload')
  let sent = null
  runtime.bridge = {
    async close() {},
    async request(op, params) {
      if (op === 'upload') { sent = { op, params }; return { uploaded: [{ name: 'hello.txt', size: 12 }] } }
      if (op === 'tabs.list') return [{ tabId: 1 }]
      throw new Error(`unexpected ${op}`)
    },
  }
  const result = await runtime.upload({ id: 'a1' }, { tabId: 1, paths: [file], selector: '#file' })
  assert.equal(sent.params.files[0].name, 'hello.txt')
  assert.equal(Buffer.from(sent.params.files[0].data, 'base64').toString(), 'hello upload')
  assert.equal(result.uploaded[0].name, 'hello.txt')
})

test('cleanup closes only tabs owned by the calling agent', async (t) => {
  const runtime = await makeRuntime(t)
  const closed = []
  runtime.bridge = {
    async close() {},
    async request(op, params) {
      if (op === 'tabs.close') { closed.push(params.tabId); return { closed: true } }
      throw new Error(`unexpected ${op}`)
    },
  }
  runtime.tabOwners.set('active:1', 'a1')
  runtime.tabOwners.set('active:2', 'a1')
  runtime.tabOwners.set('active:3', 'a2')
  runtime.sessionTabs.set('a1:active', 2)
  const result = await runtime.cleanupTabs({ id: 'a1' })
  assert.deepEqual(result.closed.sort(), [1, 2])
  assert.deepEqual(closed.sort(), [1, 2])
})

test('screenshot saves data, reports dimensions, and forwards full-page options', async (t) => {
  const runtime = await makeRuntime(t)
  const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='
  let sent = null
  runtime.bridge = {
    async close() {},
    async request(op, params) {
      if (op === 'screenshot') { sent = params; return { dataUrl: PNG, width: 100, height: 200, fullPage: true, tab: { tabId: 1, windowId: 1, title: 'Example', url: 'https://example.test/' } } }
      if (op === 'tabs.list') return [{ tabId: 1, windowId: 1, title: 'Example', url: 'https://example.test/' }]
      throw new Error(`unexpected ${op}`)
    },
  }
  const result = await runtime.screenshot({ id: 'a1' }, 1, { fullPage: true, format: 'png' })
  assert.equal(sent.fullPage, true)
  assert.equal(result.width, 100)
  assert.equal(result.height, 200)
  assert.equal(result.fullPage, true)
  assert.match(result.file, /screenshots\/.*\.png$/)
})

test('evaluate and observe forward frame and script fields', async (t) => {
  const runtime = await makeRuntime(t)
  const calls = []
  runtime.bridge = {
    async close() {},
    async request(op, params) {
      calls.push({ op, params })
      if (op === 'tabs.list') return [{ tabId: 1 }]
      if (op === 'evaluate') return { value: 3 }
      if (op === 'observe') return { value: { events: [] } }
      throw new Error(`unexpected ${op}`)
    },
  }
  const evaluated = await runtime.evaluate({ id: 'a1' }, { tabId: 1, script: '1 + 2', frameId: 7 })
  assert.equal(evaluated.value, 3)
  assert.equal(calls.find((call) => call.op === 'evaluate').params.frame_id, 7)
  const observed = await runtime.observe({ id: 'a1' }, { tabId: 1, action: 'read', frameId: 7 })
  assert.deepEqual(observed.value.events, [])
})

test('browser_data cookies never expose cookie values to the model', async (t) => {
  const runtime = await makeRuntime(t)
  runtime.bridge = {
    async close() {},
    async request(op) {
      if (op === 'data') {
        return { source: 'cookies', items: [{ name: 'sid', value: 'secret-value', domain: 'example.test', httpOnly: true }] }
      }
      throw new Error(`unexpected ${op}`)
    },
  }
  const result = await runtime.data({ source: 'cookies', url: 'https://example.test/' })
  assert.equal(result.items[0].name, 'sid')
  assert.equal(result.items[0].value, '[redacted]')
})
