/**
 * Real-browser test harness for extension/content/content.js.
 *
 * It runs headless Chromium (no new npm dependency — only `ws`, which is
 * already a dependency of the package), serves the fixture pages from
 * ./fixtures over a local HTTP server, installs a fake `window.browser` in
 * the page, then injects the production content script into the page's main
 * world. The fake `browser.runtime.onMessage` listener is reachable from the
 * test through `globalThis.__dshufSend(command, params)`, which returns the
 * exact `{ ok, data } | { ok: false, error }` object the real background
 * script would receive.
 *
 * This is deliberately *not* a Firefox emulator. It only aims to verify the
 * DOM behaviour of the content script, which is browser-agnostic enough.
 */
import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { extname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import WebSocket from 'ws'

const FIXTURES_DIR = fileURLToPath(new URL('./fixtures/', import.meta.url))
const DEFAULT_CONTENT_SCRIPT = fileURLToPath(new URL('../../extension/content/content.js', import.meta.url))

const CONTENT_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
}

const CHROMIUM_CANDIDATES = [
  process.env.DSHUF_CHROMIUM,
  process.env.CHROME_PATH,
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/usr/bin/google-chrome',
  '/usr/bin/google-chrome-stable',
  '/snap/bin/chromium',
]

/**
 * Return the first existing Chromium/Chrome executable, or null.
 * Override with DSHUF_CHROMIUM=/path/to/chrome.
 */
export function findChromium(candidates = CHROMIUM_CANDIDATES) {
  for (const candidate of candidates) {
    if (candidate && existsSync(candidate)) return candidate
  }
  return null
}

/**
 * Fake extension environment. Injected before any fixture script runs, and
 * also into about:blank / every following document via
 * Page.addScriptToEvaluateOnNewDocument.
 */
export const BOOTSTRAP_SCRIPT = String.raw`
(() => {
  'use strict'
  if (globalThis.__dshufHarnessBootstrapped) return
  globalThis.__dshufHarnessBootstrapped = true

  const listeners = []
  const sentMessages = []
  globalThis.__dshufSentMessages = sentMessages
  globalThis.__dshufFakeListeners = listeners

  const noBackground = () => Promise.resolve({
    ok: false,
    error: {
      code: 'HARNESS_STUB',
      message: 'e2e harness 没有 background 页；消息已记录在 globalThis.__dshufSentMessages',
    },
  })

  const runtime = {
    id: 'dshuf-e2e-harness',
    onMessage: {
      addListener(listener) {
        if (typeof listener === 'function' && !listeners.includes(listener)) listeners.push(listener)
      },
      removeListener(listener) {
        const index = listeners.indexOf(listener)
        if (index >= 0) listeners.splice(index, 1)
      },
      hasListener(listener) {
        return listeners.includes(listener)
      },
    },
    onConnect: { addListener() {}, removeListener() {}, hasListener() { return false } },
    // The content script only calls sendMessage from annotation flows, which
    // these tests do not exercise. Still provide a harmless stub so an
    // accidental call does not crash the page.
    sendMessage(message) {
      sentMessages.push(message)
      return noBackground()
    },
    getURL(path = '') {
      return 'moz-extension://dshuf-e2e-harness/' + String(path).replace(/^\/+/, '')
    },
    getManifest() {
      return { version: '0.0.0-e2e' }
    },
  }

  Object.defineProperty(globalThis, 'browser', {
    configurable: true,
    enumerable: false,
    writable: true,
    value: { runtime },
  })

  // __dshufSend mirrors what background.js does: deliver a dshuf:command
  // to the first content-script listener that handles it.
  globalThis.__dshufSend = (command, params = {}) => {
    const message = { type: 'dshuf:command', command, params }
    return new Promise((resolve, reject) => {
      let handled = false
      try {
        for (const listener of [...listeners]) {
          const result = listener(message)
          if (result === undefined) continue
          handled = true
          Promise.resolve(result).then(resolve, reject)
          break
        }
      } catch (error) {
        reject(error)
        return
      }
      if (!handled) reject(new Error('没有 content script 监听 dshuf:command（先注入 content.js）'))
    })
  }
})()
`

const sleep = (ms) => new Promise((done) => setTimeout(done, ms))

function withTimeout(promise, timeoutMs, message) {
  let timer
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), timeoutMs)
    }),
  ]).finally(() => clearTimeout(timer))
}

