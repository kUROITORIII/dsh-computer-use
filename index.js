/**
 * Windows computer-use tools: let the agent see the desktop, move the pointer,
 * click, drag, scroll, type, and press keys on the real desktop the user works in.
 *
 * Screen capture and input injection live in a long-lived PowerShell helper
 * (`scripts/host.ps1`) because Node offers no Win32 interop; this module owns
 * the model-facing tools, the coordinate space, approval gating, and image admission.
 * @module dsh-computer-use-windows
 */

import { spawn, spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'
import { appendFile, cp, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { DesktopHost } from './host.js'
import { Presence } from './presence.js'
import z from './vendor/schemastery.js'

/** The tool registry must exist before this plugin may register its tools. */
export const inject = ['tools']

/** Plugin row name reported by the Loader. */
export const name = 'computer-use-windows'

/** Version of the code actually running, read from the manifest beside this file. */
const PLUGIN_VERSION = (() => {
  try {
    return JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version ?? '0'
  } catch {
    return '0'
  }
})()

/** Tool names this plugin owns; every name is prefixed to stay collision-free. */
const TOOL_PREFIX = 'computer_'
/** Approval modes accepted from the plugin config. */
const APPROVAL_MODES = ['once-per-session', 'every-action', 'never']

/** Selectable edge-glow accents; DSH blue leads because it matches the app theme. */
const ACCENTS = {
  blue: '#2F7DF6',
  orange: '#FF8A3D',
  purple: '#8B5CF6',
  green: '#22C55E',
  pink: '#EC4899',
  red: '#EF4444',
}

/**
 * Cap on the downscaled screenshot width handed to the model. 1596 is exactly 38
 * cells of the model's 42 px patch grid; 1600 would be padded out to the same 38
 * cells anyway, so the extra 4 px only cost tokens. Do not round this up.
 */
const DEFAULT_MAX_IMAGE_WIDTH = 1596

/** Cap on how many windows one listing returns. */
const WINDOW_LIST_LIMIT = 60

/**
 * Model-facing guidance appended to the system prompt while the plugin is loaded.
 * It states only behavior these tools implement and the limits that change a plan.
 */
const GUIDANCE = `# Desktop control

The computer_* tools drive this Windows machine's real screen, pointer and keyboard. Use them for anything that lives on screen or inside an application — reading a dialog, operating a program, moving files the user can see, checking that something visual happened. Skip them for writing, reasoning, code and file edits that need no look: every picture costs the user time and tokens.

Details (parameters, costs, return shapes, pitfalls): docs/TOOLS.md in the folder that holds this plugin's index.js (dev machine: D:/DSH工作区/短期/computer-use/docs/TOOLS.md).

Pick by task:
- What does this window offer? computer_look — its UIA control list falls back to OCR, then to a picture. A screenshot is the last resort: canvas, games, apps with no elements.
- Text with positions but no control tree: computer_ocr; its @x,y are physical pixels, so click with space: "screen".
- A label too small to read, or a tight click on a coarse picture: computer_zoom, never a second screenshot.
- A small or repeated control: name it — target {text, role} clicks the control rectangle, anchor clicks that row's text (+ dx/dy). A coordinate is an estimate read off a downscaled picture.
- Steps already planned: computer_sequence, one call, one picture at the end.
- The same window many times: computer_windows, then computer_focus_window, then capture that window.
- Text into a field: computer_type with window and path — no focus stolen.
- Waiting for something: computer_wait (element / stable / pixel), never a screenshot loop.

Rules that change the outcome:
- Coordinates are pixels of the last returned image. space "screen" is only for numbers already in physical pixels (an OCR @x,y, a UIA rectangle). A coordinate outside the picture is refused, not clamped.
- An image older than the TTL is refused; pass allow_stale only when the target provably has not moved — it still compares pixels and refuses when they changed.
- A capture whose pixels match the previous one returns text only; the coordinates you already hold stay valid.
- Never pick one of many identical rows by coordinate. If target and anchor cannot tell two candidates apart, say so and stop instead of clicking a guess.
- Read the result line (real cursor position, what is under it) before believing a click worked, and confirm your own work in the same turn with a cheap look or zoom.
- The user may pause with Ctrl+Alt+Q: every input is refused with PAUSED. Stop, say what is left; do not retry.
- Nothing destructive — delete, send, purchase, close unsaved work — unless the user asked for exactly that.`

/** Every config key this plugin reads; anything else is a typo worth reporting. */
const KNOWN_SETTINGS = new Set([
  'approval', 'maxImageWidth', 'helperTimeoutMs', 'defaultMonitor', 'accent', 'mirror',
  'noticeSeconds', 'activateBeforeActing', 'stepTimeoutMs', 'retryOnce', 'failureLimit',
  'dockWindow', 'windowMode', 'dockWidth', 'dockHeight', 'dockMargin', 'clickPreview', 'previewMs',
  'settleMs', 'dedupeShots', 'changeRect', 'stepPauseMs', 'sequenceMaxSteps', 'uiaMinControls',
  'coordinateTtlMs', 'hotkey', 'hotkeyMode', 'dockHotkey', 'hotkeyPrompt',
  'clickSnap', 'snapRadius', 'verifyClick', 'retryOnMiss', 'hoverVerify', 'glideMs', 'cursorHalo',
  'shotDir', 'keepShots', 'previewCorner', 'previewFollow', 'pillCorner',
  'cardWidth', 'cardHeight', 'cardMargin', 'previewShotMs', 'zoomMaxSide', 'ocrMaxLines', 'ocrFallbackLines',
  'pauseHotkey', 'dockIdleMs',
  'cleanMode', 'effectGlow', 'effectBanner', 'effectPreview', 'effectCard',
  'effectTarget', 'effectClickPoint', 'effectNotice', 'effectDock', 'effectSurface',
  'dockCorner', 'noticeTitle',
])

/** Build one object-rooted parameter schema from its properties. */
function objectSchema(properties, required) {
  return {
    type: 'object',
    properties,
    ...required === undefined ? {} : { required },
  }
}

/** Shared output value: one model-facing summary of what happened. */
const SUMMARY_VALUE_SCHEMA = objectSchema({ summary: { type: 'string' } }, ['summary'])

/**
 * Screenshot output: the image reference plus its summary. The image is optional
 * because an unchanged screen is reported as text alone — re-sending identical
 * pixels would cost tokens without telling the model anything new.
 */
const SCREENSHOT_VALUE_SCHEMA = objectSchema({
  image: objectSchema({
    attachmentId: { type: 'string' },
    mediaType: { type: 'string' },
    bytes: { type: 'integer' },
    width: { type: 'integer' },
    height: { type: 'integer' },
    name: { type: 'string' },
  }, ['attachmentId', 'mediaType', 'bytes', 'width', 'height']),
  summary: { type: 'string' },
}, ['summary'])

/**
 * Render a capture result: the summary, plus the image only when one was actually
 * attached. An unchanged screen comes back as text alone by design.
 */
function renderCapture(_args, value) {
  if (value?.image === undefined) return [{ type: 'text', text: value.summary }]
  return [
    { type: 'text', text: value.summary },
    {
      type: 'image',
      attachment: {
        attachmentId: value.image.attachmentId,
        mediaType: value.image.mediaType,
        bytes: value.image.bytes,
        width: value.image.width,
        height: value.image.height,
        ...value.image.name === undefined ? {} : { name: value.image.name },
      },
    },
  ]
}

/**
 * 一张图该怎么说「坐标怎么读」。截图、裁剪图（只有变化那块）、zoom 三种形状共用这一句，
 * 所以「host 说没变、直接沿用上一张记录」那条提前返回也能拼出同样的说明（M3 / Q4）。
 */
function mappingTextFor(record) {
  if (record?.crop !== undefined) {
    const crop = record.crop
    return `This image is only the part that changed, at 1:1 with the screen: it covers screen `
      + `(${crop.x},${crop.y}) to (${crop.x + crop.width - 1},${crop.y + crop.height - 1}). `
      + `Coordinates are read in this image like in any other picture: (0,0) is the top-left of `
      + `the changed part, not of the screen.`
  }
  const origin = record?.regionOffsetX !== undefined
    ? 'the zoomed region top-left'
    : record?.kind === 'window' ? 'the window top-left' : 'the screen top-left'
  const width = Number.isInteger(record?.imageWidth) ? record.imageWidth : 1
  const height = Number.isInteger(record?.imageHeight) ? record.imageHeight : 1
  return `computer_click, computer_drag, and computer_scroll read coordinates in this image: `
    + `(0,0) is ${origin}, (${width - 1},${height - 1}) its bottom-right.`
}

/** File that remembers the size the user dragged the card to. */function cardSizePath() {
  const home = process.env.DSH_HOME ?? path.join(homedir(), '.dsh')
  return path.join(home, 'computer-use-card.json')
}

/** Read the saved card size, or undefined when the user never resized it. */
function readSavedCardSize() {
  try {
    const raw = readFileSync(cardSizePath(), 'utf8').replace(/^\uFEFF/u, '')
    const saved = JSON.parse(raw)
    if (Number.isInteger(saved.width) && Number.isInteger(saved.height)) {
      return { width: saved.width, height: saved.height }
    }
  } catch { /* first run, or an unreadable file: fall back to config defaults */ }
  return undefined
}

/** Read a non-negative integer from plugin config, falling back to a default. */
function nonNegativeInteger(value, fallback, maximum) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return fallback
  return Math.min(Math.round(value), maximum)
}

/** Read a positive integer from plugin config, falling back to a default. */
function positiveInteger(value, fallback, maximum) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return fallback
  return Math.min(Math.round(value), maximum)
}

/** Read one config value, whether the Host handed over a plain value or a volatile reference. */
function live(value, fallback) {
  let current = value
  if (current !== null && typeof current === 'object' && typeof current.get === 'function') {
    try { current = current.get() } catch { current = undefined }
  }
  return current === undefined || current === null ? fallback : current
}

/**
 * Which visible accessories are allowed right now.
 *
 * Clean mode is the master switch: it wins over every individual toggle, so
 * "just control the computer" cannot be spoiled by one leftover effect. The
 * individual switches stay remembered and come back when clean mode is off.
 */
function resolveEffects(raw) {
  const clean = live(raw?.cleanMode, false) === true
  const on = (value) => !clean && live(value, true) !== false
  // The master for "show a control window at all": the floating card and the
  // docked panel are one decision for the user, so turning it off hides the card
  // and leaves the conversation window alone, whatever the two rows below say.
  const surface = on(raw?.effectSurface)
  return {
    glow: on(raw?.effectGlow),
    banner: on(raw?.effectBanner),
    preview: on(raw?.effectPreview),
    card: surface && on(raw?.effectCard),
    target: on(raw?.effectTarget),
    clickPoint: on(raw?.effectClickPoint),
    notice: on(raw?.effectNotice),
    dock: surface && on(raw?.effectDock),
    surface,
  }
}

/**
 * The plugin's declared configuration.
 *
 * Every field is `.volatile()`: the Plugins page writes it into the profile
 * patch and this instance sees the new value on its next operation, without
 * remounting — a remount would kill the PowerShell helper and the overlay in
 * the middle of a turn. Fields are flat on purpose: a settings path is then one
 * key, and older yml config keeps working unchanged.
 */
const boolField = (fallback, text) => z.boolean().default(fallback).description(text).volatile()
const numberField = (fallback, text) => z.number().default(fallback).description(text).volatile()
const textField = (fallback, text) => z.string().default(fallback).description(text).volatile()

export const Config = z.object({
  cleanMode: boolField(false, '纯净模式：不画光带、不显状态条、不弹预览、不画目标框和落点、不缩停靠窗口——只操作电脑'),
  effectGlow: boolField(true, '屏幕四周的光带'),
  effectBanner: boolField(true, '窗口上沿的一行状态条'),
  effectPreview: boolField(true, '截图预览小窗'),
  effectCard: boolField(true, '控制卡片：说明、进度、权限询问和回复框'),
  effectTarget: boolField(true, '正在操作的目标窗口边框'),
  effectClickPoint: boolField(true, '点击前在落点闪一下'),
  effectNotice: boolField(true, '屏幕中央的一次性提示'),
  effectSurface: boolField(true, '控制期间显示控制窗口（悬浮卡片 + 停靠）：关掉后两者都不出现，会话窗口一个像素都不动'),
  effectDock: boolField(true, '允许把会话窗口缩到右上角（关掉等于 float）'),
  windowMode: z.union(['dock', 'float']).default('dock')
    .description('dock=控制期间把会话窗口缩到右上角；float=只出卡片，窗口一个像素都不动').volatile(),
  dockCorner: z.union(['topright', 'topleft', 'bottomright', 'bottomleft', 'custom']).default('topright')
    .description('停靠位置：四个角，或 custom=记住你上次把它拖到的位置').volatile(),
  noticeTitle: z.string().default('DeepSeek 正在使用你的电脑')
    .description('居中的那句话，可以换成你自己的说法').volatile(),
  dockWindow: z.boolean().description('旧键：false 等于 windowMode=float').volatile(),
  accent: z.union(Object.keys(ACCENTS)).default('blue').description('光带颜色').volatile(),
  dockWidth: numberField(520, '停靠面板宽度（像素）'),
  dockHeight: numberField(720, '停靠面板高度（像素）'),
  dockMargin: numberField(0, '停靠面板离屏幕边的距离（0=完全贴右上角）'),
  dockIdleMs: numberField(0, '空闲多少毫秒把窗口还给你；0=整个回合都停靠在角落'),
  cardWidth: numberField(520, '卡片宽度（像素）'),
  cardHeight: numberField(680, '卡片高度（像素）'),
  cardMargin: numberField(0, '卡片离屏幕边的距离'),
  pauseHotkey: textField('ctrl+alt+q', '暂停/恢复热键，留空=关闭；暂停中所有输入都被拒绝'),
  hotkey: textField('', '召唤热键，留空=关闭'),
  dockHotkey: textField('', '停靠/悬浮切换热键，留空=关闭'),
  hotkeyMode: z.union(['summon', 'prompt']).default('summon').description('召唤热键只叫起，还是同时发一句话').volatile(),
  hotkeyPrompt: textField('继续', 'hotkeyMode=prompt 时替你发出的那句话'),
  approval: z.union(APPROVAL_MODES).default('never').description('输入动作要不要先在卡片里问一句（点击 / 拖动 / 滚动 / 输入 / 按键 / UIA / 聚焦都会问；删、发送这类危险动作另有按名字的确认护栏）').volatile(),
  activateBeforeActing: boolField(true, '动作前把目标窗口提到前台'),
  clickPreview: boolField(true, '旧键：等价于 effectClickPoint'),
  previewMs: numberField(260, '落点光圈停留时间（毫秒）'),
  previewShotMs: numberField(4000, '截图预览小窗停留时间（毫秒）'),
  shotDir: textField('', '截图保存目录；留空 = %TEMP%\\dsh-computer-use\\shots；支持 %TEMP% 这类环境变量'),
  keepShots: numberField(50, '保留最近几张截图；0 = 不落盘（截图读完就删）'),
  previewCorner: z.union(['topright', 'topleft', 'bottomright', 'bottomleft', 'custom']).default('topright')
    .description('没有控制窗口时，截图预览放哪个角；custom = 用停靠面板记下的自定义位置').volatile(),
  previewFollow: boolField(true, '控制窗口出现时，把截图预览贴在它边上（左右自动选空的一侧）'),
  pillCorner: z.union(['topcenter', 'topleft', 'topright', 'bottomleft', 'bottomright', 'custom'])
    .default('topcenter')
    .description('「正在操作哪个窗口」标牌放哪；custom = 拖到哪记哪（存在 %TEMP%\\dsh-computer-use-pillpos.json）')
    .volatile(),
  noticeSeconds: numberField(5, '居中提示停留时间（秒）'),
  mirror: boolField(true, '把会话内容镜像到卡片上'),
  maxImageWidth: numberField(1596, '截图下采样宽度；1596 正好贴模型 patch 网格，改大只会更贵'),
  dedupeShots: boolField(true, '画面没变时不给新图、只回一行字'),
  changeRect: boolField(true, '同一目标再次截图时只回变化的那块（1:1；坐标仍按"这张图的像素"算，和整帧一样）'),
  settleMs: numberField(180, '动作后等多久再截图（等界面重绘）'),
  coordinateTtlMs: numberField(15_000, '截图坐标多旧就作废（点击/拖动前）；旧图会被拒绝，除非显式允许'),
  clickSnap: boolField(true, '点击前把坐标吸附到附近控件的正中心'),
  snapRadius: numberField(24, '吸附半径（像素）'),
  verifyClick: boolField(true, '点击后核对落点，并检查画面是否真的变了'),
  retryOnMiss: boolField(true, '落点没进目标控件时，按控件中心自动重试一次（按下之前已经核对过指针，落点偏出只在核对不可用的场景才会发生）'),
  hoverVerify: boolField(true, '按名字点（target）之前先把指针移过去、再确认压着的仍是那个控件；对不上就不按'),
  glideMs: numberField(180, '指针移动的动画时长（毫秒，0 = 一步跳到位）。观感更像人手，代价是每次移动多这么久'),
  cursorHalo: boolField(true, '指针外面画一圈蓝色光晕，按下时脉冲一下（纯观感，窗口点击穿透、不挡操作）'),
  zoomMaxSide: numberField(2000, '单次放大（zoom）的最长边'),
  uiaMinControls: numberField(3, '可操作控件少于这个数才退回 OCR/截图'),
  ocrFallbackLines: numberField(6, 'OCR 至少读出几行才代替截图'),
  ocrMaxLines: numberField(60, '一次 OCR 最多列几行'),
  sequenceMaxSteps: numberField(24, '一次批量最多几步'),
  stepPauseMs: numberField(80, '批量里每步之间停多久（毫秒）'),
  defaultMonitor: numberField(1, '默认拍哪个显示器'),
  helperTimeoutMs: numberField(20_000, '单次辅助进程调用超时（毫秒）'),
  stepTimeoutMs: numberField(60_000, '单步超时（毫秒）'),
  retryOnce: boolField(true, '可重试的失败自动重试一次'),
  failureLimit: numberField(3, '连续失败几次就停下不再尝试'),
})

/** Apply defaults and keep unusable config values from changing behavior silently. */
function resolveSettings(config) {
  const raw = {}
  for (const [key, value] of Object.entries(config ?? {})) raw[key] = live(value, undefined)
  const saved = readSavedCardSize()
  // How the tool shows itself while it works:
  //   dock  — the conversation window shrinks into the corner chosen by dockCorner
  //   float — only the floating card appears; the conversation window is untouched
  // `windowMode` is the single owner. `effectDock` / `dockWindow` are no longer
  // read: with a schema default they can never be "absent", so the old-key branch
  // was unreachable anyway (and a stale `effectDock: false` once silently turned
  // 「会话窗口」 into 悬浮窗). Clean mode and the surface master force float.
  const effects = resolveEffects(raw)
  const windowMode = raw.cleanMode === true || raw.effectSurface === false
    ? 'float'
    : raw.windowMode === 'float' ? 'float' : 'dock'
  return {
    cleanMode: raw.cleanMode === true,
    effects,
    approval: APPROVAL_MODES.includes(raw.approval) ? raw.approval : 'once-per-session',
    maxImageWidth: positiveInteger(raw.maxImageWidth, DEFAULT_MAX_IMAGE_WIDTH, 3840),
    helperTimeoutMs: positiveInteger(raw.helperTimeoutMs, 20_000, 120_000),
    defaultMonitor: positiveInteger(raw.defaultMonitor, 1, 8),
    accent: Object.hasOwn(ACCENTS, raw.accent) ? raw.accent : 'blue',
    mirror: raw.mirror !== false,
    noticeSeconds: positiveInteger(raw.noticeSeconds, 5, 30),
    activateBeforeActing: raw.activateBeforeActing !== false,
    stepTimeoutMs: Number.isInteger(raw.stepTimeoutMs) ? Math.min(Math.max(raw.stepTimeoutMs, 5_000), 300_000) : 60_000,
    retryOnce: raw.retryOnce !== false,
    failureLimit: Number.isInteger(raw.failureLimit) ? Math.min(Math.max(raw.failureLimit, 1), 10) : 3,
    windowMode,
    dockWindow: windowMode === 'dock',
    // Where the panel goes. "custom" reuses the spot it was last left at.
    dockCorner: ['topright', 'topleft', 'bottomright', 'bottomleft', 'custom'].includes(raw.dockCorner)
      ? raw.dockCorner
      : 'topright',
    // The one sentence in the centred notice; the user may replace it.
    noticeTitle: typeof raw.noticeTitle === 'string' && raw.noticeTitle.trim().length > 0
      ? raw.noticeTitle.trim()
      : 'DeepSeek 正在使用你的电脑',
    dockWidth: Number.isInteger(raw.dockWidth) ? Math.min(Math.max(raw.dockWidth, 360), 1200) : 520,
    dockHeight: Number.isInteger(raw.dockHeight) ? Math.min(Math.max(raw.dockHeight, 320), 1400) : 720,
    dockMargin: Number.isInteger(raw.dockMargin) ? Math.min(Math.max(raw.dockMargin, 0), 200) : 0,
    clickPreview: raw.clickPreview !== false,
    previewMs: Number.isInteger(raw.previewMs) ? Math.min(Math.max(raw.previewMs, 0), 1000) : 260,
    // A capture taken the instant an action returns catches the frame before the
    // repaint. Waiting a moment is what makes "act, then look" trustworthy.
    settleMs: Number.isInteger(raw.settleMs) ? Math.min(Math.max(raw.settleMs, 0), 2000) : 180,
    // Identical pixels are answered with text instead of a second image.
    dedupeShots: raw.dedupeShots !== false,
    changeRect: raw.changeRect !== false,
    // A batch runs planned steps back to back; the pause lets the UI keep up.
    stepPauseMs: Number.isInteger(raw.stepPauseMs) ? Math.min(Math.max(raw.stepPauseMs, 0), 800) : 80,
    sequenceMaxSteps: Number.isInteger(raw.sequenceMaxSteps) ? Math.min(Math.max(raw.sequenceMaxSteps, 1), 60) : 24,
    // Below this many actionable controls a screenshot is worth its cost.
    uiaMinControls: Number.isInteger(raw.uiaMinControls) ? Math.min(Math.max(raw.uiaMinControls, 1), 20) : 3,
    // Text the OCR fallback must find before it replaces a screenshot.
    ocrFallbackLines: Number.isInteger(raw.ocrFallbackLines) ? Math.min(Math.max(raw.ocrFallbackLines, 1), 100) : 6,
    // How old a screenshot may be before its coordinate mapping is called stale.
    // 15 s is the line between "I just looked" and "the layout may have moved":
    // the previous 120 s silently accepted two-minute-old pictures, which is one
    // of the three ways a click lands on the wrong control.
    coordinateTtlMs: Number.isInteger(raw.coordinateTtlMs) ? Math.min(Math.max(raw.coordinateTtlMs, 5_000), 3_600_000) : 15_000,
    // Snapping, verification and the one retry: the three things that turn "a
    // point" into "a target". Each can be switched off on its own.
    clickSnap: raw.clickSnap !== false,
    snapRadius: Number.isInteger(raw.snapRadius) ? Math.min(Math.max(raw.snapRadius, 6), 80) : 24,
    verifyClick: raw.verifyClick !== false,
    retryOnMiss: raw.retryOnMiss !== false,
    // C2' 悬停复核：只对 target 生效（0.30.50）。代价是一次移针 + 两次命中探测
    // （实测 60–200 ms），换来的是「指针被拽到隔壁按钮」这类误点根本不按下去。
    // 命中看不清时放行并在结果里如实标（见 hoverVerifyTarget 的注释）。
    hoverVerify: raw.hoverVerify !== false,
    // 0.30.54：平滑移动。0 = 旧的一步跳到位；默认 180 ms 走完，ease-out。
    glideMs: Number.isInteger(raw.glideMs) ? Math.min(Math.max(raw.glideMs, 0), 600) : 180,
    // 0.30.54：指针光晕，纯观感。关掉它不影响任何点击行为。
    cursorHalo: raw.cursorHalo !== false,
    // The longest side a zoom may ask for, so one call cannot ask for the desktop.
    zoomMaxSide: Number.isInteger(raw.zoomMaxSide) ? Math.min(Math.max(raw.zoomMaxSide, 40), 8_000) : 2_000,
    // OCR lines are listed at ~15 tokens each; a screenshot is ~1.8k. Past this
    // many lines the text is no longer cheaper than looking, so it is cut off.
    ocrMaxLines: Number.isInteger(raw.ocrMaxLines) ? Math.min(Math.max(raw.ocrMaxLines, 5), 400) : 60,
    // How long the floating copy of a capture stays on screen.
    previewShotMs: Number.isInteger(raw.previewShotMs) ? Math.min(Math.max(raw.previewShotMs, 800), 20_000) : 4_000,
    // Where screenshots land. The default is a real directory rather than the
    // transient temp folder the old code read-and-deleted from, so the user can
    // actually open what the agent saw.
    shotDir: typeof raw.shotDir === 'string' ? raw.shotDir.trim() : '',
    keepShots: Number.isInteger(raw.keepShots) ? Math.min(Math.max(raw.keepShots, 0), 2000) : 50,
    // Preview placement when no control window is on screen: four corners, or the
    // spot the user dragged the dock to.
    previewCorner: ['topright', 'topleft', 'bottomright', 'bottomleft', 'custom'].includes(raw.previewCorner)
      ? raw.previewCorner
      : 'topright',
    previewFollow: raw.previewFollow !== false,
    // 目标标牌的位置：顶部居中默认，四角可选；custom 用拖动记下的坐标。
    pillCorner: ['topcenter', 'topleft', 'topright', 'bottomleft', 'bottomright', 'custom'].includes(raw.pillCorner)
      ? raw.pillCorner
      : 'topcenter',
    hotkey: typeof raw.hotkey === 'string' ? raw.hotkey.trim() : '',
    hotkeyMode: raw.hotkeyMode === 'prompt' ? 'prompt' : 'summon',
    dockHotkey: typeof raw.dockHotkey === 'string' ? raw.dockHotkey.trim() : '',
    // The user's own brake. Only this key sets or clears the pause; while it is
    // on, nothing that touches the desktop is allowed through. Empty disables it.
    pauseHotkey: typeof raw.pauseHotkey === 'string' ? raw.pauseHotkey.trim() : 'ctrl+alt+q',
    // How long the docked window may sit in the corner with no tool call before
    // it is handed back. 0 keeps it docked for the whole turn, which is what a
    // long task wants: the corner keeps showing that the work is still going.
    dockIdleMs: Number.isInteger(raw.dockIdleMs) ? Math.min(Math.max(raw.dockIdleMs, 0), 600_000) : 0,
    hotkeyPrompt: typeof raw.hotkeyPrompt === 'string' && raw.hotkeyPrompt.trim().length > 0 ? raw.hotkeyPrompt.trim() : '继续',
    cardWidth: Math.min(Math.max(saved?.width ?? positiveInteger(raw.cardWidth, 520, 1200), 380), 1200),
    cardHeight: Math.min(Math.max(saved?.height ?? positiveInteger(raw.cardHeight, 680, 1400), 320), 1400),
    cardMargin: nonNegativeInteger(raw.cardMargin, 0, 200),
  }
}

/** Localized approval prompt text for one input action. */
function approvalReason(what) {
  return {
    en: `Allow this agent to ${what} on your desktop?`,
    zh: `允许这个智能体在你的桌面上${what}吗？`,
    ja: `このエージェントにデスクトップで${what}ことを許可しますか？`,
  }
}

/** Require one integer argument, since the registry does not validate raw schemas. */
function integerArg(args, name) {
  const value = args?.[name]
  if (!Number.isInteger(value)) throw new Error(`"${name}" must be an integer, received ${JSON.stringify(value)}`)
  return value
}

/**
 * Register the computer-use tools on a plugin context.
 * @param ctx - Cordis context carrying the tool registry and optional services.
 * @param config - the plugin row's config object.
 */
