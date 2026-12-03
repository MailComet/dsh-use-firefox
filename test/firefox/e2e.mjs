#!/usr/bin/env node
/**
 * Optional real-Firefox end-to-end test. Not part of `npm test`.
 *
 *   node test/firefox/e2e.mjs
 *
 * Requires: Node 24, /usr/bin/firefox (or FIREFOX_BIN), and npx web-ext.
 * The script creates a temporary extension copy and profile, launches Firefox
 * headless through web-ext, connects a real Bridge, and exercises the tools.
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Bridge } from '../../src/bridge.js'

const FIREFOX = process.env.FIREFOX_BIN || '/usr/bin/firefox'
const TOKEN = 'a'.repeat(64)
const ROOT = new URL('../..', import.meta.url).pathname.replace(/\/$/, '')
const temp = await mkdtemp(join(tmpdir(), 'dshuf-firefox-e2e-'))
const extensionDir = join(temp, 'extension')
const uploadPath = join(temp, 'upload.txt')
await writeFile(uploadPath, 'firefox upload e2e\n')
const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='
const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>Firefox E2E</title>
<style>body{font-family:sans-serif;padding:20px}.tall{height:1800px;background:linear-gradient(#fff,#eef)}#hover{padding:6px;border:1px solid #999}</style></head><body>
<h1>Firefox E2E</h1>
<form id="form" onsubmit="event.preventDefault(); document.getElementById('out').textContent='submitted:'+document.getElementById('name').value">
<button id="btn" type="button" onclick="document.body.dataset.clicked='yes'">Click me</button>
<label for="name">Name</label><input id="name" placeholder="Name"><button id="submit" type="submit">Submit</button></form>
<iframe id="frame" src="/child.html" width="500" height="120"></iframe>
<button id="alert-btn" onclick="alert('E2E alert')">Alert</button>
<button id="hover" onmouseover="document.getElementById('out').textContent='hover-ok'">Hover</button>
<button id="dbl" ondblclick="document.getElementById('out').textContent='double-ok'">Double</button>
<input id="file" type="file"><p id="out">idle</p><div class="tall">bottom</div>
</body></html>`
const child = `<!doctype html><html><head><meta charset="utf-8"><title>Child</title></head><body><h3>Child frame</h3><input id="inner" placeholder="inner"><button id="inner-btn" onclick="this.textContent='inner-clicked'">Inner</button></body></html>`

const server = createServer((request, response) => {
  const path = String(request.url || '/').split('?')[0]
  if (path === '/child.html') {
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    response.end(child)
    return
  }
  response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
  response.end(html)
})
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const pageUrl = `http://127.0.0.1:${server.address().port}/index.html`

const bridge = new Bridge({
  host: '127.0.0.1',
  port: 0,
  token: TOKEN,
  pluginVersion: '0.6.0-e2e',
  getWelcome: () => ({
    mode: 'full',
    modeLabel: '完全访问',
    annotationMode: 'element',
    groupTitle: 'DSH',
    groupColor: 'blue',
    features: ['frames', 'locators', 'pointer', 'hover', 'drag', 'upload', 'download', 'screenshot.full', 'evaluate', 'observe', 'tabs.window', 'tabs.claim', 'structured'],
  }),
})
await bridge.start()
const bridgePort = bridge.port

await cp(join(ROOT, 'extension'), extensionDir, { recursive: true })
await writeFile(join(extensionDir, 'test-config.js'), `browser.storage.local.get = async () => ({ 'dshuf-settings': { token: '${TOKEN}', port: ${bridgePort}, label: 'firefox-e2e', clientId: 'firefox-e2e' } })\n`)
const manifestPath = join(extensionDir, 'manifest.json')
const manifest = JSON.parse(await readFile(manifestPath, 'utf8'))
manifest.background.scripts = ['test-config.js', ...manifest.background.scripts]
await writeFile(manifestPath, JSON.stringify(manifest, null, 2))

const webExt = spawn('npx', [
  '--yes', 'web-ext', 'run',
  '--source-dir', extensionDir,
  '--firefox', FIREFOX,
  '--args=-headless', '--args=-no-remote',
  '--no-input', '--no-reload',
  '--start-url', pageUrl,
], { detached: true, stdio: ['ignore', 'pipe', 'pipe'] })
let webExtLog = ''
webExt.stdout.on('data', (chunk) => { webExtLog += chunk.toString() })
webExt.stderr.on('data', (chunk) => { webExtLog += chunk.toString() })

async function finish(code) {
  try { await bridge.close() } catch { /* ignore */ }
  try { server.close() } catch { /* ignore */ }
  if (webExt.pid) {
    try { process.kill(-webExt.pid, 'SIGTERM') } catch { /* ignore */ }
    await new Promise((resolve) => setTimeout(resolve, 800))
    try { process.kill(-webExt.pid, 'SIGKILL') } catch { /* ignore */ }
  }
  await rm(temp, { recursive: true, force: true }).catch(() => {})
  process.exit(code)
}