class CdpClient {
  constructor(ws) {
    this.ws = ws
    this.nextId = 1
    this.pending = new Map()
    this.handlers = new Map()
    this.closed = false
    this.lastError = null
    ws.on('message', (raw) => this.#dispatch(raw))
    ws.on('close', () => {
      this.closed = true
      for (const { reject, method } of this.pending.values()) {
        reject(new Error(`CDP 连接已关闭，${method} 未收到响应`))
      }
      this.pending.clear()
    })
    ws.on('error', (error) => {
      this.lastError = error
    })
  }

  #dispatch(raw) {
    let message
    try {
      message = JSON.parse(raw.toString())
    } catch {
      return
    }
    if (message.id !== undefined) {
      const pending = this.pending.get(message.id)
      if (!pending) return
      this.pending.delete(message.id)
      if (message.error) {
        const error = new Error(`${pending.method}: ${message.error.message}`)
        error.code = message.error.code
        error.data = message.error.data
        pending.reject(error)
      } else {
        pending.resolve(message.result)
      }
      return
    }
    if (!message.method) return
    for (const handler of [...(this.handlers.get(message.method) || [])]) {
      try {
        handler(message.params || {}, message.sessionId, message)
      } catch (error) {
        this.lastError = error
      }
    }
  }

  send(method, params = {}, sessionId = undefined) {
    if (this.closed) return Promise.reject(new Error(`CDP 连接已关闭，无法发送 ${method}`))
    const id = this.nextId++
    const payload = { id, method, params }
    if (sessionId) payload.sessionId = sessionId
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject, method })
      this.ws.send(JSON.stringify(payload), (error) => {
        if (!error) return
        this.pending.delete(id)
        reject(error)
      })
    })
  }

  /** Subscribe to a CDP event. Returns an unsubscribe function. */
  on(method, handler) {
    if (!this.handlers.has(method)) this.handlers.set(method, new Set())
    const handlers = this.handlers.get(method)
    handlers.add(handler)
    return () => {
      handlers.delete(handler)
      if (handlers.size === 0) this.handlers.delete(method)
    }
  }

  once(method, { sessionId, timeoutMs = 15_000, predicate = () => true } = {}) {
    return new Promise((resolve, reject) => {
      const off = this.on(method, (params, eventSessionId) => {
        if (sessionId && eventSessionId !== sessionId) return
        if (!predicate(params)) return
        clearTimeout(timer)
        off()
        resolve(params)
      })
      const timer = setTimeout(() => {
        off()
        reject(new Error(`等待 CDP 事件 ${method} 超时（${timeoutMs}ms）`))
      }, timeoutMs)
    })
  }

  close() {
    if (this.closed) return
    this.closed = true
    try {
      this.ws.close()
    } catch {
      // ignore
    }
  }
}

async function connectWebSocket(url, { timeoutMs = 10_000 } = {}) {
  const deadline = Date.now() + timeoutMs
  let lastError
  while (Date.now() < deadline) {
    try {
      const ws = await new Promise((resolve, reject) => {
        const socket = new WebSocket(url)
        const timer = setTimeout(() => {
          socket.terminate()
          reject(new Error(`连接 CDP WebSocket 超时: ${url}`))
        }, 2000)
        socket.once('open', () => {
          clearTimeout(timer)
          resolve(socket)
        })
        socket.once('error', (error) => {
          clearTimeout(timer)
          reject(error)
        })
      })
      return new CdpClient(ws)
    } catch (error) {
      lastError = error
      await sleep(100)
    }
  }
  throw new Error(`无法连接 CDP endpoint ${url}: ${lastError?.message || 'unknown error'}`)
}

async function startFixtureServer(fixturesDir) {
  const server = createServer(async (request, response) => {
    try {
      if (request.method !== 'GET' && request.method !== 'HEAD') {
        response.writeHead(405, { 'content-type': 'text/plain; charset=utf-8' })
        response.end('method not allowed')
        return
      }
      const url = new URL(request.url || '/', 'http://127.0.0.1')
      let pathname
      try {
        pathname = decodeURIComponent(url.pathname)
      } catch {
        response.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' })
        response.end('bad request')
        return
      }
      if (pathname === '/' || pathname === '') pathname = '/index.html'
      const filePath = resolve(fixturesDir, '.' + pathname)
      if (filePath !== fixturesDir && !filePath.startsWith(fixturesDir + sep)) {
        response.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' })
        response.end('forbidden')
        return
      }
      let body
      try {
        body = await readFile(filePath)
      } catch (error) {
        if (error.code === 'ENOENT' || error.code === 'EISDIR') {
          response.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
          response.end(`fixture not found: ${pathname}`)
          return
        }
        throw error
      }
      response.writeHead(200, {
        'content-type': CONTENT_TYPES[extname(filePath).toLowerCase()] || 'application/octet-stream',
        'cache-control': 'no-store',
        'content-length': body.length,
      })
      response.end(request.method === 'HEAD' ? undefined : body)
    } catch (error) {
      response.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' })
      response.end(`fixture server error: ${error?.message || String(error)}`)
    }
  })
  await new Promise((resolvePromise, reject) => {
    const onError = (error) => reject(error)
    server.once('error', onError)
    server.listen(0, '127.0.0.1', () => {
      server.off('error', onError)
      resolvePromise()
    })
  })
  const address = server.address()
  return { server, origin: `http://127.0.0.1:${address.port}` }
}

