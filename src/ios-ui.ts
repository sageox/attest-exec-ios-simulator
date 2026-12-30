/**
 * The ios-ui executor: one UI action at a time on the simulator the session
 * was provisioned on (tap, type, wait, swipe, launch), each followed by a
 * screenshot, so a scenario's report has one row and one picture per action.
 *
 * Attest bundles this module alone, so all runtime imports are Node built-ins.
 * App lifecycle and screenshots go through Apple's `xcrun simctl`; touch,
 * keyboard and the accessibility tree go through AXe (`brew install
 * cameroncooke/axe/axe`).
 */
import { spawn } from 'node:child_process'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export type Target = ({ id: string } | { label: string } | { value: string }) & { elementType?: string }
export type UiElement = {
  id: string | null
  label: string | null
  value: string | null
  type: string | null
  frame: { x: number; y: number; width: number; height: number } | null
}
export type SwipeDirection = 'up' | 'down' | 'left' | 'right'
export type Key = 'return' | 'delete'

/** What a driver verb may ask for. `label` is the report row's title. */
export type ActionPayloads = {
  evidencePrivacy: { enabled: boolean }
  launch: { clearState: boolean; ready?: Target; timeoutMs?: number }
  terminate: Record<string, never>
  tap: { target: Target; timeoutMs: number; ready?: Target }
  /** `text`, or `secret`: the NAME of a credential the app registered. */
  type: { target: Target | null; text: string | null; secret: string | null; timeoutMs: number }
  swipe: { direction: SwipeDirection; until: Target | null }
  pressKey: { key: Key }
  waitFor: { target: Target; state: 'visible' | 'gone'; timeoutMs: number }
  screenshot: object
  describe: Record<string, never>
  /** Facts about the run a verb needs, such as the dev server to connect to. */
  environment: Record<string, never>
}
export type ActionKind = keyof ActionPayloads

type AppConfig = {
  display?: 'inner' | 'outer' | null
  launchArgs?: string[]
  appId: string
  /** Where a clean install's dev client finds its JS bundle, or null for a build that embeds one. */
  devServerUrl: string | null
  /** Names of host environment variables a `type` action may send by name. */
  secretNames: string[]
}
type Config = AppConfig & { axeBin: string; xcrunBin: string }
type Resources = { readonly env: Readonly<Record<string, string>> }
type Action = { executor: string; kind: string; payload: Record<string, unknown> }
type EvidenceRef = { kind: string; path: string; label?: string }
type Outcome = {
  status: 'completed' | 'failed' | 'timeout'
  raw: Record<string, unknown>
  evidence: EvidenceRef[]
  diagnostics: { severity: 'error'; code: string; message: string }[]
  subAction: { label: string; failureMessage?: string }
}

export type CommandResult = { code: number | null; stdout: string; stderr: string; timedOut: boolean }
export type RunCommand = (command: string, args: string[], opts: { timeoutMs: number; stdin?: string }) => Promise<CommandResult>

// Kebab-case: Attest rejects a diagnostic code that is not a dotted/kebab identifier.
type FailureCode = 'timeout' | 'element-not-found' | 'ambiguous-element' | 'command-failed' | 'invalid-request' | 'secret-not-allowed'
export class ActionError extends Error {
  readonly code: FailureCode
  constructor(code: FailureCode, message: string) {
    super(message)
    this.code = code
  }
}

// Only locally constructed, value-free messages can cross the privacy boundary.
class PrivateDiagnostic extends ActionError {}

