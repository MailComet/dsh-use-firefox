import { defineTool } from '@deepseek-ai/dsh-tools'
import { BridgeError } from './bridge.js'
import { formatTab, formatTabs, oneLine, truncate } from './format.js'
import { descriptorSummary } from './policy.js'

function textOutput() {
  return {
    schema: { type: 'string' },
    render: (_args, value) => [{ type: 'text', text: String(value) }],
  }
}

function toToolError(runtime, error) {
  if (error instanceof BridgeError) {
    const wrapped = new Error(runtime.formatError(error))
    wrapped.code = error.code
    wrapped.next = error.next
    return wrapped
  }
  if (error instanceof Error) return error
  return new Error(String(error))
}

function guarded(runtime, fn) {
  return async (args, exec) => {
    try {
      return await fn(args, exec)
    } catch (error) {
      throw toToolError(runtime, error)
    }
  }
}

function tabLine(tab) {
  if (!tab) return ''
  return `tab ${tab.tabId} · ${tab.title || '(untitled)'} — ${tab.url || 'about:blank'}`
}

function withSnapshot(runtime, exec, tabId, include, options = {}) {
  if (!include) return ''
  return `\n\n${runtime.snapshot(exec.agent, tabId, options)}`
}

async function tabInfo(runtime, tabId, options = {}) {
  try {
    return await runtime.tabInfo(tabId, options)
  } catch {
    return null
  }
}

function clientOptions(args = {}) {
  return args.client_id ? { clientId: String(args.client_id) } : {}
}

function locatorParams(args = {}) {
  return {
    selector: args.selector,
    role: args.role,
    name: args.name,
    label: args.label,
    placeholder: args.placeholder,
    test_id: args.test_id,
    target_text: args.target_text,
    index: args.index,
    exact: args.exact,
  }
}

function actionOptions(args = {}, exec) {
  return { ...clientOptions(args), signal: exec?.signal }
}

function frameParams(args = {}) {
  return args.frame_id === undefined ? {} : { frameId: args.frame_id }
}

function targetActionParams(args = {}) {
  return {
    ref: args.ref,
    ...locatorParams(args),
    frame_id: args.frame_id,
    timeout_ms: args.timeout_ms,
  }
}