async function waitForDevToolsActivePort(userDataDir, child, { timeoutMs = 20_000, stderr = () => '' } = {}) {
  const activePortFile = join(userDataDir, 'DevToolsActivePort')
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(`Chromium 提前退出（code=${child.exitCode}, signal=${child.signalCode}）:\n${stderr()}`)
    }
    try {
      const text = await readFile(activePortFile, 'utf8')
      const [portLine, browserPathLine] = text.trim().split(/\r?\n/)
      if (portLine && /^\d+$/.test(portLine.trim())) {
        return {
          port: Number(portLine.trim()),
          browserPath: (browserPathLine || '').trim(),
        }
      }
    } catch {
      // not written yet
    }
    await sleep(50)
  }
  throw new Error(`等待 Chromium DevToolsActivePort 超时（${timeoutMs}ms）:\n${stderr()}`)
}

async function terminateChild(child, timeoutMs = 5000) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return
  const exited = new Promise((resolvePromise) => child.once('exit', resolvePromise))
  try {
    child.kill('SIGTERM')
  } catch {
    return
  }
  const graceful = await Promise.race([exited.then(() => true), sleep(timeoutMs).then(() => false)])
  if (graceful) return
  try {
    child.kill('SIGKILL')
  } catch {
    // ignore
  }
  await Promise.race([exited, sleep(2000)])
}

function toPageUrl(url, origin) {
  if (typeof url !== 'string' || !url) return `${origin}/index.html`
  if (/^(?:https?|about|data|file|moz-extension):/i.test(url)) return url
  if (url.startsWith('//')) return `http:${url}`
  return `${origin}${url.startsWith('/') ? '' : '/'}${url}`
}

class Page {
  constructor(harness, { targetId, sessionId }) {
    this.harness = harness
    this.targetId = targetId
    this.sessionId = sessionId
    this.closed = false
  }

  get cdp() {
    return this.harness.cdp
  }

  #ensureOpen() {
    if (this.closed) throw new Error('页面已关闭')
  }

  async evaluate(expression, { awaitPromise = false, returnByValue = true, timeoutMs = 15_000, userGesture = false } = {}) {
    this.#ensureOpen()
    const result = await withTimeout(
      this.cdp.send(
        'Runtime.evaluate',
        { expression, awaitPromise, returnByValue, userGesture, includeCommandLineAPI: true },
        this.sessionId,
      ),
      timeoutMs,
      `Runtime.evaluate 超时（${timeoutMs}ms）`,
    )
    if (result.exceptionDetails) {
      const description = result.exceptionDetails.exception?.description
        || result.exceptionDetails.text
        || 'unknown page error'
      const error = new Error(`页面脚本抛错: ${description}`)
      error.exceptionDetails = result.exceptionDetails
      throw error
    }
    return result.result?.value
  }

  /** Evaluate a function (serialized with its literal arguments). */
  async evaluateFn(fn, ...args) {
    const argSource = args.map((arg) => JSON.stringify(arg)).join(', ')
    return this.evaluate(`(${fn.toString()})(${argSource})`, { awaitPromise: true })
  }

  /** Poll a function/expression in the page until it returns truthy. */
  async waitForFunction(fnOrExpression, { timeoutMs = 5000, intervalMs = 50, description = '' } = {}) {
    const expression = typeof fnOrExpression === 'function'
      ? `(${fnOrExpression.toString()})()`
      : String(fnOrExpression)
    const deadline = Date.now() + timeoutMs
    let lastError = null
    while (Date.now() < deadline) {
      this.#ensureOpen()
      try {
        if (await this.evaluate(expression)) return true
      } catch (error) {
        // Navigation destroys the execution context; retry until the deadline.
        lastError = error
      }
      await sleep(intervalMs)
    }
    throw new Error(
      `等待页面条件超时（${timeoutMs}ms）${description ? `: ${description}` : ''}`
      + (lastError ? `\n最后一次错误: ${lastError.message}` : ''),
    )
  }

  waitForSelector(selector, { timeoutMs = 5000, intervalMs = 50 } = {}) {
    return this.waitForFunction(
      `Boolean(document.querySelector(${JSON.stringify(String(selector))}))`,
      { timeoutMs, intervalMs, description: `selector ${selector}` },
    )
  }

  waitForText(text, { timeoutMs = 5000, intervalMs = 50 } = {}) {
    return this.waitForFunction(
      `(document.body?.innerText || '').includes(${JSON.stringify(String(text))})`,
      { timeoutMs, intervalMs, description: `text ${JSON.stringify(text)}` },
    )
  }

  /**
   * Send a { type:'dshuf:command', command, params } message to the injected
   * content script and resolve with its { ok, data } | { ok:false, error }.
   */
  async send(command, params = {}, { timeoutMs = 60_000 } = {}) {
    const value = await this.evaluate(
      `globalThis.__dshufSend(${JSON.stringify(command)}, ${JSON.stringify(params)})`,
      { awaitPromise: true, timeoutMs },
    )
    if (!value || typeof value.ok !== 'boolean') {
      throw new Error(`content script 返回了异常结果: ${JSON.stringify(value)}`)
    }
    return value
  }

  async navigate(url) {
    this.#ensureOpen()
    const targetUrl = toPageUrl(url, this.harness.origin)
    const loadPromise = this.cdp.once('Page.loadEventFired', {
      sessionId: this.sessionId,
      timeoutMs: this.harness.timeoutMs,
    })
    // If Page.navigate itself fails we never await this promise; mark it as
    // handled so Node does not crash on an unhandled rejection later.
    loadPromise.catch(() => {})
    const navigation = await this.cdp.send('Page.navigate', { url: targetUrl }, this.sessionId)
    if (navigation.errorText) {
      throw new Error(`导航到 ${targetUrl} 失败: ${navigation.errorText}`)
    }
    await loadPromise
    await this.harness.injectInto(this)
    return targetUrl
  }

  async close() {
    if (this.closed) return
    this.closed = true
    try {
      await this.cdp.send('Target.closeTarget', { targetId: this.targetId })
    } catch {
      // Target may already be gone.
    }
    this.harness.pages.delete(this)
  }
}

