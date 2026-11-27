// 等待包含指定请求理由的 Claude 桌面授权卡片，然后点击该卡片的会话授权按钮。
// 标准输出为 approved click 或 failed <原因>，等待期间在标准错误输出 waiting。
//
// osascript -l JavaScript approve-access-card.js <reason> [timeoutSec]
ObjC.import('ApplicationServices')
ObjC.import('AppKit')
ObjC.import('CoreGraphics')

const CLAUDE = 'com.anthropic.claudefordesktop'
// Claude 用 aria-keyshortcuts 标记会话授权按钮。
const ALLOW_SHORTCUT = 'Meta+Enter'
// 卡片的请求理由最多位于按钮上方四层。
const CARD_DEPTH = 4

function run(argv) {
  const reason = normalize(argv[0] || '')
  const timeoutMs = Number(argv[1] || 600) * 1000
  if (!reason) return 'failed no reason to recognise the card by'
  if (!$.AXIsProcessTrusted()) return 'failed this process has no Accessibility permission'

  const apps = $.NSRunningApplication.runningApplicationsWithBundleIdentifier(CLAUDE)
  if (apps.count === 0) return 'failed the Claude app is not running'
  const claude = apps.objectAtIndex(0)
  const pid = claude.processIdentifier
  const root = $.AXUIElementCreateApplication(pid)
  // 请求 Chromium 为辅助功能构建可访问性树。
  $.AXUIElementSetAttributeValue(root, $('AXManualAccessibility'), $.kCFBooleanTrue)

  const start = Date.now()
  while (!findCard(root, reason)) {
    if (Date.now() - start > timeoutMs) return 'failed no card showed up'
    console.log('waiting')
    delay(0.5)
  }
  while (isScreenLocked()) {
    if (Date.now() - start > timeoutMs) return 'failed the screen stayed locked'
    console.log('waiting')
    delay(1)
  }

  const card = findCard(root, reason)
  if (!card) return 'failed the card closed before it could be clicked'
  if (card.ambiguous) return 'failed multiple cards matched the request'

  const front = frontmostApplication()
  const wasInFront = isFrontmost(claude)
  try {
    if (!activate(claude)) return 'failed Claude could not come to the foreground'
    showWindow(card.allow)

    for (let i = 0; i < 20 && isFrontmost(claude) && !isScreenLocked(); i++) {
      const current = findCard(root, reason)
      if (!current || current.ambiguous || !$.CFEqual(current.allow, card.allow)) {
        return 'failed the card changed before it could be clicked'
      }
      if (i === 0) $.AXUIElementPerformAction(current.allow, $('AXScrollToVisible'))

      if (click(claude, current.allow)) {
        for (let j = 0; j < 8; j++) {
          if (!findCard(root, reason)) return 'approved click'
          delay(0.25)
        }
        return 'failed the card stayed up'
      }
      delay(0.1)
    }
    return 'failed the Allow button could not be reached in Claude'
  } finally {
    if (!wasInFront && front && !front.terminated && isFrontmost(claude) && !isScreenLocked()) activate(front)
  }
}

const normalize = text => text.replace(/\s+/g, ' ').trim()

const get = (el, attr) => {
  const ref = Ref()
  return $.AXUIElementCopyAttributeValue(el, $(attr), ref) === 0 ? ref[0] : undefined
}

// 元素类型的属性值需要从原始引用转换。
const getElement = (el, attr) => {
  const ref = get(el, attr)
  return ref ? ObjC.castRefToObject(ref) : undefined
}

const getText = (el, attr) => {
  const v = get(el, attr)
  if (v === undefined || v === null) return ''
  try {
    const s = ObjC.unwrap(ObjC.castRefToObject(v))
    return typeof s === 'string' ? s : ''
  } catch (e) {
    return ''
  }
}

const children = el => {
  const v = get(el, 'AXChildren')
  if (!v) return []
  const list = ObjC.castRefToObject(v)
  const out = []
  for (let i = 0; i < list.count; i++) out.push(list.objectAtIndex(i))
  return out
}

const containsText = (el, text) =>
  (getText(el, 'AXRole') === 'AXStaticText' && normalize(getText(el, 'AXValue')) === text) ||
  children(el).some(k => containsText(k, text))