export function registerTools(ctx, runtime) {
  ctx.effect(() => ctx.tools.register(defineTool({
    name: 'browser_status',
    description:
      'Show the Firefox extension connection, current access mode, DSH tab group, and the token/bridge setup information. Call this first when a Firefox task starts or when browser tools fail.',
    parameters: {},
    output: textOutput(),
    execute: guarded(runtime, async () => runtime.statusText()),
  })), 'dsh-use-firefox: browser_status')

  ctx.effect(() => ctx.tools.register(defineTool({
    name: 'browser_tabs',
    description:
      'List or manage Firefox tabs. action=list returns DSH-group tabs (all tabs in readonly), action=open opens a URL in the DSH group, select focuses a tab, close closes a DSH-group tab, claim moves a tab into the DSH group, release moves it out. In readonly mode list can include personal tabs; actions that change pages remain denied.',
    parameters: {
      action: { type: 'string', enum: ['list', 'open', 'select', 'close', 'claim', 'release', 'cleanup'], required: true, description: 'list, open, select, close, claim, release, or cleanup owned tabs' },
      url: { type: 'string', description: 'URL for action=open' },
      tab_id: { type: 'integer', description: 'Tab id for select/close/navigate' },
      active: { type: 'boolean', description: 'For open: bring the tab to the front (default false)' },
      window_id: { type: 'integer', description: 'Firefox window id for list/open' },
      client_id: { type: 'string', description: 'Firefox bridge client id when multiple clients are connected' },
    },
    output: textOutput(),
    execute: guarded(runtime, async (args, exec) => {
      if (args.action === 'list') {
        return formatTabs(await runtime.listTabs({ windowId: args.window_id, ...clientOptions(args) }), runtime.groupTitle)
      }
      if (args.action === 'open') {
        if (!args.url) throw new BridgeError('BAD_URL', 'browser_tabs action=open 需要 url')
        await runtime.authorize(exec, { action: 'tabs.open', url: args.url, toolName: 'browser_tabs' })
        const tab = await runtime.openTab(exec.agent, { url: args.url, active: args.active === true, windowId: args.window_id, ...clientOptions(args) })
        return `已打开并加入 ${runtime.groupTitle} 分组:\n${formatTab(tab)}`
      }
      if (args.action === 'cleanup') {
        await runtime.authorize(exec, { action: 'tabs.close', toolName: 'browser_tabs' })
        const result = await runtime.cleanupTabs(exec.agent, clientOptions(args))
        return `已清理 ${result.closed.length} 个本 Agent 的标签页${result.closed.length ? `: ${result.closed.join(', ')}` : ''}`
      }
      const tabId = await runtime.resolveTabId(exec.agent, args.tab_id, clientOptions(args))
      if (args.action === 'select') {
        await runtime.authorize(exec, { action: 'tabs.select', toolName: 'browser_tabs' })
        const tab = await runtime.selectTab(exec.agent, tabId, clientOptions(args))
        return `已切换到 ${formatTab(tab)}`
      }
      if (args.action === 'claim') {
        await runtime.authorize(exec, { action: 'tabs.claim', toolName: 'browser_tabs' })
        const tab = await runtime.claimTab(exec.agent, tabId, clientOptions(args))
        return `已接管到 ${runtime.groupTitle} 分组:\n${formatTab(tab)}`
      }
      if (args.action === 'release') {
        await runtime.authorize(exec, { action: 'tabs.release', toolName: 'browser_tabs' })
        const tab = await runtime.releaseTab(exec.agent, tabId, clientOptions(args))
        return `已移出 ${runtime.groupTitle} 分组:\n${formatTab(tab)}`
      }
      await runtime.authorize(exec, {
        action: 'tabs.close',
        tab: await tabInfo(runtime, tabId, clientOptions(args)),
        toolName: 'browser_tabs',
      })
      await runtime.closeTab(exec.agent, tabId, clientOptions(args))
      return `已关闭 DSH 分组标签页 ${tabId}`
    }),
  })), 'dsh-use-firefox: browser_tabs')

  ctx.effect(() => ctx.tools.register(defineTool({
    name: 'browser_navigate',
    description:
      'Open a URL in the DSH group. Without tab_id it opens a new background tab in the group; with tab_id it navigates that existing group tab. Waits for the page load, then returns the tab. Use browser_read to inspect the page.',
      parameters: {
        url: { type: 'string', required: true, description: 'http(s) URL or a browser-supported URL' },
        tab_id: { type: 'integer', description: 'Existing DSH-group tab to navigate; omit to open a new tab' },
        active: { type: 'boolean', description: 'Bring the tab to the front (default false)' },
        window_id: { type: 'integer', description: 'Firefox window id when opening a new tab' },
        client_id: { type: 'string', description: 'Firefox bridge client id' },
      },
    output: textOutput(),
    execute: guarded(runtime, async (args, exec) => {
      await runtime.authorize(exec, {
        action: 'navigate',
        tab: args.tab_id ? await tabInfo(runtime, args.tab_id, clientOptions(args)) : null,
        url: args.url,
        text: args.url,
        toolName: 'browser_navigate',
      })
      const tab = await runtime.navigate(exec.agent, {
        url: args.url,
        tabId: args.tab_id,
        active: args.active === true,
        windowId: args.window_id,
        ...clientOptions(args),
      })
      return `已导航:\n${formatTab(tab)}`
    }),
  })), 'dsh-use-firefox: browser_navigate')

  ctx.effect(() => ctx.tools.register(defineTool({
    name: 'browser_read',
    description:
      'Read a Firefox tab as a text snapshot: URL/title, paged visible text, interactive elements with frame-qualified refs, clickable candidates, forms, dialogs, CAPTCHA hints, frames, headings, tables and lists. Normally only DSH-group tabs are allowed; in readonly mode a tab outside the group may also be read. Use text_offset/element_offset to read more; refs expire when the page changes.',
    parameters: {
      tab_id: { type: 'integer', description: 'Tab id; defaults to the current agent tab. In readonly mode this may be a tab outside the DSH group.' },
      max_chars: { type: 'integer', description: 'Maximum visible text characters (default from plugin config)' },
      text_offset: { type: 'integer', description: 'Start offset in the page text; use nextTextOffset from the previous read' },
      element_offset: { type: 'integer', description: 'Start offset in the interactive element list' },
      element_limit: { type: 'integer', description: 'Maximum elements to return (default 250, max 1000)' },
      frame_id: { type: 'integer', description: 'Only read this frame; omit to read all frames' },
      include_clickables: { type: 'boolean', description: 'Include cursor:pointer candidates without a semantic role (default true)' },
      client_id: { type: 'string', description: 'Firefox bridge client id' },
    },
    output: textOutput(),
    execute: guarded(runtime, async (args, exec) => runtime.snapshot(exec.agent, args.tab_id, {
      maxChars: args.max_chars,
      textOffset: args.text_offset,
      elementOffset: args.element_offset,
      elementLimit: args.element_limit,
      frameId: args.frame_id,
      includeClickables: args.include_clickables,
      ...clientOptions(args),
      signal: exec.signal,
    })),
  })), 'dsh-use-firefox: browser_read')

  ctx.effect(() => ctx.tools.register(defineTool({
    name: 'browser_click',
    description:
      'Click an element in a DSH-group tab. Target by ref from browser_read, or by selector/role/name/label/placeholder/test_id/target_text (auto-waits up to timeout_ms). Supports left/right/middle button, double-click via click_count=2, modifiers, element-relative x/y and page coordinates page_x/page_y. Re-read the page to verify.',
    parameters: {
      ref: { type: 'string', description: 'Element ref such as f0:e12 from browser_read' },
      selector: { type: 'string', description: 'CSS selector' },
      role: { type: 'string', description: 'ARIA role, e.g. button' },
      name: { type: 'string', description: 'Accessible name contains/exact' },
      label: { type: 'string', description: 'Associated label text' },
      placeholder: { type: 'string', description: 'Placeholder text' },
      test_id: { type: 'string', description: 'data-testid/data-test/data-qa/data-cy value' },
      target_text: { type: 'string', description: 'Visible text of the target' },
      exact: { type: 'boolean', description: 'Match name/label/text exactly (default contains)' },
      index: { type: 'integer', description: 'Nth matching target (default 0)' },
      frame_id: { type: 'integer', description: 'Frame id from browser_read' },
      tab_id: { type: 'integer', description: 'DSH-group tab id; defaults to the current agent tab' },
      button: { type: 'string', enum: ['left', 'right', 'middle'], description: 'Mouse button (default left)' },
      click_count: { type: 'integer', description: '1 for click, 2 for double-click (default 1)' },
      modifiers: { type: 'array', items: { type: 'string' }, description: 'Modifier keys: control, shift, alt, meta' },
      x: { type: 'number', description: 'Element-relative x coordinate' },
      y: { type: 'number', description: 'Element-relative y coordinate' },
      page_x: { type: 'number', description: 'Page viewport x coordinate' },
      page_y: { type: 'number', description: 'Page viewport y coordinate' },
      force: { type: 'boolean', description: 'Skip the occlusion check' },
      timeout_ms: { type: 'integer', description: 'Auto-wait timeout for locators (default 5000)' },
      include_snapshot: { type: 'boolean', description: 'Append a fresh page snapshot after the click' },
      client_id: { type: 'string', description: 'Firefox bridge client id' },
    },
    output: textOutput(),
    execute: guarded(runtime, async (args, exec) => {
      const tabId = await runtime.resolveTabId(exec.agent, args.tab_id, clientOptions(args))
      const hasTarget = args.ref || args.selector || args.role || args.name || args.target_text || args.test_id
      const descriptor = runtime.mode === 'full' || !hasTarget
        ? null
        : await runtime.inspect(exec.agent, tabId, args.ref, {
          ...locatorParams(args),
          frame_id: args.frame_id,
          ...clientOptions(args),
        })
      await runtime.authorize(exec, {
        action: 'click',
        tab: await tabInfo(runtime, tabId, clientOptions(args)),
        descriptor,
        toolName: 'browser_click',
      })
      const result = await runtime.action(exec.agent, 'click', tabId, {
        ref: args.ref,
        ...locatorParams(args),
        frame_id: args.frame_id,
        button: args.button,
        clickCount: args.click_count,
        modifiers: args.modifiers,
        x: args.x,
        y: args.y,
        page_x: args.page_x,
        page_y: args.page_y,
        force: args.force,
        timeout_ms: args.timeout_ms,
      }, actionOptions(args, exec))
      const detail = result?.result || result
      const info = result?.tab || (await tabInfo(runtime, tabId, clientOptions(args)))
      const summary = detail?.descriptor ? descriptorSummary(detail.descriptor) : descriptorSummary(descriptor)
      void runtime.audit({ type: 'action', action: 'click', tab: tabId, ref: args.ref, selector: args.selector, target: summary, url: info?.url })
      let text = `已点击 ${args.ref || args.selector || args.target_text || args.name || '目标'}${summary ? ` (${summary})` : ''}`
      if (info) text += `\n${tabLine(info)}`
      if (result?.openedTabs?.length) text += `\n打开新标签页:\n${result.openedTabs.map((tab) => tabLine(tab)).join('\n')}`
      return text + withSnapshot(runtime, exec, tabId, args.include_snapshot === true, clientOptions(args))
    }),
  })), 'dsh-use-firefox: browser_click')

  ctx.effect(() => ctx.tools.register(defineTool({
    name: 'browser_type',
    description:
      'Type text/select an option/check a box in a DSH-group tab. Target by ref or selector/role/name/label/placeholder/test_id/target_text (auto-waits). Uses native value setters and input/change events so React/Vue controls work. Set submit=true only when the target is in a form; otherwise submitted=false with a note. Re-read the page to verify.',
    parameters: {
      ref: { type: 'string', description: 'Element ref such as f0:e12 from browser_read' },
      text: { type: 'string', required: true, description: 'Text to enter' },
      selector: { type: 'string', description: 'CSS selector' },
      role: { type: 'string', description: 'ARIA role' },
      name: { type: 'string', description: 'Accessible name' },
      label: { type: 'string', description: 'Associated label text' },
      placeholder: { type: 'string', description: 'Placeholder text' },
      test_id: { type: 'string', description: 'data-testid value' },
      target_text: { type: 'string', description: 'Visible target text' },
      exact: { type: 'boolean', description: 'Exact match' },
      index: { type: 'integer', description: 'Nth match' },
      frame_id: { type: 'integer', description: 'Frame id from browser_read' },
      tab_id: { type: 'integer', description: 'DSH-group tab id; defaults to the current agent tab' },
      clear: { type: 'boolean', description: 'Clear the existing value first (default true)' },
      submit: { type: 'boolean', description: 'Submit the containing form after typing' },
      checked: { type: 'boolean', description: 'For checkbox/radio: desired checked state' },
      values: { type: 'array', items: { type: 'string' }, description: 'For multi-select: option values/labels to select' },
      timeout_ms: { type: 'integer', description: 'Auto-wait timeout for locators' },
      include_snapshot: { type: 'boolean', description: 'Append a fresh page snapshot after typing' },
      client_id: { type: 'string', description: 'Firefox bridge client id' },
    },
    output: textOutput(),
    execute: guarded(runtime, async (args, exec) => {
      const tabId = await runtime.resolveTabId(exec.agent, args.tab_id, clientOptions(args))
      const hasTarget = args.ref || args.selector || args.role || args.name || args.target_text || args.test_id
      const descriptor = runtime.mode === 'full' || !hasTarget
        ? null
        : await runtime.inspect(exec.agent, tabId, args.ref, {
          ...locatorParams(args),
          frame_id: args.frame_id,
          ...clientOptions(args),
        })
      await runtime.authorize(exec, {
        action: 'type',
        tab: await tabInfo(runtime, tabId, clientOptions(args)),
        descriptor,
        text: args.text,
        toolName: 'browser_type',
      })
      const result = await runtime.action(exec.agent, 'type', tabId, {
        ref: args.ref,
        ...locatorParams(args),
        frame_id: args.frame_id,
        text: args.text,
        clear: args.clear !== false,
        submit: args.submit === true,
        checked: args.checked,
        values: args.values,
        timeout_ms: args.timeout_ms,
      }, actionOptions(args, exec))
      const detail = result?.result || result
      const sensitive = descriptor?.sensitive === true || detail?.descriptor?.sensitive === true
      void runtime.audit({
        type: 'action',
        action: 'type',
        tab: tabId,
        ref: args.ref,
        selector: args.selector,
        text: sensitive ? '[redacted]' : oneLine(args.text, 200),
        sensitive,
      })
      const info = result?.tab || (await tabInfo(runtime, tabId, clientOptions(args)))
      let text = `已输入 ${args.ref || args.selector || args.name || args.target_text || '目标'}${detail?.submitted ? ' 并提交表单' : ''}${detail?.submitError ? `；${detail.submitError}` : ''}${sensitive ? '（敏感内容已隐藏）' : ''}`
      if (info) text += `\n${tabLine(info)}`
      return text + withSnapshot(runtime, exec, tabId, args.include_snapshot === true, clientOptions(args))
    }),
  })), 'dsh-use-firefox: browser_type')

  ctx.effect(() => ctx.tools.register(defineTool({
    name: 'browser_press',
    description:
      'Dispatch a keyboard key to the focused element in a DSH-group tab. Supports Enter (submits the active form), Tab/Shift+Tab (moves focus), Escape, arrows/select options, PageUp/PageDown, Home/End, Backspace, Delete, letters and modifier combinations such as Control+A. Native browser-chrome behavior still requires the page JS or user; the tool explicitly emulates common defaults.',
    parameters: {
      key: { type: 'string', required: true, description: 'Key name or combination, e.g. Enter, Tab, Control+A, Shift+Tab' },
      modifiers: { type: 'array', items: { type: 'string' }, description: 'Modifier keys: control, shift, alt, meta' },
      tab_id: { type: 'integer', description: 'DSH-group tab id; defaults to the current agent tab' },
      frame_id: { type: 'integer', description: 'Frame id' },
      client_id: { type: 'string', description: 'Firefox bridge client id' },
      include_snapshot: { type: 'boolean', description: 'Append a fresh page snapshot after the key' },
    },
    output: textOutput(),
    execute: guarded(runtime, async (args, exec) => {
      const tabId = await runtime.resolveTabId(exec.agent, args.tab_id, clientOptions(args))
      await runtime.authorize(exec, {
        action: 'press',
        tab: await tabInfo(runtime, tabId, clientOptions(args)),
        text: args.key,
        toolName: 'browser_press',
      })
      const result = await runtime.action(exec.agent, 'press', tabId, {
        key: args.key,
        modifiers: args.modifiers,
        frame_id: args.frame_id,
      }, actionOptions(args, exec))
      const detail = result?.result || result
      const info = result?.tab || (await tabInfo(runtime, tabId, clientOptions(args)))
      const sensitive = detail?.descriptor?.sensitive === true
      void runtime.audit({ type: 'action', action: 'press', tab: tabId, key: sensitive ? '[redacted]' : args.key })
      let text = `已按键 ${args.key}${detail?.inserted ? '（已插入文本）' : ''}${detail?.defaultAction ? `（${detail.defaultAction}）` : ''}`
      if (info) text += `\n${tabLine(info)}`
      return text + withSnapshot(runtime, exec, tabId, args.include_snapshot === true, clientOptions(args))
    }),
  })), 'dsh-use-firefox: browser_press')

  ctx.effect(() => ctx.tools.register(defineTool({
    name: 'browser_scroll',
    description:
      'Scroll a DSH-group tab. Direction can be up/down/left/right/top/bottom, or scroll a ref/selector into the center. Use pixels for an explicit distance or amount for wheel steps. Returns the resulting scroll position and container.',
    parameters: {
      direction: { type: 'string', enum: ['up', 'down', 'left', 'right', 'top', 'bottom'], description: 'Scroll direction (default down)' },
      amount: { type: 'integer', description: 'Number of wheel steps (default 3)' },
      pixels: { type: 'integer', description: 'Explicit pixel distance (overrides amount)' },
      ref: { type: 'string', description: 'Optional element ref to scroll into view' },
      selector: { type: 'string', description: 'CSS selector to scroll into view' },
      tab_id: { type: 'integer', description: 'DSH-group tab id; defaults to the current agent tab' },
      frame_id: { type: 'integer', description: 'Frame id' },
      client_id: { type: 'string', description: 'Firefox bridge client id' },
    },
    output: textOutput(),
    execute: guarded(runtime, async (args, exec) => {
      const result = await runtime.action(exec.agent, 'scroll', args.tab_id, {
        direction: args.direction || 'down',
        amount: args.amount || 3,
        pixels: args.pixels,
        ref: args.ref,
        selector: args.selector,
        frame_id: args.frame_id,
      }, actionOptions(args, exec))
      const container = result?.container
      const windowPart = `scroll: window ${Math.round(result?.x || 0)},${Math.round(result?.y || 0)}`
      if (!container) return windowPart
      const label = `${container.tag || 'element'}${container.id ? `#${container.id}` : ''}`
      return `${windowPart} · container ${label} ${container.scrollTop ?? 0}/${container.scrollHeight ?? 0}`
    }),
  })), 'dsh-use-firefox: browser_scroll')

  ctx.effect(() => ctx.tools.register(defineTool({
    name: 'browser_wait',
    description:
      'Wait for a browser state in a DSH-group tab: text, CSS selector, URL, visibility state, or input value; gone=true waits for absence. Returns found=true or a timeout notice. Use for slow SPA pages before browser_read.',
    parameters: {
      text: { type: 'string', description: 'Visible text to wait for' },
      selector: { type: 'string', description: 'CSS selector to wait for' },
      url: { type: 'string', description: 'Wait for the page URL to contain this value' },
      state: { type: 'string', enum: ['visible', 'hidden', 'enabled', 'disabled', 'attached'], description: 'Wait for a selector state' },
      value: { type: 'string', description: 'Wait for selector value' },
      gone: { type: 'boolean', description: 'Wait for absence instead of presence' },
      timeout_ms: { type: 'integer', description: 'Timeout in milliseconds (default 5000, max 30000)' },
      tab_id: { type: 'integer', description: 'DSH-group tab id; defaults to the current agent tab' },
      frame_id: { type: 'integer', description: 'Frame id' },
      client_id: { type: 'string', description: 'Firefox bridge client id' },
    },
    output: textOutput(),
    execute: guarded(runtime, async (args, exec) => {
      if (!args.text && !args.selector && !args.url) throw new BridgeError('BAD_WAIT', 'browser_wait 需要 text、selector 或 url')
      const result = await runtime.action(exec.agent, 'wait', args.tab_id, {
        text: args.text,
        selector: args.selector,
        url: args.url,
        state: args.state,
        value: args.value,
        gone: args.gone === true,
        frame_id: args.frame_id,
        timeoutMs: Math.min(Number(args.timeout_ms || 5000), 30_000),
      }, actionOptions(args, exec))
      return result?.found === false
        ? `等待超时，目标未出现。${result.url ? `当前 URL: ${result.url}` : ''}`
        : `目标已出现。${result.url ? `当前 URL: ${result.url}` : ''}`
    }),
  })), 'dsh-use-firefox: browser_wait')

  ctx.effect(() => ctx.tools.register(defineTool({
    name: 'browser_screenshot',
    description:
      'Capture a Firefox tab as PNG/JPEG and save it under ~/.dsh/browser/screenshots. Default is the visible viewport; full_page=true stitches the full page; ref/selector captures an element or region. Readonly mode may capture tabs outside the DSH group. Returns path, dimensions and tab info.',
    parameters: {
      tab_id: { type: 'integer', description: 'DSH-group tab id; defaults to the current agent tab' },
      format: { type: 'string', enum: ['png', 'jpeg'], description: 'Image format (default png)' },
      full_page: { type: 'boolean', description: 'Capture the full scrollable page' },
      ref: { type: 'string', description: 'Element ref to capture' },
      selector: { type: 'string', description: 'CSS selector to capture' },
      role: { type: 'string', description: 'ARIA role to capture' },
      name: { type: 'string', description: 'Accessible name to capture' },
      target_text: { type: 'string', description: 'Visible text to capture' },
      test_id: { type: 'string', description: 'data-testid to capture' },
      frame_id: { type: 'integer', description: 'Frame id' },
      quality: { type: 'number', description: 'JPEG quality 0-1' },
      client_id: { type: 'string', description: 'Firefox bridge client id' },
    },
    output: textOutput(),
    execute: guarded(runtime, async (args, exec) => {
      const result = await runtime.screenshot(exec.agent, args.tab_id, {
        format: args.format || 'png',
        fullPage: args.full_page === true,
        ref: args.ref,
        selector: args.selector,
        role: args.role,
        name: args.name,
        targetText: args.target_text,
        testId: args.test_id,
        frameId: args.frame_id,
        quality: args.quality,
        ...clientOptions(args),
        signal: exec.signal,
      })
      return `截图已保存: ${result.file}\n${result.bytes} bytes${result.width ? ` · ${result.width}x${result.height}` : ''}${result.fullPage ? ' · full page' : ''}\n${result.tab ? tabLine(result.tab) : ''}`.trim()
    }),
  })), 'dsh-use-firefox: browser_screenshot')

  ctx.effect(() => ctx.tools.register(defineTool({
    name: 'browser_annotate',
    description:
      'Ask the user to annotate a DSH-group page in Firefox: the user picks an element, selects text, or draws a region and writes a note. With wait=true the tool waits and returns the annotation; with wait=false it only enters annotation mode and returns immediately. The user can also start annotations from the extension toolbar popup.',
    parameters: {
      tab_id: { type: 'integer', description: 'DSH-group tab id to annotate; defaults to the current agent tab' },
      frame_id: { type: 'integer', description: 'Frame id from browser_read; annotate inside that iframe' },
      prompt: { type: 'string', description: 'One-line instruction shown in the annotation banner' },
      wait: { type: 'boolean', description: 'Wait for the user to finish and return the annotation (default true)' },
      timeout_ms: { type: 'integer', description: 'Wait timeout in milliseconds (default from plugin config)' },
      client_id: { type: 'string', description: 'Firefox bridge client id' },
    },
    output: textOutput(),
    execute: guarded(runtime, async (args, exec) => {
      return runtime.annotate(exec, {
        tabId: args.tab_id,
        prompt: args.prompt || '',
        wait: args.wait !== false,
        timeoutMs: args.timeout_ms,
        frameId: args.frame_id,
        ...clientOptions(args),
      })
    }),
  })), 'dsh-use-firefox: browser_annotate')

  ctx.effect(() => ctx.tools.register(defineTool({
    name: 'browser_hover',
    description:
      'Move the pointer over an element in a DSH-group tab, target by ref or selector/role/name/target_text. Triggers pointer/mouse events and page JS hover handlers; CSS :hover-only menus may still require a real pointer.',
    parameters: {
      ref: { type: 'string', description: 'Element ref' },
      selector: { type: 'string', description: 'CSS selector' },
      role: { type: 'string', description: 'ARIA role' },
      name: { type: 'string', description: 'Accessible name' },
      target_text: { type: 'string', description: 'Visible text' },
      test_id: { type: 'string', description: 'data-testid' },
      index: { type: 'integer', description: 'Nth match' },
      frame_id: { type: 'integer', description: 'Frame id' },
      timeout_ms: { type: 'integer', description: 'Auto-wait timeout' },
      tab_id: { type: 'integer', description: 'Tab id' },
      client_id: { type: 'string', description: 'Firefox bridge client id' },
    },
    output: textOutput(),
    execute: guarded(runtime, async (args, exec) => {
      const tabId = await runtime.resolveTabId(exec.agent, args.tab_id, clientOptions(args))
      await runtime.authorize(exec, { action: 'hover', tab: await tabInfo(runtime, tabId, clientOptions(args)), toolName: 'browser_hover' })
      const result = await runtime.action(exec.agent, 'hover', tabId, targetActionParams(args), actionOptions(args, exec))
      return `已悬停 ${args.ref || args.selector || args.name || args.target_text || '目标'}\n${result?.tab ? tabLine(result.tab) : ''}`.trim()
    }),
  })), 'dsh-use-firefox: browser_hover')

  for (const [name, op, label] of [
    ['browser_dblclick', 'dblclick', '双击'],
    ['browser_contextmenu', 'contextmenu', '右键'],
  ]) {
    ctx.effect(() => ctx.tools.register(defineTool({
      name,
      description: `${label}一个 DSH 组内元素，目标可用 ref 或 selector/role/name/target_text 指定。页面 JS 处理器会收到事件；浏览器原生的双击/右键 UI 仍可能需要用户操作。`,
      parameters: {
        ref: { type: 'string', description: 'Element ref' },
        selector: { type: 'string', description: 'CSS selector' },
        role: { type: 'string', description: 'ARIA role' },
        name: { type: 'string', description: 'Accessible name' },
        target_text: { type: 'string', description: 'Visible text' },
        test_id: { type: 'string', description: 'data-testid' },
        index: { type: 'integer', description: 'Nth match' },
        frame_id: { type: 'integer', description: 'Frame id' },
        timeout_ms: { type: 'integer', description: 'Auto-wait timeout' },
        tab_id: { type: 'integer', description: 'Tab id' },
        client_id: { type: 'string', description: 'Firefox bridge client id' },
      },
      output: textOutput(),
      execute: guarded(runtime, async (args, exec) => {
        const tabId = await runtime.resolveTabId(exec.agent, args.tab_id, clientOptions(args))
        await runtime.authorize(exec, { action: 'click', tab: await tabInfo(runtime, tabId, clientOptions(args)), toolName: name })
        const result = await runtime.action(exec.agent, op, tabId, targetActionParams(args), actionOptions(args, exec))
        return `已${label} ${args.ref || args.selector || args.name || args.target_text || '目标'}\n${result?.tab ? tabLine(result.tab) : ''}`.trim()
      }),
    })), `dsh-use-firefox: ${name}`)
  }

  ctx.effect(() => ctx.tools.register(defineTool({
    name: 'browser_pointer',
    description:
      'Low-level pointer action in a DSH-group tab: move, down, or up at an element or viewport page coordinates. Useful for hover/drag/canvas interactions that need separate press/release steps.',
    parameters: {
      action: { type: 'string', enum: ['move', 'down', 'up'], required: true, description: 'move, down, or up' },
      ref: { type: 'string', description: 'Element ref' },
      selector: { type: 'string', description: 'CSS selector' },
      role: { type: 'string', description: 'ARIA role' },
      name: { type: 'string', description: 'Accessible name' },
      target_text: { type: 'string', description: 'Visible text' },
      page_x: { type: 'number', description: 'Viewport x coordinate' },
      page_y: { type: 'number', description: 'Viewport y coordinate' },
      button: { type: 'string', enum: ['left', 'right', 'middle'], description: 'Button' },
      modifiers: { type: 'array', items: { type: 'string' }, description: 'Modifiers' },
      frame_id: { type: 'integer', description: 'Frame id' },
      tab_id: { type: 'integer', description: 'Tab id' },
      client_id: { type: 'string', description: 'Firefox bridge client id' },
    },
    output: textOutput(),
    execute: guarded(runtime, async (args, exec) => {
      const tabId = await runtime.resolveTabId(exec.agent, args.tab_id, clientOptions(args))
      if (args.action !== 'move') await runtime.authorize(exec, { action: 'pointer', tab: await tabInfo(runtime, tabId, clientOptions(args)), toolName: 'browser_pointer' })
      const result = await runtime.action(exec.agent, 'pointer', tabId, {
        ...targetActionParams(args),
        action: args.action,
        page_x: args.page_x,
        page_y: args.page_y,
        button: args.button,
        modifiers: args.modifiers,
      }, actionOptions(args, exec))
      const detail = result?.result || result
      return `指针 ${args.action} @ ${detail?.x ?? args.page_x ?? '?'},${detail?.y ?? args.page_y ?? '?'}`
    }),
  })), 'dsh-use-firefox: browser_pointer')

  ctx.effect(() => ctx.tools.register(defineTool({
    name: 'browser_drag',
    description:
      'Drag from one element to another in a DSH-group tab, dispatching HTML5 dragstart/dragover/drop events with a DataTransfer. Supports source/target refs or locators and optional text data; native OS drag behavior still needs a real pointer.',
    parameters: {
      ref: { type: 'string', description: 'Source element ref' },
      selector: { type: 'string', description: 'Source CSS selector' },
      role: { type: 'string', description: 'Source role' },
      name: { type: 'string', description: 'Source name' },
      source_text: { type: 'string', description: 'Source visible text' },
      target_selector: { type: 'string', description: 'Target CSS selector' },
      target_role: { type: 'string', description: 'Target role' },
      target_name: { type: 'string', description: 'Target name' },
      target_text: { type: 'string', description: 'Target visible text' },
      target_page_x: { type: 'number', description: 'Target viewport x' },
      target_page_y: { type: 'number', description: 'Target viewport y' },
      data: { type: 'string', description: 'text/plain drag data' },
      frame_id: { type: 'integer', description: 'Frame id' },
      tab_id: { type: 'integer', description: 'Tab id' },
      client_id: { type: 'string', description: 'Firefox bridge client id' },
    },
    output: textOutput(),
    execute: guarded(runtime, async (args, exec) => {
      const tabId = await runtime.resolveTabId(exec.agent, args.tab_id, clientOptions(args))
      await runtime.authorize(exec, { action: 'drag', tab: await tabInfo(runtime, tabId, clientOptions(args)), toolName: 'browser_drag' })
      const result = await runtime.action(exec.agent, 'drag', tabId, {
        source_ref: args.ref,
        source_selector: args.selector,
        source_role: args.role,
        source_name: args.name,
        source_text: args.source_text,
        ref: args.ref,
        selector: args.selector,
        role: args.role,
        name: args.name,
        target_text: args.target_text,
        target_selector: args.target_selector,
        target_role: args.target_role,
        target_name: args.target_name,
        target_page_x: args.target_page_x,
        target_page_y: args.target_page_y,
        data: args.data,
      }, actionOptions(args, exec))
      return `已完成拖拽\n${result?.tab ? tabLine(result.tab) : ''}`.trim()
    }),
  })), 'dsh-use-firefox: browser_drag')

  ctx.effect(() => ctx.tools.register(defineTool({
    name: 'browser_upload',
    description:
      'Upload one or more local files through a file input or drop target in a DSH-group tab. Reads the file bytes in the host and assigns them via DataTransfer in the page. This is a sensitive action and asks for approval in auto/ask modes.',
    parameters: {
      paths: { type: 'array', items: { type: 'string' }, required: true, description: 'Absolute local file paths' },
      ref: { type: 'string', description: 'File input/drop target ref' },
      selector: { type: 'string', description: 'CSS selector' },
      tab_id: { type: 'integer', description: 'Tab id' },
      frame_id: { type: 'integer', description: 'Frame id' },
      client_id: { type: 'string', description: 'Firefox bridge client id' },
    },
    output: textOutput(),
    execute: guarded(runtime, async (args, exec) => {
      const tabId = await runtime.resolveTabId(exec.agent, args.tab_id, clientOptions(args))
      await runtime.authorize(exec, { action: 'upload', tab: await tabInfo(runtime, tabId, clientOptions(args)), toolName: 'browser_upload', text: args.paths.join(', ') })
      const result = await runtime.upload(exec.agent, {
        tabId,
        paths: args.paths,
        ref: args.ref,
        selector: args.selector,
        frameId: args.frame_id,
        ...clientOptions(args),
      })
      return `已上传 ${result?.result?.uploaded?.map((file) => file.name).join(', ') || args.paths.join(', ')}`
    }),
  })), 'dsh-use-firefox: browser_upload')

  ctx.effect(() => ctx.tools.register(defineTool({
    name: 'browser_download',
    description:
      'Download an http(s)/data/blob URL through Firefox and optionally wait for completion. Returns the download id, filename, state and path when available.',
    parameters: {
      url: { type: 'string', required: true, description: 'Download URL' },
      filename: { type: 'string', description: 'Suggested filename' },
      wait: { type: 'boolean', description: 'Wait for completion (default true)' },
      timeout_ms: { type: 'integer', description: 'Wait timeout' },
      client_id: { type: 'string', description: 'Firefox bridge client id' },
    },
    output: textOutput(),
    execute: guarded(runtime, async (args, exec) => {
      await runtime.authorize(exec, { action: 'download', url: args.url, toolName: 'browser_download', text: args.url })
      const result = await runtime.download({ ...args, ...clientOptions(args) })
      const download = result?.download
      return download
        ? `下载 ${download.state}: ${download.filename || download.url}\n${download.filename || ''}`
        : `已开始下载 id=${result?.id}`
    }),
  })), 'dsh-use-firefox: browser_download')

  ctx.effect(() => ctx.tools.register(defineTool({
    name: 'browser_downloads',
    description: 'List recent Firefox downloads or wait for a download to finish.',
    parameters: {
      id: { type: 'integer', description: 'Download id' },
      state: { type: 'string', enum: ['in_progress', 'interrupted', 'complete'], description: 'Filter by state' },
      limit: { type: 'integer', description: 'Maximum results' },
      wait: { type: 'boolean', description: 'Wait for the download to finish' },
      timeout_ms: { type: 'integer', description: 'Wait timeout' },
      client_id: { type: 'string', description: 'Firefox bridge client id' },
    },
    output: textOutput(),
    execute: guarded(runtime, async (args, exec) => {
      const result = await runtime.downloads({ ...args, ...clientOptions(args) })
      if (result?.download) {
        const item = result.download
        return `下载 ${item.state}: ${item.filename || item.url}\nbytes=${item.bytesReceived}/${item.totalBytes}`
      }
      const items = Array.isArray(result?.items) ? result.items : []
      return items.length === 0 ? '没有下载记录。' : items.map((item) => `${item.id} · ${item.state} · ${item.filename || item.url}`).join('\n')
    }),
  })), 'dsh-use-firefox: browser_downloads')

  ctx.effect(() => ctx.tools.register(defineTool({
    name: 'browser_evaluate',
    description:
      'Evaluate a JavaScript expression/program in a DSH-group tab and return a JSON-safe value. This is powerful and treated as a sensitive mutating action; use it for structured extraction, custom widgets or values unavailable in the snapshot. Prefer browser_read for ordinary reading.',
    parameters: {
      script: { type: 'string', required: true, description: 'JavaScript source; return a JSON-safe value' },
      tab_id: { type: 'integer', description: 'Tab id' },
      frame_id: { type: 'integer', description: 'Frame id' },
      world: { type: 'string', enum: ['main', 'isolated'], description: 'Main page world (default) or isolated content world' },
      client_id: { type: 'string', description: 'Firefox bridge client id' },
    },
    output: textOutput(),
    execute: guarded(runtime, async (args, exec) => {
      const tabId = await runtime.resolveTabId(exec.agent, args.tab_id, clientOptions(args))
      await runtime.authorize(exec, { action: 'evaluate', tab: await tabInfo(runtime, tabId, clientOptions(args)), toolName: 'browser_evaluate' })
      const result = await runtime.evaluate(exec.agent, {
        tabId,
        script: args.script,
        frameId: args.frame_id,
        world: args.world,
        ...clientOptions(args),
      })
      return JSON.stringify(result?.value ?? null, null, 2)
    }),
  })), 'dsh-use-firefox: browser_evaluate')

  ctx.effect(() => ctx.tools.register(defineTool({
    name: 'browser_observe',
    description:
      'Read console logs, page errors and network requests from a DSH-group tab. action=install starts a page-world observer (requires a mutating mode), read returns the buffered events plus PerformanceResourceTiming entries, clear empties the buffer. Use this for debugging or API-level verification.',
    parameters: {
      action: { type: 'string', enum: ['install', 'read', 'clear'], description: 'install, read, or clear (default read)' },
      tab_id: { type: 'integer', description: 'Tab id' },
      frame_id: { type: 'integer', description: 'Frame id' },
      client_id: { type: 'string', description: 'Firefox bridge client id' },
    },
    output: textOutput(),
    execute: guarded(runtime, async (args, exec) => {
      const tabId = await runtime.resolveTabId(exec.agent, args.tab_id, clientOptions(args))
      if (args.action === 'install') {
        await runtime.authorize(exec, { action: 'evaluate', tab: await tabInfo(runtime, tabId, clientOptions(args)), toolName: 'browser_observe' })
      }
      const result = await runtime.observe(exec.agent, {
        tabId,
        action: args.action || 'read',
        frameId: args.frame_id,
        ...clientOptions(args),
      })
      const value = result?.value
      if (!value) return '观察器没有返回数据。'
      const lines = [`installedAt: ${value.installedAt || '—'}`]
      for (const event of (value.events || []).slice(-100)) {
        if (event.type === 'console') lines.push(`[console.${event.level}] ${event.text}`)
        else if (event.type === 'network') lines.push(`[${event.method || 'GET'} ${event.status || 'ERR'}] ${event.url}${event.error ? ` — ${event.error}` : ''} (${event.durationMs || 0}ms)`)
        else if (event.type === 'pageerror') lines.push(`[pageerror] ${event.message}`)
      }
      for (const resource of (value.resources || []).slice(-50)) {
        lines.push(`[resource.${resource.type}] ${resource.name} (${resource.durationMs}ms)`)
      }
      return lines.join('\n')
    }),
  })), 'dsh-use-firefox: browser_observe')

  ctx.effect(() => ctx.tools.register(defineTool({
    name: 'browser_data',
    description:
      'Read browser-wide Firefox data: history, bookmarks, downloads or cookies for a URL. This is read-only; cookies are host-permission scoped and should be treated as sensitive.',
    parameters: {
      source: { type: 'string', enum: ['history', 'bookmarks', 'downloads', 'cookies'], required: true, description: 'Data source' },
      query: { type: 'string', description: 'Search text for history/bookmarks' },
      url: { type: 'string', description: 'URL for cookies' },
      name: { type: 'string', description: 'Cookie name filter' },
      state: { type: 'string', description: 'Download state filter' },
      limit: { type: 'integer', description: 'Maximum results' },
      startTime: { type: 'integer', description: 'History start timestamp (ms)' },
      client_id: { type: 'string', description: 'Firefox bridge client id' },
    },
    output: textOutput(),
    execute: guarded(runtime, async (args) => {
      const result = await runtime.data(args)
      const items = Array.isArray(result?.items) ? result.items : []
      if (items.length === 0) return '没有数据。'
      return items.map((item) => {
        if (result.source === 'cookies') return `${item.name}=${item.value} · ${item.domain}${item.httpOnly ? ' HttpOnly' : ''}`
        if (result.source === 'downloads') return `${item.id} · ${item.state} · ${item.filename || item.url}`
        return `${item.title || item.name || '(untitled)'} — ${item.url || item.id || ''}`
      }).join('\n')
    }),
  })), 'dsh-use-firefox: browser_data')

  ctx.effect(() => ctx.tools.register(defineTool({
    name: 'browser_dialog',
    description:
      'Handle page JavaScript dialogs by installing a main-world bridge. install wraps alert/confirm/prompt and beforeunload for future dialogs, configure changes the synchronous policy, read returns observed dialog events. A dialog that is already open cannot be dismissed by an extension; use install before triggering it.',
    parameters: {
      action: { type: 'string', enum: ['install', 'read', 'configure'], description: 'install, read, or configure' },
      policy: {
        type: 'object',
        properties: {},
        additionalProperties: true,
        description: 'Policy: alert (accept), confirm (boolean), prompt (string|null), beforeunload (boolean)',
      },
      tab_id: { type: 'integer', description: 'Tab id' },
      frame_id: { type: 'integer', description: 'Frame id' },
      client_id: { type: 'string', description: 'Firefox bridge client id' },
    },
    output: textOutput(),
    execute: guarded(runtime, async (args, exec) => {
      const tabId = await runtime.resolveTabId(exec.agent, args.tab_id, clientOptions(args))
      if (args.action === 'install' || args.action === 'configure') {
        await runtime.authorize(exec, { action: 'evaluate', tab: await tabInfo(runtime, tabId, clientOptions(args)), toolName: 'browser_dialog' })
      }
      const result = await runtime.dialog(exec.agent, {
        tabId,
        action: args.action || 'read',
        policy: args.policy,
        frameId: args.frame_id,
        ...clientOptions(args),
      })
      const value = result?.value
      if (!value) return '对话框桥没有返回数据。'
      if (!value.installed) return '对话框桥尚未安装；先 action=install，再触发页面弹窗。'
      const lines = [`installedAt: ${value.installedAt || '—'}`, `policy: ${JSON.stringify(value.policy || {})}`]
      for (const event of (value.events || []).slice(-50)) {
        lines.push(`[${event.type}] ${event.message} → ${JSON.stringify(event.response)}`)
      }
      return lines.join('\n')
    }),
  })), 'dsh-use-firefox: browser_dialog')

  ctx.effect(() => ctx.tools.register(defineTool({
    name: 'browser_batch',
    description:
      'Run a sequence of browser actions in one tool call. This reduces model round trips for forms and multi-step UI flows; it is not a full scripting language and does not loop. Each action is still mode-checked and audited. action values: click, type, press, hover, dblclick, contextmenu, scroll, wait, read, screenshot, evaluate.',
    parameters: {
      actions: {
        type: 'array',
        required: true,
        items: { type: 'object', properties: {}, additionalProperties: true },
        description: 'Sequential action objects',
      },
      stop_on_error: { type: 'boolean', description: 'Stop at the first error (default true)' },
      tab_id: { type: 'integer', description: 'Default tab id' },
      frame_id: { type: 'integer', description: 'Default frame id' },
      client_id: { type: 'string', description: 'Firefox bridge client id' },
    },
    output: textOutput(),
    execute: guarded(runtime, async (args, exec) => {
      const actions = Array.isArray(args.actions) ? args.actions : []
      if (actions.length === 0) throw new BridgeError('BAD_BATCH', 'browser_batch 需要至少一个 action')
      if (actions.length > 50) throw new BridgeError('BAD_BATCH', 'browser_batch 单次最多 50 个 action')
      const options = { ...clientOptions(args), signal: exec.signal }
      const results = []
      for (const [index, raw] of actions.entries()) {
        const action = raw && typeof raw === 'object' ? raw : {}
        const tabId = await runtime.resolveTabId(exec.agent, action.tab_id ?? args.tab_id, options)
        const frameId = action.frame_id ?? args.frame_id
        const target = {
          ref: action.ref,
          ...locatorParams(action),
          frame_id: frameId,
          timeout_ms: action.timeout_ms,
        }
        try {
          let value
          if (action.action === 'read') {
            value = await runtime.snapshot(exec.agent, tabId, {
              maxChars: action.max_chars,
              textOffset: action.text_offset,
              elementOffset: action.element_offset,
              elementLimit: action.element_limit,
              frameId,
              ...options,
            })
            value = value.slice(0, 4000)
          } else if (action.action === 'screenshot') {
            const shot = await runtime.screenshot(exec.agent, tabId, {
              fullPage: action.full_page === true,
              ref: action.ref,
              selector: action.selector,
              frameId,
              ...options,
            })
            value = `screenshot ${shot.file} ${shot.width || '?'}x${shot.height || '?'}`
          } else if (action.action === 'evaluate') {
            await runtime.authorize(exec, { action: 'evaluate', tab: await tabInfo(runtime, tabId, options), toolName: 'browser_batch' })
            const result = await runtime.evaluate(exec.agent, { tabId, script: action.script, frameId, ...options })
            value = JSON.stringify(result?.value ?? null)
          } else if (action.action === 'wait') {
            const result = await runtime.action(exec.agent, 'wait', tabId, {
              text: action.text,
              selector: action.selector,
              url: action.url,
              state: action.state,
              value: action.value,
              gone: action.gone === true,
              frame_id: frameId,
              timeoutMs: action.timeout_ms,
            }, options)
            value = result?.found === false ? 'timeout' : 'found'
          } else {
            const actionName = action.action === 'dblclick' ? 'click'
              : action.action === 'contextmenu' ? 'click'
                : action.action
            await runtime.authorize(exec, { action: actionName, tab: await tabInfo(runtime, tabId, options), toolName: 'browser_batch' })
            const op = action.action === 'dblclick' ? 'dblclick'
              : action.action === 'contextmenu' ? 'contextmenu'
                : action.action
            const result = await runtime.action(exec.agent, op, tabId, {
              ...target,
              ...(action.action === 'dblclick' ? { clickCount: 2 } : {}),
              text: action.text,
              key: action.key,
              modifiers: action.modifiers,
              direction: action.direction,
              amount: action.amount,
              pixels: action.pixels,
              values: action.values,
              checked: action.checked,
            }, options)
            value = JSON.stringify(result?.result || result || null).slice(0, 2000)
          }
          results.push(`#${index + 1} ${action.action}: ${value}`)
        } catch (error) {
          results.push(`#${index + 1} ${action.action}: ERROR ${error?.message || String(error)}`)
          if (args.stop_on_error !== false) break
        }
      }
      return results.join('\n')
    }),
  })), 'dsh-use-firefox: browser_batch')
}