class Harness {
  constructor(options) {
    this.cdp = options.cdp
    this.child = options.child
    this.server = options.server
    this.origin = options.origin
    this.userDataDir = options.userDataDir
    this.chromiumPath = options.chromiumPath
    this.contentSource = options.contentSource
    this.viewport = options.viewport
    this.timeoutMs = options.timeoutMs
    this.stderr = options.stderr
    this.pages = new Set()
    this.closed = false
  }

  get pageCount() {
    return this.pages.size
  }

  get stderrText() {
    return this.stderr.value
  }

  async injectInto(page) {
    await page.evaluate(BOOTSTRAP_SCRIPT)
    await page.evaluate(`${this.contentSource}\n//# sourceURL=dshuf-content.e2e.js`)
  }

  async newPage(url = '/index.html') {
    if (this.closed) throw new Error('harness 已关闭')
    const { targetId } = await this.cdp.send('Target.createTarget', {
      url: 'about:blank',
    })
    let sessionId
    try {
      const attached = await this.cdp.send('Target.attachToTarget', { targetId, flatten: true })
      sessionId = attached.sessionId
      const page = new Page(this, { targetId, sessionId })
      await this.cdp.send('Page.enable', {}, sessionId)
      await this.cdp.send('Runtime.enable', {}, sessionId)
      await this.cdp.send(
        'Emulation.setDeviceMetricsOverride',
        {
          width: this.viewport.width,
          height: this.viewport.height,
          deviceScaleFactor: 1,
          mobile: false,
        },
        sessionId,
      )
      await this.cdp.send(
        'Page.addScriptToEvaluateOnNewDocument',
        { source: BOOTSTRAP_SCRIPT, runImmediately: true },
        sessionId,
      )
      await this.injectInto(page)
      if (url) await page.navigate(url)
      this.pages.add(page)
      return page
    } catch (error) {
      try {
        await this.cdp.send('Target.closeTarget', { targetId })
      } catch {
        // ignore
      }
      throw error
    }
  }

  async close() {
    if (this.closed) return
    this.closed = true
    for (const page of [...this.pages]) {
      try {
        await page.close()
      } catch {
        // ignore
      }
    }
    this.pages.clear()
    this.cdp.close()
    await terminateChild(this.child)
    await new Promise((resolvePromise) => {
      try {
        this.server.closeAllConnections?.()
        this.server.close(() => resolvePromise())
        setTimeout(resolvePromise, 2000).unref?.()
      } catch {
        resolvePromise()
      }
    })
    await rm(this.userDataDir, { recursive: true, force: true })
  }
}