// Budgets per tool call. Install copies a ~150 MB debug app and can take a
// minute on a cold disk; the rest are local IPC that answers in seconds unless
// the simulator itself is wedged.
const INSTALL_TIMEOUT_MS = 120_000
const LIFECYCLE_TIMEOUT_MS = 30_000
const CAPTURE_TIMEOUT_MS = 15_000
// AXe returns at once when it can; this covers its own element polling plus
// process start-up (it loads the simulator frameworks on every invocation).
const AXE_OVERHEAD_MS = 15_000
// A scroll-until that has not found its element after this many swipes is
// looking at the wrong list; AXe's own default is 10.
const MAX_SWIPES = 15
const SWIPE_STEP_MS = 2_000
// Roughly 20 ms per character on AXe's HID path; 100 ms keeps generous headroom.
const TYPE_MS_PER_CHAR = 100
// Typed text is a credential or a short field value, never a document.
export const MAX_TYPED_CHARS = 256
// AXe's key-sequence takes at most 100 keycodes per call.
const KEYS_PER_SEQUENCE = 100
// How often a wait re-reads the accessibility tree. One read costs ~150 ms
// through AXe, so polling faster only queues reads behind each other.
const WAIT_POLL_MS = 250
// How long a field gets to show what was typed. AXe returns once the keys are
// sent (iOS takes ~6 ms a character), so the value can lag by a few hundred ms.
const TYPE_SETTLE_MS = 2_000
// The keyboard animates in after the tap; keys sent during that drop.
const FOCUS_SETTLE_MS = 500
// The slow retype ends a piece after each symbol and pauses: iOS dropped every
// key after "+" or "@" (the characters that switch keyboard layers) on a busy,
// freshly booted simulator. Capped so one field cannot take minutes.
const MAX_SLOW_PIECES = 8
const SLOW_PIECE_PAUSE_MS = 300
// HID usage codes (USB HID Usage Tables, Keyboard page).
const KEY_CODES: Record<Key, string> = { return: '40', delete: '42' }
// iOS reports a secure field's value as one bullet per character.
const SECURE_VALUE_RE = /^[•●]+$/
const TEXT_INPUT_TYPES = new Set(['TextField', 'SecureTextField', 'TextView', 'SearchField'])
/** Actions that change the app; each is followed by a screenshot. */
const DRIVE_ACTIONS = new Set<string>(['launch', 'terminate', 'tap', 'type', 'swipe', 'pressKey'])
const KINDS = new Set<string>(['evidencePrivacy', 'launch', 'terminate', 'tap', 'type', 'swipe', 'pressKey', 'waitFor', 'screenshot', 'describe', 'environment'])

export function describeTarget(target: Target): string {
  if ('id' in target) return `id "${target.id}"`
  if ('label' in target) return `label "${target.label}"`
  return `value "${target.value}"`
}

/** Splits text after each non-alphanumeric character, merging the tail so
 *  there are at most MAX_SLOW_PIECES pieces. */
export function slowPieces(text: string): string[] {
  const pieces = text.match(/[A-Za-z0-9]*(?:[^A-Za-z0-9]|$)/g)?.filter((p) => p !== '') ?? [text]
  if (pieces.length <= MAX_SLOW_PIECES) return pieces
  return [...pieces.slice(0, MAX_SLOW_PIECES - 1), pieces.slice(MAX_SLOW_PIECES - 1).join('')]
}

/** The tools run with a short allowlist of the host environment: neither the
 *  fixture credentials nor any token belongs in simctl's or AXe's process. */
export function childEnv(source: Record<string, string | undefined> = process.env): Record<string, string> {
  const env: Record<string, string> = {}
  for (const name of ['PATH', 'HOME', 'TMPDIR', 'USER', 'LOGNAME', 'LANG', 'DEVELOPER_DIR']) {
    const value = source[name]
    if (value !== undefined) env[name] = value
  }
  return env
}