export function apply(ctx, config) {
  // `let`, not `const`: every field is volatile, so the Settings page can change
  // a value between two operations. The object is rebuilt from the same config
  // reference the Host keeps updating, never from a stale copy.
  let settings = resolveSettings(config)
  // A misspelt config key otherwise looks exactly like the plugin refusing to honour
  // a setting, so record every key it does not understand where it can be read back.
  const unknownKeys = Object.keys(config ?? {}).filter(key => !KNOWN_SETTINGS.has(key))
  // DSH's loader caches ESM modules by their resolved path, so `disable -> enable`
  // can hand back the module it already imported. Recording the start time makes
  // "which version is live right now" answerable instead of a guess.
  try {
    const home = process.env.DSH_HOME ?? path.join(homedir(), '.dsh')
    // Read the manifest again instead of using the module-level constant: DSH
    // caches ESM by path, so a disable/enable can re-run this function from a
    // module that was imported before the version was bumped. The stamp has to
    // describe what is on disk now, or it stops being usable as evidence.
    let liveVersion = PLUGIN_VERSION
    try {
      liveVersion = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version ?? PLUGIN_VERSION
    } catch { /* keep the imported constant */ }
    writeFileSync(path.join(home, 'computer-use-start.json'), JSON.stringify({
      version: liveVersion,
      tool: name,
      at: new Date().toISOString(),
      pid: process.pid,
      unknownKeys,
    }))
  } catch { /* diagnostics only; never block tool registration */ }
  if (unknownKeys.length > 0) {
    console.warn(`[computer-use] ignoring unknown config keys: ${unknownKeys.join(', ')}`)
  }
  const scriptPath = fileURLToPath(new URL('./scripts/host.ps1', import.meta.url))
  const host = new DesktopHost({ scriptPath, timeoutMs: settings.helperTimeoutMs })

  /**
   * The user's pause switch, mirrored from the overlay hotkey. Two layers refuse
   * input while it is on: this wrapper (so the model sees a clear error instead
   * of a silent no-op) and the host itself (so nothing slips through even if a
   * code path here forgets to ask).
   */
  let paused = false
  /** When the last helper call started or ended, for the idle dock release. */
  let lastActivityAt = Date.now()
  /** Calls in flight, so a long batch is never mistaken for idleness. */
  let inFlight = 0
  /**
   * Batches currently replaying steps. A step that only waits makes no helper call,
   * so `inFlight` drops to zero between two steps: with `dockIdleMs` on, the panel
   * would be handed back in the middle of a batch and grabbed again by the next
   * step. A whole batch counts as busy from the first step to the last.
   */
  let batchDepth = 0
  /** Operations that move the pointer, press keys, or take the foreground. */
  const ACTING_OPS = new Set(['click', 'drag', 'scroll', 'type', 'key', 'uiact', 'focus', 'dock'])
  const PAUSE_ERROR = 'PAUSED: 主人按了暂停键（Ctrl+Alt+Q），现在不接管电脑。停下等他放开，不要重试。'
  /**
   * A refusal the user caused, not a failure of the plugin. It must never be
   * counted towards the stuck-action breaker: three paused actions used to trip
   * "连续 3 次动作失败" and hide the real reason.
   */
  class PausedError extends Error {}
  const requestHost = host.request.bind(host)
  host.request = async (op, args, ...rest) => {
    lastActivityAt = Date.now()
    refreshSettings()
    if (paused && ACTING_OPS.has(op)) throw new PausedError(PAUSE_ERROR)
    inFlight += 1
    try {
      // `rest` carries the per-call timeout the caller asked for. Dropping it made
      // every call fall back to the helper-wide timeout: a 25 s wait died at 20 s
      // and reported "the helper did not answer" instead of "the screen kept moving".
      const result = await requestHost(op, args, ...rest)
      helperStarted = true
      return result
    } finally {
      inFlight -= 1
      lastActivityAt = Date.now()
    }
  }

  /** Whether the helper has ever answered, so a lone pause does not spawn one. */
  let helperStarted = false

  /**
   * Flip the user's brake, whoever asked: the global hotkey, the /pause command,
   * or the model on an explicit instruction. All three land here so the card,
   * the strip and the host never disagree about whether input is allowed.
   */
  function applyPauseState(next, source) {
    paused = next
    lastActivityAt = Date.now()
    if (helperStarted) {
      // A running helper must be told too: its own guard is the backstop, and it
      // would refuse the first action after the user resumed.
      void host.request('pause', { on: paused }).catch(() => { })
    }
    if (paused) {
      setStatus(`已暂停 · ${source} 恢复`)
      presence.action('user', `⏸ 暂停，不再接管电脑（${source} 恢复）`)
    } else {
      setStatus('已恢复控制')
      presence.action('user', '▶ 已恢复控制')
    }
  }

  /** Screenshot coordinate space per agent, so clicks map onto physical screen pixels. */
  const captures = new Map()
  /**
   * What each window's control tree looked like when it was last printed, per
   * agent. A path like `0/1/3` is a position in a tree, not the identity of a
   * control: read a menu, close it, and that path is now something else. Keeping
   * the name and type of every path we handed out is what lets an action refuse
   * to fire on a control it is no longer sure about.
   */
  const uiSnapshots = new Map()
  let uiSnapshotSeq = 0
  /** Sessions the user already approved under `once-per-session`. */
  const approvedSessions = new Set()
  let tempDirectory

  /** The desktop card: screen-edge glow, action feed, permission asks, replies. */
  /**
   * 指针外面的蓝色光晕（0.30.54，纯观感）。
   *
   * 单独一个进程画：一个点击穿透的透明小窗跟着指针走，按下时脉冲一圈。
   * 它**不碰**系统光标（不改样式、不隐藏），也不参与任何判定——挂了最多是少一圈光。
   * `cleanMode` 下画出来的东西一概不要，所以那时不起。
   */
  let haloProcess
  if (settings.cursorHalo && settings.cleanMode !== true) {
    try {
      haloProcess = spawn(
        process.env.ComSpec ?? 'cmd.exe',
        ['/c', 'powershell.exe', '-NoProfile', '-Sta', '-ExecutionPolicy', 'Bypass',
          '-WindowStyle', 'Hidden', '-File',
          fileURLToPath(new URL('./scripts/cursor-halo.ps1', import.meta.url))],
        { windowsHide: true, stdio: 'ignore' },
      )
      haloProcess.unref?.()
    } catch {
      haloProcess = undefined
    }
  }

  // 光晕只在「我在操作」的时候出现：每个动作都刷新这个时间戳，最后一次动作之后约
  // 2.5 秒开始淡出。用户自己用鼠标时，指针上不会一直挂着一团光。
  const haloActivityPath = path.join(tmpdir(), 'dsh-cursor-halo-activity')
  const touchHaloActivity = () => {
    if (haloProcess === undefined) return
    try { writeFileSync(haloActivityPath, String(Date.now())) } catch { /* 纯观感，失败不算错 */ }
  }

  const presence = new Presence({    scriptPath: fileURLToPath(new URL('./scripts/overlay.ps1', import.meta.url)),
    cardWidth: settings.cardWidth,
    cardHeight: settings.cardHeight,
    cardMargin: settings.cardMargin,
    accent: ACCENTS[settings.accent],
    hotkey: settings.hotkey,
    dockHotkey: settings.dockHotkey,
    pauseHotkey: settings.pauseHotkey,
  })

  /**
   * Re-read the config before an operation.
   *
   * `loader/volatile-update` is the fast path, but it can arrive after the next
   * tool call has already started — the user toggles Clean mode and the glow
   * stayed on until a reload. Reading the same config reference again is cheap
   * and makes "one switch changes the next action" true regardless of timing.
   */
  function refreshSettings() {
    try {
      const cardWasAllowed = settings.effects.card
      settings = resolveSettings(config)
      // 停靠/悬浮的热键切换是运行时的选择，不能被下一次配置重读抹掉（见 dock-toggle）。
      if (windowModeOverride !== null) {
        settings.windowMode = windowModeOverride
        settings.dockWindow = windowModeOverride === 'dock'
      }
      presence.setPolicy(settings.effects)
      presence.setAccent(ACCENTS[settings.accent])
      presence.setPauseHotkey(settings.pauseHotkey)
      // The floating card follows the same corner choice as the docked panel.
      const rememberedCardPos = settings.dockCorner === 'custom' ? readCustomPos() : undefined
      presence.setCardPlacement(settings.dockCorner, rememberedCardPos?.x, rememberedCardPos?.y)
      // Clean mode takes the card off the screen; switching it back off must put
      // the card back now, not at the next turn — but only while a turn really
      // owns the card, or a stray panel would survive the end of the turn.
      if (!cardWasAllowed && settings.effects.card && activeAgentId !== null
        && (presence.visible || inFlight > 0)) {
        void presence.show({ title: 'DeepSeek 正在使用你的电脑', status: '继续控制' })
      }
    } catch { /* a half-written value must not take the tools down */ }
  }
  presence.setPolicy(settings.effects)
  ctx.on('loader/volatile-update', () => {
    refreshSettings()
    // Turning the corner panel off (or Clean mode on) has to bring the window
    // back now. Waiting for the end of the turn left it sitting in the corner
    // while the switch already said it was off.
    if (docked !== null && !settings.dockWindow) void releaseDockNow()
  })
  /** The one agent whose turn owns the card; the overlay shows a single session. */
  let activeAgentId = null
  let lastNoticeAt = 0
  /** Pending "stop the overlay after this turn" timer; a new turn cancels it. */
  let turnStopTimer = null
  /** The idle-release interval, stopped when the plugin is disposed. */
  let idleTimerHandle = null
  /** Consecutive desktop failures in this session; a stuck run stops asking. */
  /** Journal file a long task appends to, so a later run can resume. */
  function journalPath() {
    const home = process.env.DSH_HOME ?? path.join(homedir(), '.dsh')
    return path.join(home, 'computer-use-journal.md')
  }
  /**
   * 连续失败计数，按会话分开。原来只有一个全局数：A 会话连错三次，B 会话第一步就被
   * 「连续 3 次失败」拒掉；B 随便截一张图，又把 A 的熔断清掉。
   */
  const failureCounts = new Map()
  const failureKey = (exec) => exec?.agent?.id ?? ''
  function failuresOf(exec) {
    return failureCounts.get(failureKey(exec)) ?? 0
  }
  function setFailures(exec, value) {
    const key = failureKey(exec)
    if (value <= 0) failureCounts.delete(key)
    else failureCounts.set(key, value)
  }
  /** Saved geometry while this window is docked in the corner. */
  let docked = null
  /** Runtime dock/float choice from the hotkey; null means "follow the config". */
  let windowModeOverride = null
  /** What each in-flight approval is about, keyed by call id and read by the overlay. */
  const pendingIntents = new Map()
  /** Latest foreground window label, used as the permission card's application chip. */
  let activeWindowLabel = ''

  /** Build the identified user message that steering needs. */
  function userMessage(text) {
    return Object.freeze({
      id: randomUUID(),
      role: 'user',
      content: [{ type: 'text', text }],
      source: { kind: 'user' },
    })
  }

  /** Reveal the card for this agent, or just refresh its status line. */
  async function beginPresence(exec, statusText) {
    refreshSettings()
    // A new turn cancels the previous turn's "stop the overlay" timer, which
    // would otherwise kill this turn's card and hotkey six seconds later.
    if (turnStopTimer !== null) { clearTimeout(turnStopTimer); turnStopTimer = null }
    // The dock switch was turned off after the window had already been shrunk:
    // put it back before doing anything else, so the panel is not left behind
    // over the window the agent is about to drive.
    if (!settings.dockWindow) await releaseDockNow()
    const agent = exec.agent
    if (agent === undefined) return
    // The helper is no longer kept alive between turns, so it must be started
    // before any of the docked-mode messages are written to it.
    try { await presence.start() } catch { }
    // A fresh overlay starts knowing nothing: tell it which accessories this
    // configuration allows before the first show/grow message reaches it.
    presence.syncPolicy()
    if (settings.dockWindow && docked === null && !paused) await dockSelf()
    if (docked !== null) {
      // Docked: the real window is the panel now, so only the edge light stays.
      activeAgentId = agent.id
      presence.glowOnly(docked.handle)
      // Raise the panel first: raising it after the strip would bury the strip,
      // which is the only status the user can see while docked.
      await raiseDocked(docked.handle)
      await syncDockRect()
      setStatus(statusText)
      return
    }
    if (activeAgentId !== agent.id || !presence.visible) {
      activeAgentId = agent.id
      await presence.show({ title: 'DeepSeek 正在使用你的电脑', status: statusText, reset: true })
      // The centred notice explains the glow once, not on every turn.
      if (Date.now() - lastNoticeAt > 90_000) {
        lastNoticeAt = Date.now()
        await presence.notice({
          title: settings.noticeTitle,
          seconds: settings.noticeSeconds,
        })
      }
    } else {
      setStatus(statusText)
    }
  }

  /**
   * Two tickers instead of a wall of rows: one for pointer/keyboard actions and
   * one for tool activity. Each replaces its own previous row, so a run of
   * clicks reads as one line that keeps changing — the replies, the screenshots
   * and the errors stay where the user can find them.
   */
  function actRow(text) {
    presence.action('input', clipText(text, 90), undefined, 'act')
  }
  function toolRow(text) {
    presence.action('tool', clipText(text, 90), undefined, 'tool')
  }

  /** One-line strip pinned over the docked window. */
  function showBanner(text) {
    if (docked === null || docked.rect === undefined) return
    presence.banner({
      text,
      x: docked.rect.x,
      y: docked.rect.y,
      width: docked.rect.width,
    })
  }

  /**
   * Update the one-line status. While docked the card is hidden and `presence.status`
   * is a no-op there, so the strip over the panel is the only status the user can
   * see — per-step batch progress has to go to both surfaces or it goes nowhere.
   */
  function setStatus(text) {
    presence.status(text)
    if (docked !== null) showBanner(text)
  }

  /**
   * The placement the window had before it was docked. Kept on disk as well as
   * in memory, because a reload or a dropped message must not cost the user
   * their window geometry.
   */
  const dockRecordPath = path.join(tmpdir(), 'dsh-computer-use-dock.json')
  /** Where the panel was last dragged to, for `dockCorner: custom`. */
  const customPosPath = path.join(tmpdir(), 'dsh-computer-use-dockpos.json')

  /** Read the saved custom corner position, if the user ever dragged the panel. */
  function readCustomPos() {
    try {
      const saved = JSON.parse(readFileSync(customPosPath, 'utf8'))
      if (Number.isInteger(saved?.x) && Number.isInteger(saved?.y)) return saved
    } catch { /* first run with custom, or an unreadable file */ }
    return undefined
  }

  /** Read where the preview window was last dragged to, if it ever was. */
  function readPreviewPos() {
    try {
      const saved = JSON.parse(readFileSync(path.join(tmpdir(), 'dsh-computer-use-previewpos.json'), 'utf8'))
      if (Number.isInteger(saved?.x) && Number.isInteger(saved?.y)) return saved
    } catch { /* never dragged */ }
    return undefined
  }

  /** Remember where the panel sat when it was handed back. */
  async function rememberCustomPos(handle) {
    if (settings.dockCorner !== 'custom') return
    try {
      const rect = await host.request('windowrect', { handle }, 2_000)
      if (Number.isInteger(rect?.x) && Number.isInteger(rect?.y)) {
        await writeFile(customPosPath, JSON.stringify({ x: rect.x, y: rect.y }), 'utf8')
      }
    } catch { /* custom simply keeps its previous spot */ }
  }

  async function rememberDock(state) {
    try {
      await mkdir(path.dirname(dockRecordPath), { recursive: true })
      await writeFile(dockRecordPath, JSON.stringify(state), 'utf8')
    } catch { /* the in-memory copy still works */ }
  }

  async function forgetDock() {
    try { await rm(dockRecordPath, { force: true }) } catch { }
  }

  /**
   * A record is only useful when it holds the user's window. A narrow panel
   * glued to the top-right corner is the docked shape itself, which an older
   * build could save by mistake; restoring to that would look like "nothing
   * happened", so such a record is ignored and rewritten from the host.
   */
  function looksDocked(saved) {
    const parts = String(saved).split(',').map(Number)
    if (parts.length !== 4 || parts.some((value) => !Number.isFinite(value))) return true
    const [x, y, width] = parts
    return width <= 700 && y <= 60 && x >= 1400
  }

  async function loadDock() {
    try {
      const parsed = JSON.parse(await readFile(dockRecordPath, 'utf8'))
      if (Number.isInteger(parsed?.handle) && typeof parsed?.saved === 'string' && !looksDocked(parsed.saved)) return parsed
    } catch { /* nothing remembered */ }
    return null
  }

  /**
   * Keep the docked panel above whatever window the agent is driving. The panel
   * is the user's conversation, so it must not disappear behind the app being
   * clicked; topmost is the only thing an activation elsewhere cannot undo.
   */
  async function raiseDocked(handle) {
    if (!Number.isInteger(handle)) return
    try { await host.request('raise', { handle, topmost: true }, 4_000) } catch { }
  }

  /**
   * Keep the panel and the plugin's belief about it in step. If something outside
   * this plugin moves the conversation window — Windows restoring it, the app
   * relaying it out, the user dragging it — the status strip would still be drawn
   * at the old corner, and a batch would drive a picture of a window that is no
   * longer where the plugin thinks.
   */
  let dockRectCheckedAt = 0
  async function syncDockRect() {
    if (docked === null || docked.rect === undefined) return
    if (Date.now() - dockRectCheckedAt < 1_500) return
    dockRectCheckedAt = Date.now()
    let rect
    try { rect = await host.request('windowrect', { handle: docked.handle }, 2_000) } catch { return }
    if (rect === undefined || !Number.isInteger(rect?.x) || rect.width <= 1 || rect.height <= 1) return
    const same = Math.abs(rect.x - docked.rect.x) <= 2 && Math.abs(rect.y - docked.rect.y) <= 2
      && Math.abs(rect.width - docked.rect.width) <= 4 && Math.abs(rect.height - docked.rect.height) <= 4
    if (same) return
    // Back at the geometry it had before docking: the window was restored behind
    // our back. Dock it again instead of believing the corner still holds it.
    const saved = String(docked.saved ?? '').split(',').map(Number)
    const backHome = saved.length === 4 && saved.every(Number.isFinite)
      && Math.abs(rect.x - saved[0]) <= 40 && Math.abs(rect.y - saved[1]) <= 40
      && Math.abs(rect.width - saved[2]) <= 40
    if (backHome) {
      docked = null
      toolRow('窗口被还原了，重新停靠')
      await dockSelf()
      return
    }
    // Somewhere else entirely (the user moved it): follow it, never fight it.
    docked.rect = { x: rect.x, y: rect.y, width: rect.width, height: rect.height }
  }

  /** Shrink this application's own window into the chosen corner. */
  async function dockSelf() {
    if (docked !== null) return
    try {
      const remembered = settings.dockCorner === 'custom' ? readCustomPos() : undefined
      const result = await host.request('dock', {
        process: 'DeepSeek Harness',
        width: settings.dockWidth,
        height: settings.dockHeight,
        margin: settings.dockMargin,
        corner: settings.dockCorner,
        ...remembered === undefined ? {} : { x: remembered.x, y: remembered.y },
      }, 8_000)
      if (typeof result?.saved === 'string' && Number.isInteger(result.handle)) {
        // An earlier turn may have been interrupted while docked: keep the
        // placement it recorded instead of the geometry the window has now.
        const previous = await loadDock()
        const saved = previous !== null && previous.handle === result.handle ? previous.saved : result.saved
        // A window the user had minimised is restored only for as long as the
        // agent needs it; undockSelf puts it back the way it was found.
        const wasMinimized = result.wasMinimized === true || previous?.wasMinimized === true
        docked = { saved, handle: result.handle, rect: result.rect, wasMinimized }
        await rememberDock({ saved, handle: result.handle, wasMinimized })
        await raiseDocked(result.handle)
        // The strip and the preview hug the frame the user can actually see, not the
        // invisible resize border GetWindowRect includes — otherwise they hang a few
        // pixels outside the panel and the self-check below would keep "fixing" it.
        try {
          const visible = await host.request('windowrect', { handle: result.handle }, 2_000)
          if (Number.isInteger(visible?.x) && visible.width > 1 && visible.height > 1) {
            docked.rect = { x: visible.x, y: visible.y, width: visible.width, height: visible.height }
          }
        } catch { /* keep the frame rect */ }
      }
    } catch (error) {
      setStatus(`停靠失败：${error?.message ?? '未知错误'}`)
    }
  }

  /** Put this application's window back where the user had it. */
  async function undockSelf() {
    // A dock record on disk means an earlier instance left the window in a corner
    // (crash, reload, disable), so it is restored even when this instance never
    // docked it and the mode is already float. Returns whether it restored.
    const state = docked ?? await loadDock()
    if (state === null) return false
    // A dragged panel is the user's answer to "where do you want it": keep that
    // spot for `dockCorner: custom` before the window is put back.
    await rememberCustomPos(state.handle)
    docked = null
    presence.bannerHide()
    const savedWidth = Number(state.saved.split(',')[2])
    let restored = false
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      try {
        const result = await host.request('dock', {
          handle: state.handle,
          restore: true,
          saved: state.saved,
          minimize: state.wasMinimized === true,
        }, 8_000)
        restored = Number.isFinite(result?.rect?.width) ? Math.abs(result.rect.width - savedWidth) <= 40 : true
        if (restored) break
      } catch {
        if (attempt === 2) break
      }
      await new Promise((resolve) => setTimeout(resolve, 250))
    }
    // Only drop the record once the window is really back at its old size: that
    // is what makes "docked but never restored" recoverable on the next turn.
    if (restored) await forgetDock()
    try { await host.request('raise', { handle: state.handle, topmost: false }, 4_000) } catch { }
    return restored
  }

  /**
   * Bring the window back the moment the dock switch is turned off.
   *
   * The end-of-turn restore is not enough: the switch lives on the settings page
   * and the corner panel is the thing the user is trying to get rid of, so a turn
   * that is still running used to keep the panel on screen for minutes after the
   * switch said "off".
   */
  let releaseInFlight = false
  async function releaseDockNow() {
    // No `docked === null` guard: a window left in a corner by an earlier process
    // must still come back, and undockSelf reads the on-disk record for exactly
    // that case. It returns false when there was nothing to restore.
    if (releaseInFlight) return false
    releaseInFlight = true
    try {
      const restored = await undockSelf()
      if (restored) {
        presence.glowDockClear()
        toolRow('右上角悬浮窗已关，窗口回到原位')
      }
      return restored
    } catch { return false } finally {
      releaseInFlight = false
    }
  }

  /**
   * The docked panel stays on top, so a click aimed at something it covers would
   * land on the panel itself. The host checks the point against the panel and,
   * when they collide, slips the panel behind everything for that one action.
   */
  function panelHandle() {
    return docked === null ? undefined : docked.handle
  }


  // A reply typed into the card joins the running turn as steering input.
  presence.on('reply', ({ text, immediate }) => {
    const agents = ctx.get('agents')
    const agent = agents === undefined || activeAgentId === null ? undefined : agents.get(activeAgentId)
    if (agent === undefined) {
      setStatus('当前没有可以接收消息的会话')
      return
    }
    const message = userMessage(text)
    // Enter queues the text as the next turn's work; Ctrl+Enter steers this turn.
    if (immediate) agent.steer(message)
    else agent.followup(message)
  })

  // Persist the size the user settles on, so the next run opens the same way.
  let cardSizeTimer = null
  presence.on('resized', ({ width, height }) => {
    if (cardSizeTimer !== null) clearTimeout(cardSizeTimer)
    const clampedWidth = Math.min(Math.max(Math.round(width), 380), 1200)
    const clampedHeight = Math.min(Math.max(Math.round(height), 320), 1400)
    cardSizeTimer = setTimeout(() => {
      cardSizeTimer = null
      writeFile(cardSizePath(), JSON.stringify({ width: clampedWidth, height: clampedHeight }), 'utf8')
        .catch(() => { /* a read-only home directory must not break the overlay */ })
    }, 400)
  })

  // The preview's grab handle reports where the user dropped it; that spot then
  // beats the corner setting until it is draggeed somewhere else.
  presence.on('preview-moved', ({ x, y }) => {
    manualPreview = { x, y }
  })

  // A finished recording goes to the same local recognizer the app uses, which
  // is far more accurate for Chinese than the system dictation engine.
  presence.on('voice', async ({ path: audioPath }) => {
    const speech = ctx.get('speechToText')
    if (speech === undefined) {
      presence.voiceError('这台机器没有挂载语音识别服务')
      return
    }
    try {
      const audio = await readFile(audioPath)
      // The local model may still be cold; prepare it and wait for readiness so
      // the first recording after a restart is not rejected.
      const snapshot = speech.snapshot()
      const providerId = snapshot?.selection?.providerId
      const provider = snapshot?.providers?.find(entry => entry.id === providerId)
      if (providerId !== undefined && provider?.preparation?.phase !== 'ready') {
        try { speech.prepare(providerId) } catch { /* reported by the wait below */ }
        const deadline = Date.now() + 45_000
        while (Date.now() < deadline) {
          const current = speech.snapshot()?.providers?.find(entry => entry.id === providerId)
          if (current?.preparation?.phase === 'ready') break
          if (current?.preparation?.phase === 'failed') throw new Error(current.preparation.message ?? '语音模型准备失败')
          await new Promise(resolve => setTimeout(resolve, 300))
        }
      }
      const spec = speech.resolve({ audio, language: 'zh' })
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), 60_000)
      const transcript = await speech.transcribe(spec, controller.signal).finally(() => clearTimeout(timer))
      const text = String(transcript?.text ?? '').trim()
      if (text.length === 0) presence.voiceError('没有识别出内容')
      else presence.voiceText(text)
    } catch (error) {
      presence.voiceError(error?.message ?? '未知错误')
    } finally {
      await rm(audioPath, { force: true }).catch(() => {})
    }
  })

  // The hotkey summons the card from anywhere and puts the caret in its input
  // box; it only submits a prompt when the profile asks for that explicitly.
  presence.on('hotkey', async () => {
    try {
      try { await presence.start() } catch { }
      // Docked mode has no card of its own: bring the real window forward
      // instead, otherwise the summon hotkey resurrects the old floating panel.
      if (settings.dockWindow && docked === null) await dockSelf()
      if (docked !== null) {
        presence.glowOnly(docked.handle)
        await raiseDocked(docked.handle)
        showBanner('热键唤起 — 直接在窗口里输入')
        return
      }
      const agents = ctx.get('agents')
      let agent = activeAgentId === null ? undefined : agents?.get(activeAgentId)
      if (agent === undefined) {
        for (const candidate of liveAgents.values()) agent = candidate
      }
      if (agent === undefined) {
        await presence.show({
          title: 'DeepSeek 正在使用你的电脑',
          status: '热键已唤起 — 先在主窗口发一条消息，之后热键就能直接接管这个会话',
        })
        presence.focusInput()
        return
      }
      activeAgentId = agent.id
    await presence.show({ title: 'DeepSeek 正在使用你的电脑', status: '热键唤起 — 直接输入，或点麦克风说话' })
    presence.focusInput()
      if (settings.hotkeyMode === 'prompt') {
        presence.action('user', `热键：${settings.hotkeyPrompt}`)
        agent.followup(userMessage(settings.hotkeyPrompt))
      }
    } catch (error) {
      setStatus(`热键处理失败：${error?.message ?? '未知错误'}`)
    }
  })

  // A second hotkey flips between the two window modes without touching any
  // config file: dock (the conversation window takes the corner) and float (only
  // a card appears and the window is left exactly where the user put it).
  presence.on('dock-toggle', async () => {
    // 记在模块级变量里：settings 会在每次 host 请求前被 refreshSettings() 用配置重建，
    // 只改 settings 的话，切到悬浮后的下一次工具调用就又停靠回去了。
    windowModeOverride = settings.windowMode === 'dock' ? 'float' : 'dock'
    settings.windowMode = windowModeOverride
    settings.dockWindow = settings.windowMode === 'dock'
    if (settings.windowMode === 'float' && docked !== null) {
      await undockSelf()
      presence.notice({
        title: '已切到悬浮窗',
        detail: '会话窗口回到原位；控制期间只出一张卡片，需要你确认时也在这里。',
        seconds: 3,
      })
      return
    }
    if (settings.windowMode === 'dock') {
      docked = null
      await dockSelf()
      if (docked !== null) {
        presence.glowOnly(docked.handle)
        await raiseDocked(docked.handle)
        presence.notice({ title: '已切到停靠', detail: '控制期间这个窗口会缩到右上角，结束自动还原。', seconds: 3 })
      }
    }
  })

  // The user's brake: one keypress stops every input until they press it again.
  // The host is told as well, so the refusal holds in the layer that sends the
  // input even if this side is busy or the model retries.
  presence.on('pause-toggle', () => {
    applyPauseState(!paused, settings.pauseHotkey)
  })

  /**
   * 暂停热键没注册上时，光写日志等于让用户以为有刹车。
   * 这里记下状态、在卡片上明说，并让 `computer_paused status` 带出来。
   */
  let pauseHotkeyFailure = ''
  presence.on('pause-failed', ({ hotkey }) => {
    pauseHotkeyFailure = String(hotkey ?? settings.pauseHotkey ?? '').trim()
    console.warn(`[computer-use] pause hotkey ${pauseHotkeyFailure} could not be registered`)
    setStatus('⚠ 暂停热键没注册上（改用 /pause）')
    presence.action('error', `暂停热键 ${pauseHotkeyFailure || '(空)'} 没能注册——要暂停请输入 /pause，或点卡片上的暂停。`)
  })

  /** How the user lifts the brake, spelled out for the places that say so. */
  function pauseKeyLabel() {
    return settings.pauseHotkey.length > 0 ? settings.pauseHotkey : '/pause off'
  }

  /**
   * A tool that only reads or flips the brake. It is not in ACTING_OPS, so it
   * still works while paused — otherwise nothing could report the state, and a
   * hotkey that failed to register would leave the user with no way back.
   * Lifting it is the user's decision, so the guidance keeps the model from
   * resuming on its own.
   */
  ctx.effect(() => ctx.tools.register({
    name: `${TOOL_PREFIX}paused`,
    description: 'Read or set the pause switch (Ctrl+Alt+Q). While paused every input is refused: use "status" freely, "resume" only when the user asks to continue — never to get yourself unstuck.',
    parameters: objectSchema({
      action: {
        type: 'string',
        enum: ['status', 'pause', 'resume'],
        description: 'status (default) only reports; pause and resume flip the switch.',
      },
    }),
    output: {
      schema: SUMMARY_VALUE_SCHEMA,
      render: (_args, value) => [{ type: 'text', text: value.summary }],
    },
    isConcurrencySafe: () => true,
    async execute(args) {
      const action = args?.action === 'pause' || args?.action === 'resume' ? args.action : 'status'
      if (action === 'pause' && !paused) applyPauseState(true, pauseKeyLabel())
      if (action === 'resume' && paused) applyPauseState(false, pauseKeyLabel())
      return {
        summary: (paused
          ? `已暂停：点击、按键、滚动和 UIA 动作全部被拒绝。恢复方式：按 ${pauseKeyLabel()}，或让主人发 /pause off。`
          : '没有暂停，输入是允许的。')
          + (pauseHotkeyFailure.length > 0
            ? `\n⚠ 暂停热键 ${pauseHotkeyFailure} 没能注册（可能被别的程序占用）——这个键现在不刹车，请用 /pause 或卡片上的暂停。`
            : '')
          // 优化 9：helper 报上来的版本与能力位。helper 还没启动过时这段为空（不为了
          // 看一行状态去起一个进程）。
          + (host.info?.version
            ? `\n桌面助手：${host.info.version}${host.info.features.length > 0 ? `（能力：${host.info.features.join(' / ')}）` : ''}。`
            : ''),
      }
    },
  }))

  /**
   * /pause is the keyboard-free way to work the brake, and the way back when the
   * global hotkey could not be registered (another app may already own it). It
   * runs against the session directly, so it works whether or not a turn is
   * running, and it never becomes a model message.
   */
  try {
    const commands = ctx.get('commands')
    if (commands !== undefined && typeof commands.register === 'function') {
      ctx.effect(() => {
        const disposer = commands.register({
          name: 'pause',
          description: '暂停/恢复桌面控制（等同 Ctrl+Alt+Q）',
          input: { hint: '[on|off]' },
          handler: ({ rawInput }) => {
            const want = String(rawInput ?? '').trim().toLowerCase()
            if (want !== '' && want !== 'on' && want !== 'off' && want !== 'status') {
              return { kind: 'error', text: '用法：/pause（切换）、/pause on、/pause off' }
            }
            if (want === 'on') applyPauseState(true, pauseKeyLabel())
            else if (want === 'off') applyPauseState(false, pauseKeyLabel())
            else if (want === '') applyPauseState(!paused, pauseKeyLabel())
            return {
              kind: 'success',
              text: paused
                ? `已暂停：点击、按键、滚动、UIA 全部拒绝。恢复：/pause off，或按 ${pauseKeyLabel()}。`
                : '已恢复控制。',
            }
          },
        })
        return typeof disposer === 'function' ? disposer : () => { }
      })
      // The start stamp is written before registrations happen, so the command
      // surface records itself here where diagnostics can read it back.
      try {
        const home = process.env.DSH_HOME ?? path.join(homedir(), '.dsh')
        writeFileSync(path.join(home, 'computer-use-commands.json'), JSON.stringify({
          commands: ['pause'],
          registeredAt: new Date().toISOString(),
        }), 'utf8')
      } catch { /* diagnostics only */ }
    }
  } catch (error) {
    console.warn(`[computer-use] could not register /pause: ${error?.message ?? 'unknown error'}`)
  }

  presence.on('hotkey-failed', ({ hotkey }) => {
    setStatus(`全局热键 ${hotkey} 注册失败，可能被其它程序占用`)
  })

  presence.on('stop', () => {
    const agents = ctx.get('agents')
    const agent = agents === undefined || activeAgentId === null ? undefined : agents.get(activeAgentId)
    if (agent === undefined) {
      presence.hide()
      return
    }
    presence.stopAck('正在停止…')
    try {
      agent.cancel({ kind: 'user' })
    } catch {
      presence.hide()
    }
  })

  // The card mirrors the live session so the user can follow the work without
  // switching windows: their own messages, the agent's wording, and its tools.
  ctx.on('session/event', (session, event) => {
    if (activeAgentId === null || session.id !== activeAgentId) return
    if (event.type === 'turn/end') {
      liveBuffer = ''
      stopLiveTimer()
      stopTargetTracking()
      presence.live('')
      presence.finish(event.data?.reason?.kind === 'aborted' ? '已停止' : '已完成')
      // The helper used to exit six seconds after the turn ended. That made every
      // turn rebuild the overlay from scratch: the new process needs seconds to
      // paint, so the edge light came back as a dark-then-full-brightness jump,
      // and with two sessions taking turns it read as a strobe. Keep the helper
      // warm for a few minutes instead — long enough to reuse it between turns,
      // short enough that an abandoned session does not leave a window process
      // behind forever.
      const stopTimer = setTimeout(() => {
        // A new turn may have started inside this window: its card and
        // hotkey must not be killed by the previous turn's timer.
        if (docked === null && !presence.visible) presence.stop()
      }, 300_000)
      stopTimer.unref?.()
      turnStopTimer = stopTimer
      void undockSelf().catch(() => { })
      return
    }
    if (!settings.mirror) return
    if (event.type === 'user/message') {
      const text = messageText(event.data?.content)
      if (text.length > 0 && !text.startsWith('<system-reminder')) {
        presence.action('user', `你：${clipText(text, 160)}`)
      }
      // A fresh instruction from the user clears the stuck-run breaker.
      // 计数按会话分开，这里全清：用户开口了，谁都不该还卡在上一次失败里。
      failureCounts.clear()
      return
    }
    if (event.type === 'assistant/message') {
      const text = messageText(event.data?.message?.content)
      if (text.length > 0) presence.action('assistant', clipText(text, 240))
      liveBuffer = ''
      stopLiveTimer()
      presence.live('')
      return
    }
    if (event.type === 'tool/call') {
      // One row per tool call turned the card into a log of names ("调用 X",
      // "调用 Y"). The tool row is now a single line that keeps changing, so the
      // call ticker and the tool's own result share it and never stack up.
      const name = String(event.data?.name ?? '')
      if (name.length > 0 && !name.startsWith(TOOL_PREFIX)) toolRow(`调用 ${name}`)
      if (name === 'ask_user_question' || name === 'ask_user') {
        const question = firstQuestion(event.data)
        if (question.length > 0) presence.action('assistant', `问：${clipText(question, 200)}`)
      }
    }
  })

  /** The first question text of an ask-style tool call, if it carries one. */
  function firstQuestion(data) {
    const list = data?.args?.questions ?? data?.input?.questions ?? data?.questions
    const text = Array.isArray(list) ? list[0]?.question : list?.question
    return typeof text === 'string' ? text.trim() : ''
  }

  /** Plain text of one message's content blocks, trimmed. */
  function messageText(content) {
    if (!Array.isArray(content)) return ''
    const parts = []
    for (const block of content) {
      if (block?.type === 'text' && typeof block.text === 'string') parts.push(block.text)
    }
    return parts.join('\n').trim()
  }

  /** Bound one mirrored line so a long answer cannot flood the card. */
  function clipText(text, maximum) {
    return text.length <= maximum ? text : `${text.slice(0, maximum - 1)}…`
  }

  /** Buffer of the agent's current, not-yet-committed output. */
  let liveBuffer = ''
  /** Pending throttle timer for live output updates. */
  let liveTimer = null

  /** Drop the pending live-output update. */
  function stopLiveTimer() {
    if (liveTimer === null) return
    clearTimeout(liveTimer)
    liveTimer = null
  }

  ctx.on('agent/assistant-stream', ({ agent, frame }) => {
    if (!settings.mirror || activeAgentId === null || agent.id !== activeAgentId) return
    if (frame?.type !== 'chunk' || frame.chunk?.type !== 'text-delta') return
    liveBuffer += String(frame.chunk.text ?? '')
    if (liveBuffer.length > 800) liveBuffer = liveBuffer.slice(-800)
    if (liveTimer !== null) return
    liveTimer = setTimeout(() => {
      liveTimer = null
      presence.live(liveBuffer.slice(-180))
    }, 400)
  })

  const liveAgents = new Map()
  ctx.on('agent/created', ({ agent }) => {
    liveAgents.set(agent.id, agent)
  })

  ctx.on('agent/disposed', ({ agent }) => {
    liveAgents.delete(agent.id)
    if (activeAgentId === null || agent.id !== activeAgentId) return
    activeAgentId = null
    presence.hide()
    // Closing the conversation is the user's natural "we are done": hand the
    // window back instead of leaving it shrunk in a corner until the next turn.
    void undockSelf().catch(() => { })
  })

  ctx.effect(() => {
    // A helper left over from an earlier plugin generation keeps the hotkey
    // registration and makes the new layer look broken, so clear them first.
    // The match must distinguish a live overlay ("-Sta ... overlay.ps1") from
    // this very command line, which also contains the script name.
    const cleanup = new Promise((resolve) => {
      if (process.platform !== 'win32') {
        resolve()
        return
      }
      const sweep = spawn('powershell.exe', [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        "Get-CimInstance Win32_Process -Filter \"Name='powershell.exe'\" | Where-Object { $_.CommandLine -like '*-Sta*overlay.ps1*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }",
      ], { windowsHide: true, stdio: 'ignore' })
      sweep.on('exit', () => resolve())
      sweep.on('error', () => resolve())
    })
    // The floating layer owns the summon hotkey, so it has to exist before the
    // first desktop action; it starts with both windows hidden.
    cleanup.catch(() => {})
    return () => {
      stopLiveTimer()
      stopTargetTracking()
      // The idle interval and a docked window would outlive the plugin: stop the
      // timer and hand the window back before the helper processes go away.
      if (idleTimerHandle !== null) { clearInterval(idleTimerHandle); idleTimerHandle = null }
      // 先让停靠窗口还原（它要跟 host 说话），再收 helper。原来的顺序反了：
      // undock 的请求全排在 dispose 之后，两次还原都失败，停靠位置还留在盘上。
      let closed = false
      const finish = () => {
        if (closed) return
        closed = true
        presence.dispose()
        if (haloProcess !== undefined) {
          // 光晕走 cmd.exe /c 起 powershell，杀 cmd 带不走它的子进程：实测重载后旧光晕
          // 成了孤儿、还占着 PID 锁，新起的那个看到锁就退——界面上就一直没有新光晕。
          // 所以按进程树杀。
          try {
            if (haloProcess.pid !== undefined) {
              spawnSync('taskkill', ['/PID', String(haloProcess.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
            }
          } catch { /* 它自己也会退 */ }
          haloProcess = undefined
        }
        host.dispose()
      }
      void undockSelf().catch(() => { }).finally(finish)
      setTimeout(finish, 3_000)
      captures.clear()
      approvedSessions.clear()
      pendingIntents.clear()
    }
  })

  const systemPrompt = ctx.get('systemPrompt')
  if (systemPrompt !== undefined) {
    ctx.effect(() => systemPrompt.section({ name: 'computer-use-windows', order: 60, text: GUIDANCE }))
  }

  /** Resolve the configured screenshot directory, expanding %VAR% placeholders. */
  function resolveShotDir() {
    const raw = typeof settings.shotDir === 'string' ? settings.shotDir.trim() : ''
    const base = raw.length === 0 ? path.join(tmpdir(), 'dsh-computer-use', 'shots') : raw
    const expanded = base.replace(/%([^%]+)%/g, (whole, envName) => process.env[envName] ?? whole)
    return path.resolve(expanded)
  }

  /** Keep the newest `keepShots` screenshots; older ones are deleted. */
  async function pruneShots(directory) {
    if (settings.keepShots <= 0) return
    try {
      const entries = await readdir(directory, { withFileTypes: true })
      const files = []
      for (const entry of entries) {
        // Thumbnails are transient: the preview timer deletes them, and counting
        // them here would push real screenshots out of the window.
        if (entry.isFile() !== true || !/^screen-.*\.png$/i.test(entry.name)) continue
        const full = path.join(directory, entry.name)
        try { files.push({ full, at: (await stat(full)).mtimeMs }) } catch { /* vanished mid-scan */ }
      }
      if (files.length <= settings.keepShots) return
      files.sort((left, right) => right.at - left.at)
      for (const file of files.slice(settings.keepShots)) {
        await rm(file.full, { force: true }).catch(() => { })
      }
    } catch { /* pruning is housekeeping, never fatal */ }
  }

  /** Resolve (and create once) the directory holding screenshots. */
  async function captureDirectory() {
    const wanted = resolveShotDir()
    if (tempDirectory !== wanted) {
      tempDirectory = wanted
      await mkdir(tempDirectory, { recursive: true }).catch(() => { })
    }
    return tempDirectory
  }

  // Keystrokes and submissions used to be classified as "dangerous" and needed
  // the red confirmation card, which made typing a command and pressing Enter
  // impossible while docked. The user asked for that gate to be removed: key and
  // text input now follow the normal approval policy like any other action.
  // The file tool keeps its own danger flag for delete / move / overwrite.

  /** Ask once per configured policy before an input action. */
  async function requireApproval(exec, toolName, what, intent) {
    const danger = intent?.danger === true
    if (settings.approval === 'never' && !danger) return
    const agent = exec.agent
    if (agent === undefined) {
      throw new Error(`${toolName} needs an interactive agent session to approve desktop control`)
    }
    if (!danger && settings.approval === 'once-per-session' && approvedSessions.has(agent.id)) return
    const approval = ctx.get('approval')
    // 没有 approval 服务时，普通输入照旧放行；危险动作不能在这里悄悄放行——
    // 先走下面的浮层卡片，卡片也没有就由「danger 必须拒绝」那一句拦住。
    if (approval === undefined && !danger) return
    // Ask in the floating card first: that is the surface the user is already
    // watching while the agent drives the desktop. Docked mode keeps that card
    // collapsed, so without bringing it back the question would have nowhere to
    // appear and a confirmation could never be answered.
    const showCardFirst = presence.available && !presence.visible && docked !== null
    if (showCardFirst) {
      await presence.show({ title: 'DeepSeek 想先确认这一步', status: intent?.label ?? toolName })
    }
    try {
      if (presence.available && presence.visible) {
        toolRow(`请求确认：${intent?.label ?? toolName}`)
        const answer = await presence.ask({
          title: intent?.title ?? `DeepSeek 想在您的电脑上执行 ${toolName}`,
          detail: intent?.detail ?? '',
          app: activeWindowLabel,
          risk: danger
            ? '这一步不可撤销，请先确认目标窗口和将要发生的改变。'
            : '可以打开、更改或删除任何文件，并运行应用和脚本。',
          danger,
          timeoutMs: danger ? 180_000 : 120_000,
        })
        if (answer !== 'allow') {
          presence.action('error', answer === 'deny' ? '已拒绝' : '未应答，改为在 DSH 中确认')
        }
        if (answer === 'allow') {
          if (!danger && settings.approval === 'once-per-session') approvedSessions.add(agent.id)
          return
        }
        if (answer === 'deny') {
          throw new Error(`the user denied ${what} on the desktop`)
        }
        // A dangerous action never falls through to a policy that auto-approves.
        if (danger) {
          throw new Error(`${what} was not confirmed in the floating card, so it was not performed`)
        }
        // A timeout or an overlay failure falls through to the app prompt below.
      }
    } finally {
      if (showCardFirst) {
        // Give the corner back to the docked window once the question is answered.
        if (docked !== null) presence.glowOnly(docked.handle)
        presence.hideCard()
      }
    }
    // Dangerous actions have no fallback: without the card they are refused,
    // because the session policy may approve everything.
    if (danger) {
      throw new Error(`${what} needs confirmation in the floating card, which is not available right now`)
    }
    pendingIntents.set(exec.callId, {
      title: intent?.title ?? `DeepSeek 想在您的电脑上执行 ${toolName}`,
      detail: intent?.detail ?? '',
      app: activeWindowLabel,
    })
    let outcome
    try {
      outcome = await approval.request({
        agent,
        toolName,
        callId: exec.callId,
        reason: `computer control: ${what}`,
        displayReason: approvalReason(what),
        signal: exec.signal,
      })
    } finally {
      pendingIntents.delete(exec.callId)
    }
    if (outcome !== 'allowed-once') {
      throw new Error(`the user did not approve ${what} on the desktop (${outcome})`)
    }
    if (settings.approval === 'once-per-session') approvedSessions.add(agent.id)
  }

  /** Flash the exact spot the next click will land, so the user sees it coming. */
  async function previewPoint(screenX, screenY) {
    if (!settings.clickPreview) return
    presence.point(screenX, screenY)
    if (settings.previewMs > 0) await new Promise(resolve => setTimeout(resolve, settings.previewMs))
  }

  /**
   * Map a point from the last screenshot's image space onto physical screen pixels.
   * `space: 'screen'` skips the mapping: the numbers came from something that
   * already speaks screen pixels (an OCR line, a UIA rectangle), and pushing them
   * through a picture they were not read from would move them.
   *
   * A point outside the picture is refused rather than pulled back to the edge.
   * Clamping looked helpful and was the opposite: (5000,5000) became the corner of
   * the screen and a real click landed there — which once minimised every window.
   * Only a zoom may clamp, and it says so in its result.
   */
  async function toScreen(exec, x, y, space, options = {}) {
    // 边界来自真实显示器集合，不是常量：副屏可能在主屏左边（负坐标）。
    // host 没答上来时退回 1920×1080，这个兜底值只用于「显示」，不拿来拒绝坐标。
    const bounds = await screenBounds()
    const known = screenBoundsTrustworthy()
    const outsideBounds = (px, py) => options.clamp !== true && known
      && (px < bounds.left || py < bounds.top
        || px > bounds.left + bounds.width - 1 || py > bounds.top + bounds.height - 1)
    const refuseOutside = (px, py) => {
      throw new Error(`坐标 (${px}, ${py}) 不在任何显示器里（虚拟桌面 ${bounds.left},${bounds.top} ${bounds.width}×${bounds.height}）——这次什么都没做。`
        + '这类数字通常是坐标空间搞混了（图内像素当成了屏幕像素），或 OCR 行抄错一位；先重新截图 / 重新识别再点。')
    }
    if (space === 'screen') {
      const sx = Math.round(x)
      const sy = Math.round(y)
      // 这两条路以前直接放行，越界值被 host 的 MoveAbs 钳到屏幕角——正是那次
      // 「(5000,5000) 结果最小化了所有窗口」的走法。
      if (outsideBounds(sx, sy)) refuseOutside(sx, sy)
      return { screenX: sx, screenY: sy, clamped: false, mapped: false, literal: true }
    }
    const capture = captures.get(exec.agent?.id ?? '')
    if (capture === undefined) {
      // Without a capture the number is taken literally as a screen pixel. That is
      // the right reading of UIA coordinates, and it must be said out loud.
      const sx = Math.round(x)
      const sy = Math.round(y)
      if (outsideBounds(sx, sy)) refuseOutside(sx, sy)
      return { screenX: sx, screenY: sy, clamped: false, mapped: false }
    }
    // 截图之后窗口被最大化 / 还原 / 拖过边：图的像素与当前屏幕尺寸的比例已经变了，
    // 拿旧图量出来的点会被按新尺寸等比拉伸（左对齐的内容其实一动没动），落到哪里
    // 全凭运气。宁可拒绝一次，也不按一条已经不对的换算去点。
    const sizeAtShot = capture.sizeAtShot
    if (sizeAtShot !== undefined
      && (Math.abs((capture.screenWidth ?? 0) - sizeAtShot.width) > 1
        || Math.abs((capture.screenHeight ?? 0) - sizeAtShot.height) > 1)) {
      throw new Error(
        `截图之后窗口尺寸变了（${sizeAtShot.width}×${sizeAtShot.height} → ${capture.screenWidth}×${capture.screenHeight}），`
        + '这张图的换算已经对不上——重新截一张再点，这次什么都没做。',
      )
    }
    const maxX = Math.max(0, capture.imageWidth - 1)
    const maxY = Math.max(0, capture.imageHeight - 1)
    if (options.clamp !== true && (x < 0 || y < 0 || x > maxX || y > maxY)) {
      throw new Error(
        `坐标 (${x}, ${y}) 不在上一张截图里（图是 0..${maxX} × 0..${maxY}）——这次什么都没做，没有点击也没有拖动。`
        + '两个办法：重新截一张图再给坐标；或者如果这些数字本来就是屏幕像素（OCR 的行、控件矩形），'
        + '在这些坐标所在的步骤上加 space:"screen"。',
      )
    }
    const safeX = Math.min(Math.max(x, 0), maxX)
    const safeY = Math.min(Math.max(y, 0), maxY)
    // The age that matters is the picture's, not the window geometry's: following
    // a window refreshes where it is, not what it shows.
    const ageMs = Date.now() - (capture.shotAt ?? capture.at ?? Date.now())
    // Actions refuse a picture old enough that the layout may have moved. A
    // warning was not enough: the model reads the pixels it just saw and assumes
    // nothing changed, while a page can reflow in seconds. `allow_stale` is the
    // explicit way to say "I know the picture is old, this target did not move".
    if (options.strictAge === true && ageMs > settings.coordinateTtlMs && options.allowStale !== true) {
      throw new Error(
        `上一张截图是 ${(ageMs / 1000).toFixed(1)} 秒前拍的，超过了 ${(settings.coordinateTtlMs / 1000).toFixed(0)} 秒的时效——`
        + '界面可能已经变了，这次什么都没有做。先重新截一张图再点；如果确认画面没动，给这一步加 allow_stale:true。',
      )
    }
    return {
      screenX: Math.round(capture.screenX + safeX * (capture.screenWidth / capture.imageWidth)),
      screenY: Math.round(capture.screenY + safeY * (capture.screenHeight / capture.imageHeight)),
      clamped: safeX !== x || safeY !== y,
      mapped: true,
      ageMs,
    }
  }

  /** Render a point the way its own coordinate space names it. */
  function describePoint(space, x, y, mapped) {
    if (space === 'screen') return `screen (${mapped.screenX}, ${mapped.screenY})`
    return `image (${x}, ${y}) = screen (${mapped.screenX}, ${mapped.screenY})${clampNote(mapped)}${freshnessNote(mapped)}`
  }

  /** Note in a summary when a zoom rectangle was pulled back inside the capture. */
  function clampNote(mapped) {
    return mapped.clamped ? '（矩形超出了这张图，已裁到图的边缘）' : ''
  }

  /**
   * Say how trustworthy the coordinate mapping is. A click derived from a picture
   * taken minutes ago is the most common way desktop automation lands on the wrong
   * control, and the model cannot see the age unless the result tells it. The age
   * is the picture's: following a window keeps the mapping right, not the content.
   */
  function freshnessNote(mapped) {
    if (mapped.mapped === false) {
      return ' (no screenshot yet: the coordinates were taken as physical screen pixels)'
    }
    if (mapped.ageMs > settings.coordinateTtlMs) {
      return ` (warning: that screenshot is ${Math.round(mapped.ageMs / 1000)} s old — look again if anything moved)`
    }
    return ''
  }

  /**
   * Say where a keystroke or a paste actually landed. Key events follow the focus,
   * so a silent mis-delivery looks exactly like an application ignoring the input.
   */
  function deliveryNote(exec, result) {
    const title = typeof result?.title === 'string' ? result.title : ''
    const where = title.length > 0 ? ` Sent to 「${title.slice(0, 40)}」.` : ''
    const capture = captures.get(exec?.agent?.id ?? '')
    if (capture !== undefined && Number.isInteger(capture.handle)
      && Number.isInteger(result?.foreground) && result.foreground !== capture.handle) {
      return `${where} (that is not the window you last captured — focus it first if the input was meant for it)`
    }
    return where
  }

  /** Define an input action tool whose outcome is one summary line. */
  /** A single desktop step that never reported back in time. */
  class StepTimeout extends Error {}

  /** Failures that are worth one automatic retry before asking the user. */
  function isRetryable(error) {
    if (error instanceof StepTimeout) return true
    const text = String(error?.message ?? '')
    return /no longer exists|not found|not ready|timed out|timeout|ECONNRESET|EPIPE|窗口|元素不在|挂起/u.test(text)
  }

  /** Run one step under a deadline so a hung call cannot stall the whole run. */
  async function runWithTimeout(task, milliseconds) {
    if (!(milliseconds > 0)) return await task()
    let timer
    try {
      return await Promise.race([
        task(),
        new Promise((_resolve, reject) => {
          timer = setTimeout(() => {
            reject(new StepTimeout(`这一步超过 ${Math.round(milliseconds / 1000)} 秒没有结果`))
          }, milliseconds)
        }),
      ])
    } finally {
      if (timer !== undefined) clearTimeout(timer)
    }
  }

  /**
   * The bare step implementations, keyed by tool name, so a batch can replay them
   * without going back through a model round trip for each one.
   */
  const actionPerforms = new Map()

  function actionTool({ name, description, parameters, what, whatZh, describe, perform, noAlign = false }) {
    actionPerforms.set(name, perform)
    return {
      name,
      description,
      parameters,
      output: {
        schema: SUMMARY_VALUE_SCHEMA,
        render: (_args, value) => [{ type: 'text', text: value.summary }],
      },
      isConcurrencySafe: () => false,
      async execute(args, exec) {
        const input = args ?? {}
        // The user's brake comes first: while paused there is nothing to attempt,
        // so this must not reach the approval card or the failure counter.
        if (paused) throw new PausedError(PAUSE_ERROR)
        touchHaloActivity()
        const failures = failuresOf(exec)
        if (failures >= settings.failureLimit) {
          throw new Error(
            `已暂停：连续 ${failures} 次动作失败。先用 computer_screenshot 看清屏幕，把卡住的地方告诉用户，再决定下一步。`,
          )
        }
        await beginPresence(exec, `正在${whatZh}…`)
        await requireApproval(exec, name, what, {
          title: `DeepSeek 想在您的电脑上${whatZh}`,
          detail: describe?.(input) ?? '',
          label: whatZh,
          danger: false,
        })
        setStatus(`正在${whatZh}…`)
        // Keys and text go wherever the user (or the model) put the focus; only
        // coordinate actions need the captured window brought back up front.
        const focusNote = noAlign ? '' : await alignWindowTarget(exec)
        const attempts = settings.retryOnce ? 2 : 1
        let failure
        for (let attempt = 1; attempt <= attempts; attempt += 1) {
          try {
            const summary = await runWithTimeout(() => perform(input, exec), settings.stepTimeoutMs)
            setFailures(exec, 0)
            presence.action('input', clipText(summary, 90), undefined, 'act')
            return { summary: `${summary}${focusNote}` }
          } catch (error) {
            if (error instanceof PausedError) throw error
            failure = error
            if (attempt < attempts && isRetryable(error)) {
              presence.action('error', `第 ${attempt} 次没成（${error?.message ?? '未知错误'}），重试一次`)
              setStatus('重试中…')
              await new Promise(resolve => setTimeout(resolve, 400))
              continue
            }
            break
          }
        }
        setFailures(exec, failuresOf(exec) + 1)
        const streak = failuresOf(exec)
        const reason = failure?.message ?? '未知错误'
        const breakerTripped = streak >= settings.failureLimit
        const message = breakerTripped
          ? `${reason}（已连续失败 ${streak} 次，动作已暂停：先截图确认屏幕现状，再向用户说明卡在哪）`
          : reason
        presence.action('error', breakerTripped ? `已暂停：${message}` : `失败：${message}`)
        throw new Error(message)
      },
    }
  }

  /** Poll timer that keeps the on-screen target frame glued to its window. */
  let targetTimer = null

  /** Stop tracking the current window target. */
  function stopTargetTracking(options = {}) {
    if (targetTimer !== null) {
      clearInterval(targetTimer)
      targetTimer = null
    }
    // 清屏这条必须发出去：定时器可能已经被清掉了（换一次截图就会先停再启），
    // 这时候如果提前 return，浮层上那条边框就留在屏幕上没人收。
    if (options.clear === false) return
    presence.targetClear()
  }

  /** Follow one window so the user can see which one is being driven. */
  function startTargetTracking(capture) {
    stopTargetTracking({ clear: false })
    if (capture.kind !== 'window' || !Number.isInteger(capture.handle)) return
    const follow = async () => {
      let rect
      try {
        rect = await host.request('windowrect', { handle: capture.handle })
      } catch {
        // 窗口被关掉（host 报 "window … no longer exists"）或 host 重启过：
        // 边框必须自己收掉。原来的 catch 什么都不做，于是关掉的窗口会在屏幕上
        // 留下一圈永远不消失的蓝框。
        stopTargetTracking()
        return
      }
      if (rect === undefined || rect.width <= 1 || rect.height <= 1) {
        stopTargetTracking()
        return
      }
      reanchorCapture(capture, rect)
      presence.target({
          x: rect.x,
          y: rect.y,
          width: rect.width,
          height: rect.height,
          // 被别的窗口压住时别画边框：浮层在最上层，那条边会看起来像被压住的
          // 窗口反而在前面。露出来以后下一次轮询会自然把它画回去。
          covered: rect.covered === true,
          pillCorner: settings.pillCorner,
          label: `${capture.process ? `${capture.process} · ` : ''}${capture.title ?? ''}`.slice(0, 60),
      })
    }
    void follow()
    targetTimer = setInterval(() => { void follow() }, 400)
  }

  /**
   * Point a capture's coordinate mapping at its window's current rectangle.
   *
   * A picture of a *piece* of the window keeps its offset from the window's corner
   * and its own size — a zoomed picture is 60x40 screen pixels, not the 1282x821
   * window. Overwriting the size here is what made "zoom, then click in the zoomed
   * image" land hundreds of pixels away, because the record ended up claiming the
   * tiny image covered the whole window.
   */
  function reanchorCapture(capture, rect) {
    // 变化矩形（裁剪图）也走这一条：它的坐标按"图内像素"读，(0,0) 是那一块的
    // 左上角；窗口被拖动时，要跟着换的是这一块相对窗口左上角的偏移。
    const regionOffsetX = Number.isInteger(capture.regionOffsetX) ? capture.regionOffsetX : undefined
    capture.screenX = rect.x + (regionOffsetX ?? 0)
    capture.screenY = rect.y + (Number.isInteger(capture.regionOffsetY) ? capture.regionOffsetY : 0)
    if (regionOffsetX === undefined) {
      capture.screenWidth = rect.width
      capture.screenHeight = rect.height
    }
    // The picture is old but its mapping is not: the window is followed, so a
    // click derived from it still lands on the same relative spot.
    capture.at = Date.now()
  }

  /**
   * Bring the window capture's window forward and refresh its geometry. Returns a
   * note for the result when the focus really had to move — the model should know
   * that its keystroke or click was aimed by the plugin, not by where it had just
   * clicked.
   */
  /**
   * Whether the last alignWindowTarget() actually brought its window to the front.
   * Diagnostic only: it is what separates "the tree was cold because this call
   * changed the focus" from "cold because nobody had queried it since a restart".
   */
  let lastAlignChanged = false
  /** Per-process click counter, so the first clicks after a restart can be filtered out. */
  let clickSeq = 0
  /**
   * 这一次插件加载的身份。`clickSeq` 重载后从 1 重来，旧 JSONL 里会有同号记录，
   * 只看编号分不清「这次的第 7 次」和「上一次加载的第 7 次」——所以每条记录都带
   * `runId`，每次按下再带一个全局唯一的 `pressId = runId:agent:clickSeq`。
   */
  const runId = randomUUID()
  /**
   * 这次运行里真正发生过的按下：`agent + '\u0000' + clickSeq` → { pressId, pressed }。
   *
   * `computer_result` 只用它做两件事：验证显式给的 `clickSeq` 确实是这个 agent
   * 在这次运行里按下过的编号，以及把 `pressId` 抄进结果记录。**不做默认回填**——
   * 复核指出过一条真实的错链：DOWNLOAD 是第 7 次按下，点开队列是第 8 次，观察
   * 发生在 #8 之后；按「最近一次按下」回填会把结果挂到 #8 上，而那一下只是打开了
   * 队列。宁可留空，让调用方从点击回执里抄编号。
   */
  const pressIndex = new Map()
  const pressKey = (agent, seq) => `${agent ?? ''}\u0000${seq}`

  /**
   * 回执里「这次按下是哪个」。
   *
   * 复核第 6 轮点名：旧写法用 `firstLogged && retryLogged` 合并判断，两次里只要有一条
   * 没写进日志，另一条**已经落盘**的编号也会被一起藏掉。这里按**尝试**分别报：写成功的
   * 给完整 pressId，写失败的明说「无可引用编号」，绝不因为另一条失败就把这条的编号扣下。
   */
  function pressReceiptText(agentId, attempts) {
    const parts = attempts.map(({ label, seq, logged }) => (logged
      ? `${label} ${seq}：pressId ${runId}:${agentId}:${seq}`
      : `${label} ${seq}：日志写入失败，无可引用编号`))
    const hint = attempts.some(({ logged }) => !logged) ? '（写失败的那一下别重按，先截图确认结果）' : ''
    return `${parts.join('；')}${hint}`
  }
  async function alignWindowTarget(exec) {
    lastAlignChanged = false
    const capture = captures.get(exec.agent?.id ?? '')
    if (capture === undefined || capture.kind !== 'window' || !Number.isInteger(capture.handle)) return ''
    if (!settings.activateBeforeActing) return ''
    try {
      const focus = await host.request('focus', { handle: capture.handle })
      const rect = await host.request('windowrect', { handle: capture.handle })
      if (rect !== undefined && rect.width > 1 && rect.height > 1) {
        // Re-read geometry means the mapping is current, even if the pixels are not.
        // A zoomed region keeps its offset and its own size (see reanchorCapture).
        reanchorCapture(capture, rect)
      }
      if (focus?.wasForeground === true) return ''
      lastAlignChanged = true
      return ` (the input went to 「${(capture.title || 'window').slice(0, 40)}」, which was brought to the front first)`
    } catch { return '' }
  }
  /** Last picture fingerprint per agent and target, so a static screen costs no image. */
  const lastShotHash = new Map()

  /** Where the floating capture preview sits, so it can be masked out of captures. */
  let lastPreviewRect = null
  /** 预览是什么时候挂上去的：只有还在 `previewShotMs` 生命周期内才值得抹平。 */
  let lastPreviewAt = 0
  /** Where the user last dragged the preview; wins over the corner setting. */
  let manualPreview
  /** Corner setting seen last call, so choosing a corner clears a stale drag. */
  let lastPreviewCorner = settings.previewCorner

  /** The virtual desktop rectangle, cached for a few seconds. */
  let screenBoundsCache
  async function screenBounds() {
    const now = Date.now()
    if (screenBoundsCache !== undefined && now - screenBoundsCache.at < 10_000) return screenBoundsCache.rect
    let rect = { left: 0, top: 0, width: 1920, height: 1080 }
    let known = false
    try {
      const listing = await host.request('monitors', {}, 3_000)
      const monitors = Array.isArray(listing?.monitors) ? listing.monitors : []
      const usable = monitors.filter((monitor) => Number.isInteger(monitor?.x) && Number.isInteger(monitor?.y)
        && Number.isFinite(monitor?.width) && Number.isFinite(monitor?.height) && monitor.width > 0 && monitor.height > 0)
      if (usable.length > 0) {
        const left = Math.min(...usable.map((monitor) => monitor.x))
        const top = Math.min(...usable.map((monitor) => monitor.y))
        const right = Math.max(...usable.map((monitor) => monitor.x + monitor.width))
        const bottom = Math.max(...usable.map((monitor) => monitor.y + monitor.height))
        rect = { left, top, width: right - left, height: bottom - top }
        known = true
      }
    } catch { /* keep the fallback */ }
    // `known` 记的是「这份矩形是问出来的」还是「兜底的 1920×1080」：兜底值不能拿来
    // 拒绝坐标，否则 2560 宽的屏上右半边会被当成界外。
    screenBoundsCache = { at: now, rect, known }
    return rect
  }
  /** Whether the cached screen rectangle came from the host (not the 1920×1080 fallback). */
  function screenBoundsTrustworthy() {
    return screenBoundsCache?.known === true
  }

  const PREVIEW_WIDTH = 340
  const PREVIEW_HEIGHT = 228

  /**
   * Where the floating copy of a capture goes.
   *
   * Follow mode: beside the docked panel, or beside the floating card — the
   * overlay computes that side from its own window, so it stays glued even when
   * the card is resized. Free mode: the corner the user picked, or the remembered
   * custom spot. Everything is clamped to the virtual desktop, so the preview can
   * never hang off the screen.
   */
  async function previewRect() {
    const gap = 12
    if (lastPreviewCorner !== settings.previewCorner) {
      // Picking a corner in Settings means "forget where I dragged it".
      lastPreviewCorner = settings.previewCorner
      manualPreview = undefined
      void rm(path.join(tmpdir(), 'dsh-computer-use-previewpos.json'), { force: true }).catch(() => { })
    }
    const bounds = await screenBounds()
    if (settings.previewFollow && docked !== null && docked.rect !== undefined) {
      const panel = docked.rect
      let x = panel.x - PREVIEW_WIDTH - gap
      if (x < bounds.left + 8) x = panel.x + panel.width + gap
      let y = panel.y + gap
      if (x + PREVIEW_WIDTH > bounds.left + bounds.width - 8) {
        x = Math.max(bounds.left + 8, bounds.left + bounds.width - PREVIEW_WIDTH - 8)
      }
      if (y + PREVIEW_HEIGHT > bounds.top + bounds.height - 8) {
        y = Math.max(bounds.top + 8, bounds.top + bounds.height - PREVIEW_HEIGHT - 8)
      }
      return { x: Math.round(x), y: Math.round(y), width: PREVIEW_WIDTH, height: PREVIEW_HEIGHT }
    }
    if (settings.previewFollow && settings.effects.card) {
      // The overlay owns the card, so it is the one that can hug its edge.
      return { follow: 'card', width: PREVIEW_WIDTH, height: PREVIEW_HEIGHT }
    }
    let x
    let y
    const dragged = manualPreview ?? readPreviewPos()
    if (dragged !== undefined) {
      // The user put it somewhere by hand: that wins over the corner setting.
      x = dragged.x
      y = dragged.y
    } else if (settings.previewCorner === 'custom') {
      const custom = readCustomPos()
      x = Number.isInteger(custom?.x) ? custom.x : bounds.left + gap
      y = Number.isInteger(custom?.y) ? custom.y : bounds.top + gap
    } else {
      const corner = settings.previewCorner
      const leftSide = corner === 'topleft' || corner === 'bottomleft'
      const topSide = corner === 'topleft' || corner === 'topright'
      x = leftSide ? bounds.left + gap : bounds.left + bounds.width - PREVIEW_WIDTH - gap
      y = topSide ? bounds.top + gap : bounds.top + bounds.height - PREVIEW_HEIGHT - gap
    }
    x = Math.min(Math.max(x, bounds.left + 8), bounds.left + bounds.width - PREVIEW_WIDTH - 8)
    y = Math.min(Math.max(y, bounds.top + 8), bounds.top + bounds.height - PREVIEW_HEIGHT - 8)
    return { x: Math.round(x), y: Math.round(y), width: PREVIEW_WIDTH, height: PREVIEW_HEIGHT }
  }

  /** Give the UI a moment to repaint before its pixels are trusted. */
  async function settleFrame() {
    if (settings.settleMs > 0) await new Promise((resolve) => { setTimeout(resolve, settings.settleMs) })
  }

  /** Key one window's snapshot by agent, since two agents act independently. */
  function uiSnapshotKey(exec, handle) {
    return `${exec.agent?.id ?? ''}:${handle}`
  }

  /**
   * Remember one read of a control tree, so a later action can check that a path
   * still points at the control the model was told about.
   */
  function rememberUiSnapshot(exec, handle, tree) {
    uiSnapshotSeq += 1
    const snapshot = {
      id: `s${uiSnapshotSeq.toString(36)}`,
      handle,
      at: Date.now(),
      elements: new Map(),
    }
    for (const element of tree.elements) {
      snapshot.elements.set(String(element.path), { type: element.type, name: String(element.name ?? '') })
    }
    uiSnapshots.set(uiSnapshotKey(exec, handle), snapshot)
    return snapshot
  }

  /** How a read of the tree is identified in the text the model sees. */
  function snapshotHint(snapshot) {
    return `快照 ${snapshot.id}：操作时把它一起传回来（snapshot: "${snapshot.id}"），`
      + '界面在这之后变过它就作废，避免误点到同名控件。'
  }

  /**
   * The identity a path must still have before an action runs.
   *
   * The snapshot id the model carried along is checked first, because that is the
   * one case a name check cannot catch: two different controls that look alike
   * swapping places between two reads. What is returned is what the host compares
   * against the live control just before it acts.
   */
  function uiExpectation(exec, handle, path, snapshotId) {
    const snapshot = uiSnapshots.get(uiSnapshotKey(exec, handle))
    if (snapshot === undefined) return {}
    const wanted = typeof snapshotId === 'string' ? snapshotId.trim() : ''
    if (wanted.length > 0 && wanted !== snapshot.id) {
      throw new Error(`STALE_REF: 快照 ${wanted} 已经被 ${snapshot.id} 取代——这个窗口的元素树在那之后又读过一遍。`
        + ' 界面可能已经变了，所以这次操作没有执行；请用新快照里列出的路径重来。')
    }
    const known = snapshot.elements.get(path)
    if (known === undefined) return {}
    // Named the way the host reads them: the comparison happens on the live
    // control inside the same helper call that is about to act on it.
    return { expectType: known.type ?? '', expectName: known.name ?? '' }
  }

  /**
   * 没有快照时，按 path 就地读一次名字。护栏需要名字才知道按的是什么；
   * 读不到就返回空串，调用方会如实说「没有名字可核对」，而不是假装查过。
   */
  async function resolveUiName(handle, path) {
    try {
      const tree = await host.request('uitree', { handle, depth: 12, limit: 800 }, 8_000)
      const element = (tree?.elements ?? []).find(row => String(row.path) === path)
      if (element === undefined) return ''
      return `${element.type}「${String(element.name ?? '')}」`
    } catch {
      return ''
    }
  }

  /**
   * Run one UI Automation action. A path that no longer resolves is the same
   * situation as an outdated snapshot — the control the model meant is gone — so
   * it is reported with the same STALE_REF prefix instead of as a generic error
   * the model may read as "the tool is broken".
   */
  async function uiAct(payload) {
    try {
      return await host.request('uiact', payload)
    } catch (error) {
      const text = String(error?.message ?? '')
      if (!text.startsWith('STALE_REF') && /不在当前窗口里|no longer in this window/u.test(text)) {
        throw new Error(`STALE_REF: ${text}。这次操作没有执行。`)
      }
      throw error
    }
  }

  /**
   * Render a UI Automation tree as the compact text list the model acts on. The
   * bracketed names are exactly the computer_ui actions that element accepts.
   */
  function formatControlTree(tree, limit) {
    const rows = []
    for (const element of tree.elements) {
      if (element.offscreen === true && element.name === '') continue
      if (element.name === '' && element.patterns.length === 0 && element.type === 'Pane') continue
      const label = `${element.path}  ${element.type}`
        + `${element.name === '' ? '' : ` 「${element.name}」`}`
        + `${element.patterns.length === 0 ? '  (不可操作)' : ` [${element.patterns.join(' ')}]`}`
        + `  @${element.x},${element.y} ${element.width}×${element.height}`
      rows.push(element.offscreen === true ? `${label}  (屏外)` : label)
      if (rows.length >= limit) break
    }
    return rows
  }

  /** Controls that expose at least one action, which is what makes a tree worth reading. */
  function actionableCount(tree) {
    let count = 0
    for (const element of tree.elements) {
      if (element.offscreen !== true && element.patterns.length > 0) count += 1
    }
    return count
  }

  /**
   * Capture the desktop or one window. Identical pixels are reported as text and
   * never saved again: the model already holds that picture and its coordinate map,
   * and a second copy would cost tokens without telling it anything new.
   */
  async function captureOnce(exec, options) {
    const attachments = ctx.get('attachments')
    if (attachments === undefined) {
      throw new Error('cannot capture the desktop: no attachment service is mounted to hold the screenshot')
    }
    const windowHandle = Number.isInteger(options?.window) ? options.window : undefined
    const monitor = Number.isInteger(options?.monitor) ? options.monitor : settings.defaultMonitor
    /** One rectangle of the screen, in physical pixels, instead of the whole target. */
    const region = options?.region ?? undefined
    if (options?.settle !== false) await settleFrame()
    const directory = await captureDirectory()
    const file = path.join(directory, `screen-${Date.now()}-${Math.random().toString(36).slice(2)}.png`)
    let captured
    let bytes
    // 只抹「此刻真的挂在屏幕上」的截图预览。两个坑：
    // ① `lastPreviewRect` 在预览自动收起后不会被清掉，于是下一次整屏截图会拿一块
    //    过期的矩形去抹——那块地方可能是用户正在看的面板（2026-11-30 Annotate 报的
    //    「全屏截图把右侧文档面板抹成灰块」就是这个）。
    // ② 停靠窗口（DSH 自己的窗口）不是本插件的浮层，**不抹**：整屏截图看不见自己的
    //    应用窗口，等于把验收对象遮住了。
    const previewAlive = lastPreviewRect !== null
      && Date.now() - lastPreviewAt < Math.max(1_000, settings.previewShotMs)
    const masks = []
    if (windowHandle === undefined && previewAlive) {
      masks.push({
        x: lastPreviewRect.x - 4,
        y: lastPreviewRect.y - 4,
        width: lastPreviewRect.width + 8,
        height: lastPreviewRect.height + 8,
      })
    }
    // 同一目标再次截图时，让 host 只回变了的那一块（1:1，带原点）。
    // 关掉它就是老行为：整帧重发。
    const changeRect = settings.changeRect === true
    // 裁剪的底图必须是「这个会话手里那张」。host 的像素缓存是全机唯一的，另一个会话
    // 截过之后，拿它的缓存裁一块交给我，等于给我一张我从没见过的碎片。
    const previousCapture = captures.get(exec.agent?.id ?? '')
    // cropBase 现在总是带上（S8）：裁剪和「没变」两条路都靠它确认 host 缓存里的那帧正是
    // 这个会话手里这张，不会拿别的会话的缓存裁一块或说「没变」。
    const cropBase = typeof previousCapture?.captureId === 'string'
      ? { cropBase: previousCapture.captureId }
      : {}
    const needSkip = settings.dedupeShots && region === undefined
    // 截图请求的两种形态（要 / 不要 host 帮我们判「一张没变」）。host 判没变时既不编码
    // PNG 也不落盘，省掉一次全分辨率编码 + 读盘 + sha1（优化 5）。
    const shotArgs = region !== undefined
      ? {
          outPath: file,
          maxWidth: settings.maxImageWidth,
          x: region.x,
          y: region.y,
          width: region.width,
          height: region.height,
          ...windowHandle === undefined ? { monitor } : { handle: windowHandle },
          ...masks.length === 0 ? {} : { masks },
        }
      : windowHandle === undefined
        ? { outPath: file, monitor, maxWidth: settings.maxImageWidth, ...masks.length === 0 ? {} : { masks }, ...changeRect ? { cropChanged: true, ...cropBase } : {} }
        : { handle: windowHandle, outPath: file, maxWidth: settings.maxImageWidth, ...changeRect ? { cropChanged: true, ...cropBase } : {} }
    const shotOp = region !== undefined ? 'zoomshot' : windowHandle === undefined ? 'screenshot' : 'windowshot'
    try {
      captured = await host.request(shotOp, needSkip ? { ...shotArgs, skipUnchanged: true, ...cropBase } : shotArgs)
      // host 的像素缓存是全机唯一的一张；它说「没变」时只有 captureId 正是这个会话上一张
      // 才算数。算数就提前返回（M3 / Q4：不再流入造 record、比 keptMatches 的主路径，
      // 那条路径上 zoom 整窗 + 窗口截图的形状会一直落到「再截一次」）；不算数就重拍真图。
      if (captured?.unchanged === true && typeof captured.captureId === 'string'
        && previousCapture !== undefined && previousCapture.captureId === captured.captureId) {
        const kept = previousCapture
        kept.shotAt = Date.now()
        kept.at = Date.now()
        presence.action('capture', '画面没有变化（未附新图）')
        setFailures(exec, 0)
        return {
          record: kept,
          unchanged: true,
          summary: [
            `No change: every pixel matches the previous capture of the same target (image ${kept.imageWidth}x${kept.imageHeight}).`,
            `No new image is attached — the one you already have is still current, so ${mappingTextFor(kept)}`,
          ].join('\n'),
        }
      }
      if (captured?.unchanged === true) captured = await host.request(shotOp, shotArgs)
      bytes = await readFile(file)
    } finally {
      // With `keepShots > 0` the file stays: the user asked to be able to open
      // exactly what the agent saw. Pruning keeps the folder bounded.
      if (settings.keepShots <= 0) await rm(file, { force: true })
    }
    const isWindow = windowHandle !== undefined
    const isRegion = region !== undefined
    // A region capture reports its own rectangle, so both shapes of response are
    // read from the one field that is always the region when one was asked for.
    const direct = isWindow || isRegion
    // 裁剪图：host 回的是整帧里的一块，1:1 像素。它和别的图一样按"图内像素"读，
    // (0,0) 就是这一块的左上角；screenX/Y 记的正是这一块在屏幕上的位置，换算时加
    // 一次就够（0.30.31 曾经改成"按整屏绝对坐标"，和模型手里的其它图不一致）。
    const crop = captured.crop !== null && typeof captured.crop === 'object' ? captured.crop : undefined
    let screenWidth = direct ? captured.width : captured.screenWidth
    let screenHeight = direct ? captured.height : captured.screenHeight
    let screenX = direct ? captured.x : captured.screenX
    let screenY = direct ? captured.y : captured.screenY
    if (crop !== undefined) {
      screenX = crop.x
      screenY = crop.y
      screenWidth = crop.width
      screenHeight = crop.height
    }
    const agentKey = exec.agent?.id ?? ''
    // A zoom dedupes against the same rectangle only: a region that happens to
    // match the last full-screen capture would otherwise be reported as "no
    // change" while pointing at a completely different picture.
    const targetKey = `${agentKey}:${isWindow ? `window:${windowHandle}` : `monitor:${monitor}`}`
      + `${isRegion ? `:r:${region.x},${region.y},${region.width},${region.height}` : ''}`
    // host 已经替我们判过「一张没变」时没有图可哈希；那种情况下 unchanged 直接为真。
    const hash = bytes === undefined ? undefined : createHash('sha1').update(bytes).digest('hex')
    const unchanged = settings.dedupeShots
      && (captured?.unchanged === true || (hash !== undefined && lastShotHash.get(targetKey) === hash))
    // 这个哈希只在图真的交到模型手里之后才记（见下）。提前记的话，saveImage 失败
    // 会让下一次截图回「画面没变，你手里那张仍有效」——可那张其实没送到。
    const record = {
      kind: isWindow ? 'window' : 'screen',
      screenX,
      screenY,
      screenWidth,
      screenHeight,
      imageWidth: captured.imageWidth,
      imageHeight: captured.imageHeight,
      // 拍照那一刻的屏幕矩形尺寸；窗口之后被缩放时，这张图的比例就作废了（见 toScreen）。
      sizeAtShot: { width: screenWidth, height: screenHeight },
      // `at` moves whenever the geometry is re-read; `shotAt` only when pixels are
      // taken (or proven identical), and that is the age the model is told about.
      at: Date.now(),
      shotAt: Date.now(),
      // Where the region sits inside its window, so following the window keeps a
      // zoomed picture's mapping valid instead of replacing it with a full rect.
      ...typeof captured.captureId === 'string' && captured.captureId.length > 0
        ? {
            // Host-side pixel cache: the only honest way to tell later whether the
            // pixels around a click still look like this picture. `capturedRect` is
            // where they were when the shot was taken; `screenX/Y` get re-anchored
            // when the window moves.
            captureId: captured.captureId,
            capturedRect: { x: screenX, y: screenY, width: screenWidth, height: screenHeight },
          }
        : {},
      ...isRegion && Number.isInteger(captured.sourceX)
        ? { regionOffsetX: screenX - captured.sourceX, regionOffsetY: screenY - captured.sourceY }
        : {},
      ...isWindow
        ? { handle: windowHandle, title: captured.title ?? '', process: captured.process ?? '' }
        : { monitor },
      // 这张图是整帧里的一块。坐标跟所有图一样按"图内像素"读，(0,0) 就是这一块
      // 的左上角；窗口图还要记住这一块在窗口里的偏移，窗口被拖动时才能跟着走。
      ...crop === undefined
        ? {}
        : {
            crop: {
              x: crop.x,
              y: crop.y,
              width: crop.width,
              height: crop.height,
              frameX: crop.frameX,
              frameY: crop.frameY,
              frameWidth: crop.frameWidth,
              frameHeight: crop.frameHeight,
            },
            ...isWindow
              ? { regionOffsetX: crop.x - crop.frameX, regionOffsetY: crop.y - crop.frameY }
              : {},
          },
    }
    const ratio = captured.imageWidth / screenWidth
    // Print the factor the mapping actually uses. "downscaled to 62%" is rounded, and
    // 1.5% of a 900 px picture is 13 px — enough to land on the neighbouring row.
    const factor = ratio === 1 ? '' : `, image→screen ×${(1 / ratio).toFixed(4)}`
    const scale = ratio === 1 ? 'unscaled' : `downscaled to ${Math.round(ratio * 100)}%${factor}`
    // 「坐标怎么读」只有一处说明，正常返回和「没变」的提前返回用的是同一段（mappingTextFor）。
    const mapping = mappingTextFor(record)
    // Dedupe is only safe when the picture the model already holds is the SAME target
    // as this one. It used to compare "agent + target + region" for the hash but then
    // hand back whatever this agent captured last: zoom A -> full screen -> zoom A
    // (identical pixels) returned the full-screen record while the text said the
    // coordinates were the zoom region, and every click after it landed wrong.
    const kept = unchanged ? captures.get(agentKey) : undefined
    const keptMatches = kept !== undefined
      && kept.kind === record.kind
      && kept.handle === record.handle
      // 两块同分辨率的屏：不看是哪一块，就会拿 1 号屏的"没变化"配上 2 号屏的坐标。
      && (kept.monitor ?? null) === (record.monitor ?? null)
      && kept.imageWidth === record.imageWidth
      && kept.imageHeight === record.imageHeight
      && (kept.regionOffsetX ?? null) === (record.regionOffsetX ?? null)
      && (kept.regionOffsetY ?? null) === (record.regionOffsetY ?? null)
    if (unchanged && keptMatches) {
      presence.action('capture', '画面没有变化（未附新图）')
      setFailures(exec, 0)
      // 这一张不会交给模型，文件也没有任何用途：`keepShots > 0` 时它本来会留在盘上，
      // 连续 N 张「没变化」就多留 N 个文件（E1）。删掉它，别指望下一张有变化的来清。
      await rm(file, { force: true }).catch(() => { })
      // The pixels were just proven identical to what the model already holds, so
      // that picture is current again — otherwise a long turn would keep warning
      // about an image it has already re-verified.
      kept.shotAt = Date.now()
      kept.at = Date.now()
      // The host just cached a fresh bitmap whose pixels are identical to the one this
      // record describes; the old captureId is dead, so take the new one or every later
      // stale check would report "cache gone".
      if (typeof record.captureId === 'string') {
        kept.captureId = record.captureId
        kept.capturedRect = record.capturedRect
      }
      return {
        record: kept ?? record,
        unchanged: true,
        summary: [
          `No change: every pixel matches the previous capture of the same target (image ${captured.imageWidth}x${captured.imageHeight}).`,
          `No new image is attached — the one you already have is still current, so ${mapping}`,
        ].join('\n'),
      }
    }
    // 按现在的两条路径走不到这里（host 说「没变」且 captureId 对得上时已在上面提前返回；
    // 对不上时重拍过真图，bytes 一定有值）。留着只为不把 undefined 当图片存进去。
    if (bytes === undefined) {
      throw new Error('截图没有拿到图像数据（host 与本地记录不一致）——重新截一张。')
    }
    const ref = await attachments.saveImage({ data: bytes, mediaType: 'image/png', name: 'capture.png' })
    lastShotHash.set(targetKey, hash)
    captures.set(agentKey, record)
    if (isWindow) startTargetTracking(record)
    else stopTargetTracking()
    const geometry = crop !== undefined
      ? `Changed part of ${isWindow ? `window "${record.title}"` : `monitor ${captured.monitor ?? monitor}`}: `
        + `screen ${screenX},${screenY} ${screenWidth}x${screenHeight} at 1:1, inside a `
        + `${crop.frameWidth}x${crop.frameHeight} frame at ${crop.frameX},${crop.frameY}; `
        + `${(crop.changedRatio * 100).toFixed(1)}% of that frame changed in ${crop.changed} pixels.`
      : isRegion
        ? `Zoomed ${isWindow ? `window "${record.title}"` : `monitor ${captured.monitor ?? monitor}`} at ${screenX},${screenY} ${screenWidth}x${screenHeight} screen px; image ${captured.imageWidth}x${captured.imageHeight} px (${scale}).`
        : isWindow
          ? `Captured window "${record.title}"${record.process === '' ? '' : ` (${record.process})`} at ${screenX},${screenY} ${screenWidth}x${screenHeight}; image ${captured.imageWidth}x${captured.imageHeight} px (${scale}).`
          : `Captured monitor ${captured.monitor ?? monitor}: ${screenWidth}x${screenHeight} px screen, image ${captured.imageWidth}x${captured.imageHeight} px (${scale}).`
    const maskNote = windowHandle === undefined && masks.length > 0
      ? '（画面里的灰色块只是本插件刚弹出来的截图预览，截图前抹平了；它几秒后自己收起。要看那块内容，等它收起后再截一次，或用 window 参数单独截那个窗口。）'
      : ''
    const cursor = captured.cursor ?? { x: 0, y: 0 }
    const active = captured.activeWindow ?? { title: '', handle: 0, process: '' }
    const summary = isWindow
      ? [geometry, mapping, `[handle ${record.handle}] The window is brought to the front before input is sent.`].join('\n')
      : [
          geometry,
          mapping,
          `Pointer at (${cursor.x}, ${cursor.y}). Active window: ${active.title.length === 0 ? '(none)' : `"${active.title}"`}${active.process.length === 0 ? '' : ` (${active.process})`} [handle ${active.handle}].`,
          ...maskNote === '' ? [] : [maskNote],
        ].join('\n')
    if (isWindow) {
      activeWindowLabel = `${(record.title || '窗口').slice(0, 24)} · 仅点击`
    } else if (active.title.length > 0) {
      activeWindowLabel = `${active.title.slice(0, 24)} · 仅点击`
    }
    try {
      // Prune after the new frame is on disk, so the count includes it and the
      // folder settles at exactly `keepShots` screenshots.
      await pruneShots(directory)
      const feedText = isRegion
        ? `放大了 ${screenWidth}×${screenHeight} 的局部`
        : isWindow
          ? `截取了窗口「${record.title || '未命名'}」`
          : `截取了显示器 ${monitor}（${screenWidth}×${screenHeight}）`
      const rect = await previewRect()
      lastPreviewRect = rect.follow === undefined
        ? { x: rect.x, y: rect.y, width: rect.width, height: rect.height }
        : null
      lastPreviewAt = lastPreviewRect === null ? 0 : Date.now()
      // 缩略图只在**真的有人要显示它**时写：以前每张图无条件写一遍，绝大多数情况
      // 下一句就把它删了——白白多一次全分辨率 PNG 编码和落盘（E2）。
      const writeThumb = async () => {
        const file2 = path.join(directory, `thumb-${Date.now()}.png`)
        await writeFile(file2, bytes)
        return file2
      }
      if (rect !== undefined) {
        const thumb = await writeThumb()
        presence.preview({
          path: thumb,
          caption: `${feedText} · ${captured.imageWidth}×${captured.imageHeight}`,
          x: rect.x,
          y: rect.y,
          follow: rect.follow,
          ms: settings.previewShotMs,
        })
        // While docked the card is hidden, so its row handler — the thing that used
        // to delete this file — never runs. Without this the thumbnails piled up.
        setTimeout(() => { void rm(thumb, { force: true }).catch(() => { }) }, settings.previewShotMs + 3_000).unref?.()
      } else if (presence.visible) {
        lastPreviewRect = null
        lastPreviewAt = 0
        const thumb = await writeThumb()
        presence.action('capture', feedText, thumb)
      } else {
        // Nothing on screen shows the picture: there is nothing to write.
        lastPreviewRect = null
        lastPreviewAt = 0
      }
    } catch { /* the feed preview is optional */ }
    // Looking at the screen is how a stuck run recovers, so it clears the count.
    setFailures(exec, 0)
    return {
      record,
      unchanged: false,
      summary,
      image: {
        attachmentId: ref.attachmentId,
        mediaType: ref.mediaType,
        bytes: ref.bytes,
        width: ref.width,
        height: ref.height,
        name: ref.name ?? 'capture.png',
      },
    }
  }

  ctx.effect(() => ctx.tools.register({
    name: `${TOOL_PREFIX}progress`,
    description: 'Report a long task to the floating card and the journal ([3/8] 正在…); call it as each step starts, so a later run can resume.',
    parameters: objectSchema({
      step: { type: 'integer', description: 'Current step number, starting at 1.' },
      total: { type: 'integer', description: 'Total steps, when known; omit or 0 otherwise.' },
      label: { type: 'string', description: 'What is happening right now, one short line.' },
    }),
    output: {
      schema: SUMMARY_VALUE_SCHEMA,
      render: (_args, value) => [{ type: 'text', text: value.summary }],
    },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const step = Number.isInteger(args?.step) ? Math.max(args.step, 1) : 1
      const total = Number.isInteger(args?.total) ? Math.max(args.total, 0) : 0
      const label = String(args?.label ?? '').slice(0, 120)
      await beginPresence(exec, label.length > 0 ? label : `第 ${step} 步`)
      presence.progress({ step, total, label })
      showBanner(total > 0 ? `[${step}/${total}] ${label}` : label)
      const stamp = new Date().toISOString().slice(11, 19)
      const line = `- ${stamp} ${total > 0 ? `[${step}/${total}] ` : ''}${label}\n`
      try {
        await mkdir(path.dirname(journalPath()), { recursive: true })
        await appendFile(journalPath(), line)
      } catch { /* the journal is a convenience, not a hard requirement */ }
      return {
        summary: total > 0
          ? `已记录第 ${step}/${total} 步：${label}`
          : `已记录第 ${step} 步：${label}`,
      }
    },
  }))

  ctx.effect(() => ctx.tools.register({
    name: `${TOOL_PREFIX}clipboard`,
    description: 'Read or write the system clipboard — the exact way to lift text out of an app (ctrl+a, ctrl+c, then read here).',
    parameters: objectSchema({
      action: {
        type: 'string',
        enum: ['get', 'set'],
        description: 'Read the clipboard (get) or replace it (set).',
      },
      text: { type: 'string', description: 'Text to place on the clipboard when action is set.' },
    }),
    output: {
      schema: SUMMARY_VALUE_SCHEMA,
      render: (_args, value) => [{ type: 'text', text: value.summary }],
    },
    isConcurrencySafe: () => true,
    async execute(args) {
      const input = args ?? {}
      const action = input.action === 'set' ? 'set' : 'get'
      if (action === 'set') {
        const text = String(input.text ?? '')
        await host.request('clipboard', { mode: 'set', text })
        return { summary: `已把 ${text.length} 个字符放进剪贴板。` }
      }
      const result = await host.request('clipboard', { mode: 'get' })
      const text = String(result?.text ?? '')
      if (text.length === 0) return { summary: '剪贴板里没有文本。' }
      const clipped = text.length > 8000 ? `${text.slice(0, 8000)}\n…（共 ${text.length} 字，只显示前 8000）` : text
      return { summary: `剪贴板里有 ${text.length} 个字符：\n${clipped}` }
    },
  }))

  ctx.effect(() => ctx.tools.register({
    name: `${TOOL_PREFIX}result`,
    description: 'Record what actually happened after a click you already made — download queued, file appeared, dialog closed, request failed. '
      + 'One call = one observation; it lands in the same click log, linked to the press by the pressId the click printed. '
      + 'Use it whenever "did my click do anything" cannot be answered by the picture around the click point.',
    parameters: objectSchema({
      outcome: {
        type: 'string',
        enum: ['queued', 'in_progress', 'completed', 'failed', 'unknown'],
        description: 'What the evidence shows. Use "unknown" when you could not read any evidence at all.',
      },
      subject: {
        type: 'string',
        description: 'What this is about, e.g. "Trawler · FBX" — so a same-named older file cannot be mistaken for this one.',
      },
      source: {
        type: 'string',
        description: 'Where you looked: browser download list, launcher queue, the file on disk, a dialog — and "user took over" when you are reporting what the person did.',
      },
      evidence: {
        type: 'string',
        description: 'The concrete thing you saw: task id, file path, queue row, status text. Required for any outcome other than unknown. '
          + 'A greyed-out button only proves "the button is disabled" — record unknown with that as the evidence. '
          + 'Only an explicit Queued / Downloading row that names this subject supports queued / in_progress.',
      },
      clickSeq: {
        type: 'integer',
        description: 'Deprecated and rejected on its own: a bare number cannot tell two plugin runs apart. '
          + 'Pass the full pressId the click printed instead, or give neither field to record the observation unlinked.',
      },
      pressId: {
        type: 'string',
        description: 'The pressId the click printed — the exact press this observation belongs to. Pass it back verbatim; '
          + 'it is validated against this session and this plugin run. Give neither this nor clickSeq when you cannot tell '
          + 'which press caused the observation: it is then recorded without a link, which beats attaching it to the next press.',
      },
    }, ['outcome', 'subject', 'source']),
    output: {
      schema: SUMMARY_VALUE_SCHEMA,
      render: (_args, value) => [{ type: 'text', text: value.summary }],
    },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const outcome = ['queued', 'in_progress', 'completed', 'failed', 'unknown'].includes(String(args?.outcome ?? '').trim())
        ? String(args.outcome).trim()
        : 'unknown'
      const subject = String(args?.subject ?? '').trim().slice(0, 200)
      const source = String(args?.source ?? '').trim().slice(0, 200)
      const evidence = String(args?.evidence ?? '').trim().slice(0, 600)
      // 复核要求的硬约束：没有证据就不许写「成功/进行中/失败」——
      // 只补字段而不读证据时，结论只能是 unknown。
      if (outcome !== 'unknown' && evidence.length === 0) {
        throw new Error(`没记：outcome 写的是「${outcome}」，但 evidence 是空的。`
          + '没读到证据就只能写 outcome:"unknown"，或者先去看下载队列/文件，把看到的东西写进 evidence。')
      }
      const agent = exec.agent?.id ?? ''
      // 显式给的编号必须**属于这个 agent、这次运行、而且真的按下去过**。
      // 复核点名的四类错路：另一个会话的编号、`pressed:0` 的拒绝记录、重载前的同号，
      // 以及「同 agent 在重载前后都出现的第 1 号」——所以优先认完整的 pressId（内含 runId）。
      const wantedPressId = typeof args?.pressId === 'string' ? args.pressId.trim() : ''
      const wanted = args?.clickSeq
      let seq
      let pressId
      if (wantedPressId.length > 0) {
        const entry = [...pressIndex.entries()].find(([, value]) => value.pressId === wantedPressId)
        if (entry === undefined) {
          throw new Error(`没记：这个 pressId 不在这次运行里：${wantedPressId}。`
            + '插件重载后 runId 与编号都会变，旧回执不能再用；请从这次点击结果里抄一个，或者不传（不关联按下）。')
        }
        const [key, value] = entry
        if (!key.startsWith(`${agent}\u0000`)) {
          throw new Error('没记：这个 pressId 属于**另一个会话**（agent）——结果不能挂在别人的按下上。')
        }
        if (value.pressed === 0) {
          throw new Error('没记：这个 pressId 是「拒绝记录」（pressed:0）——那一下没有真的按下去，结果不能挂在它上面。')
        }
        pressId = value.pressId
        seq = Number(key.slice(key.lastIndexOf('\u0000') + 1))
      } else if (wanted !== undefined && wanted !== null) {
        // 复核第 6 轮：只给数字不够。同一个 agent 在运行 A 点出 #1、重载后在运行 B
        // 又点出 #1，裸数字在两道检查里都成立，结果会挂到 B 上。八批还没公开发布，
        // 所以直接拒绝这条旧写法，只认完整 pressId（内含 runId）。
        throw new Error(`没记：只给 clickSeq（${wanted}）不够——插件重载后编号会从 1 重来，`
          + '同一个号可能属于另一次运行里的另一条按下。'
          + '请从点击回执里抄**完整的 pressId**（形如 `<runId>:<agent>:<seq>`）；'
          + '分不清是哪一次按下的，就不传关联参数，这条观察会记成「不关联」。')
      }
      const wrote = logClick({
        at: new Date().toISOString(),
        agent,
        kind: 'result',
        clickSeq: seq,
        pressId,
        outcome,
        subject,
        source,
        evidence: evidence.length > 0 ? evidence : undefined,
      })
      // 复核要求：只有真的写进磁盘才许说「已记下」；写失败要把内容原样还回去，别让它以为记过了。
      if (!wrote) {
        throw new Error(observationNotPersisted({ outcome, subject, source, evidence, pressId }))
      }
      const link = seq === undefined
        ? '这次没有关联到按下（要关联就把点击结果里的 pressId 带上）'
        : `关联到第 ${seq} 次按下（pressId ${pressId}）`
      return {
        summary: `已记下结果观察：${outcome}（已落盘；${link}）。`
          + (outcome === 'unknown' ? ' 记的是 unknown：等看到下载队列或文件再补一条。' : ''),
      }
    },
  }))

  ctx.effect(() => ctx.tools.register({
    name: `${TOOL_PREFIX}monitors`,
    description: 'List displays: index, primary flag, screen bounds. Pass the index to computer_screenshot.',
    parameters: objectSchema({}),
    output: {
      schema: SUMMARY_VALUE_SCHEMA,
      render: (_args, value) => [{ type: 'text', text: value.summary }],
    },
    isConcurrencySafe: () => true,
    async execute() {
      const result = await host.request('monitors')
      const list = result?.monitors ?? []
      const rows = list.map(monitor => `${monitor.index}. ${monitor.width}×${monitor.height} @ ${monitor.x},${monitor.y}`
        + `${monitor.primary ? ' · 主显示器' : ''} (${monitor.deviceName})`)
      return { summary: `共 ${rows.length} 块显示器：\n${rows.join('\n')}` }
    },
  }))

  ctx.effect(() => ctx.tools.register({
    name: `${TOOL_PREFIX}wait`,
    description: 'Wait for the UI instead of screenshot loops: mode "element" (a control appears or disappears), "stable" (the picture settles), "pixel" (a region changes or settles).',
    parameters: objectSchema({
      mode: {
        type: 'string',
        enum: ['element', 'stable', 'pixel'],
        description: 'What to wait for (default stable).',
      },
      window: {
        type: 'integer',
        description: 'Window handle to watch; defaults to the last captured window, else the foreground window.',
      },
      name: {
        type: 'string',
        description: 'For mode element: part of the control name to look for, for example "In Library".',
      },
      state: {
        type: 'string',
        enum: ['appear', 'disappear'],
        description: 'For mode element: wait until it appears (default) or disappears.',
      },
      change: {
        type: 'string',
        enum: ['change', 'same'],
        description: 'For mode pixel: wait until the region changes (default) or stops changing.',
      },
      x: { type: 'integer', description: 'For mode pixel: region left, in screen pixels.' },
      y: { type: 'integer', description: 'For mode pixel: region top, in screen pixels.' },
      width: { type: 'integer', description: 'For mode pixel: region width.' },
      height: { type: 'integer', description: 'For mode pixel: region height.' },
      timeoutMs: { type: 'integer', description: 'Give up after this long, 500 to 120000 (default 15000).' },
      intervalMs: { type: 'integer', description: 'Sampling interval, 100 to 2000 (default 350).' },
      tolerance: { type: 'integer', description: 'Per-channel colour tolerance, 0 to 80 (default 12).' },
      threshold: { type: 'number', description: 'Fraction of samples that must differ, 0.0001 to 1 (default 0.01).' },
    }),
    output: {
      schema: SUMMARY_VALUE_SCHEMA,
      render: (_args, value) => [{ type: 'text', text: value.summary }],
    },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const input = args ?? {}
      const mode = ['element', 'stable', 'pixel'].includes(input.mode) ? input.mode : 'stable'
      const timeoutMs = Number.isInteger(input.timeoutMs) ? Math.min(Math.max(input.timeoutMs, 500), 120_000) : 15_000
      let handle = Number.isInteger(input.window) ? input.window : undefined
      if (handle === undefined) {
        const capture = captures.get(exec.agent?.id ?? '')
        if (Number.isInteger(capture?.handle)) handle = capture.handle
      }
      await beginPresence(exec, mode === 'element' ? '正在等界面出现…' : '正在等画面稳定…')

      if (mode === 'element') {
        const needle = String(input.name ?? '').trim().toLowerCase()
        if (needle.length === 0) throw new Error('mode element needs `name` (part of the control name)')
        const wantGone = input.state === 'disappear'
        const deadline = Date.now() + timeoutMs
        let lastCount = -1
        let lastScanned = 0
        while (Date.now() < deadline) {
          let rows = []
          let scanned = 0
          let failure
          try {
            const target = await watchHandle({ handle }, exec)
            if (!Number.isInteger(target)) throw new Error('no window to watch: pass `window`')
            const found = await findControlsByName(target, needle, '', false)
            scanned = found.scanned
            rows = found.rows.filter(row => row.offscreen !== true)
          } catch (error) {
            failure = error
          }
          if (failure !== undefined) {
            if (Date.now() >= deadline) throw failure
            await new Promise(resolve => setTimeout(resolve, 400))
            continue
          }
          lastCount = rows.length
          lastScanned = scanned
          const present = rows.length > 0
          // 「这一轮没看到」不等于「它不在了」：树什么东西都没扫到（冷淡、窗口在
          // 重建）时不能算消失，否则 disappear 会在第一轮就报「已经消失」。
          // 0.30.32 之前这里用 depth 8 的树走法，Electron 窗口第 13 层的东西永远
          // 看不见 —— appear 等不到、disappear 第一轮就成功，两头都错。
          if (wantGone ? !present && scanned > 0 : present) {
            const label = rows[0]?.name ?? input.name
            toolRow(`等到了：${wantGone ? '「' + label + '」已消失' : '「' + label + '」出现了'}`)
            return {
              summary: wantGone
                ? `「${label}」已经消失（用时约 ${Math.round((timeoutMs - (deadline - Date.now())) / 100) / 10} 秒；树扫了 ${scanned} 个元素没有它）。`
                : `「${label}」已经出现（用时约 ${Math.round((timeoutMs - (deadline - Date.now())) / 100) / 10} 秒）。`,
            }
          }
          await new Promise(resolve => setTimeout(resolve, Number.isInteger(input.intervalMs) ? Math.min(Math.max(input.intervalMs, 100), 2000) : 400))
        }
        return {
          summary: `等了 ${Math.round(timeoutMs / 1000)} 秒，没有等到名字包含「${input.name}」的控件`
            + (lastCount > 0 ? `（当前有 ${lastCount} 个近似项，可能名字不同）` : `（最后一轮树扫了 ${lastScanned} 个元素）`)
            + '。先截一张图看看现在的界面。',
        }
      }

      const payload = { mode: mode === 'pixel' ? (input.change === 'same' ? 'same' : 'change') : 'stable' }
      if (handle !== undefined) payload.handle = handle
      if (mode === 'pixel' && Number.isInteger(input.x) && Number.isInteger(input.y)
        && Number.isInteger(input.width) && Number.isInteger(input.height)) {
        payload.x = input.x
        payload.y = input.y
        payload.width = input.width
        payload.height = input.height
      }
      payload.timeoutMs = timeoutMs
      for (const key of ['intervalMs', 'tolerance', 'threshold']) {
        if (input[key] !== undefined) payload[key] = input[key]
      }
      // D5: the helper handles one request at a time, so a single 120 s wait used to hold the
      // whole queue — the next turn's first screenshot timed out behind it. Split the wait into
      // ≤ WAIT_CHUNK_MS slices; between slices the helper is free to answer other requests.
      // The budget is wall clock, not host elapsedMs (Q2): timeoutMs is what we promised the
      // caller, and queueing plus the gaps between slices are exactly what D5 adds.
      // `waitId` keeps two sessions from resuming each other's frame (S4).
      const WAIT_CHUNK_MS = 800
      const waitId = `w${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
      const waitStartedAt = Date.now()
      let result
      let resume = false
      while (Date.now() - waitStartedAt < timeoutMs) {
        const left = timeoutMs - (Date.now() - waitStartedAt)
        // 最后不足一个 host 最小片（500 ms）时干脆收尾：发出去只会被抬到 500，白多等（S6）。
        if (left < 500) break
        const slice = Math.min(left, WAIT_CHUNK_MS)
        const chunkPayload = { ...payload, timeoutMs: slice, waitId }
        if (resume) chunkPayload.resume = true
        let chunk
        try {
          chunk = await host.request('wait', chunkPayload, slice + 5_000)
        } catch (error) {
          const text = String(error?.message ?? '')
          // 这一片被别的请求挤到超时，不是「画面一直在变」（S5）：当作这片没有结果，继续
          // 等到墙上时钟用完；真用完再按超时报。
          if (/did not answer|timed out|timeout/u.test(text)) {
            resume = true
            await new Promise(resolve => setTimeout(resolve, 30))
            continue
          }
          throw error
        }
        result = chunk
        if (chunk?.timedOut !== true) break
        resume = true
        await new Promise(resolve => setTimeout(resolve, 30))
      }
      if (result === undefined || result.timedOut === true) {
        const elapsedSoFar = Math.round((Date.now() - waitStartedAt) / 100) / 10
        if (mode === 'pixel') {
          return {
            summary: `等了 ${elapsedSoFar} 秒，这块区域没有${payload.mode === 'same' ? '稳定下来' : '发生变化'}`
              + `（最后差异 ${result?.diff ?? 1}）。`,
          }
        }
        return {
          summary: `等了 ${elapsedSoFar} 秒，画面一直在变（最后差异 ${result?.diff ?? 1}），可能还在加载或动画里。`
            + '先截图看看它在忙什么，或把 timeoutMs 调大。',
        }
      }
      const elapsed = Math.round((Date.now() - waitStartedAt) / 100) / 10
      if (mode === 'pixel') {
        return { summary: `这块区域${payload.mode === 'same' ? '已经稳定' : '发生了变化'}，用时 ${elapsed} 秒（差异 ${result.diff}）。` }
      }
      return { summary: `画面已经稳定，用时 ${elapsed} 秒（差异 ${result.diff}）。可以继续下一步了。` }
    },
  }))

  // ── 文件工具与工作区规矩（FILES.md 三档制）─────────────────────────────
  //
  // 0.30.36 起 `computer_files` 的 `delete` 不再硬删：默认「挪进回收区 + 记一行索引」，
  // 7 天后才允许按白名单真清。要立刻真删，必须同时满足：`permanent:true`、
  // `confirm:"yes"`、且路径落在 C 档白名单里（可重建的缓存/构建产物、7 天前的日志、
  // 回收区里过期的条目）。这条与 `D:\DSH工作区\FILES.md` 第 2、3、4 节一一对应。

  /** C 档白名单：这些目录/后缀可以真删（可重建或本来就是垃圾）。 */
  const DISPOSABLE_NAMES = new Set(['node_modules', 'dist', 'build', 'out', '.next', 'coverage', '__pycache__', '.drawai-cache'])
  const DAY_MS = 86_400_000

  /** Does a path exist? Used to refuse silent overwrites. */
  async function pathExists(target) {
    try {
      await stat(target)
      return true
    } catch {
      return false
    }
  }

  /**
   * Why a path may NOT be permanently deleted, or undefined when it is on the C list.
   * Anything not on the list goes through the trash instead — that is the whole point.
   */
  async function permanentDeleteRefusal(target) {
    const base = path.basename(target).toLowerCase()
    if (DISPOSABLE_NAMES.has(base)) return undefined
    const ext = path.extname(target).toLowerCase()
    if (ext === '.tmp') return undefined
    if (ext === '.log' || target.toLowerCase().includes(`${path.sep}_trash${path.sep}`.toLowerCase())) {
      try {
        const info = await stat(target)
        const days = (Date.now() - info.mtimeMs) / DAY_MS
        if (days > 7) return undefined
        return `这一项才 ${days.toFixed(1)} 天，不到 7 天（回收区/日志都要满 7 天才允许真删）`
      } catch {
        return '读不到它的修改时间，没法确认是否过期'
      }
    }
    return '不在白名单里（只允许 node_modules / dist / build / out / __pycache__ / *.tmp / 满 7 天的日志 / 回收区过期条目）'
  }

  /** The trash folder on the same drive as the target, per FILES.md §2. */
  function trashRootFor(target) {
    const root = path.parse(path.resolve(target)).root
    if (root.toUpperCase().startsWith('D:')) return 'D:\\DSH工作区\\_trash'
    return path.join(homedir(), '.dsh', '_trash')
  }

  /** `yyyyMMdd-HHmmss`, the naming FILES.md §2 asks for. */
  function trashStamp(date = new Date()) {
    const two = (value) => String(value).padStart(2, '0')
    return `${date.getFullYear()}${two(date.getMonth() + 1)}${two(date.getDate())}`
      + `-${two(date.getHours())}${two(date.getMinutes())}${two(date.getSeconds())}`
  }

  /** Move one path into the trash and append its line to `_trash\INDEX.md`. */
  async function moveIntoTrash(source, exec) {
    const resolved = path.resolve(source)
    const root = trashRootFor(resolved)
    const rootLower = root.toLowerCase()
    if (resolved.toLowerCase() === rootLower || resolved.toLowerCase().startsWith(`${rootLower}${path.sep}`)) {
      throw new Error('这已经在回收区里了：回收区的条目要么放回，要么等过期后按白名单清掉，不要二次挪动。')
    }
    await mkdir(root, { recursive: true })
    const dest = path.join(root, `${trashStamp()}-${path.basename(resolved)}`)
    // rename 不覆盖：目标重名会直接报错，而不是把上一份同名条目吃掉。
    await rename(resolved, dest)
    const restore = `Move-Item -LiteralPath '${dest}' -Destination '${resolved}'`
    const agent = exec.agent?.id ?? ''
    const when = new Date().toISOString().slice(0, 16).replace('T', ' ')
    try {
      await appendFile(path.join(root, 'INDEX.md'), `| ${when} | ${agent} | ${resolved} | ${path.basename(dest)} | ${restore} |\n`, 'utf8')
    } catch { /* 索引写不进去不影响挪动本身 */ }
    return { dest, restore }
  }

  ctx.effect(() => ctx.tools.register({
    name: `${TOOL_PREFIX}files`,
    description: 'Files and downloads without clicking through a UI: list, read, copy, move, mkdir, delete, download. Delete moves into the workspace trash by default (7 days, restorable); permanent delete needs permanent+confirm and must hit the disposable whitelist.',
    parameters: objectSchema({
      action: {
        type: 'string',
        enum: ['list', 'read', 'copy', 'move', 'mkdir', 'delete', 'download'],
        description: 'What to do.',
      },
      path: { type: 'string', description: 'Source path (absolute, or relative to the working directory).' },
      to: { type: 'string', description: 'Destination path for copy, move and download.' },
      url: { type: 'string', description: 'URL to download.' },
      overwrite: { type: 'boolean', description: 'Allow replacing an existing destination file.' },
      recursive: { type: 'boolean', description: 'For delete: remove a directory and its contents (only used with permanent).' },
      permanent: {
        type: 'boolean',
        description: 'Delete for real instead of moving into the workspace trash. Only allowed on the disposable '
          + 'whitelist (node_modules / dist / build / out / __pycache__ / *.tmp / logs and trash entries older than 7 days).',
      },
      confirm: {
        type: 'string',
        enum: ['yes'],
        description: 'Required with permanent:true. Confirm the user asked for this exact file to be destroyed.',
      },
    }),
    output: {
      schema: SUMMARY_VALUE_SCHEMA,
      render: (_args, value) => [{ type: 'text', text: value.summary }],
    },
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      const input = args ?? {}
      const action = typeof input.action === 'string' ? input.action : 'list'
      const resolvePath = (value) => (typeof value === 'string' && value.length > 0 ? path.resolve(value) : undefined)
      const source = resolvePath(input.path)
      const destination = resolvePath(input.to)
      const permanentDelete = action === 'delete' && input.permanent === true
      // 永久删除 / 移动 / 覆盖才算危险动作；挪进回收区是可逆的，按普通动作走策略
      // （默认 approval:"never" 时不会弹卡）。
      // 只有「会覆盖已有内容」的操作才走危险确认卡（覆盖不可逆）。`move` 是可逆的
      // （挪回去就还原），而且目标已存在时下面会直接拒绝，所以按普通动作走策略。
      const destructive = action === 'copy' && input.overwrite === true
      await beginPresence(exec, `正在处理文件（${action}）…`)
      if (destructive) {
        await requireApproval(exec, `${TOOL_PREFIX}files`, '覆盖磁盘上的文件', {
          title: 'DeepSeek 想覆盖文件',
          detail: `${source ?? input.path ?? ''}${destination === undefined ? '' : ` → ${destination}`}`,
          label: '文件操作',
          danger: true,
        })
      }

      if (action === 'list') {
        if (source === undefined) throw new Error('action list needs `path`')
        const entries = await readdir(source, { withFileTypes: true })
        const rows = []
        for (const entry of entries.slice(0, 200)) {
          let size = ''
          try {
            if (entry.isFile()) size = ` ${Math.round((await stat(path.join(source, entry.name))).size / 1024)}KB`
          } catch { /* size is decoration */ }
          rows.push(`${entry.isDirectory() ? 'DIR ' : 'FILE'} ${entry.name}${size}`)
        }
        return { summary: `${source} 里有 ${entries.length} 项${entries.length > 200 ? '（只显示前 200）' : ''}：\n${rows.join('\n')}` }
      }
      if (action === 'read') {
        if (source === undefined) throw new Error('action read needs `path`')
        const info = await stat(source)
        if (info.size > 2_000_000) throw new Error(`文件太大（${Math.round(info.size / 1024)}KB），请用别的办法读取`)
        const text = await readFile(source, 'utf8')
        const clipped = text.length > 4000 ? `${text.slice(0, 4000)}\n…（共 ${text.length} 字，只显示前 4000）` : text
        return { summary: `${source}（${Math.round(info.size / 1024)}KB）：\n${clipped}` }
      }
      if (action === 'mkdir') {
        if (source === undefined) throw new Error('action mkdir needs `path`')
        await mkdir(source, { recursive: true })
        return { summary: `已创建目录 ${source}。` }
      }
      if (action === 'delete') {
        if (source === undefined) throw new Error('action delete needs `path`')
        if (input.permanent !== true) {
          const moved = await moveIntoTrash(source, exec)
          toolRow(`挪进回收区：${source}`)
          return {
            summary: `已挪进回收区（7 天内可放回）：${source}\n→ ${moved.dest}\n放回去：${moved.restore}`,
          }
        }
        if (input.confirm !== 'yes') {
          throw new Error('永久删除需要 confirm:"yes"，而且只能是可重建的缓存/构建产物、满 7 天的日志或回收区过期条目。'
            + '默认的 delete 只挪进回收区（7 天内可放回），不传 permanent 就走那条。')
        }
        const refusal = await permanentDeleteRefusal(source)
        if (refusal !== undefined) {
          throw new Error(`没有永久删除 ${source}：${refusal}。改用默认的 delete（挪进回收区）。`)
        }
        await rm(source, { recursive: input.recursive === true, force: false })
        toolRow(`永久删除了 ${source}`)
        return { summary: `已永久删除 ${source}${input.recursive === true ? '（含子目录）' : ''}。这一下不能放回。` }
      }
      if (action === 'move') {
        if (source === undefined || destination === undefined) throw new Error('action move needs `path` and `to`')
        if (await pathExists(destination) && input.overwrite !== true) {
          throw new Error(`目标已存在：${destination}。换一个名字，或给 overwrite:true 明确覆盖（覆盖前先确认那里没有要留的东西）。`)
        }
        await rename(source, destination)
        toolRow(`移动 ${source} → ${destination}`)
        return { summary: `已移动：${source} → ${destination}` }
      }
      if (action === 'copy') {
        if (source === undefined || destination === undefined) throw new Error('action copy needs `path` and `to`')
        await cp(source, destination, { recursive: true, force: input.overwrite === true, errorOnExist: input.overwrite !== true })
        toolRow(`复制 ${source} → ${destination}`)
        return { summary: `已复制：${source} → ${destination}` }
      }
      if (action === 'download') {
        const url = typeof input.url === 'string' ? input.url : ''
        if (!/^https?:\/\//u.test(url)) throw new Error('action download needs an http(s) `url`')
        if (destination === undefined) throw new Error('action download needs `to` (destination file path)')
        if (await pathExists(destination) && input.overwrite !== true) {
          throw new Error(`目标已存在：${destination}。换一个名字，或给 overwrite:true 明确覆盖。`)
        }
        const response = await fetch(url)
        if (!response.ok) throw new Error(`下载失败：HTTP ${response.status} ${response.statusText}`)
        const buffer = Buffer.from(await response.arrayBuffer())
        await mkdir(path.dirname(destination), { recursive: true })
        await writeFile(destination, buffer)
        toolRow(`下载 ${Math.round(buffer.byteLength / 1024)}KB → ${destination}`)
        return { summary: `已下载 ${Math.round(buffer.byteLength / 1024)}KB 到 ${destination}（HTTP ${response.status}）。` }
      }
      throw new Error(`unknown action ${action}`)
    },
  }))

  ctx.effect(() => ctx.tools.register({
    name: `${TOOL_PREFIX}ui`,
    description: 'Act on a control by path: list (the tree), invoke, select, toggle, expand, focus, value, click. Get the paths from computer_look first; keep this for real controls, not canvas pixels.',
    parameters: objectSchema({
      window: {
        type: 'integer',
        description: 'Window handle from computer_windows. Defaults to the window captured last, else the foreground window.',
      },
      action: {
        type: 'string',
        enum: ['list', 'invoke', 'click', 'select', 'toggle', 'expand', 'focus', 'value'],
        description: 'What to do; "list" returns the control tree, everything else acts on one path.',
      },
      path: {
        type: 'string',
        description: 'Element path from a previous list, for example "0/1/0/0/3".',
      },
      snapshot: {
        type: 'string',
        description: 'Optional snapshot id from that list, e.g. "s3". Passing it back makes a stale path fail loudly '
          + 'instead of acting on whatever took its place.',
      },
      value: {
        type: 'string',
        description: 'Text to set when the action is "value".',
      },
      confirm: {
        type: 'string',
        enum: ['yes'],
        description: 'Only for a control whose name says it destroys or sends something (删除 / 清空 / 覆盖 / 发送 / '
          + '提交 / 支付 …). Without it such an action is refused. Do not set it unless the user asked for exactly that.',
      },
      depth: {
        type: 'integer',
        description: 'How deep to walk when listing (default 6).',
      },
      limit: {
        type: 'integer',
        description: 'Maximum elements to walk when listing (default 80).',
      },
    }),
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['summary'],
        properties: { summary: { type: 'string' } },
      },
      render: (_args, value) => [{ type: 'text', text: value.summary }],
    },
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      const action = typeof args?.action === 'string' ? args.action : 'list'
      let handle = Number.isInteger(args?.window) ? args.window : undefined
      if (handle === undefined) {
        const capture = captures.get(exec.agent?.id ?? '')
        if (Number.isInteger(capture?.handle)) handle = capture.handle
      }
      if (handle === undefined) {
        const listed = await host.request('windows')
        handle = listed?.windows?.find(entry => entry.active === true)?.handle
      }
      if (!Number.isInteger(handle)) throw new Error('no window to inspect: pass `window` from computer_windows')
      await beginPresence(exec, action === 'list' ? '正在读取界面元素…' : '正在操作控件…')
      if (action === 'list') {
        const depth = Number.isInteger(args?.depth) ? Math.min(Math.max(args.depth, 1), 12) : 6
        const limit = Number.isInteger(args?.limit) ? Math.min(Math.max(args.limit, 1), 400) : 80
        const tree = await host.request('uitree', { handle, depth, limit })
        const snapshot = rememberUiSnapshot(exec, handle, tree)
        const rows = formatControlTree(tree, limit)
        toolRow(`读取了「${tree.elements[0]?.name || handle}」的元素树：${tree.visible} 个可见控件`)
        const header = `窗口「${tree.elements[0]?.name || handle}」共 ${tree.count} 个元素，其中 ${tree.visible} 个可见。`
          + ' 用 path 再次调用本工具执行动作：invoke / select / toggle / expand / focus / value / click。'
          + ` ${snapshotHint(snapshot)}`
        return { summary: rows.length === 0 ? `${header}\n（没有找到可操作的元素，这个窗口可能需要用截图加坐标点击。）` : `${header}\n${rows.join('\n')}` }
      }
      const path = typeof args?.path === 'string' ? args.path.trim() : ''
      if (path.length === 0) throw new Error(`action ${action} needs the element \`path\` from a previous list`)
      const payload = { handle, path, action }
      // Refuse to fire on a path whose control is not the one the model was shown:
      // the host compares this against the live element just before it acts.
      const expectation = uiExpectation(exec, handle, path, args?.snapshot)
      Object.assign(payload, expectation)
      // 这条动作以前完全不过护栏、也不走 approval：`{action:"invoke", path:<Button「删除」>}`
      // 零确认就按下去。名字先取快照里的；没有快照就地读一次（只在这种情况下多花一次树读取）。
      const knownLabel = typeof expectation.expectName === 'string' && expectation.expectName.length > 0
        ? `${expectation.expectType ?? '元素'}「${expectation.expectName}」`
        : await resolveUiName(handle, path)
      if (action !== 'focus' && args?.confirm !== 'yes') {
        const guard = knownLabel.length > 0
          ? DANGER_WORDS.find(word => knownLabel.toLowerCase().includes(word.toLowerCase()))
          : undefined
        if (guard !== undefined) {
          throw new Error(`没执行：这一步的目标是 ${knownLabel}，名字里有「${guard}」，可能是不可逆的动作。`
            + '确认要执行就给这一步加 confirm:"yes"；想先看清楚就先用 computer_look 读一遍树（会列出名字与路径）。')
        }
      }
      await requireApproval(exec, `${TOOL_PREFIX}ui`, `对${knownLabel.length > 0 ? knownLabel : '一个控件'}执行 ${action}`, {
        title: 'DeepSeek 想操作一个界面控件',
        detail: `${knownLabel.length > 0 ? knownLabel : path}（窗口 ${handle}，路径 ${path}）`,
        label: '控件操作',
      })
      if (args?.value !== undefined) payload.value = String(args.value)
      const result = await uiAct(payload)
      const label = result.name === '' ? result.type : `${result.type}「${result.name}」`
      toolRow(`对${label}执行了 ${result.acted}`)
      return { summary: `已对${label}执行 ${result.acted}（窗口 ${handle}，路径 ${path}）。` }
    },
  }))

  ctx.effect(() => ctx.tools.register({
    name: `${TOOL_PREFIX}screenshot`,
    description: 'Capture the desktop or one window: image, size, pointer, active window. Identical pixels come back as text only. Prefer computer_look or computer_zoom.',
    parameters: objectSchema({
      monitor: {
        type: 'integer',
        description: 'Which monitor to capture, counting from 1 (default 1).',
      },
      window: {
        type: 'integer',
        description: 'Optional window handle from computer_windows. Captures just that window; coordinates then refer to the window instead of the screen.',
      },
    }),
    output: {
      schema: SCREENSHOT_VALUE_SCHEMA,
      render: renderCapture,
    },
    // 会写 captures（"上一张图"的坐标映射）的工具不能并发：两路同时截图时，
    // 哪一张算"上一张"取决于谁后回来，坐标就可能配错图。
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      await beginPresence(exec, '正在截屏…')
      const result = await captureOnce(exec, {
        window: Number.isInteger(args?.window) ? args.window : undefined,
        monitor: Number.isInteger(args?.monitor) ? args.monitor : undefined,
      })
      return result.image === undefined
        ? { summary: result.summary }
        : { summary: result.summary, image: result.image }
    },
  }))
  /**
   * Read text off one window or one screen rectangle with the OS OCR engine. The
   * work image is written at native resolution and removed again: the engine is
   * the one consumer that must never be handed a downscaled picture.
   */
  async function readScreenText(target) {
    const directory = await captureDirectory()
    const file = path.join(directory, `ocr-${Date.now()}-${Math.random().toString(36).slice(2)}.png`)
    try {
      return await host.request('ocr', { ...target, outPath: file })
    } finally {
      await rm(file, { force: true })
    }
  }

  // ── 「命中」探测：这个屏幕点上真正压着什么控件 ─────────────────────────
  //
  // 工具过去只说「打到了哪个像素」，模型没法判断自己点中的是拖拽热区、浮层
  // 还是别的窗口，于是一遍遍重试。UI Automation 的 ElementFromPoint 能直接
  // 回答这个问题，但必须在动作**之后**问（点开的菜单、弹出的浮层之后才存在）。
  // 它只是一条附加信息：超时、异常、辅助进程没起来都不许影响已经完成的点击，
  // 所以这里的错误全部吞掉，由调用方写成「取不到」。
  /** 一次命中探测的预算：读不到就是读不到，不能拖慢点击本身。 */
  const HIT_TIMEOUT_MS = 1_500
  /** anchor 一次最多探测多少行候选：一个请求问完，问不到就退回 OCR 原顺序。 */
  const HIT_CANDIDATE_LIMIT = 24
  /** 命中这些 ControlType 就算「控件」：anchor 的候选里它们排在纯文本前面。 */
  const CONTROL_HIT_TYPES = new Set([
    'Button', 'MenuItem', 'Hyperlink', 'CheckBox', 'RadioButton', 'TabItem', 'ComboBox', 'Edit',
  ])
  /**
   * 纯文本与容器类。Chromium 类应用里一段普通文字常常报成 Group/Pane，
   * 所以在排序里它们和 Text/Document 一样算「文本」，同样排在控件之后。
   */
  const TEXT_HIT_TYPES = new Set(['Text', 'Document', 'Pane', 'Group', 'Custom'])

  /** 问一个屏幕点命中什么；取不到返回 undefined。
   *  第三个参数：`true` = 老口径 2 层祖先；数字 = 那么多层（最常用的探针用 2 层，
   *  0.30.71 起准备拒绝时会用 8 层再看一眼，救回「目标在深层」的误拒）。 */
  async function probeHit(screenX, screenY, ancestorDepth = 0) {
    const depth = ancestorDepth === true ? 2 : (Number.isInteger(ancestorDepth) ? ancestorDepth : 0)
    const withAncestors = depth > 0
    const body = withAncestors ? { x: screenX, y: screenY, ancestors: depth } : { x: screenX, y: screenY }
    try {
      return await host.request('hit', body, HIT_TIMEOUT_MS)
    } catch {
      // A freshly started helper talking to a Chromium window can throw on the very
      // first FromPoint (the accessibility tree is built lazily). That is a one-time
      // event, so retry once — but only for the result-line probe: the snap probe runs
      // on every coordinate click and must not pay 300 ms for empty desktop.
      if (!withAncestors) return undefined
      await new Promise(resolve => setTimeout(resolve, 300))
      try {
        return await host.request('hit', body, HIT_TIMEOUT_MS + 1_000)
      } catch {
        return undefined
      }
    }
  }

  /** 一次问多个屏幕点（anchor 的候选行），逐点返回命中或 undefined。 */
  async function probeHits(points) {
    const blank = points.map(() => undefined)
    if (points.length === 0) return blank
    try {
      const result = await host.request('hit', { points }, HIT_TIMEOUT_MS + points.length * 200)
      const hits = Array.isArray(result?.hits) ? result.hits : []
      return points.map((_point, index) => (hits[index]?.ok === true ? hits[index] : undefined))
    } catch {
      return blank
    }
  }

  /**
   * 「命中」那一行：类型加名字，名字为空就写无标题，取不到就写取不到。
   * 只报这两项，是因为模型要判断的是「点到的是不是我以为的那个东西」。
   */
  function hitLine(hit, label = '命中') {
    const type = typeof hit?.controlType === 'string' ? hit.controlType : ''
    if (type.length === 0) return `${label}：取不到`
    const name = typeof hit?.name === 'string' ? hit.name.trim() : ''
    const ancestors = Array.isArray(hit?.ancestors) ? hit.ancestors : []
    // The nearest ancestor is usually an unnamed Group; the first NAMED one is what
    // tells the model where it clicked ("in Tree「会话」").
    const named = ancestors.find(entry => typeof entry?.name === 'string' && entry.name.trim().length > 0)
    // When the named ancestor already is the document/window itself, repeating the
    // title ("in Document「X」 in 「X」") only costs tokens.
    const title = typeof hit?.window === 'string' ? hit.window.trim() : ''
    const redundant = named !== undefined && title.length > 0 && named.name.trim() === title
    const window = title.length > 0 && !redundant ? ` in 「${title}」` : ''
    const where = named === undefined
      ? window
      : ` in ${typeof named.type === 'string' && named.type.length > 0 ? named.type : '元素'}「${named.name.trim()}」${window}`
    return `${label}：${type}「${name.length > 0 ? name : '<无标题>'}」${where}`
  }

  /** Render OCR lines as the text block both computer_ocr and computer_look print. */
  function formatOcrReport(result, target) {
    const lines = Array.isArray(result.lines) ? result.lines : []
    if (lines.length === 0) return undefined
    const shown = lines.slice(0, settings.ocrMaxLines)
    const rows = shown.map((line) => `「${line.text}」  @${line.x},${line.y} ${line.width}×${line.height}`)
    const more = lines.length > shown.length ? `… 还有 ${lines.length - shown.length} 行没列出来，缩小区域再识别。` : ''
    return {
      count: lines.length,
      summary: [
        `OCR（${result.language}）在${target}里认出 ${lines.length} 行文字${ocrScaleNote(result)}。坐标是**物理屏幕像素**——`
          + '点击时传 space:"screen"。需要看排版就用 computer_zoom 放大那个位置。',
        ...rows,
        more,
      ].filter(text => text.length > 0).join('\n'),
    }
  }

  /**
   * 放大识别那一句说明：成功就报实际倍率，失败就明说退回了原尺寸。
   * 没有放大（scale 1）时什么都不加，免得每次 OCR 都多一句废话。
   */
  function ocrScaleNote(result) {
    if (result?.scaleFailed === true) return '（放大失败，按原尺寸识别）'
    const scale = Number.isInteger(result?.scale) ? result.scale : 1
    return scale > 1 ? `（放大 ×${scale} 后识别，坐标已除回原比例）` : ''
  }

  /** How a capture target is named in an OCR report. */
  function ocrTargetName(result) {
    return result.kind === 'window'
      ? `窗口「${result.title || result.handle}」[${result.handle}]`
      : `屏幕 ${result.x},${result.y} ${result.width}×${result.height}`
  }

  /**
   * Which window a zoom or an OCR read applies to.
   *
   * `window: 0` is the explicit "the screen, not a window" form. Without it there
   * is no way to ask for the screen once a window has been captured, because the
   * default follows the last capture — and that is the case where the two would
   * silently disagree about what the numbers mean.
   */
  function zoomTarget(args, exec) {
    if (args?.window === 0) return {}
    if (Number.isInteger(args?.window) && args.window > 0) return { handle: args.window }
    const capture = captures.get(exec.agent?.id ?? '')
    return capture?.kind === 'window' && Number.isInteger(capture.handle) ? { handle: capture.handle } : {}
  }

  /**
   * 给 anchor 的候选行排序，并记住每一行命中的是什么。
   *
   * 「同一段字」可能既是按钮标签，又是正文里的同一句话：OCR 只认文字不认角色，
   * 所以正文也会被算进候选，模型很容易点到聊天内容。这里用与点击回报同一个
   * hit 探测每行文字位置上的 UIA 元素，把控件排在纯文本前面——match:<index>
   * 的编号因此与「最可能是按钮的那一行」一致。
   *
   * 探测失败（超时、没有 UIA）时保持 OCR 的原顺序，绝不因此报错。
   */
  async function rankAnchorCandidates(hits) {
    const probePoints = hits.slice(0, HIT_CANDIDATE_LIMIT).map((line) => ({
      x: Math.round(line.x),
      y: Math.round(line.y + line.height / 2),
    }))
    const probes = await probeHits(probePoints)
    // 没探到的行（探测失败，或超出上限）按文本对待：它们不该因为「不知道」
    // 就插到已确认是控件的行前面；同一档里保持 OCR 的原顺序。
    const rankOf = (hit) => {
      const type = typeof hit?.controlType === 'string' ? hit.controlType : ''
      if (CONTROL_HIT_TYPES.has(type)) return 0
      if (type.length === 0 || TEXT_HIT_TYPES.has(type)) return 2
      return 1
    }
    return hits.map((line, index) => ({
      line,
      hit: index < probes.length ? probes[index] : undefined,
      order: index,
    })).sort((left, right) => rankOf(left.hit) - rankOf(right.hit) || left.order - right.order)
  }

  /** 候选行的一行说明：标明它是控件还是文本，决定 match:<index> 怎么数。 */
  function describeAnchorCandidate(row, index) {
    const text = String(row.line.text ?? '')
    const at = `@${row.line.x},${Math.round(row.line.y + row.line.height / 2)}`
    const type = typeof row.hit?.controlType === 'string' ? row.hit.controlType : ''
    if (type.length === 0) return `[${index}] 未取到「${text}」 ${at}`
    const hitName = typeof row.hit.name === 'string' ? row.hit.name.trim() : ''
    const name = hitName.length > 0 ? hitName : text
    const kind = CONTROL_HIT_TYPES.has(type) ? '控件' : TEXT_HIT_TYPES.has(type) ? '文本' : '其他'
    return `[${index}] ${kind} ${type}「${name}」 ${at}`
  }

  /**
   * Turn "click the row that says X" into a screen point.
   *
   * A screen full of identical switches cannot be told apart by pixel
   * coordinates: one row's toggle looks exactly like the next row's, so a click
   * read off a small crop is a coin flip between two plugins. The text on the
   * row is the only thing that identifies it, so the anchor is resolved through
   * OCR, and an ambiguous anchor is refused loudly instead of silently taking
   * the first match.
   */
  /**
   * The rectangle an anchor is allowed to live in, or undefined for the whole capture.
   *
   * OCR cannot tell a button label from the same words in a paragraph. When the window
   * has "插件" in the sidebar AND in the chat text, the sidebar row loses that race.
   * `within` narrows the search: either a literal screen rectangle, or a control
   * description resolved through the control tree (which is the case that actually
   * works for Electron windows).
   */
  async function anchorWithinRect(args, exec) {
    const within = args?.within
    if (within === undefined || within === null) return undefined
    if (typeof within !== 'object') {
      throw new Error('within 需要 {x,y,width,height}（屏幕像素）或 {text,role}（按控件找一块矩形）。')
    }
    const looksLikeRect = ['x', 'y', 'width', 'height'].every(key => Number.isInteger(within[key]))
    if (looksLikeRect) {
      if (within.width <= 0 || within.height <= 0) throw new Error('within 的 width/height 必须大于 0。')
      return { x: within.x, y: within.y, width: within.width, height: within.height }
    }
    const spec = readTargetSpec(within)
    if (spec === undefined) {
      throw new Error('within 需要 {x,y,width,height}（屏幕像素）或 {text,role}（按控件找一块矩形）。')
    }
    const found = await resolveTarget(spec, exec)
    return found.rect
  }

  async function resolveAnchorPoint(args, exec) {
    const anchor = String(args.anchor).trim()
    const target = zoomTarget(args, exec)
    const result = await readScreenText({
      ...target.handle === undefined ? { monitor: settings.defaultMonitor } : { handle: target.handle },
    })
    const allLines = Array.isArray(result.lines) ? result.lines : []
    const scope = await anchorWithinRect(args, exec)
    // Centres decide, not corners: OCR boxes overlap the region edge by a few pixels.
    const lines = scope === undefined
      ? allLines
      : allLines.filter((line) => {
        const cx = line.x + line.width / 2
        const cy = line.y + line.height / 2
        return cx >= scope.x && cx <= scope.x + scope.width && cy >= scope.y && cy <= scope.y + scope.height
      })
    const needle = anchor.toLowerCase()
    const hits = lines.filter((line) => String(line.text ?? '').toLowerCase().includes(needle))
    const where = ocrTargetName(result) + (scope === undefined
      ? ''
      : `（限定在 ${scope.x},${scope.y} ${scope.width}×${scope.height} 内，` +
        `那里有 ${lines.length}/${allLines.length} 行文字）`)
    if (hits.length === 0) {
      const sample = lines.slice(0, 5).map((line) => `「${line.text}」`).join(' ')
      throw new Error(`anchor 「${anchor}」 is not in ${where}; nothing was clicked.`
        + (sample.length > 0
          ? ` Lines it does show: ${sample}`
          : ' That target has no readable text — use computer_look, or a screenshot plus a coordinate.'))
    }
    // 控件优先：正文里有同一句话时，按钮必须排在前面，否则 match 数到的第一行
    // 往往是聊天内容。探测拿不到就保持 OCR 原顺序。
    const rows = await rankAnchorCandidates(hits)
    const wanted = Number.isInteger(args.match) ? args.match : undefined
    if (wanted === undefined && rows.length > 1) {
      const listed = rows.slice(0, 8).map((row, index) => describeAnchorCandidate(row, index)).join('\n')
      throw new Error(`anchor 「${anchor}」 matches ${rows.length} rows in ${where}; refusing to guess which one — `
        + 'that is exactly how the wrong switch gets clicked. Pass match:<index>, or a longer anchor. '
        + `候选按「控件在前、文本在后」排列，[i] 就是 match 的编号：\n${listed}`)
    }
    const chosen = rows[wanted ?? 0]
    if (chosen === undefined) throw new Error(`match=${wanted} is out of range: ${rows.length} row(s) match 「${anchor}」.`)
    const pick = chosen.line
    const dx = Number.isInteger(args.dx) ? args.dx : 0
    const dy = Number.isInteger(args.dy) ? args.dy : 0
    // Centre of the text line, not its left edge: the left edge was a systematic
    // half-line bias, and on a wide row the first character can sit far from the
    // thing that actually reacts to a click.
    return {
      screenX: Math.round(pick.x + pick.width / 2 + dx),
      screenY: Math.round(pick.y + pick.height / 2 + dy),
      label: String(pick.text),
      where,
      match: wanted ?? 0,
      total: rows.length,
      rect: {
        x: Math.round(pick.x),
        y: Math.round(pick.y),
        width: Math.round(pick.width),
        height: Math.round(pick.height),
      },
    }
  }

  /**
   * The panel to slip aside for one action, or undefined when that action is
   * aimed at the panel itself.
   *
   * Sliding the docked window behind everything is what lets a click reach an
   * application it covers. But when the last capture WAS that window, the panel
   * is the target, not an obstruction: slipping it sends the click to whatever
   * is underneath, and the result is indistinguishable from "the click did
   * nothing at all" — the failure that made a page full of switches so easy to
   * mis-handle.
   */
  function panelToAvoid(exec) {
    const panel = panelHandle()
    if (panel === undefined) return undefined
    const capture = captures.get(exec.agent?.id ?? '')
    return capture?.handle === panel ? undefined : panel
  }

  // ── 让「点一个目标」成为可能：吸附、目标解析、落点核对 ─────────────────────
  // 坐标换算本身是准的（≤1 px），真正不准的是「模型从缩小的图里估中心」。
  // 这一组函数把这件事从估挪到算：先找控件、再用控件矩形中心。

  /** Control types a snap may pull a point onto. */
  const SNAP_HIT_TYPES = new Set([
    ...CONTROL_HIT_TYPES, 'TabItem', 'TreeItem', 'ListItem', 'SplitButton', 'Slider',
  ])
  /**
   * Only these get the one automatic retry. Clicking a button twice is harmless;
   * a menu item that already opened a dialog, or a link that navigated, is not.
   */
  const IDEMPOTENT_HIT_TYPES = new Set([
    'Button', 'CheckBox', 'RadioButton', 'TabItem', 'MenuItem', 'Hyperlink',
    'TreeItem', 'ListItem', 'SplitButton',
  ])
  /** A snap candidate must look like a control, not like a whole panel or list. */
  const SNAP_MAX_WIDTH = 360
  const SNAP_MAX_HEIGHT = 96
  /**
   * Names that mean "this may be irreversible". A click on one is refused unless the
   * caller says confirm:"yes". The list is short on purpose: a wide list makes every
   * click nag, and a nagging guard gets disabled by the first user who meets it.
   */
  const DANGER_WORDS = [
    '删除', '清空', '覆盖', '发送', '提交', '支付', '结账', '卸载',
    'delete', 'remove', 'clear', 'overwrite', 'send', 'submit', 'pay', 'uninstall',
  ]
  /** One JSON line per click, so accuracy can be counted instead of argued about. */
  const CLICK_LOG_PATH = path.join(tmpdir(), 'dsh-click-log.jsonl')

  /** The rectangle a hit reported, or undefined when it could not measure one. */
  function hitRect(hit) {
    const rect = hit?.rect
    if (rect === undefined || rect === null) return undefined
    const values = [rect.x, rect.y, rect.width, rect.height]
    if (!values.every(value => Number.isInteger(value))) return undefined
    if (rect.width <= 0 || rect.height <= 0) return undefined
    return rect
  }

  /** Centre of a rectangle, in whole screen pixels. */
  function rectCentre(rect) {
    return {
      x: Math.round(rect.x + rect.width / 2),
      y: Math.round(rect.y + rect.height / 2),
    }
  }

  /** Whether a point falls inside a rectangle, optionally padded. */
  function pointInRect(x, y, rect, pad = 0) {
    if (rect === undefined) return false
    return x >= rect.x - pad && x <= rect.x + rect.width + pad
      && y >= rect.y - pad && y <= rect.y + rect.height + pad
  }

  /** 「Button「保存」」——用于结果里说明吸附到/命中了什么。 */
  function hitLabel(hit) {
    const type = typeof hit?.controlType === 'string' && hit.controlType.length > 0 ? hit.controlType : '元素'
    const name = typeof hit?.name === 'string' ? hit.name.trim() : ''
    return `${type}「${name.length > 0 ? name : '<无标题>'}」`
  }

  /**
   * 护栏用的名字：控件自己的名字 + 第一个有名字的祖先。
   *
   * Chromium 常把行内按钮的名字拼进整行的名字里，叶子本身是无名图标；只读叶子
   * 会让「删除」这一类的名字漏过去。两处都没有名字就返回空串（护栏如实说没线索）。
   */
  function guardLabel(hit) {
    const parts = []
    const own = typeof hit?.name === 'string' ? hit.name.trim() : ''
    if (own.length > 0) parts.push(own)
    const ancestors = Array.isArray(hit?.ancestors) ? hit.ancestors : []
    const named = ancestors.find(entry => typeof entry?.name === 'string' && entry.name.trim().length > 0)
    if (named !== undefined && named.name.trim() !== own) parts.push(named.name.trim())
    return parts.join(' ')
  }

  /* ------------------------------------------------------------------ *
   * C2' 悬停复核（0.30.50，PLAN-click-accuracy-v2 第二节）
   * ------------------------------------------------------------------ */

  /** 模型所见图像与屏幕像素的比例（1 = 没下采样）。 */
  function imageScaleFor(agentId) {
    const capture = captures.get(agentId ?? '')
    const screenWidth = capture?.screenWidth ?? 0
    const imageWidth = capture?.imageWidth ?? screenWidth
    if (!(screenWidth > 0) || !(imageWidth > 0)) return 1
    return imageWidth / screenWidth
  }

  /** 触发阈值，按模型所见图像的像素算（PLAN v2.2 第二节的 32 px / 8 px）。 */
  const HOVER_SMALL_SIDE_PX = 32
  const HOVER_EDGE_GAP_PX = 8
  const HOVER_STEP_MS = 60
  const HOVER_BUDGET_MS = 180

  /**
   * 这个目标要不要先悬停再核一次。
   *
   * 只在小目标、或瞄准点离控件边缘很近时才核：隔壁按钮误触就出在这两类
   * （PIT-16：文档面板的 ▾ 和 A- 只隔 30 px）。大按钮每次都加一次移针只是变慢。
   */
  function needsHoverVerify(expected, point, scale) {
    if (expected === undefined) return false
    if (Math.min(expected.width, expected.height) * scale < HOVER_SMALL_SIDE_PX) return true
    const gapX = Math.min(Math.abs(point.x - expected.x), Math.abs(point.x - (expected.x + expected.width)))
    const gapY = Math.min(Math.abs(point.y - expected.y), Math.abs(point.y - (expected.y + expected.height)))
    return Math.min(gapX, gapY) * scale <= HOVER_EDGE_GAP_PX
  }

  /** 命中矩形是否整个落在这个控件里（允许 1 px 边界误差）。 */
  function hitInsideExpected(rect, expected) {
    return rect !== undefined && rect.x >= expected.x - 1 && rect.y >= expected.y - 1
      && rect.x + rect.width <= expected.x + expected.width + 1
      && rect.y + rect.height <= expected.y + expected.height + 1
  }

  /**
   * 「指针现在压着的是不是那个控件」。
   *
   * - `ok`：名字对得上；或命中矩形落在目标框里、且它只是目标的无名/文本类子元素，
   *   或祖先链里能找到目标（行内按钮、图标这类真子元素）。
   * - `different`：压着**另一个有名字的可操作控件**——哪怕它的矩形整个落在目标框里
   *   ——或者压着一个与目标不相交的具名控件。这两种都不能按。
   * - `unknown`：看不清（无名容器、根窗口、量不到矩形）——交给调用方定。
   *
   * 0.30.52 修的是复核点出的洞：旧写法先拿 `hitInsideExpected` 判 ok，于是
   * 「原位同框把『保存』换成『删除』」会通过——新按钮的框包含探测点，矩形包含恒真，
   * 「名字不同」这件最要紧的事被跳过了。现在具名可操作控件放在包含判定**之前**。
   */
  /**
   * 名字比较：`find` 会把长名字截成 160 字再加「…」，而命中和祖先给的是全名——
   * 只差一个截断尾巴时不能当成「另一个控件」。同名行/长标题这类，全名和截断名
   * 互相包含也按同一个算（否则悬停复核会把它们判成换人）。
   */
  function sameNameTolerant(a, b) {
    const trim = (text) => String(text ?? '').trim().replace(/[…]+$/, '').replace(/\.{3}$/, '')
    const left = trim(a)
    const right = trim(b)
    if (left === right) return true
    if (left.length === 0 || right.length === 0) return false
    return left.startsWith(right) || right.startsWith(left)
  }
  /** `类型「名字」` → { 类型, 名字 }；认不出就返回 undefined。 */
  function labelParts(label) {
    const match = /^([^「]*)「([^]*?)」$/.exec(String(label ?? ''))
    return match === null ? undefined : { type: match[1], name: match[2] }
  }
  /** 两个控件标签是否指同一个控件：类型相同，且名字在截断容差下相等。 */
  function sameLabel(a, b) {
    if (a === b) return true
    const left = labelParts(a)
    const right = labelParts(b)
    if (left === undefined || right === undefined) return false
    if (left.type !== right.type) return false
    return sameNameTolerant(left.name, right.name)
  }

  function judgeHoverHit(hit, expected, expectedLabel, shotArea, expectedName) {
    const rect = hitRect(hit)
    if (rect === undefined) return 'unknown'
    if (sameLabel(hitLabel(hit), expectedLabel)) return 'ok'
    if (shotArea > 0 && rect.width * rect.height >= shotArea * 0.9) return 'unknown'
    const name = typeof hit?.name === 'string' ? hit.name.trim() : ''
    const kind = String(hit?.controlType ?? '')
    const wanted = typeof expectedName === 'string' ? expectedName.trim() : ''
    const ancestors = Array.isArray(hit?.ancestors) ? hit.ancestors : []
    const underExpected = ancestors.some((entry) => {
      const ancestorName = typeof entry?.name === 'string' ? entry.name.trim() : ''
      return sameLabel(`${String(entry?.type ?? '元素')}「${ancestorName.length > 0 ? ancestorName : '<无标题>'}」`, expectedLabel)
    })
    if (underExpected) return 'ok'
    // 0.30.71：名字对上就算「点到的是目标的子孙」——不再要求类型也完全相等。
    // UIA 常把同一行报成不同类型（行是 TreeItem，子元素是 ListItem/Group），
    // 只比类型会把「压着目标自己的子元素」判成换人。
    if (wanted.length > 0 && ancestors.some((entry) => sameNameTolerant(entry?.name, wanted))) return 'ok'
    // 命中自己不是目标的名字，但它是**另一个具名可交互控件**的子孙：同框换按钮之后，
    // 命中的往往是新按钮里的文字（Text），而它的外框和旧按钮完全重合——只看
    // 「小块整个落在目标框里」会放行。0.30.65 的 A3 真机样本就是这么按到了 B。
    // 列表行（TreeItem / ListItem）也在这张表里：同一位置换成另一行是同样的情形。
    if (name.length > 0 && !sameNameTolerant(name, wanted)) {
      const foreignOwner = ancestors.find((entry) => {
        const type = String(entry?.type ?? '')
        const ownerName = typeof entry?.name === 'string' ? entry.name.trim() : ''
        if (ownerName.length === 0) return false
        if (!CONTROL_HIT_TYPES.has(type) && !IDEMPOTENT_HIT_TYPES.has(type)) return false
        return !sameNameTolerant(ownerName, wanted)
      })
      if (foreignOwner !== undefined) return 'different'
    }
    // 名字不同的具名控件：**可操作**的一律算冲突；不可操作的那些（Chromium 常把按钮
    // 报成 Group/Pane，WinForms 的按钮也报 Pane）只有「明显小于目标、整块塞在里面」
    // 才当子元素放行——同框替换必然不满足这个，于是也能拦住。
    if (name.length > 0 && !sameNameTolerant(name, wanted)) {
      if (CONTROL_HIT_TYPES.has(kind)) return 'different'
      const strictlyInside = rect.x > expected.x + 2 && rect.y > expected.y + 2
        && rect.x + rect.width < expected.x + expected.width - 2
        && rect.y + rect.height < expected.y + expected.height - 2
      if (!strictlyInside) return 'different'
    }
    if (hitInsideExpected(rect, expected)) return 'ok'
    if (name.length === 0) return 'unknown'
    const overlaps = rect.x < expected.x + expected.width && rect.x + rect.width > expected.x
      && rect.y < expected.y + expected.height && rect.y + rect.height > expected.y
    return overlaps ? 'unknown' : 'different'
  }

  /**
   * 把指针移到这一点，然后连看几次「压着什么」。
   *
   * 为什么要先移过去再看：`resolveTarget` 拿到的矩形是「找到它那一刻」的布局；
   * 指针一进去，tooltip、hover 底色、展开的菜单都可能让界面重排，而真正的按下
   * 发生在移针之后。这一步只回答「现在还压着它吗」。
   *
   * 最快 60 ms 一次，读不清最多看到 180 ms；判不了就不硬撑——**看不清时放行**，
   * 由调用方在结果里标 `hoverUnconfirmed`。DSH 这类 Chromium 窗口的命中经常只
   * 回一个 Group 容器，把「看不清」当「错」会把日常点击变成猜谜。
   */
  async function hoverVerifyTarget(exec, expected, expectedLabel, point, expectedName) {
    const startedAt = Date.now()
    const capture = captures.get(exec.agent?.id ?? '')
    const shotArea = (capture?.screenWidth ?? 0) * (capture?.screenHeight ?? 0)
    await host.request('click', { x: point.x, y: point.y, button: 'move', glideMs: settings.glideMs })
    // 0.30.54：滑过去本身要 180 ms，预算是**到位之后**才开始算的——否则第一拍就用光
    // 预算，永远拿不到第二次采样（实测：滑行 180 ms 时 probes 只剩 1）。
    const arrivedAt = Date.now()
    let hit = await probeHit(point.x, point.y, true)
    let rect = hitRect(hit)
    let verdict = judgeHoverHit(hit, expected, expectedLabel, shotArea, expectedName)
    // 复核要求：只有**两次样本都支持目标**、且矩形稳定，才许说「两次命中一致」。
    const firstVerdict = verdict
    const firstRect = rect
    let stable = false
    let probes = 1
    const deadline = arrivedAt + HOVER_BUDGET_MS
    while (verdict !== 'different' && !(verdict === 'ok' && stable) && Date.now() < deadline) {
      await new Promise((resolve) => { setTimeout(resolve, HOVER_STEP_MS) })
      const next = await probeHit(point.x, point.y, true)
      probes += 1
      const nextRect = hitRect(next)
      stable = rect !== undefined && nextRect !== undefined
        && rect.x === nextRect.x && rect.y === nextRect.y
        && rect.width === nextRect.width && rect.height === nextRect.height
      hit = next
      rect = nextRect
      verdict = judgeHoverHit(hit, expected, expectedLabel, shotArea, expectedName)
    }
    let deepRescue = false
    if (verdict === 'different') {
      // 0.30.71：准备拒绝之前，再把链往上看一次（最多 8 层）。目标常常在更深的
      // 结构里（Chromium 的列表行、行里套整行链接），2 层的链只够看到命中自己，
      // 于是「点到的是目标的子孙」被当成「换人了」。只有要拒才多付这一次探测。
      const deep = await probeHit(point.x, point.y, 8)
      const deepVerdict = judgeHoverHit(deep, expected, expectedLabel, shotArea, expectedName)
      if (deepVerdict !== 'different' && deep !== undefined) {
        hit = deep
        rect = hitRect(hit)
        verdict = deepVerdict
        deepRescue = true
      }
    }
    const consistent = firstVerdict === 'ok' && verdict === 'ok' && stable
    return {
      verdict,
      hit,
      rect,
      stable,
      consistent,
      firstVerdict,
      probes,
      deepRescue,
      elapsedMs: Date.now() - startedAt,
      label: hitLabel(hit),
    }
  }

  /**
   * `target` accepts a bare string (treated as text) or `{text, role, path, window}`.
   * A string is the common case: "click the 保存 button" without guessing a pixel.
   */
  function readTargetSpec(value) {
    if (typeof value === 'string') {
      const text = value.trim()
      return text.length > 0 ? { text } : undefined
    }
    if (value === undefined || value === null || typeof value !== 'object') return undefined
    const spec = {}
    for (const key of ['text', 'role', 'path']) {
      if (typeof value[key] === 'string' && value[key].trim().length > 0) spec[key] = value[key].trim()
    }
    if (Number.isInteger(value.window)) spec.window = value.window
    // Whitelisted like the rest: a key the schema accepts but this function drops
    // would be a parameter that silently does nothing.
    if (value.exact === true) spec.exact = true
    return Object.keys(spec).length > 0 ? spec : undefined
  }

  /**
   * Resolve a named target to a rectangle, through the window's control tree.
   * Multiple matches are refused with the list: picking the first one is exactly
   * how the wrong button gets pressed.
   */
  /**
   * Find controls by name through the host's whole-subtree search.
   *
   * Returns the same row shape the uitree walk produces, or an empty list when the
   * helper does not have the `find` op yet (an older install) so the caller can fall
   * back to the depth walk.
   */
  async function findControlsByName(handle, text, role, exact = false) {
    try {
      const result = await host.request('find', {
        handle,
        text,
        ...role.length > 0 ? { role } : {},
        ...exact ? { exact: true } : {},
        limit: 40,
      }, 6_000)
      const matches = Array.isArray(result?.matches) ? result.matches : []
      // A 0×0 element would create a phantom "3 matches" tie, or a click at (0,0).
      const rows = matches.map((match, index) => ({
        path: typeof match?.path === 'string' && match.path.length > 0 ? match.path : `find:${index}`,
        type: String(match?.type ?? ''),
        name: String(match?.name ?? ''),
        x: Number(match?.rect?.x ?? 0),
        y: Number(match?.rect?.y ?? 0),
        width: Number(match?.rect?.width ?? 0),
        height: Number(match?.rect?.height ?? 0),
        offscreen: match?.offscreen === true,
        depth: Number(match?.depth ?? 0),
      })).filter(row => row.width > 0 && row.height > 0)
      return { rows, scanned: Number(result?.scanned ?? 0) }
    } catch (error) {
      // A misspelt role is the caller's mistake, not a reason to fall back and hide it.
      if (String(error?.message ?? '').includes('unknown role')) throw error
      return { rows: [], scanned: 0 }
    }
  }
  async function resolveTarget(spec, exec) {
    const capture = captures.get(exec.agent?.id ?? '')
    let handle = Number.isInteger(spec.window) ? spec.window : undefined
    if (handle === undefined && capture?.kind === 'window' && Number.isInteger(capture.handle)) {
      handle = capture.handle
    }
    if (handle === undefined) {
      const listing = await host.request('windows', {})
      const active = (listing?.windows ?? []).find(window => window.active === true)
      handle = active?.handle
    }
    if (!Number.isInteger(handle) || handle <= 0) {
      throw new Error('target 需要知道在哪个窗口里找：先截一张目标窗口的图，或给 target.window 一个句柄。')
    }
    const wantText = typeof spec.text === 'string' ? spec.text.toLowerCase() : ''
    const wantRole = typeof spec.role === 'string' ? spec.role : ''
    const wantPath = typeof spec.path === 'string' ? spec.path : ''
    // `find` reports no UIA path, so its rows carry a `find:N` placeholder. Copying
    // that back as a path skips `find` entirely and always fails inside `uitree`.
    if (wantPath.startsWith('find:')) {
      throw new Error(`path「${wantPath}」是搜结果的占位编号，不是真路径，任何窗口里都对不上。`
        + '改给 text（可加 role 或 exact:true），让插件重新搜一次。')
    }
    const describeElement = (element) => `[${element.path}] ${element.type}「${element.name}」@${element.x},${element.y} ${element.width}×${element.height}`
    // Ask the host to search the WHOLE subtree by name first. Chromium (every Electron
    // app, DSH included) keeps its controls far below the panes: the DSH window really
    // holds 663 elements and 10 TreeItems, while a depth-limited uitree walk returns
    // only Pane/Window nodes — so "target: 插件" used to answer "not found" while a
    // FromPoint hit on the same pixels returned TreeItem「插件」.
    let rows = []
    let scanned = 0
    if (wantText.length > 0 && wantPath.length === 0) {
      const found = await findControlsByName(handle, wantText, wantRole, spec.exact === true)
      rows = found.rows
      scanned = found.scanned
      // A cold accessibility tree makes `find` scan almost nothing, and falling back
      // then reports "it is not in this window" about something that is. One short
      // retry costs ~120 ms only on the miss path.
      if (rows.length === 0) {
        await new Promise(resolve => setTimeout(resolve, 120))
        const again = await findControlsByName(handle, wantText, wantRole, spec.exact === true)
        rows = again.rows
        scanned = Math.max(scanned, again.scanned)
      }
      // 冷树再给两拍。Chromium（所以每个 Electron 应用，包括 DSH 自己）在窗口刚重建、
      // 或很长时间没被无障碍访问过时，`find` 只会扫到几十个元素——这时候「找不到」
      // 是树没建好，不是目标不在。热起来同一窗口能扫到 1600+。只在**没命中且扫到的
      // 元素很少**时付这最多 400 ms，命中路径一分钱不多花。
      for (let attempt = 0; attempt < 2 && rows.length === 0 && scanned < 200; attempt += 1) {
        await new Promise(resolve => setTimeout(resolve, 200))
        const retry = await findControlsByName(handle, wantText, wantRole, spec.exact === true)
        rows = retry.rows
        scanned = Math.max(scanned, retry.scanned)
      }
    }
    if (rows.length === 0) {
      const tree = await host.request('uitree', { handle, depth: 12, limit: 800 }, 8_000)
      const elements = Array.isArray(tree?.elements) ? tree.elements : []
      rows = elements.filter((element) => {
        if (element.offscreen === true || element.width <= 0 || element.height <= 0) return false
        if (wantPath.length > 0 && element.path !== wantPath) return false
        // `find` matches the role case-insensitively; the fallback must agree, or
        // role:"treeitem" hits through one path and misses through the other.
        if (wantRole.length > 0 && String(element.type ?? '').toLowerCase() !== wantRole.toLowerCase()) return false
        if (wantText.length > 0 && !String(element.name ?? '').toLowerCase().includes(wantText)) return false
        return true
      })
      if (rows.length === 0) {
        const sample = elements.slice(0, 6).map(element => `${element.type}「${element.name}」`).join(' ')
        const probe = wantText.length > 0 && wantPath.length === 0
          ? `（整棵子树搜了一遍，只扫到 ${scanned} 个元素${scanned < 200 ? '——这么少通常是无障碍树还没建好' : ''}）`
          : ''
        throw new Error(`target 「${spec.text ?? spec.path ?? spec.role}」在窗口 ${handle} 里找不到${probe}${sample.length > 0 ? `；它现有：${sample}` : ''}。`
          + '可以先用 computer_look 看控件名，或改用坐标点。')
      }
    }
    // A button and its own caption both match "保存" — the caption is inside the
    // button, so the button is the thing to click. Prefer interactive containers
    // before refusing; only a real tie (two separate buttons) is ambiguous.
    const interactive = rows.filter((element) => CONTROL_HIT_TYPES.has(element.type) || IDEMPOTENT_HIT_TYPES.has(element.type))
    const pool = interactive.length > 0 ? interactive : rows
    let one = pool[0]
    if (pool.length > 1) {
      // When exactly one control's NAME is the search text itself, that is the one
      // meant: "插件" should reach the plugin button even though five controls carry
      // the word inside a longer name. Two elements named identically stay a refusal.
      const exactName = wantText.length > 0
        ? pool.filter((element) => String(element.name ?? '').trim().toLowerCase() === wantText)
        : []
      if (exactName.length === 1) {
        one = exactName[0]
      } else {
        const hint = scanned > 0
          ? '把 role、更完整的 text 或 exact:true 说清楚。'
          : '把 role、更完整的 text 或 exact:true 说清楚（path 只对 computer_look 列出的条目有效）。'
        throw new Error(`target 命中 ${pool.length} 个元素，拒绝猜：\n${pool.slice(0, 8).map(describeElement).join('\n')}\n${hint}`)
      }
    }
    return {
      rect: { x: one.x, y: one.y, width: one.width, height: one.height },
      type: one.type,
      name: one.name,
      path: one.path,
      handle,
    }
  }

  /**
   * 这一次动作到底作用在哪个窗口：显式给的 `window`，否则就是最近那张窗口图的句柄。
   * 拿不到（截的是整屏）就没有窗口可核，返回 undefined。
   */
  function actingHandle(exec, args) {
    if (Number.isInteger(args?.window) && args.window > 0) return args.window
    const capture = captures.get(exec.agent?.id ?? '')
    return capture?.kind === 'window' && Number.isInteger(capture.handle) ? capture.handle : undefined
  }

  /**
   * 按下去之前的最后一道核对：目标窗口是不是真的在最前。
   *
   * Windows 会拒绝别处发来的 SetForegroundWindow（用户在点别的窗口、或窗口不是本进程
   * 创建的），这时指针和点击会落到盖在上面的那个窗口里——2026-11-30 有过一次实例：
   * 报「点击成功、落点 (424,798)」，实际落点是 (640,336)、命中 `Claude` 的对话区。
   * 这里读一次前台窗口，不一致就拒点；给 120 ms 再读一次，避免刚 align 完读早了。
   */
  async function foregroundRefusal(exec, handle) {
    if (!Number.isInteger(handle) || handle <= 0) return undefined
    const readActive = async () => {
      try {
        const listing = await host.request('windows', {})
        const active = (listing?.windows ?? []).find(window => window.active === true)
        return Number.isInteger(active?.handle) ? active : undefined
      } catch {
        return undefined
      }
    }
    const first = await readActive()
    if (first === undefined || Number(first.handle) === Number(handle)) return undefined
    await new Promise(resolve => setTimeout(resolve, 120))
    const again = await readActive()
    if (again === undefined || Number(again.handle) === Number(handle)) return undefined
    return `目标窗口 ${handle} 不在最前（前台是 ${again.handle}「${again.title ?? ''}」）——没有点，这一下会落到`
      + '盖在上面的那个窗口里。先把目标窗口切到前台（computer_focus_window），或把挡着它的窗口收起来再点。'
  }

  /**
   * The window a poll should look at: the one it was told about, else the captured
   * window, else the one in front. `wait` and `expect` share it so they cannot
   * disagree about "which window is the subject".
   */
  async function watchHandle(target, exec) {
    if (Number.isInteger(target?.handle) && target.handle > 0) return target.handle
    const capture = captures.get(exec.agent?.id ?? '')
    if (capture?.kind === 'window' && Number.isInteger(capture.handle)) return capture.handle
    try {
      const listing = await host.request('windows', {})
      const active = (listing?.windows ?? []).find(window => window.active === true)
      return Number.isInteger(active?.handle) ? active.handle : undefined
    } catch {
      return undefined
    }
  }

  /**
   * Pull a point onto the centre of a nearby control.
   *
   * Two passes: what is under the point itself (the common case — the model
   * clicked near a button's edge), then a ring of probes at the snap radius
   * (the point landed just outside the button). Only a single candidate may win;
   * several candidates mean the plugin does not know, and it says so by not
   * moving the point.
   */
  async function snapPoint(x, y) {
    const radius = settings.snapRadius
    const direct = await probeHit(x, y)
    const directRect = hitRect(direct)
    if (directRect !== undefined && SNAP_HIT_TYPES.has(direct?.controlType ?? '')
      && directRect.width <= SNAP_MAX_WIDTH && directRect.height <= SNAP_MAX_HEIGHT
      && pointInRect(x, y, directRect)) {
      const centre = rectCentre(directRect)
      // Only correct "clicked a few pixels off the edge". The displacement has to stay
      // within snapRadius: without this bound a 196 px wide list row pulled the click
      // 98 px away (measured by DSH-Annotate), while the setting is called "吸附半径 24".
      if ((centre.x !== x || centre.y !== y) && Math.hypot(centre.x - x, centre.y - y) <= radius) {
        return { x: centre.x, y: centre.y, rect: directRect, label: hitLabel(direct) }
      }
    }
    // The point already sits on a real element (a button's text label, an icon, a
    // cell): pulling it to a *neighbouring* control would move the click off the
    // thing the caller aimed at. ClickLab caught exactly that — aiming at the
    // centre of button 6 and landing on button 5 because 6's text child is not a
    // snap type and the ring probe found 5 first.
    if (directRect !== undefined && pointInRect(x, y, directRect)
      && !['Window', 'Pane', 'Document', 'Group', 'Custom'].includes(String(direct?.controlType ?? ''))) {
      return undefined
    }
    const offsets = [[-1, -1], [0, -1], [1, -1], [-1, 0], [1, 0], [-1, 1], [0, 1], [1, 1]]
    const hits = await probeHits(offsets.map(([dx, dy]) => ({ x: x + dx * radius, y: y + dy * radius })))
    const candidates = []
    for (const hit of hits) {
      const rect = hitRect(hit)
      if (rect === undefined || !SNAP_HIT_TYPES.has(hit?.controlType ?? '')) continue
      if (rect.width > SNAP_MAX_WIDTH || rect.height > SNAP_MAX_HEIGHT) continue
      const key = `${rect.x},${rect.y},${rect.width},${rect.height}`
      if (!candidates.some(candidate => candidate.key === key)) candidates.push({ key, rect, hit })
    }
    if (candidates.length !== 1) return undefined
    const chosen = candidates[0]
    if (!pointInRect(x, y, chosen.rect, radius)) return undefined
    const centre = rectCentre(chosen.rect)
    if (centre.x === x && centre.y === y) return undefined
    // The ring probe only asks "is there a clickable control nearby"; it allows the
    // point to sit up to `radius` outside that control, so a wide row's centre can be
    // 200 px away. The displacement itself must stay within the advertised radius.
    if (Math.hypot(centre.x - x, centre.y - y) > radius) return undefined
    return { x: centre.x, y: centre.y, rect: chosen.rect, label: hitLabel(chosen.hit) }
  }

  /** A small picture signature around a point, for "did the click change anything". */
  async function sampleSignature(x, y) {
    const size = 120
    // 副屏可能落在主屏左边或上边（负坐标）。夹到 0 会把采样点挪到另一块屏上，
    // 「画面没变化」就变成拿别处的像素在比。夹的是虚拟桌面边界，不是 0。
    const bounds = await screenBounds()
    const region = {
      x: Math.max(bounds.left, x - size / 2),
      y: Math.max(bounds.top, y - size / 2),
      width: size,
      height: size,
    }
    try {
      const result = await host.request('signature', region, 3_000)
      return Array.isArray(result?.samples) ? result.samples : undefined
    } catch {
      return undefined
    }
  }

  /**
   * How much of a small region changed, as a fraction of its samples.
   *
   * A boolean was not enough. One hovered row or a blinking caret made it "changed",
   * so "nothing on screen changed" almost never fired on a live page; and the same
   * boolean cannot decide when coordinates must be re-taken (a 2% repaint is no reason
   * to bin the picture, a panel switch is).
   */
  function signatureChangeRatio(before, after) {
    if (!Array.isArray(before) || !Array.isArray(after) || before.length !== after.length) return undefined
    if (before.length < 3) return undefined
    let changed = 0
    let total = 0
    for (let index = 0; index + 2 < before.length; index += 3) {
      total += 1
      const delta = Math.max(
        Math.abs(before[index] - after[index]),
        Math.abs(before[index + 1] - after[index + 1]),
        Math.abs(before[index + 2] - after[index + 2]),
      )
      if (delta > 12) changed += 1
    }
    return total === 0 ? undefined : changed / total
  }

  /**
   * Refuse a stale click when the pixels around the point are no longer what the
   * picture shows.
   *
   * `allow_stale` used to mean "the caller promises nothing moved", and that promise
   * is what wrote the wrong value into a spreadsheet cell. A coarse fingerprint of the
   * whole frame cannot check it: the change was a 1-2 px selection outline, and nine
   * sampled pixels walk straight past that. So the host keeps the full-resolution
   * bitmap of the last capture and re-shoots just the target rectangle, pixel by pixel.
   */
  function staleCheckBox(screenX, screenY, target) {
    if (target === undefined || !(target.width > 0) || !(target.height > 0)) {
      return { x: Math.round(screenX - 60), y: Math.round(screenY - 60), width: 120, height: 120 }
    }
    const width = Math.min(240, Math.round(target.width))
    const height = Math.min(160, Math.round(target.height))
    // The box has to contain the point being clicked. Cutting a wide row from its
    // top-left corner (the first version) could compare a rectangle the click is not
    // even inside — the exact case a stale check exists for.
    const place = (value, low, span, size) => (span <= size ? low : Math.max(low, Math.min(value - size / 2, low + span - size)))
    const x = place(screenX, Math.round(target.x), Math.round(target.width), width)
    const y = place(screenY, Math.round(target.y), Math.round(target.height), height)
    return { x: Math.round(x), y: Math.round(y), width, height }
  }

  async function verifyStalePoint(exec, screenX, screenY, target) {
    const capture = captures.get(exec.agent?.id ?? '')
    if (capture === undefined || typeof capture.captureId !== 'string' || capture.capturedRect === undefined) {
      throw new Error('allow_stale 这次不生效：这张图没有可比的像素缓存（插件刚重载，或缓存已被新截图顶掉）。先重新截一张图再点。')
    }
    const was = capture.capturedRect
    const now = { x: capture.screenX, y: capture.screenY, width: capture.screenWidth, height: capture.screenHeight }
    if (now.x !== was.x || now.y !== was.y || now.width !== was.width || now.height !== was.height) {
      throw new Error(`allow_stale 没放行：这张图拍下之后窗口位置或尺寸变了（${was.width}×${was.height} → ${now.width}×${now.height}），`
        + '坐标已经对不上。先重新截一张图再点。')
    }
    const box = staleCheckBox(screenX, screenY, target)
    let diff
    try {
      diff = await host.request('patchdiff', { captureId: capture.captureId, ...box }, 4_000)
    } catch {
      throw new Error('allow_stale 没放行：这一块重新取像素失败了，无法确认画面没变。先重新截一张图再点。')
    }
    if (diff?.ok !== true) {
      if (diff?.reason === 'out-of-rect') {
        throw new Error('allow_stale 没放行：要验的这块不在截图范围里（窗口可能动过或缩过）。先重新截一张图再点。')
      }
      throw new Error('allow_stale 这次不生效：这张图的像素缓存已经被新截图顶掉了。先重新截一张图再点。')
    }
    const ratio = typeof diff.ratio === 'number' ? diff.ratio : 0
    if (ratio > 0.005) {
      const ageSeconds = Math.round((Date.now() - (capture.shotAt ?? capture.at ?? Date.now())) / 1000)
      throw new Error(`这块变了：目标周围 ${(ratio * 100).toFixed(1)}% 的像素和截图时不一样（截图是 ${ageSeconds} 秒前的），`
        + 'allow_stale 没有放行，这次什么都没有做。先重新截一张图，确认目标还在再点。')
    }
    return ratio
  }

  /**
   * Append one record. Never let logging break the click itself — but report whether
   * it actually landed on disk.
   *
   * 复核指出：旧写法吞掉 `appendFileSync` 的异常，`computer_result` 照样回「已记下」，
   * 等于对一件没发生的事打勾。点击路径不关心返回值（失败只是少一条诊断），
   * `computer_result` 必须关心：只有真写成功才许说已记录。
   */
  function logClick(record) {
    try {
      if (record?.runId === undefined) record.runId = runId
      const hasPress = record?.attempt !== undefined && typeof record.clickSeq === 'number'
      if (hasPress && record.pressId === undefined) {
        record.pressId = `${runId}:${record.agent ?? ''}:${record.clickSeq}`
      }
      appendFileSync(CLICK_LOG_PATH, `${JSON.stringify(record)}\n`, 'utf8')
      if (hasPress) {
        // 每次「尝试按下」都进索引，包括被拒的（pressed:0）：拒绝记录也要能被
        // 指着说「这一条不是按下」，而不是报「没这个编号」。
        pressIndex.set(pressKey(record.agent, record.clickSeq), {
          pressId: record.pressId,
          pressed: record.pressed ?? 1,
        })
      }
      return true
    } catch {
      return false
    }
  }

  /**
   * 「观察没落盘」的报错正文。
   *
   * 复核第 6 轮的两条要求都在这：① 内容按长度截断要说清楚（subject/source/evidence
   * 入库前各自截过），不能再说「原样还回」；② **关联标识必须留着**，否则重试时不知道
   * 这条观察属于哪一次按下。
   */
  function observationNotPersisted({ outcome, subject, source, evidence, pressId }) {
    return '观察没落盘：点击日志写不进去（' + CLICK_LOG_PATH + '）。'
      + '下面是我收到的内容（**已按长度截断**），连同关联标识一起抄走再重试：'
      + `outcome=${outcome}；subject=${subject}；source=${source}`
      + `${evidence.length > 0 ? `；evidence=${evidence}` : ''}`
      + `${pressId === undefined ? '；关联：无' : `；关联：pressId=${pressId}`}。别当作已经记过。`
  }

  /**
   * 这次按下时，插件手里那张图的身份和窗口几何。
   *
   * 0.30.45 起每次实际按下都单独记一条，所以每条记录都要能自己回答「比的是哪张图、
   * 哪个窗口」——否则两张不同截图下的两次按下会被当成同一次去算偏差。
   */
  /**
   * 同一个点在半分钟内被反复按、而上一次又没让画面变化——这是「点不中」最典型的死循环：
   * 2026-11-30 那个会话就在 (1360,285) 连按三次，事后从日志里完全看不出「按了没反应」。
   * 只用来在结果行里说破，不阻止动作——阻止会挡住「连点下一步」这类正常用法。
   */
  const pressPoints = new Map()
  function recordPressPoint(exec, x, y, changed) {
    const key = exec.agent?.id ?? ''
    const now = Date.now()
    const prev = pressPoints.get(key)
    const near = prev !== undefined && Math.abs(prev.x - x) <= 4 && Math.abs(prev.y - y) <= 4
      && now - prev.at <= 30_000
    const count = near ? prev.count + 1 : 1
    const stuck = near && prev.changed !== undefined && prev.changed <= 0.02
    pressPoints.set(key, { x, y, at: now, changed, count })
    return { count, stuck }
  }

  function captureForLog(exec) {
    const capture = captures.get(exec.agent?.id ?? '')
    if (capture === undefined) return {}
    return {
      captureId: typeof capture.captureId === 'string' ? capture.captureId : undefined,
      shotRect: capture.capturedRect === undefined ? undefined : {
        x: capture.capturedRect.x,
        y: capture.capturedRect.y,
        width: capture.capturedRect.width,
        height: capture.capturedRect.height,
      },
      windowRect: {
        x: capture.screenX,
        y: capture.screenY,
        width: capture.screenWidth,
        height: capture.screenHeight,
      },
    }
  }

  ctx.effect(() => ctx.tools.register({
    name: `${TOOL_PREFIX}zoom`,
    description: 'Crop one region at native resolution — cheaper and sharper than a second screenshot; the zoomed image becomes the coordinate space for the next click.',
    parameters: objectSchema({
      x: { type: 'integer', description: 'Left edge of the region, in the last screenshot image.' },
      y: { type: 'integer', description: 'Top edge of the region, in the last screenshot image.' },
      width: { type: 'integer', description: 'Region width in image pixels; 40 is enough for one word, 400 for a dialog.' },
      height: { type: 'integer', description: 'Region height in image pixels.' },
      window: {
        type: 'integer',
        description: 'Window handle to zoom inside, when the last capture was the whole screen. Defaults to the last captured window, else the screen; 0 forces the screen.',
      },
      space: {
        type: 'string',
        enum: ['image', 'screen'],
        description: 'Which space the rectangle is in: "image" (default) from the last screenshot, '
          + '"screen" for physical screen pixels picked from an OCR line.',
      },
    }, ['x', 'y', 'width', 'height']),
    output: {
      schema: SCREENSHOT_VALUE_SCHEMA,
      render: renderCapture,
    },
    // 会写 captures（"上一张图"的坐标映射）的工具不能并发：两路同时截图时，
    // 哪一张算"上一张"取决于谁后回来，坐标就可能配错图。
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      const space = args?.space === 'screen' ? 'screen' : 'image'
      const x = integerArg(args, 'x')
      const y = integerArg(args, 'y')
      const width = integerArg(args, 'width')
      const height = integerArg(args, 'height')
      if (width < 8 || height < 8) throw new Error('the region must be at least 8x8 px; a zoom of nothing is a crop of nothing')
      await beginPresence(exec, '正在放大局部…')
      // Keep the target the same as the coordinates came from: a rectangle read
      // off a window's picture must be cropped out of that window, not out of
      // whatever happens to be on top of it now.
      const target = zoomTarget(args, exec)
      const limited = { width: Math.min(width, settings.zoomMaxSide), height: Math.min(height, settings.zoomMaxSide) }
      const from = await toScreen(exec, x, y, space, { clamp: true })
      const to = await toScreen(exec, x + limited.width - 1, y + limited.height - 1, space, { clamp: true })
      const region = {
        x: from.screenX,
        y: from.screenY,
        width: Math.max(to.screenX - from.screenX + 1, 8),
        height: Math.max(to.screenY - from.screenY + 1, 8),
      }
      const result = await captureOnce(exec, {
        ...target.handle === undefined ? { monitor: settings.defaultMonitor } : { window: target.handle },
        region,
      })
      // A zoom is the one place where an out-of-picture rectangle is clamped: the
      // result states the region it really cropped, so the caller can see it.
      const cropped = from.clamped || to.clamped ? '（要求的矩形超出了这张图，已裁到边缘）' : ''
      const summary = `${result.summary}${cropped ? `\n${cropped}` : ''}`
      return result.image === undefined
        ? { summary }
        : { summary, image: result.image }
    },
  }))

  ctx.effect(() => ctx.tools.register({
    name: `${TOOL_PREFIX}ocr`,
    description: 'OS text recognition, one line per row with its position, in physical screen pixels (click with space: "screen"). For windows with no usable control tree; scale 2–3 helps small toolbar text.',
    parameters: objectSchema({
      window: {
        type: 'integer',
        description: 'Window to read; defaults to the last captured window, else the screen under the default monitor. 0 forces the screen.',
      },
      x: { type: 'integer', description: 'Optional left edge of a region to read, in physical screen pixels.' },
      y: { type: 'integer', description: 'Optional top edge of the region.' },
      width: { type: 'integer', description: 'Optional region width.' },
      height: { type: 'integer', description: 'Optional region height.' },
      lang: {
        type: 'string',
        description: 'OCR language tag such as "en-US" or "zh-Hans-CN"; default follows the system profile languages.',
      },
      scale: {
        type: 'integer',
        description: 'In 1–3 (default 1): enlarge the region before recognizing it, for small toolbar text. The reported '
          + 'coordinates are divided back, so they are still physical screen pixels.',
      },
    }),
    output: {
      schema: SUMMARY_VALUE_SCHEMA,
      render: (_args, value) => [{ type: 'text', text: value.summary }],
    },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      await beginPresence(exec, '正在识别屏幕文字…')
      // 放大倍率只收 1–3：注册表不校验原始 schema，所以这里自己把关。
      const scale = args?.scale === undefined ? 1 : integerArg(args, 'scale')
      if (scale < 1 || scale > 3) throw new Error(`"scale" 只能是 1–3 的整数，收到 ${scale}`)
      const target = zoomTarget(args, exec)
      const payload = {
        ...target.handle === undefined ? { monitor: settings.defaultMonitor } : { handle: target.handle },
        ...typeof args?.lang === 'string' && args.lang.trim().length > 0 ? { lang: args.lang.trim() } : {},
        ...scale > 1 ? { scale } : {},
      }
      const regionGiven = [args?.x, args?.y, args?.width, args?.height].every(value => Number.isInteger(value))
      if (regionGiven) {
        payload.x = args.x
        payload.y = args.y
        payload.width = Math.min(Math.max(args.width, 8), settings.zoomMaxSide)
        payload.height = Math.min(Math.max(args.height, 8), settings.zoomMaxSide)
      }
      const result = await readScreenText(payload)
      const report = formatOcrReport(result, ocrTargetName(result))
      if (report === undefined) {
        return {
          summary: `OCR（${result.language}）在${ocrTargetName(result)}里没认出任何文字${ocrScaleNote(result)}。这个界面可能没有可读的文字——改用 computer_screenshot 或 computer_zoom 看图。`,
        }
      }
      toolRow(`识别到 ${report.count} 行文字`)
      return { summary: report.summary }
    },
  }))

  ctx.effect(() => ctx.tools.register({
    name: `${TOOL_PREFIX}windows`,
    description: 'List visible top-level windows: handle, title, process, bounds.',
    parameters: objectSchema({}),
    output: {
      schema: SUMMARY_VALUE_SCHEMA,
      render: (_args, value) => [{ type: 'text', text: value.summary }],
    },
    isConcurrencySafe: () => true,
    async execute() {
      const result = await host.request('windows', {})
      const windows = Array.isArray(result.windows) ? result.windows : []
      const lines = windows.slice(0, WINDOW_LIST_LIMIT).map((window) => {
        const process = typeof window.process === 'string' && window.process.length > 0 ? window.process : 'unknown'
        return `[${window.handle}] "${window.title}" — ${process} (${window.x},${window.y} ${window.width}x${window.height})${window.active ? ' active' : ''}`
      })
      const header = `${windows.length} visible window${windows.length === 1 ? '' : 's'}`
      const truncated = windows.length > WINDOW_LIST_LIMIT ? `\n... ${windows.length - WINDOW_LIST_LIMIT} more omitted` : ''
      return { summary: lines.length === 0 ? `${header}.` : `${header}:\n${lines.join('\n')}${truncated}` }
    },
  }))

  ctx.effect(() => ctx.tools.register(actionTool({
    name: `${TOOL_PREFIX}focus_window`,
    description: 'Bring a window to the foreground by handle so it receives input.',
    parameters: objectSchema({
      handle: { type: 'integer', description: 'Window handle reported by computer_windows.' },
    }, ['handle']),
    what: 'focus a window',
    whatZh: '把窗口切到前台',
    describe: (args) => `把窗口 ${args.handle} 切换到前台。`,
    async perform(args) {
      const handle = integerArg(args, 'handle')
      const result = await host.request('focus', { handle })
      if (result.focused === true) {
        return `Focused window ${handle}${result.title ? ` "${result.title}"` : ''}.`
      }
      return `Windows did not hand focus to ${handle}; the foreground window is now ${result.foreground}`
        + `${result.title ? ` "${result.title}"` : ''}. Take a screenshot before acting.`
    },
  })))

  ctx.effect(() => ctx.tools.register(actionTool({
    name: `${TOOL_PREFIX}click`,
    description: 'Click a coordinate, an anchor text, or a target control. For anything small or repeated use target or anchor, never a coordinate; a plain coordinate is snapped to a nearby control centre, and button "move" only moves the pointer. The result reports the real landing point and what is under it.',
    parameters: objectSchema({
      x: { type: 'integer', description: 'Horizontal position in the last screenshot image. Omit when using anchor or target.' },
      y: { type: 'integer', description: 'Vertical position in the last screenshot image. Omit when using anchor or target.' },
      anchor: {
        type: 'string',
        description: 'Text on the target row; the click lands on the centre of that text, shifted by dx/dy. Use instead of '
          + 'x,y when identical controls repeat down the screen, so the choice is made by the row label and not by a guessed pixel.',
      },
      target: {
        type: 'object',
        additionalProperties: false,
        description: 'Find a control by name in the window\'s control tree and click its exact centre. More accurate than a '
          + 'coordinate for buttons, checkboxes and icons. Give text (or path), optionally role.',
        properties: {
          text: { type: 'string', description: 'Part of the control name, case-insensitive. Several matches are refused with the list.' },
          role: { type: 'string', description: 'ControlType, e.g. Button, CheckBox, MenuItem, TabItem.' },
          path: { type: 'string', description: 'Exact control path from computer_look / computer_ui list.' },
          window: { type: 'integer', description: 'Window handle to search; defaults to the last captured window, else the foreground window.' },
          exact: { type: 'boolean', description: 'Match the whole control name instead of a substring (Electron apps often name a row by every button inside it).' },
        },
      },
      dx: {
        type: 'integer',
        description: 'With anchor: horizontal offset from the text\'s centre (default 0). Positive reaches a control '
          + 'sitting to the right of its label, such as a row\'s switch.',
      },
      dy: { type: 'integer', description: 'With anchor: vertical offset from the text\'s vertical centre (default 0).' },
      match: {
        type: 'integer',
        description: 'With anchor: which match to use when more than one row contains the text, counted from the top, 0-based.',
      },
      within: {
        type: 'object',
        additionalProperties: false,
        description: 'With anchor: only look for the text inside this region. Either a screen rectangle '
          + '{x, y, width, height}, or a control description {text, role} whose rectangle bounds the search. Use it when '
          + 'the same words appear in two places and you need the one inside a particular area — it narrows the '
          + 'candidates only; the click still lands on the text centre plus dx/dy.',
        properties: {
          x: { type: 'integer', description: 'Left edge in physical screen pixels.' },
          y: { type: 'integer', description: 'Top edge in physical screen pixels.' },
          width: { type: 'integer' },
          height: { type: 'integer' },
          text: { type: 'string', description: 'Instead of a rectangle: a control name to bound the search.' },
          role: { type: 'string' },
          path: { type: 'string' },
          window: { type: 'integer' },
        },
      },
      window: {
        type: 'integer',
        description: 'With anchor: the window whose text is searched. Defaults to the last captured window, else the screen; 0 forces the screen.',
      },
      button: {
        type: 'string',
        enum: ['left', 'right', 'middle', 'move'],
        description: 'Mouse button to press (default left); "move" only moves the pointer.',
      },
      clicks: {
        type: 'integer',
        description: 'How many times to press: 1 (default), 2 for a double-click, 3 for a triple-click.',
      },
      space: {
        type: 'string',
        enum: ['image', 'screen'],
        description: 'Which space x,y are in: "image" (default) reads them off the last screenshot; '
          + '"screen" means physical screen pixels, as reported by computer_ocr or computer_look. Ignored with anchor or target.',
      },
      allow_stale: {
        type: 'boolean',
        description: 'Accept a screenshot older than the coordinate time limit. Only for a target that provably did not '
          + 'move; otherwise take a fresh screenshot. The plugin still checks the pixels around the point and refuses '
          + 'when they changed.',
      },
      confirm: {
        type: 'string',
        enum: ['yes'],
        description: 'Only for an action whose target name says it destroys or sends something (删除 / 清空 / 覆盖 / 发送 / '
          + '提交 / 支付 …). Without it such a click is refused. Do not set it unless the user asked for exactly that action.',
      },
    }),
    what: 'click the mouse',
    whatZh: '点击鼠标',
    describe: (args) => {
      const where = typeof args.anchor === 'string' && args.anchor.trim().length > 0
        ? `「${args.anchor}」这一行`
        : args.target !== undefined
          ? `控件「${typeof args.target === 'string' ? args.target : (args.target?.text ?? args.target?.path ?? '?')}」`
          : ` (${args.x}, ${args.y})`
      return `${args.button === 'move' ? '移动指针到' : '点击'}${where}。`
    },
    async perform(args, exec) {
      const anchored = typeof args?.anchor === 'string' && args.anchor.trim().length > 0
      const targetSpec = readTargetSpec(args?.target)
      if (anchored && targetSpec !== undefined) {
        throw new Error('anchor 和 target 只能给一个：anchor 按 OCR 文字找行，target 按控件树找元素，两套定位不要混用。')
      }
      const button = ['left', 'right', 'middle'].includes(args.button) ? args.button : 'left'
      const clicks = Number.isInteger(args.clicks) ? Math.min(Math.max(args.clicks, 1), 3) : 1
      let mapped
      /** Where the caller aimed, before any snap moved the point. */
      let aimed
      let where
      let expected
      let expectedLabel = ''
      /** `target` 解析出来的控件名：悬停复核要比「名字是不是同一个」，不能只比拼好的标签。 */
      let expectedControlName = ''
      let snappedNote = ''
      /** Snap was computed but deliberately not applied (would have moved onto a neighbour). */
      let snapSuppressed = false
      let input = {}
      /** 瞄准点下命中的元素名：纯坐标点击没有 target/anchor 时，护栏只剩这一条线索。 */
      let aimedName = ''
      /**
       * 落点探测的结果，三条路（target / anchor / 坐标）共用。
       *
       * 0.30.33 把它声明在了纯坐标那一支里面，于是 target / anchor 走到下面的
       * 遮挡判断时会抛 `aimedHit is not defined`——按名字点的两条路直接不可用。
       * 它必须活在整个 perform 的作用域里。
       */
      let aimedHit
      let aimedRect
      let aimedKind = ''
      /** Chromium 的无障碍树刚启动时是冷的：命中会返回盖满窗口的容器。 */
      let treeLooksCold = false
      if (targetSpec !== undefined) {
        const found = await resolveTarget(targetSpec, exec)
        expected = found.rect
        expectedLabel = `${found.type}「${found.name}」`
        expectedControlName = found.name
        const centre = rectCentre(found.rect)
        mapped = { screenX: centre.x, screenY: centre.y, mapped: true, ageMs: 0 }
        aimed = { x: centre.x, y: centre.y }
        where = `target ${expectedLabel} = screen (${centre.x}, ${centre.y})`
        input = { target: targetSpec }
      } else if (anchored) {
        const point = await resolveAnchorPoint(args, exec)
        // dx/dy 已经在 resolveAnchorPoint 里加进 screenX/Y；这里必须用它们。
        // 从文字矩形重算中心会把 dx/dy 丢掉（0.30.0 起一直如此），结果是
        // 「点了标签、没点到标签右边那个开关」，而结果行还报文字中心。
        const centre = rectCentre(point.rect)
        const shifted = point.screenX !== centre.x || point.screenY !== centre.y
        mapped = { screenX: point.screenX, screenY: point.screenY, mapped: true, ageMs: 0 }
        aimed = { x: point.screenX, y: point.screenY }
        // 落点被 dx/dy 移出文字矩形时，expected 不能再用文字矩形：那会让 missed
        // 恒真，retryOnMiss 随后把这一下重试回文字中心，正好抹掉调用方要的偏移。
        expected = shifted
          ? { x: point.screenX, y: point.screenY, width: 1, height: 1 }
          : point.rect
        // 护栏看的是「这一行字」；dx/dy 挪到别处时，下面统一探测再补上落点下控件的名字。
        expectedLabel = `「${point.label}」`
        where = `「${point.label}」${point.total > 1 ? ` (match ${point.match + 1}/${point.total})` : ''} = screen (${point.screenX}, ${point.screenY})`
          + (shifted ? `（文字中心 ${centre.x},${centre.y}，按 dx/dy 偏 ${point.screenX - centre.x},${point.screenY - centre.y}）` : '')
        input = { anchor: args.anchor, match: args.match }
        if (Number.isInteger(args.dx) && args.dx !== 0) input.dx = args.dx
        if (Number.isInteger(args.dy) && args.dy !== 0) input.dy = args.dy
      } else {
        const x = integerArg(args, 'x')
        const y = integerArg(args, 'y')
        const space = args.space === 'screen' ? 'screen' : 'image'
        mapped = await toScreen(exec, x, y, space, { strictAge: true, allowStale: args.allow_stale === true })
        aimed = { x: mapped.screenX, y: mapped.screenY }
        where = describePoint(space, x, y, mapped)
        input = { space, x, y }
        // allow_stale 不等于"闭眼点"：先看这块像素还在不在，变了就拒。
        if (args.allow_stale === true && mapped.ageMs > settings.coordinateTtlMs) {
          await verifyStalePoint(exec, mapped.screenX, mapped.screenY)
        }
        // A point read off a picture is an estimate; a control's centre is not.
        // Snapping is skipped for "move": that call is meant to preview a point.
        // 落点探测放在吸附开关外面：护栏（名字过词表）和「这一点压着什么」都靠它，
        // 0.30.32 之前整段在 if (clickSnap) 里，关掉吸附后纯坐标点击就没有护栏了。
        if (args.button !== 'move') {
          // Remember what sits under the aimed point first: that is the caller's
          // intent, and it is the only honest basis for judging a snap afterwards.
          // Taking `expected` from the snap result made the check self-confirming —
          // a click pulled onto a neighbouring button still counted as a hit.
          aimedHit = await probeHit(mapped.screenX, mapped.screenY, true)
          aimedRect = hitRect(aimedHit)
          aimedKind = String(aimedHit?.controlType ?? '')
          aimedName = guardLabel(aimedHit)
          // Chromium's hit test fails intermittently (measured ~20%, even on a warm
          // window that was idle for 5 s): one answer comes back as the window root and
          // the very next one is right. The helper now re-asks internally and reports
          // coldRetries / coldStill — only an OLDER helper leaves the retry to us.
          const captureForGuard = captures.get(exec.agent?.id ?? '')
          const shotArea = (captureForGuard?.screenWidth ?? 0) * (captureForGuard?.screenHeight ?? 0)
          // 「字段缺席 = 老 host」这条推断不成立：新 host 现在**总是**带 coldRetries/0。
          // 有这两个字段就只信 host；没有（老 host）才拿截图面积兜底。
          // 兜底本身也不可靠：裁剪图比按钮还小时，140×40 的按钮会超过「整窗」阈值，
          // 把正确的命中误判成根容器，再白重探三次（约 180 ms）。
          const helperReportsCold = aimedHit?.coldRetries !== undefined
          const hostSaysRoot = aimedHit?.coldStill === true
          let coversWhole = hostSaysRoot || (!helperReportsCold && aimedRect !== undefined && shotArea > 0
            && aimedRect.width * aimedRect.height >= shotArea * 0.9)
          if (coversWhole && !helperReportsCold) {
            // Chromium answers the first FromPoint of a rebuild with the window root.
            // Measured recovery is on the NEXT probe (sometimes 20 ms later), so short
            // steps beat one fixed wait: same worst case, more chances to get a real hit.
            for (let attempt = 0; attempt < 3 && coversWhole; attempt += 1) {
              await new Promise(resolve => setTimeout(resolve, 60))
              aimedHit = await probeHit(mapped.screenX, mapped.screenY, true)
              aimedRect = hitRect(aimedHit)
              aimedKind = String(aimedHit?.controlType ?? '')
              aimedName = guardLabel(aimedHit)
              coversWhole = aimedRect !== undefined && shotArea > 0
                && aimedRect.width * aimedRect.height >= shotArea * 0.9
            }
          }
          // 只认 host 自己回的 coldStill。没有字段（老 host）时才用「命中矩形比截图还大」
          // 这个本地判断兜底——截图面积和顶层窗口可见面积本来就不是一回事，zoom 或裁剪
          // 图之后它会误报「树没建好」。
          if (aimedHit?.coldStill === true) treeLooksCold = true
          else if (coversWhole && !helperReportsCold) treeLooksCold = true
          const aimedIsControl = aimedRect !== undefined && !coversWhole
            && !['Window', 'Pane', 'Document', 'Group', 'Custom'].includes(aimedKind)
          if (settings.clickSnap) {
          let snap = await snapPoint(mapped.screenX, mapped.screenY)
          // Defensive only: `snapPoint` already declines to move a point that sits on a
          // real element (it would walk the click off what the caller aimed at). This
          // keeps that guarantee here too, in case the snap rules change again.
          if (snap !== undefined && aimedIsControl) {
            const sameRect = aimedRect.x === snap.rect.x && aimedRect.y === snap.rect.y
              && aimedRect.width === snap.rect.width && aimedRect.height === snap.rect.height
            if (!sameRect) {
              snappedNote = `\n⚠ 瞄准点下已经有 ${hitLabel(aimedHit)}，而吸附目标是 ${snap.label}——不是同一个元素，所以这次没有吸附，按瞄准点走。`
              snapSuppressed = true
              snap = undefined
            }
          }
          if (snap !== undefined) {
            const offsetX = snap.x - mapped.screenX
            const offsetY = snap.y - mapped.screenY
            const sameTarget = aimedIsControl
              && aimedRect.x === snap.rect.x && aimedRect.y === snap.rect.y
              && aimedRect.width === snap.rect.width && aimedRect.height === snap.rect.height
            mapped = { ...mapped, screenX: snap.x, screenY: snap.y }
            // Judge against what was aimed at, whenever that is a real control;
            // fall back to the snap target only when the aim landed on a container.
            if (aimedIsControl) {
              expected = aimedRect
              expectedLabel = hitLabel(aimedHit)
            } else {
              expected = snap.rect
              expectedLabel = snap.label
            }
            snappedNote = `\n吸附到 ${snap.label} 中心（${offsetX >= 0 ? '+' : ''}${offsetX}, ${offsetY >= 0 ? '+' : ''}${offsetY}）。`
            if (!sameTarget) {
              snappedNote += `\n⚠ 吸附目标和瞄准点下的不是同一个元素：瞄准点下是 ${hitLabel(aimedHit)}——若这不是你要的，改用 target 或 anchor 按名字点。`
            }
          }
          }
        }
      }
      // target / anchor 的落点不是从图上量的，但护栏和「有没有被盖住」同样得知道这一点
      // 上压着什么——坐标那条路上面已经探过，这里只给另外两条路补一次。
      if (args.button !== 'move' && aimedHit === undefined) {
        aimedHit = await probeHit(mapped.screenX, mapped.screenY, true)
        aimedRect = hitRect(aimedHit)
        aimedKind = String(aimedHit?.controlType ?? '')
        aimedName = guardLabel(aimedHit)
      }
      // 危险动作要第二个来源的确认：名字里带"删除/覆盖/发送"这一类词时，没 confirm 就不点。
      // 只用在 click 上（键盘不动），名单短，宁可漏不可滥——一直弹的护栏会被第一个遇到它的人关掉。
      // 0.30.52：抽成函数，悬停复核改了「最终命中」之后要**再查一次**——复核点名的漏点：
      // 旧写法只在移针之前查，那时 aimedName 还是旧元素的名字。
      const dangerRefusal = () => {
        if (args.button === 'move' || args.confirm === 'yes') return undefined
        // 两个来源都要看：调用方指的那一行（target / anchor 的名字），以及落点下
        // 真被按到的控件名——anchor 的 dx/dy 完全可能正好挪到一个「删除」按钮上。
        const guardText = [expectedLabel, aimedName].filter(text => text.length > 0).join(' ')
        const guard = guardText.length > 0
          ? DANGER_WORDS.find(word => guardText.toLowerCase().includes(word.toLowerCase()))
          : undefined
        if (guard === undefined) return undefined
        return `没点：这一步的目标是 ${guardText}，名字里有「${guard}」，可能是不可逆的动作。`
          + '确认要执行就给这一步加 confirm:"yes"；想先看清楚就加 button:"move"（只移指针、回报命中，不按下）。'
      }
      const refusalAtAim = dangerRefusal()
      if (refusalAtAim !== undefined) throw new Error(refusalAtAim)
      // A9｜目标被别的东西盖住时，target/anchor 照样按矩形中心点下去——「落点在目标里」
      // 对它们恒真，护栏查的也是目标的名字，不是真被按到的那个。真按之前看一眼这一点
      // 上压着什么：命中另一个可交互控件、且和目标的矩形完全不相交，就是被盖住了。
      if (args.button !== 'move' && expected !== undefined && expected.width > 1 && expected.height > 1
        && aimedHit !== undefined && aimedRect !== undefined && !treeLooksCold
        && CONTROL_HIT_TYPES.has(aimedKind)) {
        const overlaps = aimedRect.x < expected.x + expected.width && aimedRect.x + aimedRect.width > expected.x
          && aimedRect.y < expected.y + expected.height && aimedRect.y + aimedRect.height > expected.y
        if (!overlaps) {
          throw new Error(`没点：目标是 ${expectedLabel.length > 0 ? expectedLabel : '这一块'}`
            + `（${expected.x},${expected.y} ${expected.width}×${expected.height}），但这一点上压着 ${hitLabel(aimedHit)}，`
            + '它不在目标矩形里——目标被盖住、或者已经被滚出可视区。先截一张图看清楚；'
            + '要点的东西真不在原位的话，先把它滚回可见位置再点。')
        }
      }
      if (args.button !== 'move') {
        // 目标窗口不在最前：这一下会落到盖在上面的窗口里，宁可拒一次。
        const refusal = await foregroundRefusal(exec, actingHandle(exec, args))
        if (refusal !== undefined) throw new Error(refusal)
      }
      // 0.30.50（C2'）：按名字点之前，先把指针移过去再看一眼。
      // 「决定要不要点」和「按下那一刻指针还在不在」（guardAt，0.30.46）是两件事：
      // 这一步只管前者——悬停会让 tooltip/菜单/底色出现，界面可能在这期间重排，
      // 而 resolveTarget 的矩形是更早那一刻量到的。
      // 只对 target 生效：纯坐标没有独立期望；anchor 带 dx/dy 时只能证明标签位置，
      // 证明不了旁边那个开关的身份（复核第 2 轮的意见）。
      let hoverReport
      if (args.button !== 'move' && targetSpec !== undefined && expected !== undefined && settings.hoverVerify) {
        const point = { x: mapped.screenX, y: mapped.screenY }
        if (needsHoverVerify(expected, point, imageScaleFor(exec.agent?.id))) {
          hoverReport = await hoverVerifyTarget(exec, expected, expectedLabel, point, expectedControlName)
          const hoverLog = {
            verdict: hoverReport.verdict,
            label: hoverReport.label,
            rect: hoverReport.rect,
            stable: hoverReport.stable,
            probes: hoverReport.probes,
            elapsedMs: hoverReport.elapsedMs,
          }
          if (hoverReport.verdict === 'different') {
            // 拒绝也留一条：复核要求「已请求、实际按下 0 次」可查。
            logClick({
              at: new Date().toISOString(),
              agent: exec.agent?.id ?? '',
              input,
              attempt: 1,
              ...captureForLog(exec),
              aimed,
              expected,
              requested: point,
              pressed: 0,
              aborted: 'hover-mismatch',
              hover: hoverLog,
              clickSeq: clickSeq += 1,
            })
            throw new Error(`没点：悬停复核发现指针现在压着的是 ${hoverReport.label}，不是 ${expectedLabel}`
              + `（${hoverReport.probes} 次命中、${hoverReport.elapsedMs} ms 都没对上）——这一下没有按下。`
              + '先截图看清现状；如果那里现在已经是另一个按钮（比如原位换成了「删除」），'
              + '要按就用它的**新名字**重新 target，别拿旧名字再试。')
          }
          // 悬停之后压着的那个才是「真会被按到的」：护栏与遮挡判断都改用这一次的结果。
          aimedHit = hoverReport.hit
          aimedRect = hitRect(hoverReport.hit)
          aimedKind = String(hoverReport.hit?.controlType ?? '')
          aimedName = guardLabel(hoverReport.hit)
          // 命中换了人：危险词按**最终命中**再查一次（复核点名的漏点）。
          const refusalAfterHover = dangerRefusal()
          if (refusalAfterHover !== undefined) throw new Error(refusalAfterHover)
        }
      }
      if (args.button === 'move') {
        await host.request('click', { x: mapped.screenX, y: mapped.screenY, button: 'move', glideMs: settings.glideMs })
        // 只看不动也是「在这一点上要知道压着什么」的场合：给了这一行，
        // 模型才敢用 move 预演后再真点。
        const movedHit = await probeHit(mapped.screenX, mapped.screenY, true)
        return `Moved the pointer to ${where}.\n${hitLine(movedHit)}`
      }
      await previewPoint(mapped.screenX, mapped.screenY)
      const panel = panelToAvoid(exec)
      const panelArg = panel === undefined ? {} : { panel }
      const before = settings.verifyClick && expected !== undefined
        ? await sampleSignature(mapped.screenX, mapped.screenY)
        : undefined
      // 0.30.48：每次物理按下前都在宿主里再核一次指针（guardAt）。复核意见：
      // 这跟悬停是两件事——悬停是「决定要不要点」，guardAt 是「已经决定点，按下那一刻还在不在」。
      // 连点「下一步」不会误伤：只要每次实测都在请求点 ±2 px 内就照常按下。
      const guardArg = { guardAt: { x: mapped.screenX, y: mapped.screenY, tolerance: 2 } }
      // 0.30.69：和 guardAt 并列，把「期望按下的是什么」交给宿主，每一下 down 之前
      // 在宿主里再核一次身份（指针没动、控件换了也能拦住）。只在按名字点（target）时带：
      // 纯坐标没有独立期望，anchor 只能证明标签位置。
      const expectArg = typeof expectedControlName === 'string' && expectedControlName.trim().length > 0
        ? { expectHit: { name: expectedControlName.trim(), ancestors: 4 } }
        : {}
      const first = await host.request('click', {
        x: mapped.screenX,
        y: mapped.screenY,
        button,
        clicks,
        ancestors: true,
        glideMs: settings.glideMs,
        ...expectArg,
        ...guardArg,
        ...panelArg,
      })
      // host 在「按下前的最后一次核对待不上」时会拒绝按下（guardAt，0.30.46 起）；
      // 0.30.69 起还会因为「这一点上压着的已经不是目标控件」拒绝（hit-mismatch）。
      if (first?.acted === 'none') {
        const why = first.aborted === 'hit-mismatch'
          ? `按下前看到这一点上压着 ${hitLabel(first.hitBeforeDown)}，不是 ${expectedLabel}`
          : first.aborted === 'cursor-moved'
            ? `指针没能停在目标上（实测 ${first.cursor?.x},${first.cursor?.y}，要求 ${first.guardAt?.x},${first.guardAt?.y}±${first.guardAt?.tolerance ?? 2}）`
            : '读不到光标位置，无法确认指针停在目标上'
        // 拒绝也要留一条：复核明确要求「已请求、实际按下 0 次」可查。
        logClick({
          at: new Date().toISOString(),
          agent: exec.agent?.id ?? '',
          input,
          attempt: 1,
          ...captureForLog(exec),
          aimed,
          expected,
          requested: { x: mapped.screenX, y: mapped.screenY },
          pressed: 0,
          aborted: first.aborted ?? 'cursor-unknown',
          cursor: first.cursor,
          guardAt: first.guardAt,
          hitBeforeDown: first.hitBeforeDown,
          foreign: first.foreign,
          snapped: snappedNote.length > 0 && !snapSuppressed,
          cold: treeLooksCold,
          aligned: lastAlignChanged,
          ageMs: mapped.ageMs ?? 0,
          clickSeq: clickSeq += 1,
        })
        throw new Error(`没点：${why}——这一下没有按下。先截图看清现状再决定。`)
      }
      // The cursor position is measured, not assumed: a window can refuse the
      // move, a monitor edge can clamp it, and then the click landed elsewhere.
      // 0.30.45：真的测不到光标时，日志里记 `landedMissing`，不再拿请求点冒充落点——
      // 冒充过的记录看起来像「坐标换算错了」，实际只是没测到。判断仍沿用请求点
      // （保守：当作落点正确、不触发重试），只有日志口径变了。
      // 0.30.46：host 现在一次读全光标并明确回报成功与否（`cursor` 字段），或整块缺席。
      // 缺席 = 没测到，不是「光标在 (0,0)」——不再拿请求点顶替。
      const cursorAfter = first?.cursor != null
        ? first.cursor
        : (Number.isInteger(first?.cursorX) && Number.isInteger(first?.cursorY)
          ? { x: first.cursorX, y: first.cursorY }
          : undefined)
      const firstPressRecord = Array.isArray(first?.presses) && first.presses.length > 0
        ? first.presses[0]
        : undefined
      // 第一下的「按下前指针」和「按下时刻」都读宿主逐下记的那一条。旧写法是复制整组的第一条
      // 并拿 tookMs 反推，和实测差一个连击的时长；中途被停时整组的 cursor 是拒绝那一下的读数。
      const cursorBeforeDown = firstPressRecord?.cursorBeforeDown != null
        ? firstPressRecord.cursorBeforeDown
        : (first?.cursorBeforeDown == null ? undefined : first.cursorBeforeDown)
      // 第一下的落点取宿主在**按下之前**那一次采样（presses[0].cursorBeforeDown）：
      // 按下之后的 cursor 可能已经被别人接手（真机抢针样本里它读到的是抢针后的位置），
      // 而整组结束时的 cursor 又是三下都按完才测的。没有按下前采样时才退到按下之后。
      const firstPressCursor = firstPressRecord?.cursorBeforeDown != null
        ? firstPressRecord.cursorBeforeDown
        : (firstPressRecord?.cursor != null ? firstPressRecord.cursor : undefined)
      const abortedMidGroup = Number.isInteger(first?.abortedAtPress)
      const landedCursor = firstPressCursor !== undefined
        ? firstPressCursor
        : (abortedMidGroup ? undefined : cursorAfter)
      const landedMeasured = landedCursor !== undefined
      const landed = landedMeasured ? { x: landedCursor.x, y: landedCursor.y } : undefined
      // 按下到松开之间的位移：落点按按下点记，但如果这几百毫秒里指针被带走，那一下
      // 会变成一次微型拖拽——单独留字段和提示，别让它悄悄消失。
      const firstHeldDrift = firstPressRecord?.cursorBeforeDown != null && firstPressRecord?.cursor != null
        ? Math.round(Math.hypot(firstPressRecord.cursor.x - firstPressRecord.cursorBeforeDown.x,
          firstPressRecord.cursor.y - firstPressRecord.cursorBeforeDown.y))
        : undefined
      // 命中必须在点击之后取：菜单、浮层、焦点都是这一下才出现的。
      // 但如果这一点上压着插件自己的浮层，host 已经把它临时穿透再点，并在穿透
      // 状态下读好了「下面是什么」（hitAfter）。等浮层还回来再 probe，只会读到
      // 自己的卡片——「点到了下面的按钮」就被报成「点到了浮层」，模型据此以为
      // 没点中，会再点一次，把动作重复触发。
      const slipped = first?.slipped === true
      const hit = slipped && first?.hitAfter !== undefined
        ? first.hitAfter
        : await probeHit(mapped.screenX, mapped.screenY, true)
      const notes = []
      if (firstHeldDrift !== undefined && firstHeldDrift > 2) {
        notes.push(`⚠ 按下到松开之间指针移动了 ${firstHeldDrift} px（可能变成了一次微小拖动）；`
          + '落点按按下点记，这一段位移在日志的 cursorAfterUp / heldDriftPx 里。')
      }
      if (hoverReport !== undefined) {
        if (hoverReport.verdict === 'unknown') {
          notes.push(`⚠ 悬停复核没看清这一点上压着什么（读到 ${hoverReport.label}，${hoverReport.probes} 次命中 / ${hoverReport.elapsedMs} ms）——`
            + '这一下照常按了，但「按下前指的是不是它」没有确认。要看结果就截图。')
        } else if (!hoverReport.consistent) {
          notes.push(`⚠ 悬停复核没有拿到「两次样本都命中目标且矩形一致」（读到 ${hoverReport.label}，`
            + `${hoverReport.probes} 次样本 / ${hoverReport.elapsedMs} ms）——这一下照常按了，但不算确认通过。`)
        } else {
          // 通过时也只留一行：不然「悬停到底跑没跑」事后只能从 JSONL 里翻。
          notes.push(`悬停复核通过：指针停在 ${hoverReport.label}，两次样本都命中且矩形一致（${hoverReport.elapsedMs} ms）。`)
        }
      }
      if (treeLooksCold) {
        notes.push('⚠ 这一点上无障碍树还没建好（命中返回的是盖满窗口的容器），这一下没有做落点核对；要确认结果就截图看。'
          + `对齐：${lastAlignChanged ? '这次把窗口切到了前台' : '本来就在前台'}。`)
      }
      const hitInteractive = CONTROL_HIT_TYPES.has(hit?.controlType ?? '')
        || IDEMPOTENT_HIT_TYPES.has(hit?.controlType ?? '')
      const missed = expected !== undefined && landed !== undefined && !pointInRect(landed.x, landed.y, expected)
      if (landed === undefined) {
        notes.push('⚠ 没测到按下后的光标位置，落点未知（不当作落到位，也不自动重试）。')
      }
      if (missed) {
        notes.push(`⚠ 落点 (${landed.x}, ${landed.y}) 不在目标矩形 ${expected.x},${expected.y} ${expected.width}×${expected.height} 内。`)
      }
      if (slipped) {
        const cover = typeof first?.hitBefore?.window === 'string'
          ? `「${first.hitBefore.window}」`
          : '插件自己的浮层'
        const beneath = typeof hit?.window === 'string' ? `「${hit.window}」` : '下面的窗口'
        notes.push(`⚠ 这一点上压着插件自己的浮层${cover}——已临时让它穿透再点，实际落在${beneath}上。`)
      } else if (typeof hit?.window === 'string' && hit.window.startsWith('DSH computer use')) {
        notes.push(`⚠ 这一点上压着插件自己的浮层「${hit.window}」——已临时让它穿透，但下面那块未必是你要的窗口。`)
      }
      // 点完这一小块有没有变：0.30.47 起既写进日志，也用来识别「按了没反应还继续按」。
      // 以前只有一句提示、从不留数——2026-11-30 那次 12 下点击全落在请求点上，
      // 事后只能靠肉眼猜「按了没反应」。
      let changeRatio
      if (settings.verifyClick && before !== undefined && !slipped) {
        const settle = settings.settleMs > 0 ? Math.min(settings.settleMs, 300) : 150
        await new Promise((resolve) => { setTimeout(resolve, settle) })
        const after = await sampleSignature(mapped.screenX, mapped.screenY)
        changeRatio = signatureChangeRatio(before, after)
        if (changeRatio !== undefined && changeRatio <= 0.02) {
          notes.push(missed
            ? '⚠ 点完这一小块画面没有任何变化，而且落点不在目标里——大概没点中。'
            : '⚠ 落点在目标里，但这一小块画面没有变化：它可能在别处生效（菜单、对话框、状态栏），也可能本来就不改外观。要看结果就截图。')
        } else if (changeRatio !== undefined && changeRatio >= 0.35) {
          notes.push(`⚠ 这一小块有 ${Math.round(changeRatio * 100)}% 的像素变了——界面动得比这张截图新，下一张图再点更稳。`)
        }
      } else if (slipped) {
        notes.push('（这块上面压着插件自己的浮层，跳过「画面有没有变化」的比较。）')
      }
      // 命中了一个没有名字的控件：这一下没法确认点对了谁。2026-11-30 那 12 次里有 7 次
      // 命中的就是这种（ComboBox / Group / 空名字），当时结果行只有类型，模型只能瞎猜。
      if (hit !== undefined && hit !== null && String(hit.name ?? '').trim().length === 0) {
        notes.push(`⚠ 这一下命中的是 ${String(hit.controlType ?? '').trim() || '一个'}「<无标题>」——没法确认它是你要的；`
          + '先用 computer_zoom 看清那一小块，或改用 target/anchor 按名字点。')
      }
      // 同一个点短时间反复点、上一次又没让画面变化：说破，别让它再原地试。
      const repeat = recordPressPoint(exec, mapped.screenX, mapped.screenY, changeRatio)
      if (repeat.stuck) {
        notes.push(`⚠ 同一个点 (${mapped.screenX}, ${mapped.screenY}) 半分钟内第 ${repeat.count} 次；上一次点完这一小块没变——`
          + '大概率没生效。别原地点了：先 zoom 那一块看清是什么，或改用 target/anchor 按名字点。')
      }
      // 0.30.45：真正按下那一刻的日志——一次按下一条，所以这条写在重试之前。
      // 以前只有一条记录、写在最后，重试会把 requested/hit 覆盖成第二次的值而
      // landed 仍是第一次的，读起来像「请求点在这里、光标落在那儿」的换算错误。
      const pressLog = captureForLog(exec)
      const pressOneSeq = clickSeq += 1
      // 第一下也用宿主回报的按下时刻，不然它的 at 是「整组处理完」的时间，
      // 和第二下（按 atMs 反推）差出一整个连击的时长。
      const firstPressAt = typeof firstPressRecord?.atUtc === 'string'
        ? firstPressRecord.atUtc
        : (Number.isInteger(first?.tookMs) && Number.isInteger(firstPressRecord?.atMs)
          ? new Date(Date.now() - (first.tookMs - firstPressRecord.atMs)).toISOString()
          : new Date().toISOString())
      // 复核要求：日志写失败要能看出来——「已按下但没有可引用的编号」和「没按下」是两件事。
      const firstLogged = logClick({
        at: firstPressAt,
        agent: exec.agent?.id ?? '',
        input,
        attempt: 1,
        ...pressLog,
        aimed,
        expected,
        requested: { x: mapped.screenX, y: mapped.screenY },
        landed: landedMeasured ? landed : undefined,
        landedMissing: landedMeasured ? undefined : true,
        cursorBeforeDown,
        cursorAfterUp: firstPressRecord?.cursor != null ? firstPressRecord.cursor : undefined,
        heldDriftPx: firstHeldDrift,
        expect: firstPressRecord?.expect,
        expectHit: first.expectHit,
        hover: hoverReport === undefined
          ? undefined
          : {
            verdict: hoverReport.verdict,
            label: hoverReport.label,
            rect: hoverReport.rect,
            stable: hoverReport.stable,
            probes: hoverReport.probes,
            elapsedMs: hoverReport.elapsedMs,
          },
        hit: hit === undefined ? undefined : { type: hit.controlType, name: hit.name, window: hit.window },
        miss: missed,
        changed: changeRatio,
        repeatCount: repeat.count,
        snapped: snappedNote.length > 0 && !snapSuppressed,
        cold: treeLooksCold,
        aligned: lastAlignChanged,
        ageMs: mapped.ageMs ?? 0,
        tookMs: Number.isInteger(first?.tookMs) ? first.tookMs : undefined,
        clickSeq: pressOneSeq,
      })
      if (!firstLogged) {
        notes.push('⚠ 已经按下，但这条点击日志写入失败——这一下**没有可引用的编号**；'
          + '别因为查不到编号就再点一次，先截图确认结果。')
      }
      // 连击（clicks 2/3）：宿主把每一下的落点都带回来了，这里给每一下单独记一条，
      // 每一条有自己的 clickSeq / pressId——复核要求的「逐下可引用」。
      const groupPresses = Array.isArray(first?.presses) ? first.presses : []
      const groupSeqs = [{ seq: pressOneSeq, logged: firstLogged }]
      for (let i = 1; i < groupPresses.length; i += 1) {
        const press = groupPresses[i] ?? {}
        const seq = clickSeq += 1
        // 与首下同一口径：按下之前的采样才是这一下的落点。
        const pressPoint = press.cursorBeforeDown != null ? press.cursorBeforeDown : press.cursor
        const pressLanded = pressPoint != null ? { x: pressPoint.x, y: pressPoint.y } : undefined
        const pressDrift = press.cursorBeforeDown != null && press.cursor != null
          ? Math.round(Math.hypot(press.cursor.x - press.cursorBeforeDown.x, press.cursor.y - press.cursorBeforeDown.y))
          : undefined
        if (pressDrift !== undefined && pressDrift > 2) {
          notes.push(`⚠ 连击第 ${i + 1} 下按下到松开之间指针移动了 ${pressDrift} px（可能变成微小拖动）。`)
        }
        const pressMissed = expected !== undefined && pressLanded !== undefined
          && !pointInRect(pressLanded.x, pressLanded.y, expected)
        const at = typeof press.atUtc === 'string'
          ? press.atUtc
          : (Number.isInteger(first?.tookMs) && Number.isInteger(press.atMs)
            ? new Date(Date.now() - (first.tookMs - press.atMs)).toISOString()
            : new Date().toISOString())
        const logged = logClick({
          at,
          agent: exec.agent?.id ?? '',
          input,
          attempt: 1,
          ...pressLog,
          aimed,
          expected,
          requested: { x: mapped.screenX, y: mapped.screenY },
          landed: pressLanded,
          landedMissing: pressLanded === undefined ? true : undefined,
          // 第 i 下的「按下前指针」同样读宿主逐下记的值；旧 host 没有这个字段时退到
          // 「上一下按下后的实测位置」（两下之间没有再移动指针）。
          cursorBeforeDown: press.cursorBeforeDown !== undefined
            ? press.cursorBeforeDown
            : (i === 1 ? cursorBeforeDown : (groupPresses[i - 1]?.cursor ?? undefined)),
          cursorAfterUp: press.cursor != null ? press.cursor : undefined,
          heldDriftPx: pressDrift,
          expect: press.expect,
          hit: hit === undefined ? undefined : { type: hit.controlType, name: hit.name, window: hit.window },
          miss: pressMissed,
          // 整组同一次调用：tookMs 记整次调用的耗时；这一下按下的相对时刻放 pressAtMs。
          tookMs: Number.isInteger(first?.tookMs) ? first.tookMs : undefined,
          pressAtMs: Number.isInteger(press.atMs) ? press.atMs : undefined,
          groupOf: pressOneSeq,
          pressIndex: i + 1,
          clickSeq: seq,
        })
        groupSeqs.push({ seq, logged })
        if (pressMissed) {
          notes.push(`⚠ 连击第 ${i + 1} 下落点 (${pressLanded.x}, ${pressLanded.y}) 不在目标矩形里。`)
        }
        if (!logged) {
          notes.push(`⚠ 连击第 ${i + 1} 下已经按下，但这条点击日志写入失败——这一下没有可引用的编号。`)
        }
      }
      // 连击中途被宿主停下（每一下按下前都核了指针）：前面几下照实记，
      // 被拒的那一下记 pressed:0；不重放整组。判定按「实际完成数少于请求数」，
      // 不靠原因字符串——宿主把「读不到光标」改报成别的名字也不会退回照报成功。
      const partialAbort = Number.isInteger(first?.abortedAtPress)
        && Array.isArray(first?.presses)
        && first.presses.length === first.abortedAtPress
        && first.presses.length < clicks
      if (partialAbort) {
        const seq = clickSeq += 1
        const abortReason = typeof first.aborted === 'string' ? first.aborted : 'cursor-moved'
        logClick({
          at: typeof first.abortedAtUtc === 'string' ? first.abortedAtUtc : new Date().toISOString(),
          agent: exec.agent?.id ?? '',
          input,
          attempt: 1,
          ...pressLog,
          aimed,
          expected,
          requested: { x: mapped.screenX, y: mapped.screenY },
          pressed: 0,
          aborted: abortReason,
          abortedAtPress: first.abortedAtPress,
          cursor: first.cursor == null ? undefined : first.cursor,
          guardAt: first.guardAt,
          hitBeforeDown: first.hitBeforeDown,
          foreign: first.foreign,
          clickSeq: seq,
        })
        const abortWhy = abortReason === 'hit-mismatch'
          ? `按下前这一点上压着的已经不是目标（看到 ${hitLabel(first.hitBeforeDown)}）`
          : abortReason === 'cursor-unknown'
            ? '读不到光标位置，没法确认指针还停在目标上'
            : `指针没停在目标上（实测 ${first.cursor?.x ?? '?'},${first.cursor?.y ?? '?'}）`
        notes.push(`⚠ 连击在第 ${first.abortedAtPress + 1} 下之前被停下：${abortWhy}——`
          + `前面 ${groupPresses.length} 下已经按下，这一下没有按；不会自动重放整组。`)
      }
      let retried = false
      /** 补点那一拍的编号与落盘结果，回执里要引用**实际分配**的号（复核点名：别按首击号 +1 推算）。 */
      let retrySeq
      let retryLogged = false
      let finalHit = hit
      if (missed && settings.retryOnMiss && button === 'left' && clicks === 1 && expected !== undefined
        && !hitInteractive) {
        // 只在这种情况重试：第一次确实落在目标外，且它打中的东西不是控件——
        // 也就是说这一下大概什么都没发生，再点一次不会重复执行动作。
        const centre = rectCentre(expected)
        const retry = await host.request('click', {
          x: centre.x, y: centre.y, button, clicks: 1,
          glideMs: settings.glideMs,
          guardAt: { x: centre.x, y: centre.y, tolerance: 2 },
          ...panelArg,
        })
        // 补点也可能被宿主拒绝（指针没停在目标上）。复核点名过这条：补点分支原来
        // 不看 acted，会把它当成「重试成功」继续记 attempt:2。
        if (retry?.acted === 'none') {
          retried = false
          const why = retry.aborted === 'cursor-moved'
            ? `指针没停在 (${centre.x}, ${centre.y})（实测 ${retry.cursor?.x},${retry.cursor?.y}）`
            : '读不到光标位置'
          notes.push(`补点被拒：${why}——这一下没有按下。`)
          const retryRefusedSeq = clickSeq += 1
          logClick({
            at: new Date().toISOString(),
            agent: exec.agent?.id ?? '',
            input,
            attempt: 2,
            retryOf: pressOneSeq,
            retried: false,
            aborted: retry.aborted ?? 'cursor-unknown',
            pressed: 0,
            ...pressLog,
            aimed,
            expected,
            requested: { x: centre.x, y: centre.y },
            miss: missed,
            snapped: false,
            cold: treeLooksCold,
            aligned: lastAlignChanged,
            ageMs: mapped.ageMs ?? 0,
            clickSeq: retryRefusedSeq,
          })
        } else {
        retried = true
        notes.push(`已按目标中心 (${centre.x}, ${centre.y}) 重试一次。`)
        finalHit = await probeHit(centre.x, centre.y, true)
        mapped = { ...mapped, screenX: centre.x, screenY: centre.y }
        // 第二次按下单独记一条，retryOf 指回第一次的 clickSeq。
        const retryCursor = retry?.cursor !== undefined
          ? retry.cursor
          : (Number.isInteger(retry?.cursorX) && Number.isInteger(retry?.cursorY)
            ? { x: retry.cursorX, y: retry.cursorY }
            : undefined)
        const retryMeasured = retryCursor !== undefined
        retrySeq = clickSeq += 1
        retryLogged = logClick({
          at: new Date().toISOString(),
          agent: exec.agent?.id ?? '',
          input,
          attempt: 2,
          retryOf: pressOneSeq,
          // 保留 `retried` 字段：旧统计脚本（clicklab-stats）按它数「重试次数」。
          retried: true,
          ...pressLog,
          aimed,
          expected,
          requested: { x: centre.x, y: centre.y },
          landed: retryMeasured ? { x: retryCursor.x, y: retryCursor.y } : undefined,
          landedMissing: retryMeasured ? undefined : true,
          cursorBeforeDown: retry?.cursorBeforeDown,
          hit: finalHit === undefined ? undefined : { type: finalHit.controlType, name: finalHit.name, window: finalHit.window },
          miss: retryMeasured ? !pointInRect(retryCursor.x, retryCursor.y, expected) : undefined,
          snapped: false,
          cold: treeLooksCold,
          aligned: lastAlignChanged,
          ageMs: mapped.ageMs ?? 0,
          tookMs: Number.isInteger(retry?.tookMs) ? retry.tookMs : undefined,
          clickSeq: retrySeq,
        })
        if (!retryLogged) {
          notes.push('⚠ 补点已经按下，但这条点击日志写入失败——补点这一下没有可引用的编号。')
        }
        }
      }
      const label = partialAbort
        ? `Clicked (stopped after ${groupPresses.length} of ${clicks} presses)`
        : clicks === 1 ? 'Clicked' : `${clicks === 2 ? 'Double' : 'Triple'}-clicked`
      // 日志已经在上面的「一次按下一条」里写完了（0.30.45）。这里不再补写汇总记录：
      // 汇总会把两次按下揉成一条，正是这次要修的东西。
      // 没有可跟踪的窗口时（纯坐标点击），临时报一下"刚才点的是哪个窗口"，
      // 否则用户只能看见边框一闪，不知道那是谁。几秒后 overlay 自己收掉。
      if (targetTimer === null && typeof finalHit?.window === 'string' && finalHit.window.trim().length > 0) {
        presence.pill(finalHit.window.trim().slice(0, 60), settings.pillCorner, 4000)
      }
      const landedText = landed === undefined ? '落点未知（没测到光标）' : `落点 (${landed.x}, ${landed.y})`
      // 复核要的「回执里给一个能直接引用的按下 ID」：给**完整 pressId**（runId 是完整 UUID），
      // 模型不必记序号，抄这一行给 computer_result 就行；重载后同号也不会串到上一次。
      // 按尝试分别报：一条写失败不许把另一条已经落盘的编号连坐藏掉（复核第 6 轮）。
      const receiptAttempts = groupSeqs.length > 1
        ? groupSeqs.map((entry) => ({ label: '按下', seq: entry.seq, logged: entry.logged }))
        : [{ label: '按下', seq: pressOneSeq, logged: firstLogged }]
      if (retried) receiptAttempts.push({ label: '补点', seq: retrySeq, logged: retryLogged })
      const seqText = pressReceiptText(exec.agent?.id ?? '', receiptAttempts)
      return `${label} ${button} at ${where}.${snappedNote}`
        + `${notes.length > 0 ? `\n${notes.join('\n')}` : ''}`
        + `\n${landedText}；${hitLine(finalHit)}；${seqText}`
    },
  })))

  ctx.effect(() => ctx.tools.register(actionTool({
    name: `${TOOL_PREFIX}drag`,
    description: 'Press at one point, move, release — select text, resize, drag items.',
    parameters: objectSchema({
      from_x: { type: 'integer', description: 'Start position, horizontal, in the last screenshot image.' },
      from_y: { type: 'integer', description: 'Start position, vertical, in the last screenshot image.' },
      to_x: { type: 'integer', description: 'End position, horizontal, in the last screenshot image.' },
      to_y: { type: 'integer', description: 'End position, vertical, in the last screenshot image.' },
      button: { type: 'string', enum: ['left', 'right', 'middle'], description: 'Mouse button to hold (default left).' },
      space: {
        type: 'string',
        enum: ['image', 'screen'],
        description: 'Which space the coordinates are in: "image" (default) from the last screenshot, '
          + '"screen" for physical screen pixels.',
      },
      allow_stale: {
        type: 'boolean',
        description: 'Accept a screenshot older than the coordinate time limit; only when the target provably did not move.',
      },
    }, ['from_x', 'from_y', 'to_x', 'to_y']),
    what: 'drag the mouse',
    whatZh: '拖动鼠标',
    describe: (args) => `从 (${args.from_x}, ${args.from_y}) 拖到 (${args.to_x}, ${args.to_y})。`,
    async perform(args, exec) {
      const fromX = integerArg(args, 'from_x')
      const fromY = integerArg(args, 'from_y')
      const toX = integerArg(args, 'to_x')
      const toY = integerArg(args, 'to_y')
      const space = args.space === 'screen' ? 'screen' : 'image'
      const from = await toScreen(exec, fromX, fromY, space, { strictAge: true, allowStale: args.allow_stale === true })
      const to = await toScreen(exec, toX, toY, space, { strictAge: true, allowStale: args.allow_stale === true })
      // allow_stale 不等于"闭眼拖"：起点那块像素变了就拒（和 click 同一条规矩）。
      if (args.allow_stale === true && from.ageMs > settings.coordinateTtlMs) {
        await verifyStalePoint(exec, from.screenX, from.screenY)
      }
      // 同理：目标窗口不在最前时，这一拖会拖到盖在上面的窗口里。
      {
        const refusal = await foregroundRefusal(exec, actingHandle(exec, args))
        if (refusal !== undefined) throw new Error(refusal)
      }
      const button = ['left', 'right', 'middle'].includes(args.button) ? args.button : 'left'
      await previewPoint(from.screenX, from.screenY)
      const panel = panelToAvoid(exec)
      const result = await host.request('drag', {
        fromX: from.screenX,
        fromY: from.screenY,
        toX: to.screenX,
        toY: to.screenY,
        button,
        ...panel === undefined ? {} : { panel },
      })
      // 拖拽的起点才是「我抓住了什么」，所以只探测起点。
      const hit = await probeHit(from.screenX, from.screenY, true)
      return `Dragged with the ${result.button} button from ${describePoint(space, fromX, fromY, from)} `
        + `to ${describePoint(space, toX, toY, to)}.\n${hitLine(hit, '命中（拖动起点）')}`
    },
  })))

  ctx.effect(() => ctx.tools.register(actionTool({
    name: `${TOOL_PREFIX}scroll`,
    description: 'Scroll the window under the pointer, or at a point. Coordinates are image pixels unless a step says space "screen".',
    parameters: objectSchema({
      direction: {
        type: 'string',
        enum: ['up', 'down', 'left', 'right'],
        description: 'Scroll direction.',
      },
      amount: { type: 'integer', description: 'Notches to scroll, 1 to 30 (default 3).' },
      x: { type: 'integer', description: 'Optional horizontal position in the last screenshot image; omitted scrolls under the pointer.' },
      y: { type: 'integer', description: 'Optional vertical position in the last screenshot image.' },
      space: {
        type: 'string',
        enum: ['image', 'screen'],
        description: 'Which space x,y are in: "image" (default) or "screen" for physical screen pixels.',
      },
      allow_stale: {
        type: 'boolean',
        description: 'Accept a screenshot older than the coordinate time limit; only when the target provably did not move.',
      },
    }, ['direction']),
    what: 'scroll the desktop',
    whatZh: '滚动屏幕',
    describe: (args) => `向${args.direction}滚动 ${args.amount ?? 3} 格。`,
    async perform(args, exec) {
      const direction = ['up', 'down', 'left', 'right'].includes(args.direction) ? args.direction : 'down'
      const payload = {
        direction,
        amount: Number.isInteger(args.amount) ? Math.min(Math.max(args.amount, 1), 30) : 3,
      }
      if (Number.isInteger(args.x) && Number.isInteger(args.y)) {
        const mapped = await toScreen(exec, args.x, args.y, args.space === 'screen' ? 'screen' : 'image', { strictAge: true, allowStale: args.allow_stale === true })
        // 滚轮的落点同样要核对：界面变了就滚到了别处，'滚一下看看'会变成滚错面板。
        if (args.allow_stale === true && mapped.ageMs > settings.coordinateTtlMs) {
          await verifyStalePoint(exec, mapped.screenX, mapped.screenY)
        }
        {
          const refusal = await foregroundRefusal(exec, actingHandle(exec, args))
          if (refusal !== undefined) throw new Error(refusal)
        }
        payload.x = mapped.screenX
        payload.y = mapped.screenY
      }
      const panel = panelToAvoid(exec)
      if (panel !== undefined) payload.panel = panel
      const result = await host.request('scroll', payload)
      return `Scrolled ${result.direction} ${result.amount} notch${result.amount === 1 ? '' : 'es'}. Take a screenshot to see the new position.`
    },
  })))

  ctx.effect(() => ctx.tools.register(actionTool({
    name: `${TOOL_PREFIX}type`,
    description: 'Type text into a control. With window and path it writes through UIA without taking the focus; without them, or with submit, it pastes into the focused window.',
    parameters: objectSchema({
      text: { type: 'string', description: 'Text to insert.' },
      submit: { type: 'boolean', description: 'Press Enter after typing (default false). Always needs the focus, so it forces the pasting path.' },
      window: {
        type: 'integer',
        description: 'Window holding the control, for the no-focus path. Defaults to the last captured window.',
      },
      path: {
        type: 'string',
        description: 'Control path from computer_ui list or computer_look — the field to write into.',
      },
      mode: {
        type: 'string',
        enum: ['append', 'replace'],
        description: 'For the no-focus path: append to the current text (default) or replace the whole field.',
      },
      snapshot: {
        type: 'string',
        description: 'Optional snapshot id from the list, so a path that moved is refused instead of written into.',
      },
    }, ['text']),
    what: 'type text',
    whatZh: '输入文字',
    noAlign: true,
    describe: (args) => `输入 ${typeof args.text === 'string' ? args.text.length : 0} 个字符${args.submit === true ? '并回车' : ''}。`,
    async perform(args, exec) {
      if (typeof args.text !== 'string' || args.text.length === 0) {
        throw new Error('text must be a non-empty string')
      }
      const path = typeof args.path === 'string' ? args.path.trim() : ''
      let handle = Number.isInteger(args.window) ? args.window : undefined
      if (handle === undefined) {
        const capture = captures.get(exec.agent?.id ?? '')
        if (Number.isInteger(capture?.handle)) handle = capture.handle
      }
      // Enter can only be pressed into a focused window, so a submit always takes
      // the pasting path; everything else gets one try at writing without focus.
      if (path.length > 0 && Number.isInteger(handle) && args.submit !== true) {
        try {
          const payload = {
            handle,
            path,
            action: 'type',
            value: args.text,
            mode: args.mode === 'replace' ? 'replace' : 'append',
          }
          Object.assign(payload, uiExpectation(exec, handle, path, args?.snapshot))
          const result = await uiAct(payload)
          const label = result.name === '' ? result.type : `${result.type}「${result.name}」`
          const how = args.mode === 'replace' ? '替换成' : '追加了'
          const stolen = Number.isInteger(result.foreground) && Number.isInteger(result.previousForeground)
            && result.foreground !== result.previousForeground
          return `Typed ${args.text.length} character${args.text.length === 1 ? '' : 's'} into ${label} without taking the focus `
            + `(${how} ${result.afterLength} 个字符的字段)；光标没动。`
            + `${stolen ? ' 注意：这个控件的提供方在处理时把前台窗口拉过去了。' : ''}`
        } catch (error) {
          // A stale reference must keep its own short name: it says what to do.
          if (String(error?.message ?? '').startsWith('STALE_REF')) throw error
          // No silent fallback: the caller asked for one specific control. Pasting
          // into whatever happens to be focused would put the text into another
          // application, which is worse than failing and saying so.
          throw new Error(`没有写入「${path}」：${error?.message ?? '未知错误'} `
            + '（没有退回到粘贴——那样会把文字打进当前焦点窗口。重新读取元素树后再试；'
            + '确实要往焦点窗口输入就别传 path。）')
        }
      }
      const result = await host.request('type', { text: args.text, submit: args.submit === true })
      return `Typed ${result.characters} character${result.characters === 1 ? '' : 's'}${result.submitted ? ' and pressed Enter' : ''} `
        + `into the focused window.${deliveryNote(exec, result)}`
    },
  })))

  ctx.effect(() => ctx.tools.register(actionTool({
    name: `${TOOL_PREFIX}key`,
    description: 'Press a key or a chord: "ctrl+s", "alt+tab", "enter", "f5". Prefer a shortcut over clicking through menus.',
    parameters: objectSchema({
      spec: { type: 'string', description: 'Key or chord, for example "ctrl+shift+s" or "enter".' },
      repeat: { type: 'integer', description: 'How many times to press it, 1 to 20 (default 1).' },
    }, ['spec']),
    what: 'press keys',
    whatZh: '按键',
    noAlign: true,
    describe: (args) => `按下 ${args.spec}。`,
    async perform(args, exec) {
      if (typeof args.spec !== 'string' || args.spec.length === 0) {
        throw new Error('spec must be a non-empty key name or chord')
      }
      const repeat = Number.isInteger(args.repeat) ? Math.min(Math.max(args.repeat, 1), 20) : 1
      const result = await host.request('key', { spec: args.spec, repeat })
      return `Pressed ${result.spec}${result.repeat > 1 ? ` ${result.repeat} times` : ''}.${deliveryNote(exec, result)} Take a screenshot to confirm the effect.`
    },
  })))

  /** Step actions a batch understands, and the tool each one reuses. */
  const STEP_ACTIONS = ['click', 'drag', 'scroll', 'type', 'key', 'focus', 'wait', 'expect']
  const STEP_TOOL = {
    click: `${TOOL_PREFIX}click`,
    drag: `${TOOL_PREFIX}drag`,
    scroll: `${TOOL_PREFIX}scroll`,
    type: `${TOOL_PREFIX}type`,
    key: `${TOOL_PREFIX}key`,
    focus: `${TOOL_PREFIX}focus_window`,
  }

  /** One short line describing a planned step, for the card and the transcript. */
  function stepLabel(step) {
    const action = typeof step?.action === 'string' ? step.action : '?'
    if (action === 'click') {
      if (typeof step.anchor === 'string' && step.anchor.trim().length > 0) return `点击「${step.anchor}」这一行`
      if (step.target !== undefined) {
        const name = typeof step.target === 'string' ? step.target : (step.target?.text ?? step.target?.path ?? '?')
        return `点击控件「${name}」`
      }
      return `点击 (${step.x}, ${step.y})`
    }
    if (action === 'drag') return `拖动 (${step.from_x},${step.from_y})→(${step.to_x},${step.to_y})`
    if (action === 'scroll') return `滚动 ${step.direction ?? 'down'}`
    if (action === 'type') return `输入 ${typeof step.text === 'string' ? step.text.length : 0} 字`
    if (action === 'key') return `按键 ${step.spec ?? ''}`
    if (action === 'focus') return `切到窗口 ${step.handle ?? ''}`
    if (action === 'wait') return `等待 ${step.ms ?? 0} ms`
    if (action === 'expect') {
      const text = typeof step.text === 'string' ? step.text : '?'
      return `${step.state === 'absent' ? '等「' + text + '」消失' : '等「' + text + '」出现'}（≤${Number.isInteger(step.timeoutMs) ? step.timeoutMs : 3000} ms）`
    }
    return action
  }

  /**
   * Wait until some text shows up (or goes away), then continue the batch.
   *
   * Two probes, in this order: the control tree first (`find`), then OCR. The tree
   * alone is not enough here — a Chromium window whose tree is thin answers `find`
   * with 200 elements and misses the sidebar, so an expect that trusted the tree
   * would sit there timing out while the text is plainly on screen.
   *
   * A timeout is a failure, never a quiet continue: the caller sees the step, the
   * budget, the probes and what the last round did see.
   */
  async function waitForCondition(step, exec) {
    const wanted = typeof step.text === 'string' ? step.text.trim() : ''
    if (wanted.length === 0) throw new Error('expect 需要一个 text（要等的文字）。什么都没执行。')
    const wantAbsent = step.state === 'absent'
    const role = typeof step.role === 'string' ? step.role.trim() : ''
    const budget = Number.isInteger(step.timeoutMs) ? step.timeoutMs : 3000
    const target = zoomTarget(step, exec)
    const scope = target.handle === undefined ? {} : { handle: target.handle }
    const handle = await watchHandle(target, exec)
    const needle = wanted.toLowerCase()
    const started = Date.now()
    let probes = 0
    let lastSeen = ''
    for (;;) {
      probes += 1
      // 一次 find 拿「命中几行」，而不是 resolveTarget：后者在命中 2 个时会抛错，
      // 可「有 2 个」恰恰是「它确实在」的最强证据。按抛错处理会让 absent 在第一轮
      // 就回「确认不在」，也让 present 明明有答案却去走 OCR。
      let rows = []
      let scanned = 0
      let treeFault = ''
      if (Number.isInteger(handle)) {
        try {
          const found = await findControlsByName(handle, needle, role, false)
          scanned = found.scanned
          rows = found.rows.filter(row => row.offscreen !== true)
        } catch (error) {
          treeFault = error?.message ?? ''
        }
      } else {
        treeFault = '没有可看的窗口：先截一张目标窗口的图，或给这一步一个 window'
      }
      const saw = rows.length > 0 ? `${rows[0].type}「${rows[0].name}」` : ''
      if (!wantAbsent) {
        if (rows.length > 0) {
          const elapsed = ((Date.now() - started) / 1000).toFixed(1)
          return `等到了 ${saw}（${elapsed} s，${probes} 轮）`
        }
        // OCR 只补「在」，而且只在没给 role 时用：OCR 不认角色，给了 role 还让它
        // 兜底，等于把 role 这个条件整个丢掉。
        if (role.length === 0 && probes % 2 === 1) {
          try {
            const read = await readScreenText(scope)
            const lines = Array.isArray(read.lines) ? read.lines : []
            const hit = lines.find((line) => String(line.text ?? '').toLowerCase().includes(needle))
            if (hit !== undefined) {
              const elapsed = ((Date.now() - started) / 1000).toFixed(1)
              return `等到了 文字「${String(hit.text).slice(0, 40)}」（${elapsed} s，${probes} 轮）`
            }
            if (lines.length > 0 && lastSeen === '') {
              lastSeen = `OCR 读到 ${lines.length} 行，前几行：`
                + lines.slice(0, 5).map((line) => `「${String(line.text ?? '').slice(0, 30)}」`).join(' ')
            }
          } catch { /* 这一轮没读到不算失败，下一轮再来 */ }
        }
      } else if (rows.length === 0 && scanned > 0 && treeFault === '') {
        // 「不在」要三个证据同时成立：树扫到了东西且没命中、OCR 读成功且没这段字。
        // 少一条都只是「这一轮没看见」——那不是「它不在」。
        try {
          const read = await readScreenText(scope)
          const lines = Array.isArray(read.lines) ? read.lines : []
          const hit = lines.some((line) => String(line.text ?? '').toLowerCase().includes(needle))
          if (!hit) {
            const elapsed = ((Date.now() - started) / 1000).toFixed(1)
            return `确认「${wanted}」不在（${elapsed} s，${probes} 轮；树扫了 ${scanned} 个元素、OCR 读了 ${lines.length} 行都没有）`
          }
        } catch { /* OCR 这一轮失败：不确认，继续等 */ }
      }
      if (Date.now() - started >= budget) {
        const elapsed = ((Date.now() - started) / 1000).toFixed(1)
        const evidence = [
          treeFault.length > 0 ? `树没读成：${treeFault}` : `树扫了 ${scanned} 个元素、命中 ${rows.length} 行`,
          lastSeen,
        ].filter(part => part.length > 0).join('；')
        throw new Error(
          `expect 超时：${wantAbsent ? `「${wanted}」一直没有消失` : `没看到「${wanted}」`}`
          + `（预算 ${budget} ms，实际 ${elapsed} s，探了 ${probes} 轮）。后续步骤没有执行。`
          + (evidence.length === 0 ? '' : `\n最后一轮看到的：${evidence.slice(0, 400)}`),
        )
      }
      await new Promise((resolve) => { setTimeout(resolve, 200) })
    }
  }

  /** Replay one planned step through the very implementation its own tool uses. */
  async function runBatchStep(step, exec) {
    const action = typeof step?.action === 'string' ? step.action : ''
    if (action === 'wait') {
      const ms = Number.isInteger(step.ms) ? Math.min(Math.max(step.ms, 0), 10_000) : 300
      await new Promise((resolve) => { setTimeout(resolve, ms) })
      return `waited ${ms} ms`
    }
    if (action === 'expect') return await waitForCondition(step, exec)
    const toolName = STEP_TOOL[action]
    const perform = toolName === undefined ? undefined : actionPerforms.get(toolName)
    if (perform === undefined) {
      throw new Error(`unknown step action "${action}"; use one of ${STEP_ACTIONS.join(', ')}`)
    }
    const input = { ...step }
    delete input.action
    return await runWithTimeout(() => perform(input, exec), settings.stepTimeoutMs)
  }

  ctx.effect(() => ctx.tools.register({
    name: `${TOOL_PREFIX}sequence`,
    description: 'Run up to 24 planned steps in one call and take one screenshot at the end; stops at the first failure and names the step. Steps: click, drag, scroll, type, key, focus, wait (blind ms), expect (wait until text appears or disappears — ≤5 s each, ≤3 per call, ≤8 steps in a call that uses one). Prefer this over one call per click.',
    parameters: objectSchema({
      steps: {
        type: 'array',
        description: 'Ordered steps, run back to back.',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            action: { type: 'string', enum: STEP_ACTIONS },
            x: { type: 'integer' },
            y: { type: 'integer' },
            anchor: {
              type: 'string',
              description: 'For a click step: the row text to click, resolved through OCR instead of x,y. Use it when the '
                + 'screen repeats identical controls.',
            },
            target: {
              type: 'object',
              description: 'For a click step: click the centre of a control found by name in the window control tree. '
                + 'More accurate than coordinates.',
              properties: {
                text: { type: 'string' },
                role: { type: 'string' },
                path: { type: 'string' },
                window: { type: 'integer' },
                exact: { type: 'boolean', description: 'Match the whole control name instead of a substring.' },
              },
            },
            allow_stale: {
              type: 'boolean',
              description: 'Accept a screenshot older than the coordinate time limit; only when the target provably did not move.',
            },
            confirm: {
              type: 'string',
              enum: ['yes'],
              description: 'Same as computer_click: required only when this step\'s target name says it destroys or sends '
                + 'something (删除 / 清空 / 覆盖 / 发送 / 提交 …). Without it that click is refused.',
            },
            dx: { type: 'integer' },
            dy: { type: 'integer' },
            match: { type: 'integer' },
            within: {
              type: 'object',
              description: 'For a click step with anchor: bound the OCR search to {x,y,width,height} in screen pixels, or '
                + 'to a control rectangle given as {text, role}.',
              properties: {
                x: { type: 'integer' },
                y: { type: 'integer' },
                width: { type: 'integer' },
                height: { type: 'integer' },
                text: { type: 'string' },
                role: { type: 'string' },
                path: { type: 'string' },
                window: { type: 'integer' },
              },
            },
            button: { type: 'string', enum: ['left', 'right', 'middle', 'move'] },
            clicks: { type: 'integer' },
            from_x: { type: 'integer' },
            from_y: { type: 'integer' },
            to_x: { type: 'integer' },
            to_y: { type: 'integer' },
            direction: { type: 'string', enum: ['up', 'down', 'left', 'right'] },
            amount: { type: 'integer' },
            space: {
              type: 'string',
              enum: ['image', 'screen'],
              description: 'For click, drag, and scroll steps: "image" (default) reads the coordinates off the last '
                + 'screenshot, "screen" means physical screen pixels such as an OCR line.',
            },
            text: { type: 'string' },
            role: {
              type: 'string',
              description: 'For an expect step: only match a control of this role (a UIA ControlType name such as Button).',
            },
            timeoutMs: {
              type: 'integer',
              description: 'For an expect step: how long to wait, 1..5000 ms (default 3000). Rejected before anything runs if out of range.',
            },
            state: {
              type: 'string',
              enum: ['present', 'absent'],
              description: 'For an expect step: wait for the text to appear (default) or to disappear.',
            },
            window: {
              type: 'integer',
              description: 'For an expect step: the window to search; defaults to the window of the last capture.',
            },
            submit: { type: 'boolean' },
            spec: { type: 'string' },
            repeat: { type: 'integer' },
            handle: { type: 'integer' },
            ms: { type: 'integer' },
          },
          required: ['action'],
        },
      },
      capture: { type: 'boolean', description: 'Take one screenshot after the last step (default true).' },
      window: { type: 'integer', description: 'Capture this window handle at the end instead of the whole monitor.' },
    }, ['steps']),
    output: {
      schema: SCREENSHOT_VALUE_SCHEMA,
      render: renderCapture,
    },
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      const steps = Array.isArray(args?.steps) ? args.steps : []
      if (steps.length === 0) throw new Error('steps must hold at least one action')
      // Limits are checked before anything runs: an over-long plan then costs nothing
      // and cannot leave the desktop half-driven.
      const expectSteps = steps.filter((step) => step?.action === 'expect')
      if (expectSteps.length > 3) {
        throw new Error(`一条 sequence 最多 3 个 expect，这次 ${expectSteps.length} 个——什么都没执行。`)
      }
      if (expectSteps.length > 0 && steps.length > 8) {
        throw new Error(`含 expect 的 sequence 最多 8 步，这次 ${steps.length} 步——什么都没执行。`)
      }
      for (const step of expectSteps) {
        if (step.timeoutMs !== undefined
          && (!Number.isInteger(step.timeoutMs) || step.timeoutMs < 1 || step.timeoutMs > 5000)) {
          throw new Error(`expect 的 timeoutMs 只能是 1..5000 的整数（这次 ${step.timeoutMs}）——什么都没执行。`)
        }
        if (step.state !== undefined && step.state !== 'present' && step.state !== 'absent') {
          throw new Error(`expect 的 state 只能是 present 或 absent（这次 ${step.state}）——什么都没执行。`)
        }
      }
      if (steps.length > settings.sequenceMaxSteps) {
        // 以前是静默 slice 掉多余步骤，结果头还写 "Ran 24 of 24"：调用方以为全跑了。
        throw new Error(`一条 sequence 最多 ${settings.sequenceMaxSteps} 步，这次 ${steps.length} 步——什么都没执行。`
          + '拆成两条调用，或把能合并的步骤合起来。')
      }
      const planned = steps
      // 以前每一步都直接调动作实现，跳过了 actionTool.execute 里的 requireApproval：
      // 把 approval 设成 once-per-session / every-action 的用户，一条 24 步的批量
      // 零询问就跑完了。现在在开头按整张清单问一次（never 策略仍然不问）。
      await requireApproval(exec, `${TOOL_PREFIX}sequence`, `一次执行 ${planned.length} 步界面操作`, {
        title: `DeepSeek 想一次执行 ${planned.length} 步操作`,
        detail: planned.slice(0, 8).map((step, index) => `${index + 1}. ${stepLabel(step)}`).join('\n')
          + (planned.length > 8 ? `\n… 还有 ${planned.length - 8} 步` : ''),
        label: '批量操作',
      })
      await beginPresence(exec, `正在批量执行 ${planned.length} 步…`)
      await alignWindowTarget(exec)
      const done = []
      let failure
      let failedStep = 0
      batchDepth += 1
      try {
        for (let index = 0; index < planned.length; index += 1) {
          const step = planned[index] ?? {}
          const label = stepLabel(step)
          setStatus(`第 ${index + 1}/${planned.length} 步：${label}`)
          touchHaloActivity()
          try {
            done.push(await runBatchStep(step, exec))
          } catch (error) {
            failure = error
            failedStep = index + 1
            break
          }
          presence.action('input', `第 ${index + 1} 步：${label}`, undefined, 'step')
          if (index < planned.length - 1 && settings.stepPauseMs > 0) {
            await new Promise((resolve) => { setTimeout(resolve, settings.stepPauseMs) })
          }
        }
      } finally {
        batchDepth -= 1
      }
      const lines = done.map((line, index) => `${index + 1}. ${line}`)
      // A pause is the user's doing, so it names itself and never counts towards
      // the stuck-action breaker — otherwise the fourth paused call looked like a
      // crash while the brake was simply on.
      const pausedStep = failure instanceof PausedError
      const header = failure === undefined
        ? `Ran ${done.length} of ${planned.length} step${planned.length === 1 ? '' : 's'} in one call.`
        : pausedStep
          ? `Stopped at step ${failedStep}/${planned.length} because the user paused desktop control. `
            + `${done.length} earlier step${done.length === 1 ? '' : 's'} went through.`
          : `Stopped at step ${failedStep}/${planned.length}: ${failure?.message ?? 'unknown error'}. `
          + `${done.length} earlier step${done.length === 1 ? '' : 's'} went through.`
      if (failure === undefined) setFailures(exec, 0)
      else if (pausedStep) {
        setStatus(`批量停在第 ${failedStep} 步：已暂停`)
        presence.action('user', `批量停在第 ${failedStep} 步：主人暂停了电脑控制`)
      } else {
        setFailures(exec, failuresOf(exec) + 1)
        setStatus(`批量中断于第 ${failedStep} 步：${failure?.message ?? '未知错误'}`)
        presence.action('error', `批量中断于第 ${failedStep} 步：${failure?.message ?? '未知错误'}`)
      }
      if (failure === undefined) setStatus(`批量完成 · ${done.length} 步`)
      if (args?.capture === false) return { summary: [header, ...lines].join('\n') }
      try {
        // 优化 4：没指定 capture 的目标时，沿用这个会话最后一张图的目标（窗口），而不是
        // 每次都回整屏——整屏既贵，又和模型手里的窗口图不是同一个坐标系。
        const lastCapture = captures.get(exec.agent?.id ?? '')
        let followHandle = Number.isInteger(args?.window)
          ? args.window
          : lastCapture?.kind === 'window' && Number.isInteger(lastCapture.handle)
            ? lastCapture.handle
            : undefined
        // S7：菜单、下拉、对话框、确认框都是独立顶层窗口，PrintWindow 截父窗口看不到它们；
        // 收尾前问一次前台，仍是那个窗口才跟，否则回整屏。窗口被这条 sequence 关掉/最小化时
        // 截图会失败，也退回整屏重试一次——别只回一行 "final screenshot failed" 没图。
        if (followHandle !== undefined && !Number.isInteger(args?.window)) {
          try {
            const front = await host.request('foreground', {})
            if (front?.handle !== followHandle) followHandle = undefined
          } catch { followHandle = undefined }
        }
        let shot
        try {
          shot = await captureOnce(exec, followHandle === undefined ? {} : { window: followHandle })
        } catch (error) {
          if (followHandle === undefined) throw error
          shot = await captureOnce(exec, {})
        }
        const summary = [header, ...lines, '', shot.summary].join('\n')
        return shot.image === undefined ? { summary } : { summary, image: shot.image }
      } catch (error) {
        return { summary: [header, ...lines, `(final screenshot failed: ${error?.message ?? 'unknown error'})`].join('\n') }
      }
    },
  }))

  ctx.effect(() => ctx.tools.register({
    name: `${TOOL_PREFIX}look`,
    description: 'Cheapest way to see a window: its UI Automation controls as a text list with paths, falling back to OCR then a picture. Try this before computer_screenshot.',
    parameters: objectSchema({
      window: {
        type: 'integer',
        description: 'Window handle from computer_windows. Defaults to the window captured last, else the foreground window.',
      },
      depth: { type: 'integer', description: 'How deep to walk the tree (default 6).' },
      limit: { type: 'integer', description: 'Maximum controls to list (default 60).' },
      image: {
        type: 'string',
        enum: ['auto', 'always', 'never'],
        description: 'auto (default) screenshots only when the control list is too thin; always forces a picture; never returns text only.',
      },
      ocr: {
        type: 'string',
        enum: ['auto', 'never'],
        description: 'auto (default) tries the OS text recognizer before falling back to a screenshot, which costs far '
          + 'fewer tokens when the window has readable text; never goes straight to the picture.',
      },
    }),
    output: {
      schema: SCREENSHOT_VALUE_SCHEMA,
      render: renderCapture,
    },
    // 会写 captures（"上一张图"的坐标映射）的工具不能并发：两路同时截图时，
    // 哪一张算"上一张"取决于谁后回来，坐标就可能配错图。
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      const mode = ['auto', 'always', 'never'].includes(args?.image) ? args.image : 'auto'
      const ocrMode = args?.ocr === 'never' ? 'never' : 'auto'
      let handle = Number.isInteger(args?.window) ? args.window : undefined
      if (handle === undefined) {
        const capture = captures.get(exec.agent?.id ?? '')
        if (Number.isInteger(capture?.handle)) handle = capture.handle
      }
      if (handle === undefined) {
        const listed = await host.request('windows')
        const activeHandle = listed?.windows?.find((entry) => entry.active === true)?.handle
        const panel = panelHandle()
        // Never inspect our own panel: it is the tool's window, not the user's app.
        handle = activeHandle !== undefined && activeHandle !== panel
          ? activeHandle
          : listed?.windows?.find((entry) => entry.active !== true && entry.handle !== panel)?.handle
      }
      if (!Number.isInteger(handle)) throw new Error('no window to inspect: pass `window` from computer_windows')
      await beginPresence(exec, '正在读取界面…')
      const depth = Number.isInteger(args?.depth) ? Math.min(Math.max(args.depth, 1), 12) : 6
      const limit = Number.isInteger(args?.limit) ? Math.min(Math.max(args.limit, 1), 200) : 60
      let tree
      try {
        tree = await host.request('uitree', { handle, depth, limit: Math.max(limit * 4, 200) })
      } catch (error) {
        if (mode === 'never') throw error
        tree = undefined
      }
      const actionable = tree === undefined ? 0 : actionableCount(tree)
      if (mode !== 'never' && (mode === 'always' || tree === undefined || actionable < settings.uiaMinControls)) {
        const why = mode === 'always'
          ? '按 image:"always" 的要求直接给图'
          : tree === undefined
            ? '这个窗口读不到控件树'
            : `只读到 ${actionable} 个可操作控件（阈值 ${settings.uiaMinControls}）`
        // The cheap rung before the picture: a window with text but no controls
        // (a canvas, a GPU-rendered editor) is exactly what OCR is for, and its
        // result costs a few hundred tokens against a screenshot's ~1.8k.
        if (mode === 'auto' && ocrMode !== 'never') {
          try {
            const text = await readScreenText({ handle })
            const report = formatOcrReport(text, ocrTargetName(text))
            if (report !== undefined && report.count >= settings.ocrFallbackLines) {
              toolRow(`改用 OCR：${why}`)
              return {
                summary: [`改用文字识别：${why}，但这个窗口有可读的文字。`, report.summary].join('\n'),
              }
            }
          } catch { /* no engine, or nothing readable: fall through to the picture */ }
        }
        const shot = await captureOnce(exec, { window: handle })
        const summary = [`改用截图：${why}。`, shot.summary].join('\n')
        return shot.image === undefined ? { summary } : { summary, image: shot.image }
      }
      const title = tree.elements[0]?.name || handle
      const snapshot = rememberUiSnapshot(exec, handle, tree)
      const rows = formatControlTree(tree, limit)
      toolRow(`读取了「${title}」的控件树：${actionable} 个可操作控件`)
      const header = `窗口「${title}」[${handle}]：${tree.count} 个元素，${actionable} 个可操作。`
        + ' 用 computer_ui 的 path 直接操作（invoke/select/toggle/expand/focus/value），不需要截图。'
        + ' 列表里的 @x,y 是物理屏幕像素：要按它们点，就在 computer_click / drag / scroll 上带 space:"screen"（不带的话默认读上一张截图里的图像坐标）。'
        + ` ${snapshotHint(snapshot)}`
      return {
        summary: rows.length === 0
          ? `${header}\n（没列出任何控件：这个窗口只能靠截图，改用 computer_screenshot。）`
          : `${header}\n${rows.join('\n')}`,
      }
    },
  }))

  /**
   * Hand the window back while nothing is happening. A long job wants the corner
   * (it shows the work is still going), but a turn that is mostly thinking does
   * not: `dockIdleMs` releases the window after that long without a tool call and
   * the next call docks it again. Off by default, so the corner keeps its place
   * unless the user asks for this.
   */
  async function releaseIdleDock() {
    if (docked === null) return
    try {
      await undockSelf()
      toolRow('空闲，先把窗口还给你')
    } catch { /* the next tool call docks again anyway */ }
  }

  // The interval is always running and reads `dockIdleMs` on every tick: creating
  // it once at load made the setting one-way — a value added later never took
  // effect, and a value removed kept the "hand the window back" firing instantly.
  const idleTimer = setInterval(() => {
    if (settings.dockIdleMs <= 0 || docked === null || paused || inFlight > 0 || batchDepth > 0) return
    if (Date.now() - lastActivityAt < settings.dockIdleMs) return
    void releaseIdleDock()
  }, 500)
  idleTimer.unref?.()
  /** Stopped when the plugin is disposed, or it keeps calling a dead host. */
  idleTimerHandle = idleTimer

  /**
   * A reload or a restart leaves the docked panel behind whatever window has focus
   * and the overlay process dead, which reads as "the window and the glow are
   * gone". Restore both as soon as this instance comes up, without waiting for the
   * first action of a turn.
   */
  async function restoreDockedPresence() {
    if (docked !== null) return
    const state = await loadDock()
    if (state === null) return
    await dockSelf()
    if (docked === null) return
    try { await presence.start() } catch { /* the next action retries */ }
    if (!presence.available) return
    presence.glowOnly(docked.handle)
    showBanner('已恢复控制面板')
  }

  if (settings.dockWindow) {
    const repair = setTimeout(() => { void restoreDockedPresence().catch(() => { }) }, 1_200)
    repair.unref?.()
  }

  /**
   * Drop stale work images. Thumbnails were written for the card feed, which is
   * hidden while docked, so the row handler that deletes each file never ran and
   * they accumulated (79 MB in a day on this machine). OCR work images are
   * removed on the way out of every call, but a crash mid-read would leave one.
   */
  async function sweepThumbs() {
    try {
      const directory = await captureDirectory()
      const cutoff = Date.now() - 2 * 60 * 60 * 1_000
      for (const entry of await readdir(directory)) {
        if (!entry.startsWith('thumb-') && !entry.startsWith('ocr-')) continue
        const full = path.join(directory, entry)
        try {
          const info = await stat(full)
          if (info.mtimeMs < cutoff) await rm(full, { force: true })
        } catch { /* a file another process is showing right now */ }
      }
    } catch { /* the sweep is housekeeping only */ }
  }

  const sweep = setTimeout(() => { void sweepThumbs() }, 4_000)
  sweep.unref?.()
}