/**
 * Launch headless Chromium + fixture server, return a harness.
 * Call `await harness.close()` in an after() hook, even on failure.
 *
 * @param {object} [options]
 * @param {string} [options.chromiumPath] override executable (default: auto-detect / DSHUF_CHROMIUM)
 * @param {string} [options.contentScriptPath] default: ../../extension/content/content.js
 * @param {string} [options.fixturesDir] default: ./fixtures
 * @param {{width:number,height:number}} [options.viewport]
 * @param {number} [options.timeoutMs] per navigation / load timeout
 */
export async function startHarness(options = {}) {
  const chromiumPath = options.chromiumPath || findChromium()
  if (!chromiumPath) {
    throw new Error(
      '找不到 Chromium/Chrome。安装 chromium 或设置 DSHUF_CHROMIUM=/path/to/chrome 后再运行 e2e。',
    )
  }
  const fixturesDir = resolve(options.fixturesDir || FIXTURES_DIR)
  const contentScriptPath = resolve(options.contentScriptPath || DEFAULT_CONTENT_SCRIPT)
  const contentSource = await readFile(contentScriptPath, 'utf8')
  const viewport = options.viewport || { width: 1280, height: 800 }
  const timeoutMs = options.timeoutMs || 20_000
  const userDataDir = await mkdtemp(join(tmpdir(), 'dshuf-content-e2e-'))
  const { server, origin } = await startFixtureServer(fixturesDir)
  const stderrRef = { value: '' }
  let child = null
  let cdp = null

  const chromiumArgs = [
    '--headless',
    '--remote-debugging-port=0',
    `--user-data-dir=${userDataDir}`,
    '--no-sandbox',
    '--disable-gpu',
    '--disable-dev-shm-usage',
    '--disable-extensions',
    '--disable-background-networking',
    '--disable-component-update',
    '--disable-sync',
    '--disable-default-apps',
    '--no-first-run',
    '--no-default-browser-check',
    '--password-store=basic',
    '--use-mock-keychain',
    '--mute-audio',
    '--hide-scrollbars',
    '--force-color-profile=srgb',
    '--remote-allow-origins=*',
    `--window-size=${viewport.width},${viewport.height}`,
    'about:blank',
  ]

  try {
    child = spawn(chromiumPath, chromiumArgs, { stdio: ['ignore', 'ignore', 'pipe'] })
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk) => {
      stderrRef.value = (stderrRef.value + chunk).slice(-8000)
    })
    const spawnError = new Promise((_, reject) => {
      child.once('error', (error) => reject(new Error(`无法启动 Chromium: ${error.message}`)))
    })
    spawnError.catch(() => {})
    const activePort = await Promise.race([
      waitForDevToolsActivePort(userDataDir, child, {
        timeoutMs,
        stderr: () => stderrRef.value,
      }),
      spawnError,
    ])
    let browserWsUrl
    if (activePort.browserPath?.startsWith('/')) {
      browserWsUrl = `ws://127.0.0.1:${activePort.port}${activePort.browserPath}`
    } else {
      // Very old/rare Chromium builds only write the port line. Fall back to
      // the HTTP endpoint that advertises the browser WebSocket URL.
      const info = await (
        await fetch(`http://127.0.0.1:${activePort.port}/json/version`)
      ).json()
      browserWsUrl = info.webSocketDebuggerUrl
      if (!browserWsUrl) throw new Error('Chromium 没有返回 /json/version webSocketDebuggerUrl')
    }
    cdp = await connectWebSocket(browserWsUrl, { timeoutMs })
    // Sanity check the endpoint before handing the harness out.
    const version = await cdp.send('Browser.getVersion')
    if (!version?.product) throw new Error('CDP Browser.getVersion 返回为空')

    return new Harness({
      cdp,
      child,
      server,
      origin,
      userDataDir,
      chromiumPath,
      contentSource,
      viewport,
      timeoutMs,
      stderr: stderrRef,
    })
  } catch (error) {
    cdp?.close()
    await terminateChild(child)
    await new Promise((resolvePromise) => {
      try {
        server.closeAllConnections?.()
        server.close(() => resolvePromise())
        setTimeout(resolvePromise, 1000).unref?.()
      } catch {
        resolvePromise()
      }
    })
    await rm(userDataDir, { recursive: true, force: true })
    const tail = stderrRef.value.trim()
    throw new Error(
      `启动 Chromium e2e harness 失败: ${error?.message || String(error)}`
      + (tail ? `\nChromium stderr:\n${tail}` : ''),
    )
  }
}