// 仅选择与请求理由匹配的单个会话授权按钮。
const findCard = (root, reason) => {
  const allows = []
  const walk = el => {
    if (getText(el, 'AXRole') === 'AXButton' && getText(el, 'AXKeyShortcutsValue') === ALLOW_SHORTCUT) allows.push(el)
    children(el).forEach(walk)
  }
  walk(root)

  let match
  for (const allow of allows) {
    if (!/^allow\b/i.test(getText(allow, 'AXTitle') || getText(allow, 'AXDescription'))) continue
    let el = allow
    for (let up = 0; up < CARD_DEPTH && el; up++) {
      el = getElement(el, 'AXParent')
      if (el && containsText(el, reason)) {
        if (match) return { ambiguous: true }
        match = { allow }
        break
      }
    }
  }
  return match
}

const frontmostApplication = () => $.NSWorkspace.sharedWorkspace.frontmostApplication
const isFrontmost = app => Number(frontmostApplication()?.processIdentifier) === Number(app.processIdentifier)

const activate = app => {
  if (isFrontmost(app)) return true
  const path = ObjC.unwrap(app.bundleURL?.path)
  if (!path) return false

  // 通过 Launch Services 激活应用，并等待窗口服务器确认前台进程。
  try {
    const task = $.NSTask.launchedTaskWithLaunchPathArguments('/usr/bin/open', ['-a', path])
    task.waitUntilExit
    if (Number(task.terminationStatus) !== 0) return false
  } catch {
    return false
  }
  for (let i = 0; i < 20; i++) {
    if (isFrontmost(app)) return true
    delay(0.1)
  }
  return false
}

const showWindow = el => {
  let win = el
  while (win && getText(win, 'AXRole') !== 'AXWindow') win = getElement(win, 'AXParent')
  if (!win) return
  if (ObjC.unwrap(ObjC.castRefToObject(get(win, 'AXMinimized') ?? $.kCFBooleanFalse)) === true) {
    $.AXUIElementSetAttributeValue(win, $('AXMinimized'), $.kCFBooleanFalse)
  }
  $.AXUIElementPerformAction(win, $('AXRaise'))
}

const isScreenLocked = () => {
  const session = $.CGSessionCopyCurrentDictionary()
  if (!session) return false
  const locked = ObjC.castRefToObject(session).objectForKey('CGSSessionScreenIsLocked')
  return !locked.isNil() && ObjC.unwrap(locked) === true
}

// AXValue 的描述以 x/y 或 w/h 表示坐标和尺寸。
const readGeometry = (el, attr) => {
  const v = get(el, attr)
  if (!v) return undefined
  const description = ObjC.unwrap(ObjC.castRefToObject(v).description)
  const n = key => Number((description.match(new RegExp(`${key}:(-?[0-9.]+)`)) || [])[1])
  return attr === 'AXPosition' ? { x: n('x'), y: n('y') } : { w: n('w'), h: n('h') }
}

const hitsButton = (at, button) => {
  const ref = Ref()
  const system = $.AXUIElementCreateSystemWide()
  if ($.AXUIElementCopyElementAtPosition(system, at.x, at.y, ref) !== 0 || !ref[0]) return false

  let hit = ObjC.castRefToObject(ref[0])
  while (hit) {
    if ($.CFEqual(hit, button)) return true
    hit = getElement(hit, 'AXParent')
  }
  return false
}

const click = (claude, el) => {
  const pos = readGeometry(el, 'AXPosition')
  const size = readGeometry(el, 'AXSize')
  if (!pos || !size || ![pos.x, pos.y, size.w, size.h].every(Number.isFinite) || size.w <= 0 || size.h <= 0) return false

  const at = $.CGPointMake(pos.x + size.w / 2, pos.y + size.h / 2)
  const canClick = () => hitsButton(at, el) && isFrontmost(claude) && !isScreenLocked()
  if (!canClick()) return false

  const was = $.CGEventGetLocation($.CGEventCreate(null))
  const mouse = (type, point) => $.CGEventPost($.kCGHIDEventTap, $.CGEventCreateMouseEvent(null, type, point, $.kCGMouseButtonLeft))
  mouse($.kCGEventMouseMoved, at)
  try {
    // 鼠标移动可能触发界面变化，按下前重新确认顶层目标。
    delay(0.08)
    if (!canClick()) return false
    mouse($.kCGEventLeftMouseDown, at)
    mouse($.kCGEventLeftMouseUp, at)
    return true
  } finally {
    const current = $.CGEventGetLocation($.CGEventCreate(null))
    if (Math.abs(current.x - at.x) <= 1 && Math.abs(current.y - at.y) <= 1) mouse($.kCGEventMouseMoved, was)
  }
}
