(() => {
  'use strict'

  const PROTOCOL = 'dsh-use-firefox'
  const PROTOCOL_VERSION = 2
  const EXTENSION_FEATURES = [
    'frames',
    'locators',
    'pointer',
    'hover',
    'drag',
    'upload',
    'download',
    'screenshot.full',
    'evaluate',
    'observe',
    'tabs.window',
    'tabs.claim',
    'annotation.frames',
    'structured',
  ]
  const DEFAULT_PORT = 39271
  const KEEPALIVE_ALARM = 'dshuf-keepalive'
  const KEEPALIVE_ALARM_2 = 'dshuf-keepalive-2'
  const SETTINGS_KEY = 'dshuf-settings'
  const OUTBOX_KEY = 'dshuf-outbox'
  const MAX_OUTBOX = 20

  const MUTATING_OPS = new Set([
    'tabs.open', 'tabs.close', 'tabs.navigate', 'tabs.claim', 'tabs.release', 'navigate',
    'click', 'dblclick', 'contextmenu', 'type', 'press', 'pointer', 'drag', 'upload',
    'download', 'evaluate',
  ])

  const state = {
    ws: null,
    connected: false,
    connecting: false,
    error: null,
    mode: 'full',
    modeLabel: '完全访问',
    annotationMode: 'element',
    groupTitle: 'DSH',
    groupColor: 'blue',
    pluginVersion: '',
    serverProtocolVersion: 0,
    features: [],
    token: '',
    port: DEFAULT_PORT,
    label: 'Firefox',
    clientId: '',
    extensionVersion: browser.runtime.getManifest().version,
    reconnectTimer: null,
    reconnectDelay: 1000,
    lastAnnotation: null,
    lastAnnotationTabId: null,
  }

  const hostPending = new Map()
  let hostSeq = 0
  const downloads = new Map()

  class ExtError extends Error {
    constructor(code, message, next = '') {
      super(message)
      this.name = 'ExtError'
      this.code = code
      this.next = next
    }
  }

  function normalizeError(error) {
    if (error instanceof ExtError) return error
    const message = error?.message || String(error || '未知错误')
    return new ExtError(error?.code || 'EXTENSION_ERROR', message, error?.next || '')
  }

  function publicState() {
    return {
      connected: state.connected,
      connecting: state.connecting,
      error: state.error,
      mode: state.mode,
      modeLabel: state.modeLabel,
      annotationMode: state.annotationMode,
      groupTitle: state.groupTitle,
      groupColor: state.groupColor,
      pluginVersion: state.pluginVersion,
      port: state.port,
      label: state.label,
      clientId: state.clientId,
      extensionVersion: state.extensionVersion,
      protocolVersion: state.serverProtocolVersion,
      features: state.features,
      lastAnnotation: state.lastAnnotation,
    }
  }

  function notify() {
    browser.runtime.sendMessage({ type: 'dshuf:state', state: publicState() }).catch(() => {})
  }

  async function loadSettings() {
    const saved = await browser.storage.local.get(SETTINGS_KEY)
    const settings = saved?.[SETTINGS_KEY] || {}
    if (typeof settings.token === 'string') state.token = settings.token
    if (Number.isFinite(Number(settings.port)) && Number(settings.port) > 0) state.port = Number(settings.port)
    if (typeof settings.label === 'string' && settings.label.trim()) state.label = settings.label.trim()
    if (typeof settings.clientId === 'string' && settings.clientId) {
      state.clientId = settings.clientId
    } else {
      state.clientId = crypto.randomUUID ? crypto.randomUUID() : `firefox-${Date.now()}-${Math.random().toString(16).slice(2)}`
      await saveSettings()
    }
  }

  async function saveSettings() {
    await browser.storage.local.set({
      [SETTINGS_KEY]: {
        token: state.token,
        port: state.port,
        label: state.label,
        clientId: state.clientId,
      },
    })
  }

  function scheduleReconnect() {
    if (state.reconnectTimer) return
    const delay = state.reconnectDelay
    state.reconnectDelay = Math.min(15_000, Math.max(1000, state.reconnectDelay * 2))
    state.reconnectTimer = setTimeout(() => {
      state.reconnectTimer = null
      connect()
    }, delay)
  }

  function sendRaw(value) {
    if (!state.ws || state.ws.readyState !== WebSocket.OPEN) return false
    try {
      state.ws.send(JSON.stringify(value))
      return true
    } catch {
      return false
    }
  }

  async function connect() {
    if (!state.token) {
      state.error = '未配置扩展令牌'
      state.connecting = false
      notify()
      return
    }
    if (state.ws && (state.ws.readyState === WebSocket.OPEN || state.ws.readyState === WebSocket.CONNECTING)) return
    state.connecting = true
    state.error = null
    notify()

    let ws
    try {
      ws = new WebSocket(`ws://127.0.0.1:${state.port}/ext/bridge`)
    } catch (error) {
      state.connecting = false
      state.error = error.message || String(error)
      notify()
      scheduleReconnect()
      return
    }
    state.ws = ws

    ws.onopen = () => {
      if (state.ws !== ws) return
      state.connecting = false
      state.error = null
      sendRaw({
        type: 'hello',
        protocol: PROTOCOL,
        version: PROTOCOL_VERSION,
        token: state.token,
        clientId: state.clientId,
        label: state.label,
        extensionVersion: state.extensionVersion,
        features: EXTENSION_FEATURES,
      })
      notify()
    }

    ws.onmessage = (event) => {
      if (state.ws !== ws) return
      let message
      try {
        message = JSON.parse(String(event.data))
      } catch {
        state.error = '桥返回了非 JSON 消息'
        notify()
        return
      }
      handleHostMessage(message)
    }

    ws.onerror = () => {
      if (state.ws !== ws) return
      state.error = '无法连接 DSH 扩展桥'
    }

    ws.onclose = () => {
      if (state.ws !== ws) return
      const wasConnected = state.connected
      state.ws = null
      state.connected = false
      state.connecting = false
      if (!state.error) state.error = wasConnected ? '与 DSH 的连接已断开' : '未连接到 DSH'
      for (const pending of hostPending.values()) {
        clearTimeout(pending.timer)
        pending.reject(new ExtError('HOST_DISCONNECTED', 'DSH 插件连接已断开'))
      }
      hostPending.clear()
      notify()
      scheduleReconnect()
    }
  }

  function handleHostMessage(message) {
    if (!message || typeof message !== 'object') return
    if (message.type === 'welcome') {
      state.connected = true
      state.connecting = false
      state.error = null
      state.pluginVersion = String(message.pluginVersion || '')
      state.serverProtocolVersion = Number(message.version || 0)
      state.features = Array.isArray(message.features) ? message.features : []
      state.mode = message.mode || state.mode
      state.modeLabel = message.modeLabel || state.mode
      state.annotationMode = ['element', 'text', 'region'].includes(message.annotationMode) ? message.annotationMode : state.annotationMode
      state.groupTitle = message.groupTitle || state.groupTitle
      state.groupColor = message.groupColor || state.groupColor
      state.reconnectDelay = 1000
      notify()
      void flushOutbox()
      return
    }

    if (message.type === 'error') {
      state.error = [message.code, message.message].filter(Boolean).join(': ')
      notify()
      return
    }

    if (message.type === 'response') {
      const pending = hostPending.get(message.id)
      if (!pending) return
      hostPending.delete(message.id)
      clearTimeout(pending.timer)
      if (message.ok) pending.resolve(message.data)
      else pending.reject(normalizeError(message.error))
      return
    }

    if (message.type === 'request') {
      Promise.resolve()
        .then(() => handleHostRequest(message.op, message.params))
        .then(
          (data) => sendRaw({ type: 'response', id: message.id, ok: true, data }),
          (error) => {
            const normalized = normalizeError(error)
            sendRaw({
              type: 'response',
              id: message.id,
              ok: false,
              error: { code: normalized.code, message: normalized.message, next: normalized.next },
            })
          },
        )
      return
    }

    if (message.type === 'event') {
      if (message.event === 'mode') {
        state.mode = message.data?.mode || state.mode
        state.modeLabel = message.data?.modeLabel || state.mode
        notify()
      } else if (message.event === 'annotation-mode') {
        state.annotationMode = ['element', 'text', 'region'].includes(message.data?.mode) ? message.data.mode : state.annotationMode
        notify()
      }
    }
  }

  function requestHost(op, params = {}, timeoutMs = 20_000) {
    if (!state.connected) return Promise.reject(new ExtError('HOST_DISCONNECTED', 'DSH 插件未连接'))
    return new Promise((resolve, reject) => {
      const id = `e${++hostSeq}`
      const timer = setTimeout(() => {
        hostPending.delete(id)
        reject(new ExtError('HOST_TIMEOUT', `DSH 插件响应 ${op} 超时`))
      }, timeoutMs)
      hostPending.set(id, { resolve, reject, timer })
      if (!sendRaw({ type: 'request', id, op, params })) {
        hostPending.delete(id)
        clearTimeout(timer)
        reject(new ExtError('HOST_DISCONNECTED', 'DSH 插件连接已断开'))
      }
    })
  }

  async function queueEvent(event, data) {
    const saved = await browser.storage.local.get(OUTBOX_KEY)
    const items = Array.isArray(saved?.[OUTBOX_KEY]) ? saved[OUTBOX_KEY] : []
    items.push({ event, data, at: Date.now() })
    const trimmed = items.slice(-MAX_OUTBOX)
    await browser.storage.local.set({ [OUTBOX_KEY]: trimmed })
    notify()
    return trimmed.length
  }

  async function sendEvent(event, data) {
    if (sendRaw({ type: 'event', event, data })) return true
    await queueEvent(event, data)
    return false
  }

  async function flushOutbox() {
    if (!state.connected) return
    const saved = await browser.storage.local.get(OUTBOX_KEY)
    const items = Array.isArray(saved?.[OUTBOX_KEY]) ? saved[OUTBOX_KEY] : []
    if (items.length === 0) return
    const keep = []
    for (const item of items) {
      if (!sendRaw({ type: 'event', event: item.event, data: item.data })) keep.push(item)
    }
    if (keep.length) await browser.storage.local.set({ [OUTBOX_KEY]: keep })
    else await browser.storage.local.remove(OUTBOX_KEY)
    notify()
  }

  function tabSummary(tab) {
    if (!tab) return null
    return {
      tabId: tab.id,
      windowId: tab.windowId,
      groupId: tab.groupId,
      title: tab.title || '',
      url: tab.url || tab.pendingUrl || '',
      active: tab.active === true,
      status: tab.status || '',
    }
  }

  async function groupTitleOf(groupId) {
    if (groupId === undefined || groupId === null || groupId < 0) return null
    try {
      const group = await browser.tabGroups.get(groupId)
      return group?.title || ''
    } catch {
      return null
    }
  }

  async function isDshGroupTab(tabId) {
    try {
      const tab = await browser.tabs.get(tabId)
      if (!tab || tab.groupId === undefined || tab.groupId < 0) return false
      return (await groupTitleOf(tab.groupId)) === state.groupTitle
    } catch {
      return false
    }
  }

  async function assertGroupTab(tabId) {
    if (!(await isDshGroupTab(tabId))) {
      throw new ExtError(
        'NOT_IN_DSH_GROUP',
        `标签页 ${tabId} 不在 ${state.groupTitle} 分组内`,
        '只操作 DSH 分组里的标签页；需要新页面时用 browser_navigate 或 browser_tabs action=open。若这是来自组外个人标签页的网页注释，直接使用注释截图/证据，不要为了核对而重开页面。',
      )
    }
    try {
      return await browser.tabs.get(tabId)
    } catch {
      throw new ExtError('TAB_GONE', `标签页 ${tabId} 已不存在`, '重新调用 browser_tabs action=list。')
    }
  }

  async function assertReadableTab(tabId) {
    if (state.mode === 'readonly') {
      try { return await browser.tabs.get(tabId) } catch {
        throw new ExtError('TAB_GONE', `标签页 ${tabId} 已不存在`, '重新调用 browser_tabs action=list。')
      }
    }
    return assertGroupTab(tabId)
  }

  async function listReadableTabs(windowId) {
    const query = windowId === undefined || windowId === null || windowId === '' ? {} : { windowId: Number(windowId) }
    const tabs = await browser.tabs.query(query)
    return tabs
      .sort((left, right) => (left.windowId - right.windowId) || ((left.index || 0) - (right.index || 0)))
      .map(tabSummary)
  }

  async function listGroupTabs(windowId) {
    const groups = await browser.tabGroups.query({})
    const windowFilter = windowId === undefined || windowId === null || windowId === ''
      ? null
      : Number(windowId)
    const ids = new Set(groups
      .filter((group) => group.title === state.groupTitle && (windowFilter === null || group.windowId === windowFilter))
      .map((group) => group.id))
    const tabs = await browser.tabs.query(windowFilter === null ? {} : { windowId: windowFilter })
    return tabs
      .filter((tab) => ids.has(tab.groupId))
      .sort((left, right) => (left.windowId - right.windowId) || ((left.index || 0) - (right.index || 0)))
      .map(tabSummary)
  }

  async function targetWindowId() {
    try {
      const active = await browser.tabs.query({ active: true, lastFocusedWindow: true })
      if (active?.[0]?.windowId) return active[0].windowId
    } catch { /* fall through */ }
    const win = await browser.windows.getLastFocused()
    if (win?.id) return win.id
    const wins = await browser.windows.getAll()
    if (wins?.[0]?.id) return wins[0].id
    throw new ExtError('NO_WINDOW', '找不到可用的 Firefox 窗口', '打开一个普通 Firefox 窗口后重试。')
  }

  async function findGroup(windowId) {
    const groups = await browser.tabGroups.query({})
    return groups.find((group) => group.windowId === windowId && group.title === state.groupTitle) || null
  }

  async function ensureTabInGroup(tab, windowId) {
    const existing = await findGroup(windowId)
    if (existing) {
      try {
        await browser.tabs.group({ tabIds: [tab.id], groupId: existing.id })
        if (existing.title !== state.groupTitle) {
          await browser.tabGroups.update(existing.id, { title: state.groupTitle, color: state.groupColor })
        }
        return existing.id
      } catch { /* create a new group below */ }
    }
    try {
      const groupId = await browser.tabs.group({ tabIds: [tab.id], createProperties: { windowId } })
      await browser.tabGroups.update(groupId, { title: state.groupTitle, color: state.groupColor })
      return groupId
    } catch (error) {
      throw new ExtError(
        'GROUP_FAILED',
        `无法把标签页加入 ${state.groupTitle} 分组: ${error.message || error}`,
        '确认 Firefox 已开启标签组功能（browser.tabs.groups.enabled）。',
      )
    }
  }

  async function openTabInGroup(url, active = false, windowId) {
    const winId = windowId || (await targetWindowId())
    const tab = await browser.tabs.create({ url, active: active === true, windowId: winId })
    try {
      await ensureTabInGroup(tab, winId)
    } catch (error) {
      try { await browser.tabs.remove(tab.id) } catch { /* ignore */ }
      throw error
    }
    const loaded = await waitForLoad(tab.id, 15_000)
    return tabSummary(loaded || (await browser.tabs.get(tab.id)))
  }

  function waitForTabUpdate(tabId, previousUrl, timeoutMs = 15_000) {
    let done = false
    let timer = null
    let fallbackTimer = null
    let settle = null
    let sawProgress = false

    const finish = async () => {
      if (done) return
      done = true
      if (timer) clearTimeout(timer)
      if (fallbackTimer) clearTimeout(fallbackTimer)
      try { browser.tabs.onUpdated.removeListener(onUpdated) } catch { /* ignore */ }
      let tab = null
      try { tab = await browser.tabs.get(tabId) } catch { /* ignore */ }
      if (settle) settle(tab)
    }

    const onUpdated = (id, info) => {
      if (id !== tabId) return
      if (info.status === 'loading' || (info.url && info.url !== previousUrl)) sawProgress = true
      if (info.status === 'complete' && sawProgress) finish()
    }

    const promise = new Promise((resolve) => {
      settle = resolve
      browser.tabs.onUpdated.addListener(onUpdated)
      timer = setTimeout(finish, timeoutMs)
      fallbackTimer = setTimeout(() => {
        if (done || sawProgress) return
        browser.tabs.get(tabId).then((tab) => {
          if (tab && tab.url !== previousUrl) {
            sawProgress = true
            if (tab.status === 'complete') finish()
          }
        }).catch(() => {})
      }, 400)
    })

    return {
      promise,
      cancel() {
        if (done) return
        done = true
        if (timer) clearTimeout(timer)
        if (fallbackTimer) clearTimeout(fallbackTimer)
        try { browser.tabs.onUpdated.removeListener(onUpdated) } catch { /* ignore */ }
        if (settle) settle(null)
      },
    }
  }

  async function navigateTab(url, tabId, active = false) {
    const before = await assertGroupTab(tabId)
    const waiter = waitForTabUpdate(tabId, before.url || '', 15_000)
    try {
      await browser.tabs.update(tabId, { url, active: active === true })
    } catch (error) {
      waiter.cancel()
      throw error
    }
    const loaded = await waiter.promise
    return tabSummary(loaded || (await browser.tabs.get(tabId)))
  }

  function waitForLoad(tabId, timeoutMs) {
    return new Promise((resolve) => {
      let done = false
      let timer = null
      const finish = async () => {
        if (done) return
        done = true
        if (timer) clearTimeout(timer)
        try { browser.tabs.onUpdated.removeListener(onUpdated) } catch { /* ignore */ }
        try { resolve(await browser.tabs.get(tabId)) } catch { resolve(null) }
      }
      const onUpdated = (id, info) => {
        if (id !== tabId) return
        if (info.status === 'complete') finish()
      }
      browser.tabs.onUpdated.addListener(onUpdated)
      timer = setTimeout(finish, timeoutMs)
      browser.tabs.get(tabId).then((tab) => {
        if (tab?.status === 'complete') setTimeout(finish, 100)
      }).catch(() => finish())
    })
  }

  function isRestrictedUrl(url) {
    const value = String(url || '')
    return /^(about:|moz-extension:|chrome:|view-source:|resource:|jar:)/i.test(value)
      || /^https?:\/\/addons\.mozilla\.org\//i.test(value)
      || /^https?:\/\/accounts\.firefox\.com\//i.test(value)
  }

  async function ensureContent(tabId, frameId = 0) {
    try {
      await browser.tabs.sendMessage(tabId, { type: 'dshuf:command', command: 'ping' }, { frameId })
      return
    } catch { /* inject below */ }
    let tab
    try { tab = await browser.tabs.get(tabId) } catch {
      throw new ExtError('TAB_GONE', `标签页 ${tabId} 已不存在`)
    }
    if (isRestrictedUrl(tab.url || tab.pendingUrl)) {
      throw new ExtError('UNSUPPORTED_PAGE', 'Firefox 内部页或受保护页面不能被扩展操作', '换一个 http(s) 页面。')
    }
    try {
      await browser.scripting.executeScript({
        target: { tabId, allFrames: true },
        files: ['content/content.js'],
      })
    } catch (error) {
      throw new ExtError(
        'INJECT_FAILED',
        `无法向页面注入 DSH Use FF 脚本: ${error.message || error}`,
        '确认扩展有访问该站点的权限；浏览器内部页无法注入。',
      )
    }
    await new Promise((resolve) => setTimeout(resolve, 60))
    try {
      await browser.tabs.sendMessage(tabId, { type: 'dshuf:command', command: 'ping' }, { frameId })
    } catch {
      throw new ExtError('INJECT_FAILED', `页面脚本加载后没有响应${frameId ? `（frame ${frameId}）` : ''}`, '刷新页面后重试；跨域 iframe 可能无法注入。')
    }
  }

  async function sendContent(tabId, command, params = {}, frameId = 0) {
    const targetFrameId = Number.isInteger(Number(frameId)) ? Number(frameId) : 0
    await ensureContent(tabId, targetFrameId)
    let lastError
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const response = await browser.tabs.sendMessage(
          tabId,
          { type: 'dshuf:command', command, params },
          { frameId: targetFrameId },
        )
        if (!response) throw new Error('页面脚本没有返回结果')
        if (response.ok) return response.data
        throw normalizeError(response.error)
      } catch (error) {
        lastError = error
        if (attempt === 0) {
          await ensureContent(tabId, targetFrameId)
          await new Promise((resolve) => setTimeout(resolve, 80))
          continue
        }
        break
      }
    }
    throw normalizeError(lastError)
  }

  async function executeInPage(tabId, frameId, func, args = [], world = 'MAIN') {
    const target = { tabId, frameIds: [Number(frameId) || 0] }
    try {
      return await browser.scripting.executeScript({ target, func, args, world })
    } catch (error) {
      if (!world) throw error
      try {
        return await browser.scripting.executeScript({ target, func, args })
      } catch {
        throw error
      }
    }
  }

  function splitFrameRef(params = {}) {
    const next = { ...params }
    let frameId = next.frame_id === undefined || next.frame_id === null || next.frame_id === ''
      ? null
      : Number(next.frame_id)
    if (next.ref) {
      const match = /^f(\d+):(.+)$/.exec(String(next.ref))
      if (match) {
        frameId = Number(match[1])
        next.ref = match[2]
      }
    }
    if (!Number.isInteger(frameId) || frameId < 0) frameId = 0
    next.frame_id = frameId
    return next
  }

  async function frameList(tabId) {
    try {
      const frames = await browser.webNavigation.getAllFrames({ tabId })
      if (!Array.isArray(frames) || frames.length === 0) return [{ frameId: 0, parentFrameId: -1, url: '' }]
      return [...frames].sort((left, right) => (
        (left.frameId === 0 ? -1 : left.frameId) - (right.frameId === 0 ? -1 : right.frameId)
      ))
    } catch {
      return [{ frameId: 0, parentFrameId: -1, url: '' }]
    }
  }

  async function snapshotTab(tabId, params = {}) {
    const requestedFrame = params.frame_id === undefined || params.frame_id === null || params.frame_id === ''
      ? null
      : Number(params.frame_id)
    const frames = requestedFrame === null
      ? await frameList(tabId)
      : [{ frameId: requestedFrame, parentFrameId: 0, url: '' }]
    const output = []
    for (const frame of frames) {
      try {
        const snapshot = await sendContent(tabId, 'snapshot', {
          maxChars: params.max_chars,
          textOffset: params.text_offset,
          elementOffset: params.element_offset,
          elementLimit: params.element_limit,
          includeClickables: params.include_clickables,
        }, frame.frameId)
        const elements = Array.isArray(snapshot.elements)
          ? snapshot.elements.map((element) => ({ ...element, frameId: frame.frameId, ref: `f${frame.frameId}:${element.ref}` }))
          : []
        output.push({
          frameId: frame.frameId,
          parentFrameId: frame.parentFrameId,
          url: frame.url || snapshot.url || '',
          snapshot: { ...snapshot, frameId: frame.frameId, elements },
        })
      } catch (error) {
        output.push({
          frameId: frame.frameId,
          parentFrameId: frame.parentFrameId,
          url: frame.url || '',
          error: normalizeError(error).message,
        })
      }
    }
    const top = output.find((frame) => frame.frameId === 0) || output[0]
    return {
      frames: output,
      top: top?.snapshot || null,
      tab: null,
      frameCount: output.length,
    }
  }

  async function captureAnyTab(tabId, format = 'png') {
    let dataUrl
    try {
      dataUrl = await browser.tabs.captureTab(tabId, { format })
    } catch {
      try {
        const tab = await browser.tabs.get(tabId)
        await browser.tabs.update(tabId, { active: true })
        await browser.windows.update(tab.windowId, { focused: true })
        await new Promise((resolve) => setTimeout(resolve, 250))
        dataUrl = await browser.tabs.captureTab(tabId, { format })
      } catch (error) {
        throw new ExtError(
          'SCREENSHOT_FAILED',
          `截图失败: ${error.message || error}`,
          'Firefox 的截图通常要求标签页可见；把页面切到前台后重试。',
        )
      }
    }
    if (typeof dataUrl !== 'string' || !dataUrl.startsWith('data:')) {
      throw new ExtError('SCREENSHOT_FAILED', '截图返回了空数据', '把标签页切到前台后重试。')
    }
    return dataUrl
  }

  async function captureTab(tabId, format = 'png') {
    await assertReadableTab(tabId)
    let dataUrl
    try {
      dataUrl = await browser.tabs.captureTab(tabId, { format })
    } catch {
      try {
        const tab = await browser.tabs.get(tabId)
        await browser.tabs.update(tabId, { active: true })
        await browser.windows.update(tab.windowId, { focused: true })
        await new Promise((resolve) => setTimeout(resolve, 250))
        dataUrl = await browser.tabs.captureTab(tabId, { format })
      } catch (error) {
        throw new ExtError(
          'SCREENSHOT_FAILED',
          `截图失败: ${error.message || error}`,
          'Firefox 的截图通常要求标签页可见；先 browser_tabs action=select 再重试。',
        )
      }
    }
    if (typeof dataUrl !== 'string' || !dataUrl.startsWith('data:')) {
      throw new ExtError('SCREENSHOT_FAILED', '截图返回了空数据', '把标签页切到前台后重试。')
    }
    return dataUrl
  }

  function downloadSummary(item) {
    if (!item) return null
    return {
      id: item.id,
      url: item.url || item.finalUrl || '',
      filename: item.filename || '',
      state: item.state || '',
      bytesReceived: item.bytesReceived || 0,
      totalBytes: item.totalBytes || 0,
      error: item.error || '',
      startTime: item.startTime || '',
      endTime: item.endTime || '',
      exists: item.exists === true,
      mime: item.mime || '',
    }
  }

  async function waitForDownload(id, timeoutMs = 30_000) {
    const limit = Math.max(500, Math.min(Number(timeoutMs) || 30_000, 120_000))
    const start = Date.now()
    while (Date.now() - start <= limit) {
      const items = await browser.downloads.search(id === undefined || id === null ? { limit: 20, orderBy: ['-startTime'] } : { id: Number(id) })
      const item = Array.isArray(items) ? items[0] : null
      if (item && (item.state === 'complete' || item.state === 'interrupted')) return downloadSummary(item)
      await new Promise((resolve) => setTimeout(resolve, 250))
    }
    const items = await browser.downloads.search(id === undefined || id === null ? { limit: 20, orderBy: ['-startTime'] } : { id: Number(id) })
    const item = Array.isArray(items) ? items[0] : null
    if (item) return downloadSummary(item)
    throw new ExtError('DOWNLOAD_TIMEOUT', '等待下载超时', '用浏览器下载面板确认，或稍后重新查询。')
  }

  function installObserver() {
    if (window.__dshufObserver) return { installed: true, already: true }
    const events = []
    const push = (type, data) => {
      events.push({ type, ...data, at: Date.now() })
      if (events.length > 1000) events.splice(0, events.length - 1000)
    }
    for (const level of ['log', 'info', 'warn', 'error', 'debug']) {
      const original = console[level]
      console[level] = function (...args) {
        push('console', {
          level,
          text: args.map((value) => {
            try { return typeof value === 'string' ? value : JSON.stringify(value) } catch { return String(value) }
          }).join(' ').slice(0, 4000),
        })
        return original.apply(this, args)
      }
    }
    const originalFetch = window.fetch
    if (typeof originalFetch === 'function') {
      window.fetch = async function (input, init) {
        const started = Date.now()
        const url = typeof input === 'string' ? input : String(input?.url || '')
        try {
          const response = await originalFetch.apply(this, arguments)
          push('network', {
            url: url.slice(0, 2000),
            method: String(init?.method || 'GET').toUpperCase(),
            status: response.status,
            durationMs: Date.now() - started,
          })
          return response
        } catch (error) {
          push('network', { url: url.slice(0, 2000), method: String(init?.method || 'GET').toUpperCase(), error: String(error?.message || error), durationMs: Date.now() - started })
          throw error
        }
      }
    }
    const originalOpen = XMLHttpRequest.prototype.open
    const originalSend = XMLHttpRequest.prototype.send
    XMLHttpRequest.prototype.open = function (method, url, ...rest) {
      this.__dshufRequest = { method: String(method || 'GET').toUpperCase(), url: String(url || '').slice(0, 2000) }
      return originalOpen.call(this, method, url, ...rest)
    }
    XMLHttpRequest.prototype.send = function (...args) {
      const started = Date.now()
      this.addEventListener('loadend', () => {
        push('network', {
          url: this.__dshufRequest?.url || '',
          method: this.__dshufRequest?.method || 'GET',
          status: this.status || 0,
          durationMs: Date.now() - started,
          transport: 'xhr',
        })
      }, { once: true })
      return originalSend.apply(this, args)
    }
    window.addEventListener('error', (event) => {
      push('pageerror', { message: String(event.message || '').slice(0, 2000), source: String(event.filename || '').slice(0, 1000), line: event.lineno || 0 })
    })
    window.addEventListener('unhandledrejection', (event) => {
      push('pageerror', { message: String(event.reason?.message || event.reason || 'unhandledrejection').slice(0, 2000) })
    })
    window.__dshufObserver = { events, installedAt: Date.now() }
    return { installed: true }
  }

  function readObserver() {
    const resources = performance.getEntriesByType('resource').slice(-300).map((entry) => ({
      name: entry.name,
      type: entry.initiatorType,
      durationMs: Math.round(entry.duration),
      transferSize: entry.transferSize,
    }))
    return {
      events: Array.isArray(window.__dshufObserver?.events) ? window.__dshufObserver.events.slice(-1000) : [],
      resources,
      installedAt: window.__dshufObserver?.installedAt || null,
    }
  }

  function clearObserver() {
    if (window.__dshufObserver) window.__dshufObserver.events.length = 0
    return { cleared: true }
  }

  function installDialogBridge(policy) {
    if (window.__dshufDialogBridge) {
      window.__dshufDialogPolicy = { ...window.__dshufDialogPolicy, ...(policy || {}) }
      return { installed: true, already: true, policy: window.__dshufDialogPolicy }
    }
    const events = []
    const defaultPolicy = { alert: 'accept', confirm: false, prompt: null, ...(policy || {}) }
    window.__dshufDialogPolicy = defaultPolicy
    const record = (type, message, response) => {
      events.push({ type, message: String(message ?? '').slice(0, 2000), response, at: Date.now() })
      if (events.length > 200) events.splice(0, events.length - 200)
    }
    window.alert = function (message) {
      record('alert', message, null)
    }
    window.confirm = function (message) {
      const response = Boolean(window.__dshufDialogPolicy.confirm)
      record('confirm', message, response)
      return response
    }
    window.prompt = function (message, defaultValue) {
      const configured = window.__dshufDialogPolicy.prompt
      const response = configured === undefined || configured === null
        ? (defaultValue ?? null)
        : String(configured)
      record('prompt', message, response)
      return response
    }
    window.addEventListener('beforeunload', (event) => {
      record('beforeunload', document.title, null)
      if (window.__dshufDialogPolicy.beforeunload === false) {
        event.preventDefault()
        event.returnValue = ''
      }
    })
    window.__dshufDialogBridge = { events, installedAt: Date.now() }
    return { installed: true, policy: defaultPolicy }
  }

  function readDialogBridge() {
    return {
      installed: Boolean(window.__dshufDialogBridge),
      installedAt: window.__dshufDialogBridge?.installedAt || null,
      policy: window.__dshufDialogPolicy || null,
      events: Array.isArray(window.__dshufDialogBridge?.events) ? window.__dshufDialogBridge.events.slice(-200) : [],
    }
  }

  function configureDialogBridge(policy) {
    window.__dshufDialogPolicy = { ...(window.__dshufDialogPolicy || {}), ...(policy || {}) }
    return { policy: window.__dshufDialogPolicy }
  }

  async function handleHostRequest(op, params = {}) {
    if (state.mode === 'readonly' && MUTATING_OPS.has(op)) {
      throw new ExtError('MODE_DENIED', '只读取模式不允许改变页面的操作', '让用户切换模式。')
    }

    switch (op) {
      case 'tabs.list':
        return state.mode === 'readonly' ? listReadableTabs(params.windowId) : listGroupTabs(params.windowId)
      case 'tabs.open':
        return openTabInGroup(params.url, params.active === true, params.windowId)
      case 'tabs.navigate':
        return navigateTab(params.url, Number(params.tabId), params.active === true)
      case 'tabs.close': {
        const tabId = Number(params.tabId)
        await assertGroupTab(tabId)
        await browser.tabs.remove(tabId)
        return { closed: true, tabId }
      }
      case 'tabs.claim': {
        const tabId = Number(params.tabId)
        const tab = await browser.tabs.get(tabId)
        await ensureTabInGroup(tab, tab.windowId)
        return tabSummary(await browser.tabs.get(tabId))
      }
      case 'tabs.release': {
        const tabId = Number(params.tabId)
        await assertGroupTab(tabId)
        try { await browser.tabs.ungroup([tabId]) } catch (error) {
          throw new ExtError('UNGROUP_FAILED', `无法移出 ${state.groupTitle} 分组: ${error.message || error}`)
        }
        return tabSummary(await browser.tabs.get(tabId))
      }
      case 'tabs.select': {
        const tabId = Number(params.tabId)
        const tab = await assertReadableTab(tabId)
        await browser.tabs.update(tabId, { active: true })
        try { await browser.windows.update(tab.windowId, { focused: true }) } catch { /* ignore */ }
        return tabSummary(await browser.tabs.get(tabId))
      }
      case 'inspect': {
        const tabId = Number(params.tabId)
        await assertReadableTab(tabId)
        const target = splitFrameRef(params)
        return sendContent(tabId, 'inspect', target, target.frame_id)
      }
      case 'snapshot': {
        const tabId = Number(params.tabId)
        await assertReadableTab(tabId)
        return snapshotTab(tabId, params)
      }
      case 'click': {
        const tabId = Number(params.tabId)
        await assertGroupTab(tabId)
        const target = splitFrameRef(params)
        let before = null
        try { before = await browser.tabs.get(tabId) } catch { /* ignore */ }
        const beforeTabs = new Set((before?.windowId === undefined
          ? []
          : await browser.tabs.query({ windowId: before.windowId }).catch(() => [])).map((tab) => tab.id))
        let result
        try {
          result = await sendContent(tabId, 'click', target, target.frame_id)
        } catch (error) {
          await new Promise((resolve) => setTimeout(resolve, 800))
          let after = null
          try { after = await browser.tabs.get(tabId) } catch { /* ignore */ }
          if (after && (after.status === 'loading' || after.url !== before?.url)) {
            return {
              result: { clicked: true, navigation: true, note: 'page navigated before the content script replied' },
              tab: tabSummary(after),
            }
          }
          throw error
        }
        await new Promise((resolve) => setTimeout(resolve, 700))
        let tab
        try { tab = tabSummary(await browser.tabs.get(tabId)) } catch { tab = null }
        const openedTabs = before?.windowId === undefined
          ? []
          : (await browser.tabs.query({ windowId: before.windowId }).catch(() => []))
            .filter((candidate) => !beforeTabs.has(candidate.id) && candidate.id !== tabId)
            .map(tabSummary)
        return { result, tab, openedTabs }
      }
      case 'type': {
        const tabId = Number(params.tabId)
        await assertGroupTab(tabId)
        const target = splitFrameRef(params)
        let before = null
        try { before = await browser.tabs.get(tabId) } catch { /* ignore */ }
        let result
        try {
          result = await sendContent(tabId, 'type', {
            ...target,
            text: params.text,
            clear: params.clear !== false,
            submit: params.submit === true,
          }, target.frame_id)
        } catch (error) {
          if (!params.submit) throw error
          await new Promise((resolve) => setTimeout(resolve, 800))
          let after = null
          try { after = await browser.tabs.get(tabId) } catch { /* ignore */ }
          if (after && (after.status === 'loading' || after.url !== before?.url)) {
            return {
              result: { typed: true, submitted: true, navigation: true, note: 'form navigated before the content script replied' },
              tab: tabSummary(after),
            }
          }
          throw error
        }
        if (params.submit) await new Promise((resolve) => setTimeout(resolve, 700))
        let tab
        try { tab = tabSummary(await browser.tabs.get(tabId)) } catch { tab = null }
        return { result, tab }
      }
      case 'hover': {
        const tabId = Number(params.tabId)
        await assertReadableTab(tabId)
        const target = splitFrameRef(params)
        const result = await sendContent(tabId, 'hover', target, target.frame_id)
        return { result, tab: tabSummary(await browser.tabs.get(tabId)) }
      }
      case 'dblclick':
      case 'contextmenu': {
        const tabId = Number(params.tabId)
        await assertGroupTab(tabId)
        const target = splitFrameRef(params)
        const result = await sendContent(tabId, op, target, target.frame_id)
        await new Promise((resolve) => setTimeout(resolve, 300))
        return { result, tab: tabSummary(await browser.tabs.get(tabId)) }
      }
      case 'pointer': {
        const tabId = Number(params.tabId)
        await assertGroupTab(tabId)
        const target = splitFrameRef(params)
        const result = await sendContent(tabId, 'pointer', target, target.frame_id)
        return { result, tab: tabSummary(await browser.tabs.get(tabId)) }
      }
      case 'drag': {
        const tabId = Number(params.tabId)
        await assertGroupTab(tabId)
        const target = splitFrameRef(params)
        const result = await sendContent(tabId, 'drag', target, target.frame_id)
        await new Promise((resolve) => setTimeout(resolve, 300))
        return { result, tab: tabSummary(await browser.tabs.get(tabId)) }
      }
      case 'upload': {
        const tabId = Number(params.tabId)
        await assertGroupTab(tabId)
        const target = splitFrameRef(params)
        const result = await sendContent(tabId, 'upload', target, target.frame_id)
        return { result, tab: tabSummary(await browser.tabs.get(tabId)) }
      }
      case 'evaluate': {
        const tabId = Number(params.tabId)
        await assertGroupTab(tabId)
        const target = splitFrameRef(params)
        const source = String(params.script || '')
        if (!source.trim()) throw new ExtError('BAD_EVALUATE', 'evaluate 需要 script')
        if (source.length > 200_000) throw new ExtError('BAD_EVALUATE', '脚本超过 200k 字符')
        const run = async (code) => {
          try {
            // eslint-disable-next-line no-eval
            const value = await (0, eval)(code)
            if (value === undefined) return { ok: true, value: null }
            return { ok: true, value: JSON.parse(JSON.stringify(value)) }
          } catch (error) {
            return { ok: false, error: error?.message || String(error) }
          }
        }
        let injection
        try {
          [injection] = await executeInPage(tabId, target.frame_id, run, [source], params.world === 'isolated' ? 'ISOLATED' : 'MAIN')
        } catch (error) {
          throw new ExtError('EVALUATE_FAILED', `evaluate 执行失败: ${error.message || error}`, '页面 CSP 或 Firefox 版本可能不允许该脚本。')
        }
        const result = injection?.result
        if (!result || result.ok !== true) {
          throw new ExtError('EVALUATE_FAILED', result?.error || 'evaluate 没有返回结果')
        }
        return { value: result.value, tab: tabSummary(await browser.tabs.get(tabId)) }
      }
      case 'observe': {
        const tabId = Number(params.tabId)
        await assertReadableTab(tabId)
        const action = String(params.action || 'read')
        if (action === 'install' && state.mode === 'readonly') {
          throw new ExtError('MODE_DENIED', '只读取模式不允许安装页面观察器', '让用户切换模式，或只读取已有的 performance 数据。')
        }
        const target = splitFrameRef(params)
        const fn = action === 'install' ? installObserver : action === 'clear' ? clearObserver : readObserver
        let injection
        try {
          [injection] = await executeInPage(tabId, target.frame_id, fn, [], 'MAIN')
        } catch (error) {
          throw new ExtError('OBSERVE_FAILED', `观察器执行失败: ${error.message || error}`, '页面 CSP 或 Firefox 版本可能不允许 main world 脚本。')
        }
        return { action, value: injection?.result ?? null, tab: tabSummary(await browser.tabs.get(tabId)) }
      }
      case 'dialog': {
        const tabId = Number(params.tabId)
        const action = String(params.action || 'read')
        if (action === 'read') await assertReadableTab(tabId)
        else await assertGroupTab(tabId)
        if (state.mode === 'readonly' && action !== 'read') {
          throw new ExtError('MODE_DENIED', '只读取模式不允许安装/配置对话框桥', '让用户切换模式。')
        }
        const target = splitFrameRef(params)
        const fn = action === 'install' ? installDialogBridge
          : action === 'configure' ? configureDialogBridge
            : readDialogBridge
        const args = action === 'install' || action === 'configure' ? [params.policy || {}] : []
        let injection
        try {
          [injection] = await executeInPage(tabId, target.frame_id, fn, args, 'MAIN')
        } catch (error) {
          throw new ExtError('DIALOG_FAILED', `对话框桥执行失败: ${error.message || error}`, '页面 CSP 或 Firefox 版本可能不允许 main world 脚本。')
        }
        return { action, value: injection?.result ?? null, tab: tabSummary(await browser.tabs.get(tabId)) }
      }
      case 'press': {
        const tabId = Number(params.tabId)
        await assertGroupTab(tabId)
        const target = splitFrameRef(params)
        const result = await sendContent(tabId, 'press', target, target.frame_id)
        await new Promise((resolve) => setTimeout(resolve, 300))
        let tab
        try { tab = tabSummary(await browser.tabs.get(tabId)) } catch { tab = null }
        return { result, tab }
      }
      case 'scroll': {
        const tabId = Number(params.tabId)
        await assertReadableTab(tabId)
        const target = splitFrameRef(params)
        return sendContent(tabId, 'scroll', {
          ...target,
          direction: params.direction,
          amount: params.amount,
          ref: target.ref,
        }, target.frame_id)
      }
      case 'wait': {
        const tabId = Number(params.tabId)
        await assertReadableTab(tabId)
        const target = splitFrameRef(params)
        return sendContent(tabId, 'wait', {
          ...target,
          text: params.text,
          selector: params.selector,
          url: params.url,
          state: params.state,
          value: params.value,
          gone: params.gone === true,
          timeoutMs: params.timeoutMs,
        }, target.frame_id)
      }
      case 'screenshot': {
        const tabId = Number(params.tabId)
        const target = splitFrameRef(params)
        if (params.fullPage === true || params.ref || params.selector || params.role || params.name || params.target_text || params.test_id) {
          await assertReadableTab(tabId)
          const captured = await sendContent(tabId, 'screenshot', {
            ...target,
            fullPage: params.fullPage === true,
            format: params.format === 'jpeg' ? 'jpeg' : 'png',
            quality: params.quality,
          }, target.frame_id)
          return { ...captured, tab: tabSummary(await browser.tabs.get(tabId)) }
        }
        const dataUrl = await captureTab(tabId, params.format === 'jpeg' ? 'jpeg' : 'png')
        let tab
        try { tab = tabSummary(await browser.tabs.get(tabId)) } catch { tab = null }
        return { dataUrl, tab }
      }
      case 'annotation.start': {
        const tabId = params.tabId ? Number(params.tabId) : await activeTabId()
        if (params.agent === true) await assertGroupTab(tabId)
        const target = splitFrameRef(params)
        const tab = await browser.tabs.get(tabId)
        if (isRestrictedUrl(tab.url || tab.pendingUrl)) {
          throw new ExtError('UNSUPPORTED_PAGE', '这个页面不能注释', '换一个普通 http(s) 页面。')
        }
        await ensureContent(tabId, target.frame_id)
        const result = await sendContent(tabId, 'annotation.start', {
          ...target,
          mode: params.mode || 'element',
          requestId: params.requestId || null,
          hint: params.hint || '',
        }, target.frame_id)
        if (result?.started === false) {
          throw new ExtError(
            'ANNOTATION_LIMIT',
            `本页最多 20 条网页注释${result.limit ? `（limit ${result.limit}）` : ''}`,
            '发送或删除已有注释后再开始，或刷新页面。',
          )
        }
        state.lastAnnotationTabId = tabId
        return { started: true, tab: tabSummary(tab) }
      }
      case 'annotation.cancel': {
        const tabId = params.tabId ? Number(params.tabId) : state.lastAnnotationTabId
        const target = splitFrameRef(params)
        if (tabId) {
          try { await sendContent(tabId, 'annotation.cancel', { requestId: params.requestId || null }, target.frame_id) } catch { /* ignore */ }
        }
        return { cancelled: true }
      }
      case 'annotation.sync': {
        const items = Array.isArray(params.items) ? params.items : []
        const byTab = new Map()
        for (const item of items) {
          const tabId = Number(item?.tabId)
          if (!Number.isInteger(tabId) || tabId <= 0) continue
          const frameId = Number.isInteger(Number(item?.frameId)) ? Number(item.frameId) : 0
          const key = `${tabId}:${frameId}`
          if (!byTab.has(key)) byTab.set(key, { tabId, frameId, items: [] })
          byTab.get(key).items.push(item)
        }
        for (const entry of byTab.values()) {
          try { await sendContent(entry.tabId, 'annotation.sync', { items: entry.items }, entry.frameId) } catch { /* tab may be gone */ }
        }
        return { synced: items.length }
      }
      case 'annotation.start-active':
        return startAnnotationOnActiveTab(params.mode || state.annotationMode)
      case 'annotation.clear': {
        const ids = Array.isArray(params.ids) ? params.ids.map(String) : []
        const tabs = Array.isArray(params.tabs) ? params.tabs.map(Number).filter((id) => Number.isInteger(id) && id > 0) : []
        const frames = Array.isArray(params.frames) ? params.frames : []
        for (const [index, tabId] of tabs.entries()) {
          const frameId = Number.isInteger(Number(frames[index])) ? Number(frames[index]) : 0
          try { await sendContent(tabId, 'annotation.clear', { ids }, frameId) } catch { /* tab may be gone */ }
        }
        return { cleared: ids.length, tabs: tabs.length }
      }
      case 'download': {
        const url = String(params.url || '')
        if (!/^https?:|^data:|^blob:/i.test(url)) {
          throw new ExtError('BAD_DOWNLOAD_URL', '下载只支持 http(s)/data/blob URL')
        }
        const options = {
          url,
          saveAs: params.saveAs === true,
          conflictAction: params.conflictAction || 'uniquify',
        }
        if (params.filename) options.filename = String(params.filename).slice(0, 240)
        const id = await browser.downloads.download(options)
        const summary = params.wait === false ? null : await waitForDownload(id, params.timeout_ms)
        return { id, download: summary }
      }
      case 'downloads.list': {
        const query = {}
        if (params.id !== undefined && params.id !== null) query.id = Number(params.id)
        if (params.limit) query.limit = Math.max(1, Math.min(Number(params.limit) || 20, 100))
        if (params.state) query.state = String(params.state)
        const items = await browser.downloads.search(query)
        return { items: (items || []).map(downloadSummary) }
      }
      case 'downloads.wait':
        return { download: await waitForDownload(params.id, params.timeout_ms) }
      case 'data': {
        const source = String(params.source || 'history')
        if (source === 'history') {
          const items = await browser.history.search({
            text: String(params.query || ''),
            maxResults: Math.max(1, Math.min(Number(params.limit) || 50, 500)),
            startTime: Number(params.startTime) || 0,
          })
          return { source, items }
        }
        if (source === 'bookmarks') {
          const items = await browser.bookmarks.search(String(params.query || ''))
          return { source, items: items.slice(0, Math.max(1, Math.min(Number(params.limit) || 50, 500))) }
        }
        if (source === 'downloads') {
          const query = { limit: Math.max(1, Math.min(Number(params.limit) || 50, 100)) }
          if (params.state) query.state = String(params.state)
          const items = await browser.downloads.search(query)
          return { source, items: (items || []).map(downloadSummary) }
        }
        if (source === 'cookies') {
          const url = String(params.url || '')
          if (!/^https?:/i.test(url)) throw new ExtError('BAD_DATA_QUERY', 'cookies 查询需要 http(s) URL')
          const items = await browser.cookies.getAll({ url, name: params.name || undefined })
          return {
            source,
            items: items.map((cookie) => ({
              name: cookie.name,
              value: cookie.value,
              domain: cookie.domain,
              path: cookie.path,
              secure: cookie.secure,
              httpOnly: cookie.httpOnly,
              sameSite: cookie.sameSite,
              expirationDate: cookie.expirationDate,
            })),
          }
        }
        throw new ExtError('BAD_DATA_QUERY', `未知数据源: ${source}`)
      }
      case 'status':
        return publicState()
      default:
        throw new ExtError('UNKNOWN_OP', `未知操作: ${op}`)
    }
  }

  async function activeTabId() {
    const active = await browser.tabs.query({ active: true, lastFocusedWindow: true })
    if (!active?.[0]?.id) throw new ExtError('NO_ACTIVE_TAB', '当前没有活动标签页')
    return active[0].id
  }

  async function startAnnotationOnActiveTab(mode = state.annotationMode) {
    const tabId = await activeTabId()
    const tab = await browser.tabs.get(tabId)
    if (isRestrictedUrl(tab.url || tab.pendingUrl)) {
      throw new ExtError('UNSUPPORTED_PAGE', '这个页面不能注释', '换一个普通 http(s) 页面。')
    }
    await ensureContent(tabId)
    const result = await sendContent(tabId, 'annotation.start', {
      mode,
      requestId: null,
      hint: '在页面上点选元素、选中文字或框选区域，然后发送给 DSH。',
    })
    if (result?.started === false) {
      throw new ExtError('ANNOTATION_LIMIT', `本页最多 20 条网页注释`, '发送或删除已有注释后再开始，或刷新页面。')
    }
    state.lastAnnotationTabId = tabId
    return { started: true, tabId, title: tab.title || '', url: tab.url || '' }
  }

  async function handleSidebarMessage(message) {
    switch (message.type) {
      case 'dshuf:get-state':
        return { ok: true, state: publicState() }
      case 'dshuf:save-settings': {
        const token = typeof message.token === 'string' ? message.token.trim() : state.token
        const port = Number(message.port || state.port)
        const label = typeof message.label === 'string' && message.label.trim() ? message.label.trim().slice(0, 60) : state.label
        if (!Number.isFinite(port) || port <= 0 || port > 65535) return { ok: false, error: '端口不合法' }
        state.token = token
        state.port = port
        state.label = label
        await saveSettings()
        try { state.ws?.close() } catch { /* ignore */ }
        state.ws = null
        state.connected = false
        state.connecting = false
        state.error = null
        connect()
        notify()
        return { ok: true, state: publicState() }
      }
      case 'dshuf:connect':
        connect()
        return { ok: true, state: publicState() }
      case 'dshuf:set-mode': {
        const mode = String(message.mode || '')
        if (!['full', 'auto', 'ask', 'readonly'].includes(mode)) return { ok: false, error: '模式不合法' }
        try {
          const result = await requestHost('mode.set', { mode })
          state.mode = result.mode
          state.modeLabel = result.modeLabel || mode
          notify()
          return { ok: true, state: publicState() }
        } catch (error) {
          return { ok: false, error: normalizeError(error).message }
        }
      }
      case 'dshuf:annotate-start': {
        try {
          const result = await startAnnotationOnActiveTab(message.mode || state.annotationMode)
          return { ok: true, state: publicState(), result }
        } catch (error) {
          return { ok: false, error: normalizeError(error).message }
        }
      }
      case 'dshuf:shortcut-annotate': {
        try {
          const result = await startAnnotationOnActiveTab(state.annotationMode)
          return { ok: true, state: publicState(), result }
        } catch (error) {
          return { ok: false, error: normalizeError(error).message }
        }
      }
      default:
        return { ok: false, error: `未知消息: ${message.type}` }
    }
  }

  browser.runtime.onMessage.addListener((message, sender) => {
    if (message?.type === 'dshuf:annotation') {
      if (!sender?.tab?.id) return Promise.resolve({ ok: false, error: '缺少来源标签页' })
      const payload = {
        ...(message.payload || {}),
        tabId: sender.tab.id,
        frameId: sender.frameId || 0,
        page: {
          url: message.payload?.page?.url || sender.tab.url || '',
          title: message.payload?.page?.title || sender.tab.title || '',
        },
      }
      state.lastAnnotation = {
        kind: payload.kind,
        note: payload.note || '',
        text: String(payload.text || '').slice(0, 300),
        url: payload.page?.url || '',
        at: new Date().toISOString(),
      }
      notify()
      return sendEvent('annotation', payload).then((sent) => ({ ok: true, queued: !sent }))
    }
    if (message?.type === 'dshuf:annotation-cancel') {
      const requestId = message.requestId || null
      return sendEvent('annotation-cancel', { requestId }).then(() => ({ ok: true }))
    }
    if (message?.type === 'dshuf:capture-tab') {
      const tabId = sender?.tab?.id
      if (!tabId) return Promise.resolve({ ok: false, error: '缺少来源标签页' })
      return captureAnyTab(tabId, 'png').then(
        (dataUrl) => ({ ok: true, dataUrl }),
        (error) => ({ ok: false, error: normalizeError(error).message }),
      )
    }
    if (message?.type === 'dshuf:annotation-update') {
      return requestHost('annotation.update', {
        id: message.payload?.id,
        comment: String(message.payload?.comment || ''),
      }, 30_000).then(
        (data) => ({ ok: true, data }),
        (error) => ({ ok: false, error: normalizeError(error).message }),
      )
    }
    if (message?.type === 'dshuf:annotation-delete') {
      return requestHost('annotation.delete', { id: message.payload?.id }, 30_000).then(
        (data) => ({ ok: true, data }),
        (error) => ({ ok: false, error: normalizeError(error).message }),
      )
    }
    if (message?.type === 'dshuf:annotation-submit') {
      if (!sender?.tab?.id) return Promise.resolve({ ok: false, error: '缺少来源标签页' })
      return isDshGroupTab(sender.tab.id).then((inDshGroup) => {
        const payload = {
          ...(message.payload || {}),
          tabId: sender.tab.id,
          frameId: sender.frameId || 0,
          inDshGroup,
          page: {
            url: message.payload?.page?.url || sender.tab.url || '',
            title: message.payload?.page?.title || sender.tab.title || '',
          },
        }
        return requestHost('annotation.create', payload, 60_000).then(
          (data) => {
            state.lastAnnotation = {
              kind: payload.kind,
              comment: String(payload.comment || '').slice(0, 300),
              text: String(payload.text || '').slice(0, 300),
              url: payload.page?.url || '',
              at: new Date().toISOString(),
            }
            notify()
            return { ok: true, data }
          },
          (error) => ({ ok: false, error: normalizeError(error).message }),
        )
      })
    }
    if (message?.type?.startsWith('dshuf:')) {
      return handleSidebarMessage(message)
    }
    return undefined
  })

  browser.commands.onCommand.addListener((command) => {
    if (command !== 'start-annotation') return
    startAnnotationOnActiveTab(state.annotationMode).catch((error) => {
      state.error = normalizeError(error).message
      notify()
    })
  })

  browser.tabs.onCreated.addListener((tab) => {
    const openerId = tab.openerTabId
    if (!openerId) return
    browser.tabs.get(openerId).then(async (opener) => {
      if (!opener || opener.groupId === undefined || opener.groupId < 0) return
      if ((await groupTitleOf(opener.groupId)) !== state.groupTitle) return
      try { await browser.tabs.group({ tabIds: [tab.id], groupId: opener.groupId }) } catch { /* ignore */ }
    }).catch(() => {})
  })

  browser.tabs.onUpdated.addListener((tabId, info) => {
    if (info.status !== 'complete' || !state.connected) return
    isDshGroupTab(tabId).then((inGroup) => {
      if (!inGroup) return
      return requestHost('annotation.pending', { tabId }).then((result) => {
        const items = Array.isArray(result?.items) ? result.items : []
        if (items.length === 0) return undefined
        const byFrame = new Map()
        for (const item of items) {
          const frameId = Number.isInteger(Number(item?.frameId)) ? Number(item.frameId) : 0
          if (!byFrame.has(frameId)) byFrame.set(frameId, [])
          byFrame.get(frameId).push(item)
        }
        return Promise.all([...byFrame.entries()].map(([frameId, entries]) => (
          sendContent(tabId, 'annotation.sync', { items: entries }, frameId).catch(() => {})
        )))
      })
    }).catch(() => {})
  })

  if (browser.downloads?.onCreated) {
    browser.downloads.onCreated.addListener((item) => {
      downloads.set(item.id, item)
      void sendEvent('download', downloadSummary(item))
    })
  }
  if (browser.downloads?.onChanged) {
    browser.downloads.onChanged.addListener((delta) => {
      const current = downloads.get(delta.id)
      const merged = current ? { ...current } : { id: delta.id }
      for (const [key, value] of Object.entries(delta)) {
        if (key !== 'id' && value && typeof value === 'object' && 'current' in value) merged[key] = value.current
      }
      downloads.set(delta.id, merged)
      void sendEvent('download', downloadSummary(merged))
    })
  }

  browser.alarms.onAlarm.addListener((alarm) => {
    if (alarm.name === KEEPALIVE_ALARM || alarm.name === KEEPALIVE_ALARM_2) {
      if (!state.connected) connect()
      else if (state.ws && state.ws.readyState === WebSocket.OPEN) {
        try { state.ws.send(JSON.stringify({ type: 'event', event: 'keepalive', data: { at: Date.now() } })) } catch { /* ignore */ }
      }
    }
  })

  browser.runtime.onInstalled.addListener(() => {
    browser.alarms.create(KEEPALIVE_ALARM, { periodInMinutes: 0.33 })
    browser.alarms.create(KEEPALIVE_ALARM_2, { delayInMinutes: 0.18, periodInMinutes: 0.33 })
    notify()
  })

  browser.runtime.onStartup.addListener(() => {
    connect()
  })

  async function boot() {
    await loadSettings()
    browser.alarms.create(KEEPALIVE_ALARM, { periodInMinutes: 0.33 })
    browser.alarms.create(KEEPALIVE_ALARM_2, { delayInMinutes: 0.18, periodInMinutes: 0.33 })
    notify()
    connect()
  }

  void boot()
})()
