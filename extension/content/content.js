(() => {
  'use strict'
  if (globalThis.__dshufContentLoaded) return
  globalThis.__dshufContentLoaded = true

  const ANNO_HOST_ID = '__dshuf_anno_host'
  const SENSITIVE_FIELD = /(password|passwd|pwd|otp|one[-_ ]?time|verification|captcha|token|secret|cvv|cvc|card[-_ ]?number|credit[-_ ]?card|安全码|验证码|密码|口令|信用卡|卡号)/i
  const CAPTCHA_HINT = /(captcha|recaptcha|hcaptcha|turnstile|verify you are human|验证码|人机验证|安全验证)/i
  const INTERACTIVE_ROLES = new Set([
    'button', 'link', 'textbox', 'searchbox', 'combobox', 'checkbox', 'radio',
    'slider', 'spinbutton', 'menuitem', 'menuitemcheckbox', 'menuitemradio',
    'option', 'tab', 'switch', 'treeitem', 'gridcell',
  ])

  let refs = new Map()
  let nextRef = 0
  let snapshotSeq = 0
  let anno = null
  let annoHost = null
  const annoMarkers = new Map()

  const MAX_SNAPSHOT_ELEMENTS = 5000
  const MAX_VISITED_NODES = 100_000
  const MAX_DOM_DEPTH = 200
  const MAX_CLICKABLE_CANDIDATES = 500

  class PageError extends Error {
    constructor(code, message, next = '') {
      super(message)
      this.name = 'PageError'
      this.code = code
      this.next = next
    }
  }

  function normalizeError(error) {
    if (error instanceof PageError) return { code: error.code, message: error.message, next: error.next }
    return { code: error?.code || 'PAGE_ERROR', message: error?.message || String(error), next: error?.next || '' }
  }

  function collapse(value, max = 200) {
    return String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max)
  }

  function textInfo(value, max) {
    const full = String(value ?? '').replace(/\s+/g, ' ').trim()
    const text = full.slice(0, max)
    return { text, textTruncated: full.length > text.length, textLength: full.length }
  }

  function roleOf(element) {
    const explicit = element.getAttribute?.('role')
    if (explicit) return explicit.trim().toLowerCase()
    const tag = element.tagName?.toLowerCase()
    if (tag === 'a') return 'link'
    if (tag === 'button') return 'button'
    if (tag === 'select') return 'combobox'
    if (tag === 'textarea') return 'textbox'
    if (tag === 'summary') return 'button'
    if (tag === 'img') return 'img'
    if (/^h[1-6]$/.test(tag)) return 'heading'
    if (tag === 'ul' || tag === 'ol') return 'list'
    if (tag === 'li') return 'listitem'
    if (tag === 'table') return 'table'
    if (tag === 'tr') return 'row'
    if (tag === 'td' || tag === 'th') return 'cell'
    if (tag === 'nav') return 'navigation'
    if (tag === 'main') return 'main'
    if (tag === 'form') return 'form'
    if (tag === 'input') {
      const type = String(element.type || 'text').toLowerCase()
      if (type === 'checkbox') return 'checkbox'
      if (type === 'radio') return 'radio'
      if (type === 'range') return 'slider'
      if (type === 'number') return 'spinbutton'
      if (type === 'search') return 'searchbox'
      if (type === 'submit' || type === 'button' || type === 'reset' || type === 'file') return 'button'
      return 'textbox'
    }
    if (element.isContentEditable) return 'textbox'
    return ''
  }

  function isInteractive(element) {
    const tag = element.tagName?.toLowerCase()
    if (!tag || ['html', 'body', 'script', 'style', 'noscript', 'meta', 'link'].includes(tag)) return false
    const role = roleOf(element)
    if (INTERACTIVE_ROLES.has(role)) return true
    if (tag === 'input' || tag === 'textarea' || tag === 'select' || tag === 'button' || tag === 'summary') return true
    if (tag === 'a' && element.hasAttribute('href')) return true
    if (element.isContentEditable) return true
    if (element.hasAttribute('tabindex') && Number(element.getAttribute('tabindex')) >= 0) return true
    if (element.hasAttribute('onclick') || element.onclick || element.hasAttribute('onmousedown')) return true
    if (element.hasAttribute('aria-haspopup')) return true
    return false
  }

  function isVisible(element) {
    if (!(element instanceof Element) || !element.isConnected) return false
    try {
      const style = getComputedStyle(element)
      if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') return false
      if (element.checkVisibility) {
        if (!element.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return false
      }
      const rect = element.getBoundingClientRect()
      if (rect.width <= 0 || rect.height <= 0) return false
      return true
    } catch {
      return false
    }
  }

  function nameOf(element) {
    const ariaLabel = element.getAttribute?.('aria-label')
    if (ariaLabel && ariaLabel.trim()) return collapse(ariaLabel, 160)
    const labelledBy = element.getAttribute?.('aria-labelledby')
    if (labelledBy) {
      const label = labelledBy.split(/\s+/).map((id) => document.getElementById(id)?.textContent || '').join(' ')
      if (label.trim()) return collapse(label, 160)
    }
    if (element.labels?.length) {
      const label = collapse(element.labels[0].textContent, 160)
      if (label) return label
    }
    const placeholder = element.getAttribute?.('placeholder')
    if (placeholder && placeholder.trim()) return collapse(placeholder, 160)
    const title = element.getAttribute?.('title')
    if (title && title.trim()) return collapse(title, 160)
    const alt = element.getAttribute?.('alt')
    if (alt && alt.trim()) return collapse(alt, 160)
    if (element.tagName === 'INPUT' && ['button', 'submit', 'reset'].includes(String(element.type).toLowerCase())) {
      const value = collapse(element.value, 160)
      if (value) return value
    }
    const text = collapse(element.innerText || element.textContent || '', 160)
    return text
  }

  function isSensitiveElement(element) {
    if (!element) return false
    if (String(element.type || '').toLowerCase() === 'password') return true
    return SENSITIVE_FIELD.test(`${element.name || ''} ${element.id || ''} ${element.getAttribute?.('placeholder') || ''} ${element.getAttribute?.('autocomplete') || ''}`)
  }

  function descriptorFor(element) {
    if (!(element instanceof Element)) return null
    const rect = element.getBoundingClientRect()
    return {
      tag: element.tagName.toLowerCase(),
      role: roleOf(element) || element.tagName.toLowerCase(),
      name: nameOf(element),
      type: String(element.type || '').toLowerCase(),
      id: element.id || '',
      nameAttr: element.getAttribute?.('name') || '',
      placeholder: element.getAttribute?.('placeholder') || '',
      autocomplete: element.getAttribute?.('autocomplete') || '',
      href: element.tagName === 'A' ? String(element.href || '').slice(0, 600) : '',
      disabled: element.disabled === true || element.getAttribute?.('aria-disabled') === 'true',
      required: element.required === true || element.getAttribute?.('aria-required') === 'true',
      readOnly: element.readOnly === true,
      inForm: Boolean(element.form),
      formAction: element.form?.action ? String(element.form.action).slice(0, 600) : '',
      contentEditable: element.isContentEditable === true,
      sensitive: isSensitiveElement(element),
      rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
    }
  }

  function inViewport(rect) {
    return rect.bottom > 0 && rect.right > 0 && rect.top < innerHeight && rect.left < innerWidth
  }

  function ariaState(element) {
    const attr = (name) => element.getAttribute?.(name)
    const bool = (name) => {
      const value = attr(name)
      return value === null || value === undefined ? undefined : value === 'true'
    }
    const number = (name) => {
      const raw = attr(name)
      if (raw === null || raw === undefined || raw === '') return undefined
      const value = Number(raw)
      return Number.isFinite(value) ? value : undefined
    }
    return {
      checked: element.checked === true || bool('aria-checked') === true || undefined,
      selected: bool('aria-selected') === true || undefined,
      expanded: bool('aria-expanded'),
      pressed: bool('aria-pressed'),
      disabled: element.disabled === true || bool('aria-disabled') === true || undefined,
      required: element.required === true || bool('aria-required') === true || undefined,
      readOnly: element.readOnly === true || bool('aria-readonly') === true || undefined,
      level: number('aria-level'),
      valueNow: number('aria-valuenow'),
      valueMin: number('aria-valuemin'),
      valueMax: number('aria-valuemax'),
      current: attr('aria-current') || undefined,
    }
  }

  function isClickableCandidate(element) {
    if (!(element instanceof Element)) return false
    if (isInteractive(element)) return false
    if (['html', 'body', 'script', 'style', 'noscript', 'meta', 'link'].includes(element.tagName.toLowerCase())) return false
    let style
    try { style = getComputedStyle(element) } catch { return false }
    if (style.cursor !== 'pointer') return false
    const text = collapse(element.innerText || element.textContent || '', 120)
    return Boolean(text || element.getAttribute('aria-label') || element.getAttribute('title') || element.getAttribute('data-testid'))
  }

  function addElement(element, elements, seen, kind = 'interactive') {
    if (seen.has(element)) return
    seen.add(element)
    if (!isVisible(element)) return
    const rect = element.getBoundingClientRect()
    const ref = `e${++nextRef}`
    refs.set(ref, element)
    const descriptor = descriptorFor(element)
    const aria = ariaState(element)
    const item = {
      ref,
      kind,
      tag: descriptor.tag,
      role: descriptor.role,
      name: descriptor.name,
      type: descriptor.type || undefined,
      checked: aria.checked,
      selected: aria.selected,
      expanded: aria.expanded,
      pressed: aria.pressed,
      disabled: aria.disabled ?? descriptor.disabled,
      required: aria.required ?? descriptor.required,
      readOnly: aria.readOnly ?? descriptor.readOnly,
      level: aria.level,
      valueNow: aria.valueNow,
      valueMin: aria.valueMin,
      valueMax: aria.valueMax,
      current: aria.current,
      sensitive: descriptor.sensitive || undefined,
      placeholder: descriptor.placeholder || undefined,
      href: descriptor.href || undefined,
      inViewport: inViewport(rect),
      rect: { x: Math.round(rect.x), y: Math.round(rect.y), width: Math.round(rect.width), height: Math.round(rect.height) },
    }
    if (element.tagName === 'INPUT' || element.tagName === 'TEXTAREA') {
      item.value = descriptor.sensitive ? '••••' : String(element.value || '').slice(0, 300)
    } else if (element.tagName === 'SELECT') {
      item.value = descriptor.sensitive ? '••••' : String(element.value || '').slice(0, 300)
      item.multiple = element.multiple === true
      item.options = [...element.options].slice(0, 100).map((option) => ({
        value: String(option.value).slice(0, 200),
        label: collapse(option.textContent, 200),
        selected: option.selected === true,
        disabled: option.disabled === true,
      }))
    }
    elements.push(item)
  }

  function walk(root, elements, seen, stats, depth = 0, options = {}) {
    if (!root || depth > MAX_DOM_DEPTH || stats.visited > MAX_VISITED_NODES || elements.length >= MAX_SNAPSHOT_ELEMENTS) return
    const children = []
    if (root instanceof Element) children.push(root)
    else if (root.children) children.push(...root.children)
    for (const element of children) {
      stats.visited += 1
      if (element.id === ANNO_HOST_ID) continue
      if (isInteractive(element)) {
        stats.interactiveTotal += 1
        addElement(element, elements, seen)
      } else if (options.clickables && stats.visited < 20_000 && stats.clickableTotal < MAX_CLICKABLE_CANDIDATES && isClickableCandidate(element)) {
        stats.clickableTotal += 1
        addElement(element, options.clickables, seen, 'clickable')
      }
      for (const child of element.children) walk(child, elements, seen, stats, depth + 1, options)
      if (element.shadowRoot) {
        for (const child of element.shadowRoot.children) walk(child, elements, seen, stats, depth + 1, options)
      }
    }
  }

  function collectDialogs() {
    const result = []
    const candidates = document.querySelectorAll('[role="dialog"],[role="alertdialog"],dialog[open]')
    for (const element of candidates) {
      if (!isVisible(element)) continue
      result.push({
        role: element.getAttribute('role') || 'dialog',
        name: nameOf(element),
        text: collapse(element.innerText || element.textContent || '', 500),
      })
      if (result.length >= 5) break
    }
    return result
  }

  function collectFrames() {
    const frames = []
    for (const frame of document.querySelectorAll('iframe,frame')) {
      const src = frame.getAttribute('src') || ''
      const title = frame.getAttribute('title') || ''
      const srcdoc = frame.getAttribute('srcdoc') || ''
      if (!src && !title && !srcdoc) continue
      frames.push({
        src: src.slice(0, 600),
        title: title.slice(0, 200),
        name: frame.getAttribute('name') || '',
        srcdoc: srcdoc ? true : undefined,
      })
      if (frames.length >= 20) break
    }
    return frames
  }

  function collectShadowText(root, output, depth = 0) {
    if (!root || depth > 20) return
    for (const element of root.querySelectorAll('*')) {
      if (!element.shadowRoot) continue
      const text = collapse(element.shadowRoot.textContent || '', 4000)
      if (text) output.push(text)
      collectShadowText(element.shadowRoot, output, depth + 1)
    }
  }

  function collectStructured() {
    const visible = (element) => {
      try { return isVisible(element) } catch { return false }
    }
    const headings = []
    for (const element of document.querySelectorAll('h1,h2,h3,h4,h5,h6')) {
      if (!visible(element)) continue
      headings.push({
        level: Number(element.tagName.slice(1)),
        text: collapse(element.innerText || element.textContent || '', 300),
      })
      if (headings.length >= 100) break
    }
    const tables = []
    for (const table of document.querySelectorAll('table')) {
      if (!visible(table)) continue
      const rows = []
      for (const row of table.rows) {
        const cells = []
        for (const cell of row.cells) cells.push(collapse(cell.innerText || cell.textContent || '', 300))
        rows.push(cells)
        if (rows.length >= 50) break
      }
      tables.push({ caption: collapse(table.caption?.innerText || '', 300), rows })
      if (tables.length >= 10) break
    }
    const lists = []
    for (const list of document.querySelectorAll('ul,ol')) {
      if (!visible(list)) continue
      const items = []
      for (const item of list.children) {
        if (item.tagName !== 'LI') continue
        items.push(collapse(item.innerText || item.textContent || '', 300))
        if (items.length >= 50) break
      }
      if (items.length > 0) lists.push({ ordered: list.tagName === 'OL', items })
      if (lists.length >= 10) break
    }
    const forms = []
    for (const form of document.forms) {
      forms.push({
        action: String(form.action || '').slice(0, 500),
        method: String(form.method || 'get').toLowerCase(),
        fields: [...form.elements].slice(0, 50).map((field) => ({
          name: String(field.name || '').slice(0, 120),
          type: String(field.type || field.tagName || '').toLowerCase(),
        })),
      })
      if (forms.length >= 10) break
    }
    return { headings, tables, lists, forms }
  }

  function detectCaptcha(text) {
    const clues = []
    for (const element of document.querySelectorAll('iframe[src],img[src]')) {
      const src = String(element.getAttribute('src') || '')
      if (CAPTCHA_HINT.test(src)) clues.push(src.slice(0, 160))
      if (clues.length >= 4) break
    }
    if (CAPTCHA_HINT.test(text.slice(0, 20_000))) clues.push('page text mentions verification')
    return { detected: clues.length > 0, clues: [...new Set(clues)].slice(0, 5) }
  }

  function buildSnapshot(params = {}) {
    refs = new Map()
    nextRef = 0
    snapshotSeq += 1
    const elements = []
    const clickables = []
    const seen = new Set()
    const stats = { visited: 0, interactiveTotal: 0, clickableTotal: 0 }
    walk(document.documentElement, elements, seen, stats, 0, { clickables })
    const text = String(document.body?.innerText || document.documentElement?.innerText || '')
      .replace(/\u00a0/g, ' ')
      .replace(/[ \t]+/g, ' ')
      .replace(/\n[ \t]+/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim()
    const shadowText = []
    collectShadowText(document, shadowText)
    const textOffset = Math.max(0, Number(params.textOffset) || 0)
    const limit = Math.max(1000, Math.min(Number(params.maxChars) || 20_000, 50_000))
    const textSlice = text.slice(textOffset, textOffset + limit)
    const nextTextOffset = textOffset + textSlice.length
    const elementOffset = Math.max(0, Number(params.elementOffset) || 0)
    const elementLimit = Math.max(1, Math.min(Number(params.elementLimit) || 250, 1000))
    const visibleElements = params.includeClickables === false ? elements : [...elements, ...clickables]
    const elementsSlice = visibleElements.slice(elementOffset, elementOffset + elementLimit)
    const structured = collectStructured()
    const active = document.activeElement
    let focused = null
    if (active && active instanceof Element) {
      let activeRef = null
      for (const [ref, element] of refs) {
        if (element === active) { activeRef = ref; break }
      }
      focused = {
        ref: activeRef,
        tag: active.tagName.toLowerCase(),
        role: roleOf(active) || active.tagName.toLowerCase(),
        name: nameOf(active),
      }
    }
    const selection = window.getSelection()?.toString() || ''
    return {
      url: location.href,
      title: document.title,
      readyState: document.readyState,
      revision: `${Date.now()}-${snapshotSeq}`,
      scroll: {
        x: window.scrollX,
        y: window.scrollY,
        height: Math.max(document.documentElement?.scrollHeight || 0, document.body?.scrollHeight || 0),
        viewportWidth: innerWidth,
        viewportHeight: innerHeight,
        container: scrollDescriptor(pageScroller()),
      },
      focused,
      selection: selection.slice(0, 500),
      elements: elementsSlice,
      interactiveTotal: stats.interactiveTotal,
      clickableTotal: stats.clickableTotal,
      elementOffset,
      elementLimit,
      nextElementOffset: elementOffset + elementsSlice.length,
      hasMoreElements: elementOffset + elementsSlice.length < visibleElements.length,
      text: textSlice,
      textOffset,
      textTotal: text.length,
      textMax: limit,
      nextTextOffset,
      hasMoreText: nextTextOffset < text.length,
      textTruncated: nextTextOffset < text.length,
      shadowText: shadowText.join('\n').slice(0, 20_000),
      headings: structured.headings,
      tables: structured.tables,
      lists: structured.lists,
      forms: structured.forms,
      dialogs: collectDialogs(),
      captcha: detectCaptcha(text),
      frames: collectFrames(),
    }
  }

  function resolveRef(ref) {
    const element = refs.get(String(ref))
    if (!element || !element.isConnected) {
      throw new PageError('STALE_REF', `元素引用 ${ref} 已失效`, '重新调用 browser_read 获取新的 ref。')
    }
    return element
  }

  function deepQueryAll(selector, root = document) {
    const output = []
    const walk = (node) => {
      if (output.length >= 20_000) return
      try {
        for (const element of node.querySelectorAll(selector)) output.push(element)
      } catch (error) {
        throw new PageError('BAD_SELECTOR', `CSS selector 无效: ${selector}`, '检查选择器后重试。')
      }
      for (const element of node.querySelectorAll('*')) {
        if (output.length >= 20_000) return
        if (element.shadowRoot) walk(element.shadowRoot)
      }
    }
    walk(root)
    return output
  }

  function labelOf(element) {
    try {
      if (element.labels?.length) return collapse(element.labels[0].innerText || element.labels[0].textContent || '', 300)
      const label = element.closest?.('label')
      if (label) return collapse(label.innerText || label.textContent || '', 300)
    } catch { /* ignore */ }
    return ''
  }

  function matchesLocator(element, locator) {
    if (!(element instanceof Element) || !element.isConnected) return false
    const exact = locator.exact === true
    const compare = (left, right) => {
      if (right === undefined || right === null || right === '') return true
      const a = String(left || '')
      const b = String(right)
      return exact ? a === b : a.includes(b)
    }
    if (locator.role && roleOf(element) !== String(locator.role).toLowerCase()) return false
    if (locator.name && !compare(nameOf(element), locator.name)) return false
    if (locator.label && !compare(labelOf(element), locator.label)) return false
    if (locator.placeholder && !compare(element.getAttribute?.('placeholder') || '', locator.placeholder)) return false
    if (locator.test_id) {
      const value = element.getAttribute?.('data-testid') || element.getAttribute?.('data-test') ||
        element.getAttribute?.('data-qa') || element.getAttribute?.('data-cy') || ''
      if (!compare(value, locator.test_id)) return false
    }
    if (locator.target_text) {
      const value = element.innerText || element.textContent || ''
      if (!compare(value, locator.target_text)) return false
    }
    return true
  }

  function findTargets(locator) {
    const candidates = locator.selector ? deepQueryAll(locator.selector) : deepQueryAll('*')
    const output = []
    for (const element of candidates) {
      if (!matchesLocator(element, locator)) continue
      if (!isVisible(element)) continue
      output.push(element)
      if (output.length >= 200) break
    }
    return output
  }

  async function waitForTarget(locator, timeoutMs = 5000) {
    const limit = Math.max(100, Math.min(Number(timeoutMs) || 5000, 30_000))
    const start = Date.now()
    while (Date.now() - start <= limit) {
      const targets = findTargets(locator)
      const index = Math.max(0, Number(locator.index) || 0)
      if (targets[index]) return targets[index]
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
    throw new PageError(
      'TARGET_NOT_FOUND',
      `在 ${limit}ms 内没有找到目标元素${locator.selector ? `: ${locator.selector}` : ''}`,
      '先 browser_read 查看页面，或换一个 selector/role/name。',
    )
  }

  async function resolveActionTarget(params = {}) {
    if (params.ref) return resolveRef(params.ref)
    const locator = {
      selector: params.selector,
      role: params.role,
      name: params.name,
      label: params.label,
      placeholder: params.placeholder,
      test_id: params.test_id,
      target_text: params.target_text,
      index: params.index,
      exact: params.exact,
    }
    if (!locator.selector && !locator.role && !locator.name && !locator.label && !locator.placeholder && !locator.test_id && !locator.target_text) {
      throw new PageError('TARGET_REQUIRED', '需要 ref 或 selector/role/name/label/placeholder/test_id/target_text 之一', '先 browser_read 获取 ref，或提供定位条件。')
    }
    return waitForTarget(locator, params.timeout_ms)
  }

  function isCoveredByOverlay(element, top) {
    if (!top) return false
    if (top === element || element.contains(top)) return false
    let node = top
    for (let depth = 0; node && depth < 6; depth += 1) {
      if (node === element) return false
      if (node.shadowRoot?.contains(element)) return false
      node = node.parentNode || (node.getRootNode?.()?.host) || null
    }
    return true
  }

  function checkHit(element) {
    const rect = element.getBoundingClientRect()
    const x = Math.min(Math.max(rect.left + rect.width / 2, 0), innerWidth - 1)
    const y = Math.min(Math.max(rect.top + rect.height / 2, 0), innerHeight - 1)
    const top = document.elementFromPoint(x, y)
    if (isCoveredByOverlay(element, top)) {
      throw new PageError(
        'COVERED',
        `目标被其他元素遮挡: ${top?.tagName?.toLowerCase() || 'unknown'} ${nameOf(top) ? JSON.stringify(nameOf(top)) : ''}`,
        '先关闭遮罩/对话框，或重新读取页面找可点击的元素。',
      )
    }
    return { x, y }
  }

  function modifierState(modifiers = []) {
    const list = Array.isArray(modifiers) ? modifiers.map((value) => String(value).toLowerCase()) : []
    return {
      altKey: list.includes('alt'),
      ctrlKey: list.includes('control') || list.includes('ctrl'),
      metaKey: list.includes('meta') || list.includes('cmd') || list.includes('command'),
      shiftKey: list.includes('shift'),
    }
  }

  function dispatchMouse(element, type, point, options = {}) {
    const init = {
      bubbles: type !== 'mouseenter' && type !== 'mouseleave',
      cancelable: true,
      composed: true,
      view: window,
      clientX: point.x,
      clientY: point.y,
      screenX: point.x,
      screenY: point.y,
      button: options.button || 0,
      buttons: options.buttons ?? (type.endsWith('down') ? 1 : 0),
      ...modifierState(options.modifiers),
    }
    if (typeof PointerEvent === 'function' && type.startsWith('pointer')) {
      return element.dispatchEvent(new PointerEvent(type, {
        ...init,
        pointerId: 1,
        pointerType: 'mouse',
        isPrimary: true,
      }))
    }
    return element.dispatchEvent(new MouseEvent(type, init))
  }

  function dispatchClick(element, point, options = {}) {
    const button = Number(options.button) || 0
    dispatchMouse(element, 'pointerover', point, options)
    dispatchMouse(element, 'mouseover', point, options)
    dispatchMouse(element, 'pointermove', point, options)
    dispatchMouse(element, 'mousemove', point, options)
    dispatchMouse(element, 'pointerdown', point, { ...options, buttons: 1 })
    dispatchMouse(element, 'mousedown', point, { ...options, buttons: 1 })
    dispatchMouse(element, 'pointerup', point, { ...options, buttons: 0 })
    dispatchMouse(element, 'mouseup', point, { ...options, buttons: 0 })
    if (button === 2) {
      dispatchMouse(element, 'contextmenu', point, options)
      return
    }
    if (button === 1) {
      dispatchMouse(element, 'auxclick', point, options)
      return
    }
    try { element.click() } catch { /* ignore */ }
    if (options.clickCount === 2) {
      dispatchMouse(element, 'pointerdown', point, { ...options, buttons: 1 })
      dispatchMouse(element, 'mousedown', point, { ...options, buttons: 1 })
      dispatchMouse(element, 'pointerup', point, { ...options, buttons: 0 })
      dispatchMouse(element, 'mouseup', point, { ...options, buttons: 0 })
      try { element.click() } catch { /* ignore */ }
      dispatchMouse(element, 'dblclick', point, options)
    }
  }

  function eventSummary(element) {
    const descriptor = descriptorFor(element)
    return {
      descriptor,
      tag: descriptor.tag,
      role: descriptor.role,
      name: descriptor.name,
      url: location.href,
      title: document.title,
      revision: `${Date.now()}-${snapshotSeq}`,
    }
  }

  async function clickElement(params = {}) {
    let element = null
    const button = params.button === 'right' || params.button === 2 ? 2
      : (params.button === 'middle' || params.button === 1 ? 1 : 0)
    if (params.page_x !== undefined || params.page_y !== undefined) {
      const x = Math.max(0, Math.min(Number(params.page_x) || 0, innerWidth - 1))
      const y = Math.max(0, Math.min(Number(params.page_y) || 0, innerHeight - 1))
      element = document.elementFromPoint(x, y) || document.body
      return clickAt(element, { x, y }, { ...params, button })
    }
    element = await resolveActionTarget(params)
    const descriptor = descriptorFor(element)
    if (descriptor.disabled) throw new PageError('DISABLED', '元素已禁用', '换一个可用元素。')
    if (String(element.type || '').toLowerCase() === 'file') {
      throw new PageError('UNSUPPORTED', '文件上传输入框不能通过点击操作', '使用 browser_upload 上传文件。')
    }
    element.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' })
    if (!isVisible(element)) throw new PageError('NOT_VISIBLE', '元素不可见', '重新读取页面，选择可见元素。')
    try { element.focus({ preventScroll: true }) } catch { try { element.focus() } catch { /* ignore */ } }
    if (params.x !== undefined || params.y !== undefined) {
      const rect = element.getBoundingClientRect()
      const point = {
        x: rect.left + (Number(params.x) || 0),
        y: rect.top + (Number(params.y) || 0),
      }
      return clickAt(element, point, { ...params, button })
    }
    const point = params.force ? centerOf(element) : checkHit(element)
    return clickAt(element, point, { ...params, button })
  }

  function centerOf(element) {
    const rect = element.getBoundingClientRect()
    return {
      x: Math.min(Math.max(rect.left + rect.width / 2, 0), innerWidth - 1),
      y: Math.min(Math.max(rect.top + rect.height / 2, 0), innerHeight - 1),
    }
  }

  function clickAt(element, point, options = {}) {
    dispatchClick(element, point, options)
    return eventSummary(element)
  }

  async function hoverElement(params = {}) {
    const element = await resolveActionTarget(params)
    element.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' })
    const point = centerOf(element)
    dispatchMouse(element, 'pointerover', point, params)
    dispatchMouse(element, 'mouseover', point, params)
    dispatchMouse(element, 'pointerenter', point, { ...params, buttons: 0 })
    dispatchMouse(element, 'mouseenter', point, { ...params, buttons: 0 })
    dispatchMouse(element, 'pointermove', point, params)
    dispatchMouse(element, 'mousemove', point, params)
    return { ...eventSummary(element), hovered: true }
  }

  async function pointerAction(params = {}) {
    const action = String(params.action || 'move')
    let element = null
    let point = null
    if (params.page_x !== undefined || params.page_y !== undefined) {
      const x = Math.max(0, Math.min(Number(params.page_x) || 0, innerWidth - 1))
      const y = Math.max(0, Math.min(Number(params.page_y) || 0, innerHeight - 1))
      point = { x, y }
      element = document.elementFromPoint(x, y) || document.body
    } else {
      element = await resolveActionTarget(params)
      point = centerOf(element)
    }
    const options = { button: params.button || 0, modifiers: params.modifiers }
    if (action === 'move') {
      dispatchMouse(element, 'pointermove', point, options)
      dispatchMouse(element, 'mousemove', point, options)
    } else if (action === 'down') {
      dispatchMouse(element, 'pointerdown', point, { ...options, buttons: 1 })
      dispatchMouse(element, 'mousedown', point, { ...options, buttons: 1 })
    } else if (action === 'up') {
      dispatchMouse(element, 'pointerup', point, { ...options, buttons: 0 })
      dispatchMouse(element, 'mouseup', point, { ...options, buttons: 0 })
    } else {
      throw new PageError('BAD_POINTER_ACTION', `不支持的指针动作: ${action}`, '使用 move/down/up。')
    }
    return { ...eventSummary(element), x: point.x, y: point.y, action }
  }

  async function dragElement(params = {}) {
    const source = await resolveActionTarget({
      ref: params.source_ref || params.ref,
      selector: params.source_selector || params.selector,
      role: params.source_role || params.role,
      name: params.source_name || params.name,
      label: params.source_label || params.label,
      placeholder: params.source_placeholder || params.placeholder,
      test_id: params.source_test_id || params.test_id,
      target_text: params.source_text,
      index: params.source_index || params.index,
      timeout_ms: params.timeout_ms,
    })
    const targetParams = {
      selector: params.target_selector,
      role: params.target_role,
      name: params.target_name,
      label: params.target_label,
      placeholder: params.target_placeholder,
      test_id: params.target_test_id,
      target_text: params.target_text,
      index: params.target_index,
      timeout_ms: params.timeout_ms,
    }
    let target
    if (params.target_page_x !== undefined || params.target_page_y !== undefined) {
      target = document.elementFromPoint(
        Math.max(0, Math.min(Number(params.target_page_x) || 0, innerWidth - 1)),
        Math.max(0, Math.min(Number(params.target_page_y) || 0, innerHeight - 1)),
      ) || document.body
    } else {
      target = await resolveActionTarget(targetParams)
    }
    const data = new DataTransfer()
    if (params.data) data.setData('text/plain', String(params.data).slice(0, 100_000))
    const sourcePoint = centerOf(source)
    const targetPoint = centerOf(target)
    const dragInit = {
      bubbles: true,
      cancelable: true,
      composed: true,
      view: window,
      clientX: sourcePoint.x,
      clientY: sourcePoint.y,
      dataTransfer: data,
    }
    source.dispatchEvent(new DragEvent('dragstart', dragInit))
    target.dispatchEvent(new DragEvent('dragenter', { ...dragInit, clientX: targetPoint.x, clientY: targetPoint.y }))
    target.dispatchEvent(new DragEvent('dragover', { ...dragInit, clientX: targetPoint.x, clientY: targetPoint.y }))
    target.dispatchEvent(new DragEvent('drop', { ...dragInit, clientX: targetPoint.x, clientY: targetPoint.y }))
    source.dispatchEvent(new DragEvent('dragend', dragInit))
    return {
      dragged: true,
      source: descriptorFor(source),
      target: descriptorFor(target),
      data: params.data ? String(params.data).slice(0, 200) : undefined,
      url: location.href,
      title: document.title,
    }
  }

  function base64ToBytes(value) {
    const binary = atob(String(value || ''))
    const bytes = new Uint8Array(binary.length)
    for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index)
    return bytes
  }

  async function uploadFiles(params = {}) {
    const element = await resolveActionTarget(params)
    const files = Array.isArray(params.files) ? params.files : []
    if (files.length === 0) throw new PageError('BAD_UPLOAD', '没有要上传的文件')
    const transfer = new DataTransfer()
    for (const item of files) {
      const bytes = base64ToBytes(item.data)
      const file = new File([bytes], String(item.name || 'upload.bin'), {
        type: String(item.type || 'application/octet-stream'),
        lastModified: Date.now(),
      })
      transfer.items.add(file)
    }
    if (element instanceof HTMLInputElement && String(element.type).toLowerCase() === 'file') {
      element.files = transfer.files
      element.dispatchEvent(new Event('input', { bubbles: true }))
      element.dispatchEvent(new Event('change', { bubbles: true }))
      return {
        uploaded: files.map((item) => ({ name: item.name, type: item.type, size: base64ToBytes(item.data).length })),
        target: descriptorFor(element),
      }
    }
    const point = centerOf(element)
    const dragInit = {
      bubbles: true,
      cancelable: true,
      composed: true,
      view: window,
      clientX: point.x,
      clientY: point.y,
      dataTransfer: transfer,
    }
    element.dispatchEvent(new DragEvent('dragenter', dragInit))
    element.dispatchEvent(new DragEvent('dragover', dragInit))
    element.dispatchEvent(new DragEvent('drop', dragInit))
    return {
      uploaded: files.map((item) => ({ name: item.name, type: item.type, size: base64ToBytes(item.data).length })),
      target: descriptorFor(element),
    }
  }

  function loadImage(dataUrl) {
    return new Promise((resolve, reject) => {
      const image = new Image()
      image.onload = () => resolve(image)
      image.onerror = () => reject(new PageError('BAD_IMAGE', '截图数据无法解码'))
      image.src = dataUrl
    })
  }

  async function captureViewport() {
    const response = await browser.runtime.sendMessage({ type: 'dshuf:capture-tab' })
    if (!response?.ok || !response.dataUrl) {
      throw new PageError('SCREENSHOT_FAILED', response?.error || '无法截取当前标签页', '先切换到该标签页再重试。')
    }
    return response.dataUrl
  }

  function canvasDataUrl(canvas, format, quality) {
    const dataUrl = canvas.toDataURL(format === 'jpeg' ? 'image/jpeg' : 'image/png', quality)
    if (dataUrl.length > 24 * 1024 * 1024) {
      throw new PageError('SCREENSHOT_TOO_LARGE', '截图数据超过 24MB 传输上限', '缩小页面、降低质量或分页截图。')
    }
    return dataUrl
  }

  async function captureFullPage(params = {}) {
    const width = Math.max(1, innerWidth)
    const height = Math.max(1, document.documentElement.scrollHeight || document.body.scrollHeight || innerHeight)
    const maxPixels = 80_000_000
    if (width * height > maxPixels) {
      throw new PageError('SCREENSHOT_TOO_LARGE', `页面尺寸 ${width}x${height} 超过全页截图上限`, '缩小页面或分页截图。')
    }
    const originalX = window.scrollX
    const originalY = window.scrollY
    const canvas = document.createElement('canvas')
    const context = canvas.getContext('2d')
    if (!context) throw new PageError('SCREENSHOT_FAILED', '无法创建截图画布')
    let scale = 1
    try {
      const step = Math.max(1, Math.floor(innerHeight * 0.9))
      let first = true
      for (let top = 0; top < height; top += step) {
        window.scrollTo(0, top)
        await new Promise((resolve) => setTimeout(resolve, 120))
        const dataUrl = await captureViewport()
        const image = await loadImage(dataUrl)
        if (first) {
          scale = image.naturalWidth / width
          canvas.width = image.naturalWidth
          canvas.height = Math.max(1, Math.round(height * scale))
          first = false
        }
        const destinationY = Math.round(top * scale)
        const drawHeight = Math.min(image.naturalHeight, canvas.height - destinationY)
        if (drawHeight <= 0) break
        context.drawImage(image, 0, 0, image.naturalWidth, drawHeight / scale, 0, destinationY, image.naturalWidth, drawHeight)
      }
      if (first) throw new PageError('SCREENSHOT_FAILED', '没有截取到页面')
      return {
        dataUrl: canvasDataUrl(canvas, params.format, params.quality),
        width: canvas.width,
        height: canvas.height,
        fullPage: true,
        cssWidth: width,
        cssHeight: height,
      }
    } finally {
      window.scrollTo(originalX, originalY)
    }
  }

  async function captureElement(params = {}) {
    const element = await resolveActionTarget(params)
    element.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' })
    await new Promise((resolve) => setTimeout(resolve, 100))
    const rect = element.getBoundingClientRect()
    const measuredScrollX = window.scrollX
    const measuredScrollY = window.scrollY
    const fullPage = rect.height > innerHeight || rect.width > innerWidth
    const source = fullPage ? await captureFullPage(params) : null
    const viewport = source || { dataUrl: await captureViewport(), width: innerWidth, height: innerHeight, cssWidth: innerWidth, cssHeight: innerHeight }
    const image = await loadImage(viewport.dataUrl)
    const scaleX = image.naturalWidth / Math.max(1, viewport.cssWidth || innerWidth)
    const scaleY = image.naturalHeight / Math.max(1, viewport.cssHeight || innerHeight)
    const pageRect = {
      x: rect.left + (fullPage ? measuredScrollX : 0),
      y: rect.top + (fullPage ? measuredScrollY : 0),
      width: rect.width,
      height: rect.height,
    }
    const sourceX = Math.max(0, Math.round(pageRect.x * scaleX))
    const sourceY = Math.max(0, Math.round(pageRect.y * scaleY))
    const sourceW = Math.max(1, Math.min(image.naturalWidth - sourceX, Math.round(pageRect.width * scaleX)))
    const sourceH = Math.max(1, Math.min(image.naturalHeight - sourceY, Math.round(pageRect.height * scaleY)))
    const canvas = document.createElement('canvas')
    canvas.width = sourceW
    canvas.height = sourceH
    const context = canvas.getContext('2d')
    if (!context) throw new PageError('SCREENSHOT_FAILED', '无法创建截图画布')
    context.drawImage(image, sourceX, sourceY, sourceW, sourceH, 0, 0, sourceW, sourceH)
    return {
      dataUrl: canvasDataUrl(canvas, params.format, params.quality),
      width: canvas.width,
      height: canvas.height,
      fullPage,
      rect: { x: rect.left, y: rect.top, width: rect.width, height: rect.height },
      target: descriptorFor(element),
    }
  }

  async function capturePage(params = {}) {
    if (params.ref || params.selector || params.role || params.name || params.target_text || params.test_id) {
      return captureElement(params)
    }
    if (params.fullPage === true) return captureFullPage(params)
    return {
      dataUrl: await captureViewport(),
      width: innerWidth,
      height: innerHeight,
      fullPage: false,
    }
  }

  function setNativeValue(element, value) {
    if (element instanceof HTMLTextAreaElement) {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set
      if (setter) setter.call(element, value)
      else element.value = value
    } else if (element instanceof HTMLInputElement) {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
      if (setter) setter.call(element, value)
      else element.value = value
    } else {
      element.value = value
    }
  }

  function fireInput(element, value) {
    try {
      element.dispatchEvent(new InputEvent('input', { bubbles: true, cancelable: true, inputType: 'insertText', data: value }))
    } catch {
      element.dispatchEvent(new Event('input', { bubbles: true }))
    }
    element.dispatchEvent(new Event('change', { bubbles: true }))
  }

  async function typeInto(params = {}) {
    const element = await resolveActionTarget(params)
    const text = String(params.text ?? '')
    const clear = params.clear !== false
    const submit = params.submit === true
    const descriptor = descriptorFor(element)
    element.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' })
    try { element.focus({ preventScroll: true }) } catch { element.focus() }

    if (element.tagName === 'SELECT') {
      const desired = Array.isArray(params.values) ? params.values.map(String) : [String(text)]
      const matched = []
      for (const value of desired) {
        const option = [...element.options].find((candidate) => (
          String(candidate.value) === value || collapse(candidate.textContent, 200) === value
        ))
        if (!option) {
          throw new PageError(
            'OPTION_NOT_FOUND',
            `下拉框没有匹配的选项: ${value}`,
            `可用选项: ${[...element.options].slice(0, 30).map((item) => `${item.value}=${collapse(item.textContent, 40)}`).join(', ')}`,
          )
        }
        matched.push(option)
      }
      if (element.multiple) {
        for (const option of element.options) option.selected = matched.includes(option)
      } else if (matched[0]) {
        element.value = matched[0].value
      }
      element.dispatchEvent(new Event('change', { bubbles: true }))
      element.dispatchEvent(new Event('input', { bubbles: true }))
      return { descriptor, submitted: false, sensitive: descriptor.sensitive, value: element.value, selected: matched.map((option) => option.value) }
    }

    if (String(element.type || '').toLowerCase() === 'file') {
      throw new PageError('UNSUPPORTED', '文件上传输入框不能通过 type 赋值', '使用 browser_upload 上传文件。')
    }

    if (String(element.type || '').toLowerCase() === 'checkbox' || String(element.type || '').toLowerCase() === 'radio') {
      const desired = params.checked !== undefined ? Boolean(params.checked) : String(text).toLowerCase()
      const shouldCheck = params.checked !== undefined
        ? Boolean(params.checked)
        : ['1', 'true', 'on', 'yes', 'checked', '是', '对'].includes(desired)
      if (element.checked !== shouldCheck) element.click()
      return { descriptor, submitted: false, sensitive: descriptor.sensitive, checked: element.checked }
    }

    if (element.isContentEditable) {
      const range = document.createRange()
      range.selectNodeContents(element)
      const selection = window.getSelection()
      selection.removeAllRanges()
      selection.addRange(range)
      let inserted = false
      try { inserted = document.execCommand('insertText', false, text) } catch { inserted = false }
      if (!inserted) {
        element.textContent = text
        fireInput(element, text)
      } else {
        element.dispatchEvent(new Event('input', { bubbles: true }))
      }
      return { descriptor, submitted: false, sensitive: descriptor.sensitive, inserted: true }
    }

    if (!(element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement)) {
      throw new PageError('UNSUPPORTED', '目标不是可输入元素', '用 browser_read 找 textbox/textarea。')
    }

    const nextValue = clear === false ? `${element.value || ''}${text}` : text
    setNativeValue(element, nextValue)
    fireInput(element, nextValue)

    let submitted = false
    let submitError = ''
    if (submit) {
      const form = element.form || element.closest('form')
      if (form?.requestSubmit) {
        form.requestSubmit()
        submitted = true
      } else if (form) {
        form.submit()
        submitted = true
      } else if (params.press_enter === true) {
        const ev = { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true }
        element.dispatchEvent(new KeyboardEvent('keydown', ev))
        element.dispatchEvent(new KeyboardEvent('keyup', ev))
        submitError = '目标不在 form 中；只派发了合成 Enter，页面可能没有提交'
      } else {
        submitError = '目标不在 form 中，未提交'
      }
    }
    return {
      descriptor,
      submitted,
      submitError: submitError || undefined,
      sensitive: descriptor.sensitive,
      value: descriptor.sensitive ? '••••' : nextValue,
    }
  }

  const KEY_CODES = {
    Enter: 13,
    NumpadEnter: 13,
    Tab: 9,
    Escape: 27,
    Backspace: 8,
    Delete: 46,
    ArrowUp: 38,
    ArrowDown: 40,
    ArrowLeft: 37,
    ArrowRight: 39,
    PageUp: 33,
    PageDown: 34,
    Home: 36,
    End: 35,
    ' ': 32,
  }

  function insertPrintable(target, text) {
    if (!(target instanceof HTMLElement)) return false
    if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) {
      if (String(target.type || '').toLowerCase() === 'file') return false
      const start = typeof target.selectionStart === 'number' ? target.selectionStart : target.value.length
      const end = typeof target.selectionEnd === 'number' ? target.selectionEnd : start
      const next = `${target.value.slice(0, start)}${text}${target.value.slice(end)}`
      setNativeValue(target, next)
      if (target.setSelectionRange) target.setSelectionRange(start + text.length, start + text.length)
      fireInput(target, next)
      return true
    }
    if (target.isContentEditable) {
      try {
        if (!document.execCommand('insertText', false, text)) return false
        target.dispatchEvent(new Event('input', { bubbles: true }))
        return true
      } catch {
        return false
      }
    }
    return false
  }

  function focusableElements() {
    const selector = 'a[href],button,input,select,textarea,summary,[tabindex]:not([tabindex="-1"]),[contenteditable="true"]'
    return deepQueryAll(selector).filter((element) => {
      if (!isVisible(element)) return false
      if (element.disabled === true || element.getAttribute('aria-disabled') === 'true') return false
      if (element.tabIndex < 0) return false
      return true
    })
  }

  function moveFocus(reverse = false) {
    const list = focusableElements()
    if (list.length === 0) return null
    const current = document.activeElement
    const index = list.indexOf(current)
    const nextIndex = index < 0
      ? (reverse ? list.length - 1 : 0)
      : (index + (reverse ? -1 : 1) + list.length) % list.length
    const next = list[nextIndex]
    try { next.focus({ preventScroll: false }) } catch { try { next.focus() } catch { /* ignore */ } }
    return next
  }

  function dispatchKeyboard(target, type, key, modifiers = []) {
    const modifiersState = modifierState(modifiers)
    const name = key === 'NumpadEnter' ? 'Enter' : key
    const init = {
      key: name,
      code: name,
      keyCode: KEY_CODES[name] ?? (name.length === 1 ? name.toUpperCase().charCodeAt(0) : 0),
      which: KEY_CODES[name] ?? (name.length === 1 ? name.toUpperCase().charCodeAt(0) : 0),
      bubbles: true,
      cancelable: true,
      composed: true,
      ...modifiersState,
    }
    target.dispatchEvent(new KeyboardEvent(type, init))
  }

  function pressKey(input) {
    const params = typeof input === 'string' ? { key: input } : (input || {})
    const rawKey = String(params.key || '')
    const parts = rawKey.split('+').map((value) => value.trim()).filter(Boolean)
    const modifiers = Array.isArray(params.modifiers) ? [...params.modifiers] : []
    let name = rawKey
    if (parts.length > 1) {
      name = parts.pop()
      for (const part of parts) {
        const lower = part.toLowerCase()
        if (lower === 'ctrl' || lower === 'control') modifiers.push('control')
        else if (lower === 'cmd' || lower === 'command' || lower === 'meta') modifiers.push('meta')
        else if (lower === 'alt' || lower === 'option') modifiers.push('alt')
        else if (lower === 'shift') modifiers.push('shift')
      }
    }
    const modifierList = modifiers.map((value) => String(value).toLowerCase())
    const hasModifier = modifierList.some((value) => ['control', 'ctrl', 'meta', 'cmd', 'alt', 'shift'].includes(value))
    let target = document.activeElement && document.activeElement !== document.body
      ? document.activeElement
      : document.body
    if (!target) throw new PageError('NO_TARGET', '找不到键盘目标')

    if (name === 'Tab') {
      const next = moveFocus(modifierList.includes('shift'))
      return {
        key: name,
        modifiers: modifierList,
        inserted: false,
        defaultAction: 'focus',
        focused: next ? descriptorFor(next) : null,
      }
    }

    if (name === 'Enter' && !hasModifier) {
      const form = target.form || target.closest?.('form')
      if (form?.requestSubmit) {
        form.requestSubmit()
        return { key: name, modifiers: modifierList, inserted: false, defaultAction: 'submit', descriptor: descriptorFor(target) }
      }
      if (target.tagName === 'BUTTON' || target.tagName === 'A') {
        try { target.click() } catch { /* ignore */ }
        return { key: name, modifiers: modifierList, inserted: false, defaultAction: 'click', descriptor: descriptorFor(target) }
      }
    }

    if (name === ' ' && !hasModifier) {
      if (target.tagName === 'BUTTON' || target.getAttribute?.('role') === 'button' ||
        (target instanceof HTMLInputElement && ['checkbox', 'radio'].includes(String(target.type).toLowerCase()))) {
        try { target.click() } catch { /* ignore */ }
        return { key: name, modifiers: modifierList, inserted: false, defaultAction: 'click', descriptor: descriptorFor(target) }
      }
    }

    if (target instanceof HTMLSelectElement && !hasModifier && name.startsWith('Arrow')) {
      const direction = name === 'ArrowUp' || name === 'ArrowLeft' ? -1 : 1
      const nextIndex = Math.max(0, Math.min(target.options.length - 1, target.selectedIndex + direction))
      if (nextIndex !== target.selectedIndex) {
        target.selectedIndex = nextIndex
        target.dispatchEvent(new Event('input', { bubbles: true }))
        target.dispatchEvent(new Event('change', { bubbles: true }))
      }
      return { key: name, modifiers: modifierList, inserted: false, defaultAction: 'select', value: target.value }
    }

    if (!hasModifier && ['PageUp', 'PageDown', 'Home', 'End'].includes(name) &&
      !(target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement || target.isContentEditable)) {
      if (name === 'PageUp') window.scrollBy(0, -innerHeight * 0.9)
      else if (name === 'PageDown') window.scrollBy(0, innerHeight * 0.9)
      else if (name === 'Home') window.scrollTo(0, 0)
      else if (name === 'End') window.scrollTo(0, document.documentElement.scrollHeight)
      return { key: name, modifiers: modifierList, inserted: false, defaultAction: 'scroll' }
    }

    const printable = name.length === 1 && !/[\u0000-\u001f]/.test(name)
    const editable = target instanceof HTMLElement && (
      target instanceof HTMLInputElement ||
      target instanceof HTMLTextAreaElement ||
      target.isContentEditable
    )
    if (printable && editable && !hasModifier) {
      dispatchKeyboard(target, 'keydown', name, modifierList)
      const inserted = insertPrintable(target, name)
      dispatchKeyboard(target, 'keyup', name, modifierList)
      return { key: name, inserted, modifiers: modifierList, descriptor: descriptorFor(target) }
    }

    dispatchKeyboard(target, 'keydown', name, modifierList)
    dispatchKeyboard(target, 'keypress', name, modifierList)
    dispatchKeyboard(target, 'keyup', name, modifierList)
    return { key: name, inserted: false, modifiers: modifierList, descriptor: descriptorFor(target) }
  }

  function scrollableAncestor(element) {
    let node = element
    while (node && node instanceof Element) {
      try {
        const style = getComputedStyle(node)
        if (/(auto|scroll|overlay)/.test(style.overflowY) && node.scrollHeight > node.clientHeight + 4) return node
      } catch { /* ignore */ }
      node = node.parentElement || node.getRootNode?.()?.host || null
    }
    return null
  }

  function scrollDescriptor(node) {
    if (!node) return null
    return {
      tag: node.tagName?.toLowerCase() || '',
      id: node.id || '',
      className: typeof node.className === 'string' ? node.className.slice(0, 80) : '',
      scrollTop: Math.round(node.scrollTop || 0),
      scrollHeight: Math.round(node.scrollHeight || 0),
      clientHeight: Math.round(node.clientHeight || 0),
    }
  }

  function pageScroller() {
    try {
      const center = document.elementFromPoint(innerWidth / 2, innerHeight / 2)
      return scrollableAncestor(center)
    } catch {
      return null
    }
  }

  function scrollPage(input = {}) {
    const params = typeof input === 'string' ? { direction: input } : (input || {})
    const direction = String(params.direction || 'down')
    const amount = params.pixels !== undefined
      ? Math.max(1, Math.min(Number(params.pixels) || 300, 100_000))
      : Math.max(1, Math.min(Number(params.amount) || 3, 100)) * 100
    if (params.ref || params.selector) {
      const element = params.ref ? resolveRef(params.ref) : findTargets({
        selector: params.selector,
        role: params.role,
        name: params.name,
        target_text: params.target_text,
      })[0]
      if (!element) throw new PageError('TARGET_NOT_FOUND', '找不到要滚动的元素', '先 browser_read 获取 ref 或 selector。')
      element.scrollIntoView({ block: 'center', inline: 'center', behavior: 'smooth' })
      return { x: window.scrollX, y: window.scrollY, container: scrollDescriptor(scrollableAncestor(element)) }
    }

    const scroller = pageScroller()
    const delta = amount
    if (scroller) {
      if (direction === 'top') scroller.scrollTop = 0
      else if (direction === 'bottom') scroller.scrollTop = scroller.scrollHeight
      else if (direction === 'up') scroller.scrollTop -= delta
      else if (direction === 'left') scroller.scrollLeft -= delta
      else if (direction === 'right') scroller.scrollLeft += delta
      else scroller.scrollTop += delta
      return { x: window.scrollX, y: window.scrollY, container: scrollDescriptor(scroller) }
    }

    if (direction === 'top') window.scrollTo({ top: 0, behavior: 'instant' })
    else if (direction === 'bottom') window.scrollTo({ top: document.documentElement.scrollHeight, behavior: 'instant' })
    else if (direction === 'up') window.scrollBy(0, -delta)
    else if (direction === 'left') window.scrollBy(-delta, 0)
    else if (direction === 'right') window.scrollBy(delta, 0)
    else window.scrollBy(0, delta)
    return { x: window.scrollX, y: window.scrollY, container: null }
  }

  async function waitFor({ text, selector, url, state, value, gone = false, timeoutMs = 5000 } = {}) {
    const limit = Math.max(200, Math.min(Number(timeoutMs) || 5000, 30_000))
    const start = Date.now()
    while (Date.now() - start <= limit) {
      let selectorFound = true
      let textFound = true
      let urlFound = true
      let stateFound = true
      let valueFound = true
      if (selector) {
        try {
          const element = deepQueryAll(selector)[0]
          selectorFound = Boolean(element)
          if (element && state) {
            if (state === 'visible') stateFound = isVisible(element)
            else if (state === 'hidden') stateFound = !isVisible(element)
            else if (state === 'enabled') stateFound = element.disabled !== true
            else if (state === 'disabled') stateFound = element.disabled === true
            else if (state === 'attached') stateFound = element.isConnected
          }
        } catch { selectorFound = false }
      }
      if (text) textFound = String(document.body?.innerText || '').includes(String(text))
      if (gone && text) textFound = !textFound
      if (gone && selector) selectorFound = !selectorFound
      if (url) urlFound = String(location.href).includes(String(url))
      if (value !== undefined && selector) {
        const element = deepQueryAll(selector)[0]
        valueFound = element && 'value' in element ? String(element.value) === String(value) : false
      }
      if (selectorFound && textFound && urlFound && stateFound && valueFound) {
        return {
          found: true,
          elapsedMs: Date.now() - start,
          url: location.href,
          text: text ? String(text) : undefined,
          selector: selector || undefined,
          state: state || undefined,
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 200))
    }
    return { found: false, elapsedMs: Date.now() - start, url: location.href, selector: selector || undefined, text: text ? String(text) : undefined }
  }

  function inspectRef(ref) {
    const element = resolveRef(ref)
    return descriptorFor(element)
  }

  function cssEscape(value) {
    try { return CSS.escape(String(value)) } catch { return String(value).replace(/[^a-zA-Z0-9_-]/g, '\\$&') }
  }

  function targetPathOf(element) {
    if (!(element instanceof Element)) return ''
    const parts = []
    let current = element
    let depth = 0
    while (current && current.nodeType === 1 && depth < 16) {
      let part = current.tagName.toLowerCase()
      const parent = current.parentElement
      if (parent) {
        const siblings = Array.from(parent.children).filter((sibling) => sibling.tagName === current.tagName)
        if (siblings.length > 1) part += `:nth-of-type(${siblings.indexOf(current) + 1})`
      }
      parts.unshift(part)
      if (current === document.body) break
      current = parent
      depth += 1
    }
    return parts.join(' > ')
  }

  const STABLE_SELECTOR_ATTRS = ['data-testid', 'data-test', 'data-qa', 'data-cy', 'name', 'aria-label']

  function selectorIsUnique(selector) {
    try {
      return document.querySelectorAll(selector).length === 1
    } catch {
      return false
    }
  }

  function stableSelectorOf(element) {
    for (const attr of STABLE_SELECTOR_ATTRS) {
      const value = element.getAttribute?.(attr)
      if (!value) continue
      const candidate = `${element.tagName.toLowerCase()}[${attr}="${cssEscape(value)}"]`
      if (selectorIsUnique(candidate)) return candidate
    }
    return ''
  }

  function pathSegment(element) {
    let part = element.tagName.toLowerCase()
    const parent = element.parentElement
    if (parent) {
      const siblings = Array.from(parent.children).filter((sibling) => sibling.tagName === element.tagName)
      if (siblings.length > 1) part += `:nth-of-type(${siblings.indexOf(element) + 1})`
    }
    return part
  }

  function pathFrom(ancestor, element) {
    const parts = []
    let current = element
    while (current && current !== ancestor && current.nodeType === 1) {
      parts.unshift(pathSegment(current))
      current = current.parentElement
    }
    return parts.join(' > ')
  }

  function selectorOf(element) {
    if (!(element instanceof Element)) return ''
    if (element.id) {
      const byId = `#${cssEscape(element.id)}`
      if (selectorIsUnique(byId)) return byId
    }
    const direct = stableSelectorOf(element)
    if (direct) return direct
    let ancestor = element.parentElement
    for (let depth = 0; ancestor && ancestor !== document.body && depth < 5; depth += 1) {
      const anchor = ancestor.id
        ? `#${cssEscape(ancestor.id)}`
        : stableSelectorOf(ancestor)
      if (anchor) {
        const path = pathFrom(ancestor, element)
        const candidate = path ? `${anchor} > ${path}` : anchor
        if (selectorIsUnique(candidate)) return candidate
      }
      ancestor = ancestor.parentElement
    }
    const parts = []
    let current = element
    for (let depth = 0; current && current.nodeType === 1 && depth < 6; depth += 1) {
      let part = current.tagName.toLowerCase()
      const classes = Array.from(current.classList || []).slice(0, 2)
      if (classes.length) part += `.${classes.map(cssEscape).join('.')}`
      const parent = current.parentElement
      if (parent) {
        const siblings = Array.from(parent.children).filter((sibling) => sibling.tagName === current.tagName)
        if (siblings.length > 1) part += `:nth-of-type(${siblings.indexOf(current) + 1})`
      }
      parts.unshift(part)
      current = parent
      if (current === document.body) break
    }
    return parts.join(' > ')
  }

  function semanticOf(element) {
    if (!(element instanceof Element)) return null
    const semantic = {}
    const testId = element.getAttribute('data-testid') || element.getAttribute('data-test') || ''
    if (testId) semantic.testId = testId.slice(0, 200)
    const ariaLabel = element.getAttribute('aria-label') || ''
    if (ariaLabel) semantic.ariaLabel = ariaLabel.slice(0, 300)
    return Object.keys(semantic).length > 0 ? semantic : null
  }

  function elementInfo(element) {
    if (!(element instanceof Element)) return null
    const rect = element.getBoundingClientRect()
    const descriptor = descriptorFor(element)
    return {
      kind: 'element',
      selector: selectorOf(element),
      descriptor,
      text: collapse(element.innerText || element.textContent || '', 2000),
      html: String(element.outerHTML || '').slice(0, 4000),
      rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
      page: { url: location.href, title: document.title },
    }
  }

const ANNO_ICONS = {
    trash: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 7h16"/><path d="M10 11v6M14 11v6"/><path d="M6 7l1 13h10l1-13"/><path d="M9 7V4h6v3"/></svg>',
    sliders: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M4 7h6M14 7h6M4 17h2M10 17h10"/><circle cx="12" cy="7" r="2"/><circle cx="8" cy="17" r="2"/></svg>',
    check: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12l4 4L19 6"/></svg>',
    close: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18"/></svg>',
  }

  function annoIcon(name) {
    const parsed = new DOMParser().parseFromString(`<body>${ANNO_ICONS[name]}</body>`, 'text/html')
    const svg = parsed.body.querySelector('svg')
    return svg ? document.importNode(svg, true) : null
  }

  const ANNO_CSS = `
    :host { all: initial; }
    * { box-sizing: border-box; font-family: system-ui, -apple-system, "Segoe UI", "Noto Sans CJK SC", sans-serif; }
    .hidden { display: none !important; }
    .hint {
      position: fixed; left: 50%; top: 14px; transform: translateX(-50%);
      display: flex; align-items: center; gap: 8px; max-width: min(92vw, 680px);
      padding: 7px 8px 7px 12px; border-radius: 999px; pointer-events: auto;
      background: #ffffff; color: #374151; border: 1px solid #dbe3ef;
      box-shadow: 0 6px 22px rgba(15, 23, 42, .16); font-size: 12px; line-height: 1.4;
    }
    .hint-text { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .outline {
      position: fixed; z-index: 2147483645; border: 2px solid #2563eb;
      background: rgba(37, 99, 235, .07); border-radius: 4px; pointer-events: none;
      box-shadow: 0 0 0 1px rgba(255,255,255,.35);
    }
    .region {
      position: fixed; z-index: 2147483645; border: 2px dashed #2563eb;
      background: rgba(37, 99, 235, .09); border-radius: 4px; pointer-events: none;
    }
    .card, .details {
      position: fixed; z-index: 2147483647; width: min(420px, calc(100vw - 24px));
      background: #ffffff; color: #111827; border: 1px solid rgba(15, 23, 42, .09);
      border-radius: 14px; box-shadow: 0 16px 50px rgba(15, 23, 42, .22);
      pointer-events: auto; padding: 10px 12px; font-size: 13px;
    }
    .card textarea {
      display: block; width: 100%; min-height: 44px; max-height: 160px; resize: none;
      border: 0; outline: 0; background: transparent; color: #111827;
      font: 14px/1.5 inherit; padding: 4px 0; margin: 0;
    }
    .card textarea::placeholder { color: #9ca3af; }
    .card .bar { display: flex; align-items: center; gap: 4px; margin-top: 4px; }
    .card .grow { flex: 1; }
    .icon {
      width: 30px; height: 30px; padding: 0; border: 0; border-radius: 8px;
      display: inline-flex; align-items: center; justify-content: center;
      background: transparent; color: #6b7280; cursor: pointer;
    }
    .icon:hover { background: #f3f4f6; color: #111827; }
    .icon svg { width: 17px; height: 17px; }
    .icon.danger:hover { color: #dc2626; background: #fef2f2; }
    .icon.small { width: 22px; height: 22px; }
    .icon.small svg { width: 13px; height: 13px; }
    .icon.confirm { width: 30px; height: 30px; border-radius: 50%; background: #16a34a; color: #ffffff; }
    .icon.confirm:hover { background: #15803d; color: #ffffff; }
    .card-error { color: #dc2626; font-size: 12px; margin-top: 4px; white-space: pre-wrap; }
    .details { width: min(440px, calc(100vw - 24px)); max-height: min(72vh, 640px); overflow: auto; }
    .details-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
    .details-tag { color: #6b7280; font-size: 13px; font-weight: 600; }
    .details-comment { margin-top: 9px; padding: 7px 9px; border-radius: 8px; background: #f8fafc; color: #111827; white-space: pre-wrap; word-break: break-word; font-size: 12px; }
    .details-rows { display: flex; flex-direction: column; gap: 5px; margin-top: 10px; }
    .detail-row { display: grid; grid-template-columns: 78px 1fr; gap: 8px; align-items: center; padding: 4px 0; border-bottom: 1px solid #eef1f5; }
    .detail-label { color: #6b7280; font-size: 12px; }
    .detail-value { color: #111827; font-size: 12px; line-height: 1.4; background: #f8fafc; border: 1px solid #e5e7eb; border-radius: 6px; padding: 5px 7px; min-height: 28px; word-break: break-all; }
    .details-foot { display: flex; justify-content: flex-end; border-top: 1px solid #eef1f5; padding-top: 8px; margin-top: 8px; }
    .details-foot button {
      appearance: none; border: 1px solid #e5e7eb; background: #ffffff; color: #374151;
      border-radius: 8px; padding: 5px 10px; font-size: 12px; cursor: pointer;
    }
    .details-foot button:hover { background: #f9fafb; }
    .markers { position: fixed; inset: 0; z-index: 2147483644; pointer-events: none; }
    .marker {
      position: fixed; width: 24px; height: 24px; border-radius: 50%;
      border: 2px solid #ffffff; background: #2563eb; color: #ffffff;
      font: 600 12px/20px system-ui, sans-serif; text-align: center;
      box-shadow: 0 2px 9px rgba(37, 99, 235, .45); pointer-events: auto;
      cursor: pointer; transform: translate(50%, -50%);
    }
    .toast {
      position: fixed; left: 50%; bottom: 22px; transform: translateX(-50%);
      background: #0f172a; color: #ffffff; padding: 8px 14px; border-radius: 999px;
      font-size: 12px; opacity: 0; pointer-events: none; transition: opacity .18s ease;
    }
    .toast.show { opacity: 1; }
  `

  function ensureAnnoHost() {
    if (annoHost?.host?.isConnected) return annoHost
    const host = document.createElement('div')
    host.id = ANNO_HOST_ID
    host.style.cssText = 'position:fixed;inset:0;z-index:2147483647;pointer-events:none;'
    const shadow = host.attachShadow({ mode: 'open' })
    shadow.innerHTML = `
      <style></style>
      <div class="hint hidden"><span class="hint-text"></span><button data-cancel-hint class="icon small" title="取消"></button></div>
      <div class="outline hidden"></div>
      <div class="region hidden"></div>
      <div class="card hidden">
        <textarea rows="2" placeholder="添加评论…"></textarea>
        <div class="bar">
          <button data-delete class="icon danger" title="删除"></button>
          <span class="grow"></span>
          <button data-details class="icon" title="元素详情"></button>
          <button data-confirm class="icon confirm" title="确认"></button>
        </div>
        <div class="card-error hidden"></div>
      </div>
      <div class="details hidden">
        <div class="details-head"><span class="details-tag"></span><button data-close-details class="icon" title="关闭"></button></div>
        <div class="details-comment"></div>
        <div class="details-rows"></div>
        <div class="details-foot"><button data-close-details>关闭</button></div>
      </div>
      <div class="markers"></div>
      <div class="toast"></div>
    `
    shadow.querySelector('style').textContent = ANNO_CSS
    document.documentElement.appendChild(host)
    const q = (selector) => shadow.querySelector(selector)
    for (const [selector, icon] of [['[data-cancel-hint]', 'close'], ['[data-delete]', 'trash'], ['[data-details]', 'sliders'], ['[data-confirm]', 'check']]) {
      const node = annoIcon(icon)
      if (node) q(selector).append(node)
    }
    for (const button of shadow.querySelectorAll('[data-close-details]')) {
      const node = annoIcon('close')
      if (node) button.append(node)
    }
    const ui = {
      host,
      shadow,
      hint: q('.hint'),
      hintText: q('.hint-text'),
      outline: q('.outline'),
      region: q('.region'),
      card: q('.card'),
      textarea: q('.card textarea'),
      error: q('.card-error'),
      details: q('.details'),
      detailsTag: q('.details-tag'),
      detailsComment: q('.details-comment'),
      detailsRows: q('.details-rows'),
      markers: q('.markers'),
      toast: q('.toast'),
    }
    q('[data-cancel-hint]').addEventListener('click', (event) => { event.preventDefault(); event.stopPropagation(); cancelAnnotation() })
    q('[data-delete]').addEventListener('click', (event) => { event.preventDefault(); event.stopPropagation(); removeAnnotationDraft() })
    q('[data-details]').addEventListener('click', (event) => { event.preventDefault(); event.stopPropagation(); showDetails() })
    q('[data-confirm]').addEventListener('click', (event) => { event.preventDefault(); event.stopPropagation(); submitAnnotation() })
    for (const button of shadow.querySelectorAll('[data-close-details]')) {
      button.addEventListener('click', (event) => { event.preventDefault(); event.stopPropagation(); hideDetails() })
    }
    ui.textarea.addEventListener('input', () => {
      ui.textarea.style.height = 'auto'
      ui.textarea.style.height = `${Math.min(160, Math.max(44, ui.textarea.scrollHeight))}px`
      if (anno?.phase === 'card') positionDraft()
    })
    ui.textarea.addEventListener('keydown', (event) => {
      event.stopPropagation()
      if (event.key === 'Escape') {
        event.preventDefault()
        cancelAnnotation()
      } else if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
        event.preventDefault()
        submitAnnotation()
      }
    })
    annoHost = ui
    const reposition = () => {
      if (anno?.phase === 'card' || anno?.phase === 'details') positionDraft()
      positionAnnoMarkers()
    }
    window.addEventListener('scroll', reposition, true)
    window.addEventListener('resize', reposition)
    return ui
  }

  function isInsideAnnoUi(event) {
    const path = event?.composedPath?.() || []
    return Boolean(annoHost?.host && path.includes(annoHost.host))
  }

  function clampNumber(value, min, max) {
    return Math.max(min, Math.min(max, value))
  }

  function normalizedRect(rect) {
    const x = Math.min(rect.x, rect.x + rect.width)
    const y = Math.min(rect.y, rect.y + rect.height)
    return { x, y, width: Math.abs(rect.width), height: Math.abs(rect.height) }
  }

  function elementAt(x, y) {
    const element = document.elementFromPoint(x, y)
    if (!element || element.id === ANNO_HOST_ID) return null
    return element
  }

  function draftRect() {
    if (!anno) return null
    if (anno.kind === 'element' && anno.selected?.isConnected) {
      const rect = anno.selected.getBoundingClientRect()
      if (rect.width > 0 && rect.height > 0) return rect
    }
    if (anno.pageRect) {
      return {
        x: anno.pageRect.x - window.scrollX,
        y: anno.pageRect.y - window.scrollY,
        width: anno.pageRect.width,
        height: anno.pageRect.height,
      }
    }
    return anno.rect
  }

  function placeFloating(element, rect, gap = 10) {
    if (!element || !rect) return
    const width = Math.min(440, Math.max(260, window.innerWidth - 16))
    element.style.width = `${width}px`
    element.style.left = `${clampNumber(rect.x, 8, Math.max(8, window.innerWidth - width - 8))}px`
    element.classList.remove('hidden')
    const height = element.offsetHeight || 160
    const below = rect.y + rect.height + gap
    const top = below + height <= window.innerHeight - 8 ? below : Math.max(8, rect.y - height - gap)
    element.style.top = `${top}px`
  }

  function setOutline(rect) {
    const ui = annoHost
    if (!ui) return
    if (!rect || rect.width <= 0 || rect.height <= 0) {
      ui.outline.classList.add('hidden')
      return
    }
    ui.outline.classList.remove('hidden')
    ui.outline.style.left = `${rect.x}px`
    ui.outline.style.top = `${rect.y}px`
    ui.outline.style.width = `${rect.width}px`
    ui.outline.style.height = `${rect.height}px`
  }

  function setRegion(rect) {
    const ui = annoHost
    if (!ui) return
    if (!rect || rect.width <= 0 || rect.height <= 0) {
      ui.region.classList.add('hidden')
      return
    }
    ui.region.classList.remove('hidden')
    ui.region.style.left = `${rect.x}px`
    ui.region.style.top = `${rect.y}px`
    ui.region.style.width = `${rect.width}px`
    ui.region.style.height = `${rect.height}px`
  }

  function positionDraft() {
    if (!anno || !annoHost) return
    const rect = draftRect()
    if (!rect) return
    if (anno.kind === 'region') {
      setRegion(rect)
      setOutline(null)
    } else {
      setOutline(rect)
      setRegion(null)
    }
    if (anno.phase === 'card') placeFloating(annoHost.card, rect)
    if (anno.phase === 'details') placeFloating(annoHost.details, rect)
  }

  function detailsFor(element) {
    if (!(element instanceof Element)) return null
    const style = getComputedStyle(element)
    return {
      tag: element.tagName.toLowerCase(),
      selector: selectorOf(element),
      color: style.color,
      backgroundColor: style.backgroundColor,
      opacity: Math.round((Number.parseFloat(style.opacity) || 1) * 100),
      fontFamily: style.fontFamily,
      fontSize: style.fontSize,
      fontWeight: style.fontWeight,
      borderColor: style.borderColor,
      borderRadius: style.borderRadius,
      borderWidth: style.borderWidth,
      width: style.width,
      height: style.height,
      display: style.display,
      lineHeight: style.lineHeight,
      padding: style.padding,
      margin: style.margin,
    }
  }

  function showDetails() {
    if (!anno || anno.busy) return
    const info = detailsFor(anno.selected)
    if (!info) return
    const ui = annoHost
    ui.detailsTag.textContent = info.tag || 'region'
    ui.detailsComment.textContent = ui.textarea.value.trim() || '（暂无评论）'
    const rows = [
      ['文字颜色', info.color],
      ['背景颜色', info.backgroundColor],
      ['透明度', `${info.opacity}`],
      ['字体', info.fontFamily],
      ['字号', info.fontSize],
      ['字重', info.fontWeight],
      ['边框颜色', info.borderColor],
      ['圆角', info.borderRadius],
      ['边框宽度', info.borderWidth],
      ['宽度', info.width],
      ['高度', info.height],
      ['显示', info.display],
      ['行高', info.lineHeight],
      ['内边距', info.padding],
      ['外边距', info.margin],
    ]
    ui.detailsRows.replaceChildren(...rows.map(([label, value]) => {
      const row = document.createElement('div')
      row.className = 'detail-row'
      const key = document.createElement('div')
      key.className = 'detail-label'
      key.textContent = label
      const val = document.createElement('div')
      val.className = 'detail-value'
      val.textContent = String(value ?? '')
      row.append(key, val)
      return row
    }))
    ui.card.classList.add('hidden')
    ui.details.classList.remove('hidden')
    anno.phase = 'details'
    placeFloating(ui.details, draftRect())
  }

  function hideDetails() {
    if (!anno || anno.phase !== 'details') return
    const ui = annoHost
    ui.details.classList.add('hidden')
    ui.card.classList.remove('hidden')
    anno.phase = 'card'
    positionDraft()
    ui.textarea.focus()
  }

  function showToast(text) {
    if (!annoHost) return
    const toast = annoHost.toast
    toast.textContent = text
    toast.classList.add('show')
    setTimeout(() => toast.classList.remove('show'), 1800)
  }

  function positionAnnoMarkers() {
    if (!annoHost) return
    for (const record of annoMarkers.values()) {
      const marker = record.marker
      if (!marker) continue
      let rect = null
      if (record.element?.isConnected) rect = record.element.getBoundingClientRect()
      else if (record.pageRect) {
        rect = {
          x: record.pageRect.x - window.scrollX,
          y: record.pageRect.y - window.scrollY,
          width: record.pageRect.width,
          height: record.pageRect.height,
        }
      }
      if (!rect || rect.width <= 0 || rect.height <= 0) {
        marker.classList.add('hidden')
        continue
      }
      marker.classList.remove('hidden')
      marker.style.left = `${rect.x + rect.width}px`
      marker.style.top = `${rect.y}px`
    }
  }

  function addAnnotationMarker(record) {
    const ui = ensureAnnoHost()
    const marker = document.createElement('button')
    marker.className = 'marker'
    marker.type = 'button'
    marker.textContent = String(record.seq)
    marker.title = record.comment || `网页注释 ${record.seq}`
    marker.addEventListener('click', (event) => {
      event.preventDefault()
      event.stopPropagation()
      if (record.element?.isConnected) {
        record.element.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'smooth' })
      }
      editAnnotation(record)
    })
    ui.markers.appendChild(marker)
    record.marker = marker
    annoMarkers.set(record.id, record)
    positionAnnoMarkers()
  }

  function showDraftError(message) {
    if (!annoHost) return
    annoHost.error.hidden = !message
    annoHost.error.textContent = message || ''
    if (message) positionDraft()
  }

  async function cropDataUrl(dataUrl, rect, viewportWidth, viewportHeight) {
    const image = new Image()
    image.src = dataUrl
    await image.decode()
    const scaleX = image.naturalWidth / Math.max(1, viewportWidth)
    const scaleY = image.naturalHeight / Math.max(1, viewportHeight)
    const x = clampNumber(rect.x, 0, viewportWidth)
    const y = clampNumber(rect.y, 0, viewportHeight)
    const width = clampNumber(rect.width, 1, viewportWidth - x)
    const height = clampNumber(rect.height, 1, viewportHeight - y)
    const canvas = document.createElement('canvas')
    canvas.width = Math.max(1, Math.round(width * scaleX))
    canvas.height = Math.max(1, Math.round(height * scaleY))
    const context = canvas.getContext('2d')
    if (!context) return dataUrl
    context.drawImage(
      image,
      Math.round(x * scaleX),
      Math.round(y * scaleY),
      Math.round(width * scaleX),
      Math.round(height * scaleY),
      0,
      0,
      canvas.width,
      canvas.height,
    )
    return canvas.toDataURL('image/png')
  }

  function beginAnnotation(initialMode, requestId, hint) {
    const ui = ensureAnnoHost()
    if (annoMarkers.size >= 20) {
      showToast('本页最多 20 条网页注释')
      return false
    }
    if (anno?.cancel) anno.cancel()
    ui.hint.classList.remove('hidden')
    ui.hintText.textContent = initialMode === 'text'
      ? '注释：选中页面文字，然后写评论 · Esc 取消'
      : (hint || '注释：点击元素，或按住鼠标框选区域 · Esc 取消')
    ui.card.classList.add('hidden')
    ui.details.classList.add('hidden')
    ui.error.classList.add('hidden')
    ui.error.textContent = ''
    ui.textarea.value = ''
    ui.textarea.style.height = '44px'
    setOutline(null)
    setRegion(null)

    const draft = {
      mode: initialMode === 'text' ? 'text' : 'auto',
      requestId: requestId || null,
      hint: hint || '',
      phase: 'pick',
      kind: 'element',
      selected: null,
      selectedText: '',
      selectedTextLength: 0,
      rect: null,
      pageRect: null,
      down: false,
      downPoint: null,
      downTarget: null,
      dragging: false,
      busy: false,
      listeners: [],
    }
    anno = draft

    const on = (target, type, handler, options) => {
      target.addEventListener(type, handler, options)
      draft.listeners.push(() => target.removeEventListener(type, handler, options))
    }
    const cancel = () => {
      cleanupDraft(true)
    }
    const onClickBlock = (event) => {
      if (!anno || isInsideAnnoUi(event)) return
      event.preventDefault()
      event.stopPropagation()
    }
    const onKeyDown = (event) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        cancel()
      }
    }
    draft.cancel = cancel

    if (draft.mode === 'text') {
      const onMouseUp = (event) => {
        if (!anno || isInsideAnnoUi(event)) return
        setTimeout(() => {
          if (!anno || anno.phase !== 'pick') return
          const selection = window.getSelection()
          const text = String(selection?.toString() || '').trim()
          if (!text) return
          const range = selection.rangeCount ? selection.getRangeAt(0) : null
          const rect = range?.getBoundingClientRect()
          if (!rect) return
          const anchor = selection.anchorNode?.nodeType === Node.ELEMENT_NODE
            ? selection.anchorNode
            : selection.anchorNode?.parentElement
          draft.kind = 'text'
          draft.selected = anchor || document.body
          draft.selectedText = text.slice(0, 4000)
          draft.selectedTextLength = text.length
          draft.rect = { x: rect.x, y: rect.y, width: rect.width, height: rect.height }
          draft.pageRect = { x: rect.x + window.scrollX, y: rect.y + window.scrollY, width: rect.width, height: rect.height }
          draft.phase = 'card'
          annoHost.hint.classList.add('hidden')
          annoHost.card.classList.remove('hidden')
          placeFloating(annoHost.card, draft.rect)
          annoHost.textarea.focus()
        }, 0)
      }
      on(document, 'mouseup', onMouseUp, true)
    } else {
      const onPointerMoveHover = (event) => {
        if (!anno || anno.phase !== 'pick' || draft.down || isInsideAnnoUi(event)) return
        const target = elementAt(event.clientX, event.clientY)
        if (!target || target === document.documentElement || target === document.body) {
          setOutline(null)
          return
        }
        setOutline(target.getBoundingClientRect())
      }
      const onPointerDown = (event) => {
        if (!anno || anno.phase !== 'pick' || isInsideAnnoUi(event) || event.button !== 0) return
        event.preventDefault()
        event.stopPropagation()
        draft.down = true
        draft.downPoint = { x: event.clientX, y: event.clientY }
        const pathTarget = event.composedPath?.().find((node) => node instanceof Element && node.id !== ANNO_HOST_ID)
        draft.downTarget = pathTarget || elementAt(event.clientX, event.clientY)
        draft.dragging = false
      }
      const onPointerMove = (event) => {
        if (!anno || !draft.down) {
          onPointerMoveHover(event)
          return
        }
        const x = Math.min(draft.downPoint.x, event.clientX)
        const y = Math.min(draft.downPoint.y, event.clientY)
        const width = Math.abs(event.clientX - draft.downPoint.x)
        const height = Math.abs(event.clientY - draft.downPoint.y)
        if (width > 8 || height > 8) {
          draft.dragging = true
          setOutline(null)
          setRegion({ x, y, width, height })
        }
      }
      const onPointerUp = (event) => {
        if (!anno || !draft.down) return
        draft.down = false
        event.preventDefault()
        event.stopPropagation()
        if (draft.dragging) {
          const rect = normalizedRect({
            x: draft.downPoint.x,
            y: draft.downPoint.y,
            width: event.clientX - draft.downPoint.x,
            height: event.clientY - draft.downPoint.y,
          })
          if (rect.width < 8 || rect.height < 8) {
            setRegion(null)
            return
          }
          const target = elementAt(rect.x + rect.width / 2, rect.y + rect.height / 2) || document.body
          draft.kind = 'region'
          draft.selected = target
          draft.rect = rect
          draft.pageRect = { x: rect.x + window.scrollX, y: rect.y + window.scrollY, width: rect.width, height: rect.height }
        } else {
          const target = draft.downTarget && draft.downTarget.isConnected
            ? draft.downTarget
            : elementAt(event.clientX, event.clientY)
          if (!target || target === document.documentElement) return
          const rect = target.getBoundingClientRect()
          if (rect.width <= 0 || rect.height <= 0) return
          draft.kind = 'element'
          draft.selected = target
          draft.rect = { x: rect.x, y: rect.y, width: rect.width, height: rect.height }
          draft.pageRect = { x: rect.x + window.scrollX, y: rect.y + window.scrollY, width: rect.width, height: rect.height }
        }
        draft.phase = 'card'
        annoHost.hint.classList.add('hidden')
        setRegion(null)
        setOutline(draftRect())
        annoHost.card.classList.remove('hidden')
        placeFloating(annoHost.card, draftRect())
        annoHost.textarea.focus()
      }
      on(document, 'pointermove', onPointerMove, true)
      on(document, 'pointerdown', onPointerDown, true)
      on(document, 'pointerup', onPointerUp, true)
    }
    on(document, 'click', onClickBlock, true)
    on(document, 'keydown', onKeyDown, true)
    return true
  }

  function editAnnotation(record) {
    const ui = ensureAnnoHost()
    if (anno?.cancel) anno.cancel()
    const element = record.element?.isConnected ? record.element : null
    const rect = element
      ? element.getBoundingClientRect()
      : (record.pageRect
        ? {
            x: record.pageRect.x - window.scrollX,
            y: record.pageRect.y - window.scrollY,
            width: record.pageRect.width,
            height: record.pageRect.height,
          }
        : record.rect)
    if (!rect || rect.width <= 0 || rect.height <= 0) {
      showToast('这个注释的位置已经不存在')
      return
    }
    const draft = {
      mode: 'edit',
      editingId: record.id,
      requestId: null,
      hint: '',
      phase: 'card',
      kind: record.kind || 'element',
      selected: element,
      selectedText: '',
      selectedTextLength: 0,
      rect,
      pageRect: record.pageRect || { x: rect.x + window.scrollX, y: rect.y + window.scrollY, width: rect.width, height: rect.height },
      down: false,
      downPoint: null,
      downTarget: null,
      dragging: false,
      busy: false,
      listeners: [],
    }
    anno = draft
    const on = (target, type, handler, options) => {
      target.addEventListener(type, handler, options)
      draft.listeners.push(() => target.removeEventListener(type, handler, options))
    }
    draft.cancel = () => cleanupDraft(true)
    on(document, 'click', (event) => {
      if (!anno || isInsideAnnoUi(event)) return
      event.preventDefault()
      event.stopPropagation()
    }, true)
    on(document, 'keydown', (event) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        cleanupDraft(true)
      }
    }, true)
    ui.hint.classList.remove('hidden')
    ui.hintText.textContent = `编辑 ${record.label || '网页注释'} · Esc 取消`
    ui.card.classList.remove('hidden')
    ui.details.classList.add('hidden')
    ui.error.classList.add('hidden')
    ui.error.textContent = ''
    ui.textarea.value = record.comment || ''
    ui.textarea.style.height = 'auto'
    ui.textarea.style.height = `${Math.min(160, Math.max(44, ui.textarea.scrollHeight || 44))}px`
    setOutline(draft.kind === 'region' ? null : rect)
    setRegion(draft.kind === 'region' ? rect : null)
    positionDraft()
    ui.textarea.focus()
  }

  async function removeAnnotationDraft() {
    const draft = anno
    if (!draft || draft.busy) return
    if (!draft.editingId) {
      cancelAnnotation()
      return
    }
    const ui = annoHost
    draft.busy = true
    showDraftError('')
    const buttons = [...ui.card.querySelectorAll('button')]
    for (const button of buttons) button.disabled = true
    try {
      const response = await browser.runtime.sendMessage({
        type: 'dshuf:annotation-delete',
        payload: { id: draft.editingId },
      }).catch((error) => ({ ok: false, error: error?.message || String(error) }))
      if (!response?.ok) throw new Error(response?.error || 'DSH 没有删除注释')
      const record = annoMarkers.get(draft.editingId)
      if (record?.marker) record.marker.remove()
      annoMarkers.delete(draft.editingId)
      cleanupDraft(false)
      showToast(`已删除 ${record?.label || '网页注释'}`)
    } catch (error) {
      draft.busy = false
      for (const button of buttons) button.disabled = false
      showDraftError(error?.message || String(error))
    }
  }

  function cleanupDraft(sendCancel) {
    if (!anno) return
    const draft = anno
    anno = null
    for (const off of draft.listeners || []) {
      try { off() } catch { /* ignore */ }
    }
    if (annoHost) {
      annoHost.hint.classList.add('hidden')
      annoHost.card.classList.add('hidden')
      annoHost.details.classList.add('hidden')
      annoHost.outline.classList.add('hidden')
      annoHost.region.classList.add('hidden')
      annoHost.error.classList.add('hidden')
      annoHost.textarea.value = ''
      annoHost.textarea.style.height = '44px'
      for (const button of annoHost.card.querySelectorAll('button')) button.disabled = false
    }
    if (sendCancel && draft.requestId) {
      browser.runtime.sendMessage({ type: 'dshuf:annotation-cancel', requestId: draft.requestId }).catch(() => {})
    }
  }

  async function submitAnnotation() {
    if (!anno || anno.busy) return
    const draft = anno
    const ui = annoHost
    draft.busy = true
    showDraftError('')
    const submitButton = ui.card.querySelector('[data-confirm]')
    const deleteButton = ui.card.querySelector('[data-delete]')
    const detailsButton = ui.card.querySelector('[data-details]')
    for (const button of [submitButton, deleteButton, detailsButton]) button.disabled = true
    try {
      if (draft.editingId) {
        const comment = ui.textarea.value.trim()
        const response = await browser.runtime.sendMessage({
          type: 'dshuf:annotation-update',
          payload: { id: draft.editingId, comment },
        }).catch((error) => ({ ok: false, error: error?.message || String(error) }))
        if (!response?.ok) throw new Error(response?.error || 'DSH 没有更新注释')
        const record = annoMarkers.get(draft.editingId)
        if (record) {
          record.comment = comment
          if (record.marker) record.marker.title = comment || record.label
        }
        cleanupDraft(false)
        showToast(`已更新 ${record?.label || '网页注释'}`)
        return
      }
      if (draft.kind === 'element' && draft.selected?.isConnected) {
        draft.selected.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' })
        await new Promise((resolve) => setTimeout(resolve, 80))
      }
      const rect = draftRect()
      if (!rect) throw new Error('注释区域已经不存在')
      const viewportWidth = window.innerWidth
      const viewportHeight = window.innerHeight
      ui.host.style.visibility = 'hidden'
      await new Promise((resolve) => setTimeout(resolve, 50))
      let capture
      try {
        capture = await browser.runtime.sendMessage({ type: 'dshuf:capture-tab' })
      } finally {
        ui.host.style.visibility = 'visible'
      }
      if (!capture?.ok || !capture.dataUrl) throw new Error(capture?.error || '无法截取页面')
      let imageDataUrl = capture.dataUrl
      let captureRect = { x: 0, y: 0, width: viewportWidth, height: viewportHeight }
      let screenshotPartial = true
      try {
        const pad = 8
        const left = Math.max(0, rect.x - pad)
        const top = Math.max(0, rect.y - pad)
        const right = Math.min(viewportWidth, rect.x + rect.width + pad)
        const bottom = Math.min(viewportHeight, rect.y + rect.height + pad)
        captureRect = {
          x: left,
          y: top,
          width: Math.max(1, right - left),
          height: Math.max(1, bottom - top),
        }
        screenshotPartial = rect.x < 0 || rect.y < 0
          || rect.x + rect.width > viewportWidth || rect.y + rect.height > viewportHeight
        imageDataUrl = await cropDataUrl(capture.dataUrl, captureRect, viewportWidth, viewportHeight)
      } catch { /* use the full screenshot and mark it as partial */ }
      const selected = draft.selected
      const selectedText = draft.selectedText || selected?.innerText || selected?.textContent || ''
      const text = textInfo(selectedText, draft.kind === 'text' ? 2000 : 400)
      const textLength = Math.max(text.textLength, Number(draft.selectedTextLength) || 0)
      const payload = {
        kind: draft.kind,
        requestId: draft.requestId || undefined,
        comment: ui.textarea.value.trim(),
        selector: selected ? selectorOf(selected) : '',
        targetPath: selected ? targetPathOf(selected) : '',
        tag: selected?.tagName?.toLowerCase() || (draft.kind === 'region' ? 'region' : 'text'),
        text: text.text,
        textTruncated: textLength > text.text.length,
        textLength,
        html: selected ? String(selected.outerHTML || '').slice(0, 4000) : '',
        descriptor: selected ? descriptorFor(selected) : null,
        semantic: selected ? semanticOf(selected) : null,
        details: detailsFor(selected),
        rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
        pageRect: draft.pageRect,
        viewport: { width: viewportWidth, height: viewportHeight, dpr: window.devicePixelRatio },
        captureRect,
        screenshotPartial,
        page: { url: location.href, title: document.title },
        imageDataUrl,
      }
      const response = await browser.runtime.sendMessage({ type: 'dshuf:annotation-submit', payload })
      if (!response?.ok) throw new Error(response?.error || 'DSH 没有接收注释')
      const seq = Number(response.data?.seq) || annoMarkers.size + 1
      const id = String(response.data?.id || `anno-${seq}-${Date.now()}`)
      if (response.data?.queued !== false) {
        addAnnotationMarker({
          id,
          seq,
          element: selected,
          kind: draft.kind,
          rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
          pageRect: draft.pageRect,
          comment: payload.comment,
        })
      }
      cleanupDraft(false)
      showToast(response.data?.queued === false ? `已发送给 Agent：网页注释 ${seq}` : `已放入 DSH 输入框：网页注释 ${seq}`)
    } catch (error) {
      draft.busy = false
      for (const button of [submitButton, deleteButton, detailsButton]) button.disabled = false
      showDraftError(error?.message || String(error))
    }
  }

  function startAnnotation({ mode = 'element', requestId = null, hint = '' } = {}) {
    const initialMode = mode === 'text' ? 'text' : 'auto'
    const started = beginAnnotation(initialMode, requestId, hint)
    return started ? { started: true, mode: initialMode } : { started: false, reason: 'limit', limit: 20 }
  }

  function cancelAnnotation() {
    cleanupDraft(true)
    return { cancelled: true }
  }

  async function handleCommand(command, params = {}) {
    switch (command) {
      case 'snapshot': {
        const snapshot = buildSnapshot(params)
        return snapshot
      }
      case 'inspect':
        return descriptorFor(await resolveActionTarget(params))
      case 'click':
        return clickElement(params)
      case 'dblclick':
        return clickElement({ ...params, clickCount: 2 })
      case 'contextmenu':
        return clickElement({ ...params, button: 2 })
      case 'hover':
        return hoverElement(params)
      case 'type':
        return typeInto(params)
      case 'press':
        return pressKey(params)
      case 'pointer':
        return pointerAction(params)
      case 'drag':
        return dragElement(params)
      case 'upload':
        return uploadFiles(params)
      case 'screenshot':
        return capturePage(params)
      case 'scroll':
        return scrollPage(params)
      case 'wait':
        return waitFor(params)
      case 'annotation.start':
        return startAnnotation(params)
      case 'annotation.sync': {
        const items = Array.isArray(params.items) ? params.items : []
        let updated = 0
        for (const item of items) {
          const id = String(item?.id || '')
          let record = annoMarkers.get(id)
          if (!record) {
            const element = item?.selector ? findTargets({ selector: item.selector })[0] || null : null
            addAnnotationMarker({
              id,
              seq: Number(item?.seq) || annoMarkers.size + 1,
              element,
              kind: item?.kind || 'element',
              rect: item?.rect,
              pageRect: item?.pageRect,
              comment: item?.comment || '',
              label: item?.label || `网页注释 ${Number(item?.seq) || annoMarkers.size + 1}`,
            })
            record = annoMarkers.get(id)
          }
          if (!record) continue
          if (Number.isFinite(Number(item.seq))) record.seq = Number(item.seq)
          if (typeof item.comment === 'string') record.comment = item.comment
          if (record.marker) {
            record.marker.textContent = String(record.seq)
            record.marker.title = record.comment || item.label || `网页注释 ${record.seq}`
          }
          updated += 1
        }
        positionAnnoMarkers()
        return { updated }
      }
      case 'annotation.clear': {
        const ids = new Set((params.ids || []).map(String))
        let cleared = 0
        for (const id of [...annoMarkers.keys()]) {
          if (!ids.has(id)) continue
          const record = annoMarkers.get(id)
          if (record?.marker) record.marker.remove()
          annoMarkers.delete(id)
          cleared += 1
        }
        if (anno?.editingId && ids.has(anno.editingId)) cleanupDraft(false)
        positionAnnoMarkers()
        return { cleared }
      }
      case 'annotation.cancel':
        return cancelAnnotation()
      case 'ping':
        return { pong: true }
      default:
        throw new PageError('UNKNOWN_COMMAND', `未知页面命令: ${command}`)
    }
  }

  browser.runtime.onMessage.addListener((message) => {
    if (!message || message.type !== 'dshuf:command') return undefined
    if (message.command === 'ping') return Promise.resolve({ ok: true, data: { pong: true } })
    return Promise.resolve()
      .then(() => handleCommand(message.command, message.params || {}))
      .then(
        (data) => ({ ok: true, data }),
        (error) => ({ ok: false, error: normalizeError(error) }),
      )
  })
})()