/** Runs a tool in its own process group, so a timeout also stops what it started. */
const runCommand: RunCommand = (command, args, opts) =>
  new Promise((resolve) => {
    let stdout = ''
    let stderr = ''
    let timedOut = false
    let settled = false
    // The app's typings make NODE_ENV a required key of ProcessEnv; the tools do not need it.
    const child = spawn(command, args, { detached: true, env: childEnv() as NodeJS.ProcessEnv, stdio: [opts.stdin === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'] })
    const kill = () => {
      timedOut = true
      try {
        if (child.pid) process.kill(-child.pid, 'SIGKILL')
      } catch {
        child.kill('SIGKILL')
      }
    }
    const watchdog = setTimeout(kill, opts.timeoutMs)
    const finish = (code: number | null) => {
      if (settled) return
      settled = true
      clearTimeout(watchdog)
      resolve({ code, stdout, stderr, timedOut })
    }
    child.stdout?.on('data', (chunk: Buffer) => { stdout += chunk.toString() })
    child.stderr?.on('data', (chunk: Buffer) => { stderr += chunk.toString() })
    child.on('error', (error) => {
      stderr += `could not start ${command}: ${error.message}`
      finish(null)
    })
    child.on('close', finish)
    if (opts.stdin !== undefined) child.stdin?.end(opts.stdin)
  })

type AxeEnvelope = { didError: boolean; error?: { code: string; message: string }; data?: { result?: unknown } }
type AxeNode = {
  AXUniqueId?: string | null
  AXLabel?: string | null
  AXValue?: string | null
  type?: string | null
  frame?: UiElement['frame']
  children?: AxeNode[]
}

export function flattenAxeTree(nodes: readonly AxeNode[]): UiElement[] {
  const out: UiElement[] = []
  const walk = (node: AxeNode) => {
    out.push({ id: node.AXUniqueId ?? null, label: node.AXLabel ?? null, value: node.AXValue ?? null, type: node.type ?? null, frame: node.frame ?? null })
    for (const child of node.children ?? []) walk(child)
  }
  for (const node of nodes) walk(node)
  return out
}

function matches(element: UiElement, target: Target): boolean {
  const hit = 'id' in target ? element.id === target.id : 'label' in target ? element.label === target.label : element.value === target.value
  if (!hit) return false
  if (target.elementType && element.type !== target.elementType) return false
  // A zero-size frame is an element the user cannot see (collapsed, offscreen).
  return element.frame === null || (element.frame.width > 0 && element.frame.height > 0)
}

function fieldHolds(value: string | null, text: string): boolean {
  if (value === text) return true
  return value !== null && value.length === text.length && SECURE_VALUE_RE.test(value)
}

/**
 * One backend instance controls one device. Methods complete after delivering
 * input or throw. The shared executor owns ordering, waits, privacy and evidence.
 * A backend must refuse a clean launch unless its device is disposable.
 */
export interface IosUiBackend {
  launch(clearState: boolean): Promise<void>
  terminate(): Promise<void>
  describe(timeoutMs?: number): Promise<UiElement[]>
  tap(target: Target, timeoutMs: number): Promise<void>
  sendKeys(text: string, focusId?: string): Promise<void>
  clearField(count: number, focusId?: string): Promise<void>
  swipe(direction: SwipeDirection, until: Target | null): Promise<void>
  pressKey(key: Key): Promise<void>
  screenshot(): Promise<Uint8Array>
}

export function simulatorBackend(deps: {
  config: Config
  udid: string
  disposable?: boolean
  artifactsDir: string
  run: RunCommand
}): IosUiBackend {
  const { config, udid, run } = deps
  /** A copy of the installed app, kept for the session so a clean install can put it back. */
  let appCopy: string | null = null

  async function simctl(args: string[], timeoutMs: number, what: string): Promise<CommandResult> {
    const result = await run(config.xcrunBin, ['simctl', ...args], { timeoutMs })
    if (result.timedOut) throw new ActionError('timeout', `${what} did not finish within ${timeoutMs}ms`)
    if (result.code !== 0) throw new ActionError('command-failed', `${what} failed (exit ${result.code}): ${result.stderr.trim().slice(0, 300)}`)
    return result
  }

  async function runAxe(args: string[], timeoutMs: number, what: string, stdin?: string): Promise<unknown> {
    const result = await run(config.axeBin, ['--output', 'json', ...args, '--udid', udid], { timeoutMs, stdin })
    if (result.timedOut) throw new ActionError('timeout', `${what} did not finish within ${timeoutMs}ms`)
    let envelope: AxeEnvelope
    try {
      envelope = JSON.parse(result.stdout) as AxeEnvelope
    } catch {
      throw new ActionError('command-failed', `${what}: axe printed no JSON (exit ${result.code}): ${result.stderr.trim().slice(0, 300)}`)
    }
    if (envelope.didError) {
      const code = envelope.error?.code
      const message = `${what}: ${envelope.error?.message ?? 'axe reported an error'}`
      // AXe's own codes are camelCase.
      if (code === 'elementNotFound') throw new ActionError('element-not-found', message)
      if (code === 'ambiguousElement') throw new ActionError('ambiguous-element', message)
      if (code === 'timeout') throw new ActionError('timeout', message)
      throw new ActionError('command-failed', `${message} (${code ?? 'no code'})`)
    }
    return envelope.data?.result
  }

  // Resolve once per session. AXe rejects a stale ID/UUID if the device
  // folds or restarts. Never follow the newly active screen mid-action.
  let pinned: string[] | undefined
  async function screenFlags(): Promise<string[]> {
    if (!config.display) return []
    if (pinned) return pinned
    const info = await runAxe(['displays'], AXE_OVERHEAD_MS, 'inspect displays') as {
      activeScreen?: { id: number; uuid: string; role: string; state: string }
    } | undefined
    const screen = info?.activeScreen
    if (!screen || screen.role !== config.display || screen.state !== 'on' ||
        !Number.isInteger(screen.id) || typeof screen.uuid !== 'string' || !screen.uuid) {
      throw new ActionError('command-failed', `The requested ${config.display} display is not active`)
    }
    pinned = ['--screen-id', String(screen.id), '--screen-uuid', screen.uuid]
    return pinned
  }

  async function axe(args: string[], timeoutMs: number, what: string, stdin?: string): Promise<unknown> {
    if (!config.display) return runAxe(args, timeoutMs, what, stdin)
    return runAxe([...args, '--input-mode', 'selected', ...await screenFlags()], timeoutMs, what, stdin)
  }

  function selector(target: Target, prefix = ''): string[] {
    const withType = (flag: string[]) => (target.elementType && prefix === '' ? [...flag, '--element-type', target.elementType] : flag)
    if ('id' in target) return withType([`--${prefix}id`, target.id])
    if ('label' in target) return withType([`--${prefix}label`, target.label])
    // AXe's scroll-until finds elements by id or label only.
    if (prefix !== '') throw new ActionError('invalid-request', 'swipe until needs an id or label target, not a value')
    return withType(['--value', target.value])
  }

  async function describe(timeoutMs = AXE_OVERHEAD_MS): Promise<UiElement[]> {
    // Selected reads do not accept --minimal-keys.
    const args = config.display ? ['describe-ui'] : ['describe-ui', '--minimal-keys']
    const tree = await axe(args, Math.min(timeoutMs, AXE_OVERHEAD_MS), 'describe-ui')
    if (!Array.isArray(tree)) throw new ActionError('command-failed', 'describe-ui returned no element list')
    return flattenAxeTree(tree as AxeNode[])
  }

  async function tap(target: Target, timeoutMs: number) {
    // AXe polls for the element itself; --wait-timeout is in seconds.
    const waitSeconds = Math.max(1, Math.ceil(timeoutMs / 1000))
    await axe(['tap', ...selector(target), '--wait-timeout', String(waitSeconds)], timeoutMs + AXE_OVERHEAD_MS, `tap ${describeTarget(target)}`)
  }

  function focusFlags(focusId?: string): string[] {
    if (!config.display) return []
    if (!focusId) throw new ActionError('invalid-request', 'Selected typing needs a text field ID')
    return ['--focus-id', focusId]
  }

  async function sendKeys(text: string, focusId?: string) {
    await axe(['type', '--stdin', ...focusFlags(focusId)], AXE_OVERHEAD_MS + text.length * TYPE_MS_PER_CHAR, 'type', text)
  }

  async function clearField(count: number, focusId?: string) {
    // Typed text is capped at MAX_TYPED_CHARS; a longer field was not filled here.
    let left = Math.min(count, MAX_TYPED_CHARS)
    while (left > 0) {
      const n = Math.min(left, KEYS_PER_SEQUENCE)
      const keycodes = Array.from({ length: n }, () => KEY_CODES.delete).join(',')
      // 20 ms between keys: AXe's 100 ms default would spend 10 s on a long field.
      await axe(['key-sequence', '--keycodes', keycodes, '--delay', '0.02', ...focusFlags(focusId)], AXE_OVERHEAD_MS, 'clear field')
      left -= n
    }
  }

  async function terminate() {
    const result = await run(config.xcrunBin, ['simctl', 'terminate', udid, config.appId], { timeoutMs: LIFECYCLE_TIMEOUT_MS })
    if (result.timedOut) throw new ActionError('timeout', `terminate ${config.appId} did not finish`)
    // Not running is the state we wanted; only a timeout is a real failure.
  }

  async function launch(clearState: boolean) {
    if (clearState && !deps.disposable) throw new ActionError('invalid-request', 'clean installs require a matching disposable simulator name and UDID')
    if (config.display) await screenFlags()
    await terminate()
    if (clearState) {
      if (!deps.artifactsDir) throw new ActionError('invalid-request', 'a clean install needs a provisioned session')
      // Uninstalling deletes the only copy of the app on the simulator, so keep
      // one for the session first. `cp -c` clones on APFS: no 150 MB copy.
      if (!appCopy) {
        const installed = (await simctl(['get_app_container', udid, config.appId, 'app'], LIFECYCLE_TIMEOUT_MS, `locating ${config.appId}`)).stdout.trim()
        const keep = join(deps.artifactsDir, '..', '..', 'installed-app')
        rmSync(keep, { recursive: true, force: true })
        mkdirSync(keep, { recursive: true })
        const copied = await run('cp', ['-Rc', installed, keep], { timeoutMs: INSTALL_TIMEOUT_MS })
        if (copied.timedOut || copied.code !== 0) throw new ActionError('command-failed', `could not keep a copy of ${config.appId}: ${copied.stderr.trim().slice(0, 300)}`)
        appCopy = join(keep, installed.split('/').pop() ?? '')
      }
      // Uninstalling removes the data container but NOT keychain items, which
      // is where the app keeps its session; reset the keychain too, or a
      // "fresh install" silently starts signed in.
      const removed = await run(config.xcrunBin, ['simctl', 'uninstall', udid, config.appId], { timeoutMs: LIFECYCLE_TIMEOUT_MS })
      if (removed.timedOut) throw new ActionError('timeout', `uninstall ${config.appId} did not finish within ${LIFECYCLE_TIMEOUT_MS}ms`)
      // uninstall's exit code does not distinguish "removed" from "was not
      // installed", so check the outcome: if the app still has a container,
      // installing now would keep its old data and the clean install would be a lie.
      const container = await run(config.xcrunBin, ['simctl', 'get_app_container', udid, config.appId], { timeoutMs: LIFECYCLE_TIMEOUT_MS })
      if (container.timedOut) throw new ActionError('timeout', `checking ${config.appId} was removed did not finish`)
      if (container.code === 0) throw new ActionError('command-failed', `uninstall ${config.appId} left the app installed`)
      await simctl(['keychain', udid, 'reset'], LIFECYCLE_TIMEOUT_MS, 'keychain reset')
      await simctl(['install', udid, appCopy], INSTALL_TIMEOUT_MS, 'install')
    }
    await simctl(['launch', udid, config.appId, ...(config.launchArgs ?? [])], LIFECYCLE_TIMEOUT_MS, `launch ${config.appId}`)
  }

  async function screenshot(): Promise<Buffer> {
    const file = join(deps.artifactsDir, `.capture-${process.pid}.png`)
    try {
      if (config.display) {
        await runAxe(['screenshot', ...await screenFlags(), '--output', file], CAPTURE_TIMEOUT_MS, 'screenshot')
      } else {
        await simctl(['io', udid, 'screenshot', '--type=png', file], CAPTURE_TIMEOUT_MS, 'screenshot')
      }
      return readFileSync(file)
    } finally {
      rmSync(file, { force: true })
    }
  }

  async function swipe(direction: SwipeDirection, until: Target | null) {
    const args = ['gesture', `scroll-${direction}`]
    if (config.display && until) {
      // Selected gestures cannot use AXe's --until flags. Check the pinned
      // tree between individual gestures and stop on any read or input error.
      for (let i = 0; i <= MAX_SWIPES; i++) {
        if ((await describe()).some((e) => matches(e, until))) return
        if (i === MAX_SWIPES) break
        await axe(args, AXE_OVERHEAD_MS, `swipe ${direction}`)
        await new Promise((resolve) => setTimeout(resolve, WAIT_POLL_MS))
      }
      throw new ActionError('element-not-found', 'Scroll target did not appear')
    }
    if (until) args.push(...selector(until, 'until-'), '--max-swipes', String(MAX_SWIPES))
    await axe(args, AXE_OVERHEAD_MS + (until ? MAX_SWIPES * SWIPE_STEP_MS : 0), `swipe ${direction}`)
  }

  async function pressKey(key: Key) {
    await axe(['key', KEY_CODES[key]], AXE_OVERHEAD_MS, `key ${key}`)
  }

  return { launch, terminate, describe, tap, sendKeys, clearField, swipe, pressKey, screenshot }
}

export type IosUiDeps = {
  config: AppConfig
  backend: IosUiBackend
  /** Session directory for mobile evidence, or '' when unprovisioned. */
  artifactsDir: string
  secret: (name: string) => string | undefined
  now?: () => number
  sleep?: (ms: number) => Promise<void>
}

export function createIosUi(deps: IosUiDeps) {
  const { config, backend } = deps
  const now = deps.now ?? Date.now
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)))
  let seq = 0
  let privateScreen = false

  async function waitFor(target: Target, state: 'visible' | 'gone', timeoutMs: number) {
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new ActionError('invalid-request', 'waitFor needs a positive timeout in milliseconds')
    const started = now()
    const deadline = started + timeoutMs
    let lastReadError: string | null = null
    for (;;) {
      const budget = deadline - now()
      if (budget <= 0) break
      // A tree read can fail mid-transition or just after launch; that is "not
      // yet", not a verdict. Only the deadline ends the wait.
      let onScreen: boolean | null = null
      try {
        onScreen = (await backend.describe(budget)).some((e) => matches(e, target))
        lastReadError = null
      } catch (e) {
        lastReadError = e instanceof Error ? e.message : String(e)
      }
      const finished = now()
      if (finished > deadline) break
      if (onScreen !== null && onScreen === (state === 'visible')) return { satisfied: true, waitedMs: finished - started }
      if (finished === deadline) break
      await sleep(Math.min(WAIT_POLL_MS, deadline - finished))
    }
    const why = lastReadError ? ` (last tree read failed: ${lastReadError})` : ''
    throw new ActionError('timeout', `${describeTarget(target)} was not ${state} within ${timeoutMs}ms${why}`)
  }

  async function tapTarget(target: Target, timeoutMs: number) {
    // AXe caps selected-display waits at 30 seconds and an app can still
    // be starting. Poll with read-only requests before issuing a single tap.
    if (config.display && timeoutMs > 10_000) {
      const { waitedMs } = await waitFor(target, 'visible', timeoutMs)
      timeoutMs = Math.min(10_000, Math.max(1, timeoutMs - waitedMs))
    }
    await backend.tap(target, timeoutMs)
  }

  /** Waits for the target field to show `text`. Reports what it last saw as a
   *  length only: the text may be a credential. */
  async function readBack(target: Target, text: string): Promise<{ ok: boolean; shown: number | null; why: string }> {
    const started = now()
    let shown: number | null = null
    let why = 'no tree read finished'
    for (;;) {
      try {
        const tree = await backend.describe()
        // AXe's tree drops the testID of a React Native text field (it shows
        // "TextField" with no id) although tapping by that id works, so when
        // the target is not found, read the one text field on screen. With two
        // or more there is no telling which got the keys, and the check fails.
        const inputs = tree.filter((e) => TEXT_INPUT_TYPES.has(e.type ?? ''))
        const field = tree.find((e) => matches(e, target)) ?? (inputs.length === 1 ? inputs[0] : undefined)
        if (field) {
          if (fieldHolds(field.value, text)) return { ok: true, shown: text.length, why: '' }
          shown = field.value?.length ?? 0
        } else {
          const lengths = inputs.map((e) => e.value?.length ?? 0)
          why = `not in the tree; text field lengths: ${lengths.join(', ') || 'none'}`
        }
      } catch (e) {
        why = privateScreen ? 'tree read failed' : `tree read failed: ${e instanceof Error ? e.message : String(e)}`
      }
      if (now() - started >= TYPE_SETTLE_MS) return { ok: false, shown, why }
      await sleep(WAIT_POLL_MS)
    }
  }

  /** Types into a field and checks the field shows it. AXe sends keys without
   *  reading anything back, and iOS can drop keys, which surfaced as an
   *  "Invalid email" one step later. On a mismatch the field is cleared and
   *  typed once more in pieces: unlike a blind retry, the end state is the same
   *  whichever attempt landed. */
  async function typeInto(target: Target, text: string): Promise<boolean> {
    await sleep(FOCUS_SETTLE_MS)
    const focusId = 'id' in target ? target.id : undefined
    await backend.sendKeys(text, focusId)
    if (text === '') return false
    const first = await readBack(target, text)
    if (first.ok) return false
    await backend.clearField(first.shown ?? text.length, focusId)
    for (const piece of slowPieces(text)) {
      await backend.sendKeys(piece, focusId)
      await sleep(SLOW_PIECE_PAUSE_MS)
    }
    const second = await readBack(target, text)
    if (!second.ok) {
      const shown = second.shown === null ? `could not be read (${second.why})` : `shows ${second.shown} characters`
      const detail = `${shown} after typing ${text.length}, twice`
      if (privateScreen) throw new PrivateDiagnostic('command-failed', `Private field ${detail}`)
      throw new ActionError('command-failed', `${describeTarget(target)} ${detail}`)
    }
    return true
  }

  async function perform(kind: ActionKind, p: Record<string, unknown>): Promise<Record<string, unknown>> {
    switch (kind) {
      case 'evidencePrivacy':
        if (typeof p.enabled !== 'boolean') {
          privateScreen = true
          throw new PrivateDiagnostic('invalid-request', 'Evidence privacy requires a boolean enabled flag')
        }
        privateScreen = p.enabled
        return {}
      case 'launch':
        await backend.launch(p.clearState === true)
        return { launched: true, clearedState: p.clearState === true }
      case 'terminate':
        await backend.terminate()
        return { terminated: true }
      case 'tap':
        await tapTarget(p.target as Target, p.timeoutMs as number)
        return { tapped: true }
      case 'type': {
        const payload = p as ActionPayloads['type']
        let text = payload.text ?? ''
        if (payload.secret !== null && payload.secret !== undefined) {
          privateScreen = true
          const value = config.secretNames.includes(payload.secret) ? deps.secret(payload.secret) : undefined
          if (!value) throw new ActionError('secret-not-allowed', `secret "${payload.secret}" is not one this app registered, or it is not set`)
          text = value
        }
        if (text.length > MAX_TYPED_CHARS) throw new ActionError('invalid-request', `text is longer than ${MAX_TYPED_CHARS} characters`)
        if (config.display && (!payload.target || !('id' in payload.target) || !payload.target.id)) {
          throw new ActionError('invalid-request', 'Selected typing needs a text field ID')
        }
        // The length only in the result: the text may be a credential.
        if (!payload.target) {
          await backend.sendKeys(text)
          return { typedCharacters: text.length }
        }
        await tapTarget(payload.target, payload.timeoutMs)
        return { typedCharacters: text.length, retyped: await typeInto(payload.target, text) }
      }
      case 'swipe':
        await backend.swipe(p.direction as SwipeDirection, (p.until ?? null) as Target | null)
        return { swiped: true }
      case 'pressKey':
        await backend.pressKey(p.key as Key)
        return { pressed: true }
      case 'waitFor':
        return await waitFor(p.target as Target, p.state as 'visible' | 'gone', p.timeoutMs as number)
      case 'screenshot':
        return {}
      case 'describe':
        if (privateScreen) throw new PrivateDiagnostic('invalid-request', 'Accessibility output suppressed on a private screen')
        return { elements: await backend.describe() }
      case 'environment':
        return { devServerUrl: config.devServerUrl, appId: config.appId, display: config.display ?? null }
    }
  }

  async function executeOne(action: Action): Promise<Outcome> {
    const { label: givenLabel, ...payload } = action.payload as Record<string, unknown> & { label?: unknown }
    const label = typeof givenLabel === 'string' && givenLabel !== '' ? givenLabel : `${action.kind} on the simulator`
    const refuse = (message: string): Outcome => ({
      status: 'failed',
      raw: { error: { code: 'invalid-request', message } },
      evidence: [],
      diagnostics: [{ severity: 'error', code: 'mobile.ios-ui.not-run', message }],
      subAction: { label, failureMessage: message },
    })
    if (!KINDS.has(action.kind)) return refuse(`the ios-ui executor has no "${action.kind}" action`)
    const kind = action.kind as ActionKind
    if (kind !== 'environment' && !deps.artifactsDir) {
      return refuse('this session was not provisioned on a simulator')
    }

    let raw: Record<string, unknown> = {}
    let status: Outcome['status'] = 'completed'
    let failure: { code: string; message: string } | null = null
    try {
      const ready = kind === 'launch' || kind === 'tap' ? payload.ready as Target | undefined : undefined
      const timeoutMs = payload.timeoutMs ?? 10_000
      if (ready && (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs <= 0)) {
        throw new ActionError('invalid-request', 'ready needs a positive timeout in milliseconds')
      }
      raw = await perform(kind, payload)
      // A launch can return on the splash screen, and a tap before navigation.
      // Wait for the destination before capturing this action's evidence.
      if (ready) await waitFor(ready, 'visible', timeoutMs as number)
    } catch (e) {
      const error = e instanceof ActionError ? e : new ActionError('command-failed', e instanceof Error ? e.message : String(e))
      // Backend errors may include typed input or the contents of the screen.
      const message = privateScreen && !(error instanceof PrivateDiagnostic)
        ? `${kind} failed on a private screen (${error.code})`
        : error.message
      failure = { code: error.code, message }
      status = error.code === 'timeout' ? 'timeout' : 'failed'
    }

    const evidence: EvidenceRef[] = []
    // Every drive action and every failure is followed by a picture of the
    // screen; on failure it is the screen the app was actually on.
    if (privateScreen && kind === 'screenshot') {
      failure = { code: 'private-screen', message: 'Screenshot suppressed while account details may be visible' }
      status = 'failed'
    }
    if (!privateScreen && (kind === 'screenshot' || DRIVE_ACTIONS.has(kind) || status !== 'completed')) {
      try {
        mkdirSync(deps.artifactsDir, { recursive: true })
        seq += 1
        const name = `${String(seq).padStart(3, '0')}-${kind}.png`
        writeFileSync(join(deps.artifactsDir, name), await backend.screenshot())
        evidence.push({ kind: 'screenshot', path: `mobile/${name}`, label: `after: ${label}` })
      } catch (e) {
        // A pinned display promises matching evidence. Do not report a
        // successful action if the display changed before capture.
        if ((kind === 'screenshot' || config.display) && status === 'completed') {
          status = 'failed'
          failure = { code: 'command-failed', message: e instanceof Error ? e.message : String(e) }
        }
      }
    }
    return {
      status,
      raw: { ...raw, error: failure, screenshotStored: evidence.length > 0 },
      evidence,
      diagnostics: failure ? [{ severity: 'error', code: `mobile.ios-ui.${failure.code}`, message: failure.message }] : [],
      subAction: { label, ...(failure ? { failureMessage: failure.message } : {}) },
    }
  }
  // One device, one action at a time: interleaved actions would make the
  // screenshots lie about which action they follow.
  let queue: Promise<unknown> = Promise.resolve()
  return {
    id: 'ios-ui',
    execute(action: Action): Promise<Outcome> {
      const result = queue.then(() => executeOne(action))
      queue = result.catch(() => undefined)
      return result
    },
  }
}

/** The factory Attest loads into the session bundle. */
export const createIosUiExecutor = (config: Config, resources: Resources) => {
  const udid = resources.env.ATTEST_IOS_UDID ?? ''
  const artifactsDir = resources.env.ATTEST_IOS_ARTIFACTS_DIR ?? ''
  const backend = simulatorBackend({
    config, udid, artifactsDir, run: runCommand,
    disposable: /^Attest Actions [0-9a-f-]{36}$/i.test(resources.env.ATTEST_IOS_DEVICE_NAME ?? '')
      && udid === process.env.ATTEST_ACTIONS_DISPOSABLE_UDID,
  })
  return createIosUi({
    config, backend, artifactsDir: udid ? artifactsDir : '',
    secret: (name) => process.env[name],
  })
}