try {
  for (let attempt = 0; attempt < 150; attempt += 1) {
    if (bridge.listClients().length > 0) break
    await new Promise((resolve) => setTimeout(resolve, 200))
  }
  if (bridge.listClients().length === 0) {
    console.error('Firefox extension did not connect. web-ext log:\n' + webExtLog)
    await finish(2)
  }
  const client = bridge.listClients()[0]
  assert.equal(client.protocolVersion, 2)
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
  const request = (op, params = {}, timeoutMs = 30000) => bridge.request(op, params, { timeoutMs })

  const opened = await request('tabs.open', { url: pageUrl, active: true })
  const tabId = opened.tabId
  assert.ok(tabId > 0)
  await sleep(500)

  const snapshot = await request('snapshot', { tabId, max_chars: 4000 })
  assert.ok(snapshot.frames.length >= 2, 'snapshot should include the iframe')
  const childFrame = snapshot.frames.find((frame) => frame.url.includes('child.html'))
  assert.ok(childFrame, 'child frame should be present')
  assert.ok(childFrame.snapshot.elements.some((element) => element.name === 'Inner'))
  const childRef = childFrame.snapshot.elements.find((element) => element.name === 'Inner').ref
  const oneFrame = await request('snapshot', { tabId, frame_id: childFrame.frameId })
  assert.equal(oneFrame.frames.length, 1)
  assert.equal(oneFrame.frames[0].frameId, childFrame.frameId)
  await request('click', { tabId, ref: childRef })
  const childText = await request('evaluate', { tabId, script: 'document.getElementById("inner-btn").textContent', frame_id: childFrame.frameId })
  assert.equal(childText.value, 'inner-clicked')

  await request('type', { tabId, selector: '#name', text: 'Alice' })
  await request('press', { tabId, key: 'Enter' })
  const submitted = await request('evaluate', { tabId, script: 'document.getElementById("out").textContent' })
  assert.equal(submitted.value, 'submitted:Alice')

  await request('hover', { tabId, selector: '#hover' })
  await request('dblclick', { tabId, selector: '#dbl' })
  const afterHover = await request('evaluate', { tabId, script: 'document.getElementById("out").textContent' })
  assert.ok(['hover-ok', 'double-ok'].includes(afterHover.value))

  const fileBytes = (await readFile(uploadPath)).toString('base64')
  const upload = await request('upload', { tabId, selector: '#file', files: [{ name: 'upload.txt', type: 'text/plain', data: fileBytes }] })
  assert.equal(upload.result.uploaded[0].name, 'upload.txt')
  const fileName = await request('evaluate', { tabId, script: 'document.getElementById("file").files[0].name' })
  assert.equal(fileName.value, 'upload.txt')

  const observedInstall = await request('observe', { tabId, action: 'install' })
  assert.equal(observedInstall.value.installed, true)
  await request('evaluate', { tabId, script: 'console.log("e2e-console")' })
  await sleep(200)
  const observed = await request('observe', { tabId, action: 'read' })
  assert.ok(observed.value.events.some((event) => event.type === 'console' && event.text.includes('e2e-console')))

  const dialogInstall = await request('dialog', { tabId, action: 'install', policy: { confirm: true } })
  assert.equal(dialogInstall.value.installed, true)
  await request('click', { tabId, selector: '#alert-btn' })
  const dialogRead = await request('dialog', { tabId, action: 'read' })
  assert.ok(dialogRead.value.events.some((event) => event.type === 'alert'))

  const screenshot = await request('screenshot', { tabId, fullPage: true })
  assert.ok(screenshot.dataUrl.startsWith('data:image/'))
  assert.ok(screenshot.height > screenshot.width, 'full page should be taller than the viewport')

  await request('evaluate', { tabId, script: "document.cookie = 'e2e=1; path=/'; document.cookie" })
  const cookies = await request('data', { source: 'cookies', url: pageUrl })
  assert.ok(Array.isArray(cookies.items))
  const history = await request('data', { source: 'history', query: 'Firefox E2E', limit: 10 })
  assert.equal(history.source, 'history')

  const annotation = await request('annotation.start', { tabId, mode: 'text', agent: true })
  assert.equal(annotation.started, true)
  await request('annotation.cancel', { tabId })

  const childAnnotation = await request('annotation.start', { tabId, mode: 'element', agent: true, frame_id: childFrame.frameId })
  assert.equal(childAnnotation.started, true)
  await request('annotation.cancel', { tabId, frame_id: childFrame.frameId })

  const released = await request('tabs.release', { tabId })
  assert.equal(released.groupId, -1)
  const claimed = await request('tabs.claim', { tabId })
  assert.ok(claimed.groupId > 0)

  await request('tabs.close', { tabId })
  console.log(`PASS: real Firefox ${client.extensionVersion} · protocol ${client.protocolVersion} · tab ${tabId}`)
  await finish(0)
} catch (error) {
  console.error('FAIL:', error)
  console.error('web-ext log tail:\n' + webExtLog.slice(-4000))
  await finish(1)
}
