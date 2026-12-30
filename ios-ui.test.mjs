// Unit tests for the ios-ui executor against stand-in `xcrun` and `axe`: they
// hold what each action sends to the tools and what it reports back. They do
// not show that a scenario passes on a real simulator.
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, it } from 'node:test'

import { MAX_TYPED_CHARS, childEnv, createIosUi, simulatorBackend, slowPieces } from './src/ios-ui.ts'

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47])
const CONFIG = { appId: 'com.example.app', axeBin: 'axe', xcrunBin: 'xcrun', devServerUrl: 'http://127.0.0.1:8082', secretNames: ['EMAIL', 'PASSWORD'] }
const FIELD = { id: 'example-email' }
const EMAIL = 'person+qa@test.sample.io'
const ok = (stdout = '') => ({ code: 0, stdout, stderr: '', timedOut: false })
const axeOk = (result = null) => ok(JSON.stringify({ didError: false, data: { result } }))
const axeError = (code, message) => ok(JSON.stringify({ didError: true, error: { code, message } }))
const node = (id, extra = {}) => ({ AXUniqueId: id, AXLabel: null, AXValue: null, type: 'Button', frame: { x: 0, y: 0, width: 10, height: 10 }, ...extra })

const roots = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })

/**
 * A simulator with one text field. `xcrun simctl` and `axe` calls are logged
 * as short strings; `handlers` override a call by its first word(s).
 */
function simulator(opts = {}) {
  const root = mkdtempSync(join(tmpdir(), 'ios-ui-test-'))
  roots.push(root)
  const artifactsDir = join(root, 'artifacts', 'mobile')
  const calls = []
  const drops = [...(opts.dropAfter ?? [])]
  let value = ''
  let t = 0
  const tree = opts.tree ?? (() => [node(opts.fieldId === undefined ? FIELD.id : opts.fieldId, { type: 'TextField', AXValue: opts.secure ? '•'.repeat(value.length) : value })])
  const run = async (command, args, { stdin, timeoutMs } = {}) => {
    if (command === 'cp') return (calls.push('cp'), ok())
    if (command === 'xcrun') {
      const [, sub, ...rest] = args
      const name = sub === 'io' ? 'screenshot' : sub === 'keychain' ? 'keychain reset' : sub === 'get_app_container' && rest[2] === 'app' ? 'locate app' : sub
      calls.push(name)
      const custom = opts.handlers?.[name]?.()
      if (custom) return custom
      if (name === 'screenshot') writeFileSync(rest.at(-1), PNG)
      if (name === 'locate app') return ok('/sim/Bundle/Example.app\n')
      // No container after uninstall: the app is really gone.
      if (name === 'get_app_container') return { code: 2, stdout: '', stderr: 'No such file or directory', timedOut: false }
      return ok()
    }
    const sub = args[2]
    if (sub === 'describe-ui') {
      t += opts.readMs ?? 0
      opts.budgets?.push(timeoutMs)
    }
    const custom = opts.handlers?.[sub]?.(args)
    if (custom) return custom
    if (sub === 'describe-ui') return axeOk(tree())
    if (sub === 'type') {
      calls.push(`type ${stdin.length}`)
      const keep = drops.shift()
      value += keep === undefined ? stdin : stdin.slice(0, keep)
    } else if (sub === 'key-sequence') {
      const count = args[args.indexOf('--keycodes') + 1].split(',').length
      calls.push(`clear ${count}`)
      value = value.slice(0, Math.max(0, value.length - count))
    } else calls.push(sub === 'gesture' ? args[3] : sub)
    return axeOk()
  }
  const config = { ...CONFIG, display: opts.display }
  const backend = simulatorBackend({ config, udid: 'UDID-1', disposable: opts.disposable ?? true, artifactsDir, run })
  const ui = createIosUi({
    config, backend, artifactsDir: opts.unprovisioned ? '' : artifactsDir,
    secret: (name) => ({ EMAIL, PASSWORD: 'hunter22' })[name],
    // A clock that advances only when the code under test sleeps.
    now: () => t, sleep: async (ms) => void (t += ms),
  })
  const act = (kind, payload = {}) => ui.execute({ executor: 'ios-ui', kind, payload })
  return { act, calls, artifactsDir, pictures: () => (existsSync(artifactsDir) ? readdirSync(artifactsDir).filter((name) => name.endsWith('.png')) : []) }
}

it('serializes backend input through capture so each row shows its own screen', async () => {
  const artifactsDir = mkdtempSync(join(tmpdir(), 'ios-backend-test-'))
  roots.push(artifactsDir)
  let screen = 'initial'
  const backend = {
    async tap(target) { screen = target.id },
    async describe() { return [{ id: screen, frame: null }] },
    async screenshot() { return Buffer.from(screen) },
  }
  const ui = createIosUi({ backend, artifactsDir, config: CONFIG, secret: () => undefined })
  const tap = (id) => ui.execute({
    executor: 'ios-ui',
    kind: 'tap',
    payload: { target: { id }, ready: { id }, timeoutMs: 1000 },
  })
  const rows = await Promise.all([tap('first'), tap('second')])
  assert.deepEqual(rows.map((row) => row.status), ['completed', 'completed'])
  assert.equal(readFileSync(join(artifactsDir, '001-tap.png'), 'utf8'), 'first')
  assert.equal(readFileSync(join(artifactsDir, '002-tap.png'), 'utf8'), 'second')
})

describe('selected displays', () => {
  const inner = { id: 3, uuid: 'inner-uuid', role: 'inner', state: 'on' }
  it('pins one identity across input, readiness and the tap screenshot', async () => {
    const invoked = []
    let resolutions = 0
    const record = (args) => { invoked.push(args) }
    const sim = simulator({ display: 'inner', handlers: {
      displays: () => { resolutions++; return axeOk({ activeScreen: inner }) },
      tap: record,
      'describe-ui': record,
      screenshot: (args) => {
        record(args)
        writeFileSync(args[args.lastIndexOf('--output') + 1], PNG)
        return axeOk()
      },
    } })
    const result = await sim.act('tap', { target: FIELD, ready: FIELD, timeoutMs: 1000 })
    assert.equal(result.status, 'completed')
    assert.equal(resolutions, 1)
    assert.deepEqual(invoked.map((args) => args[2]), ['tap', 'describe-ui', 'screenshot'])
    for (const args of invoked) {
      assert.equal(args[args.indexOf('--screen-id') + 1], '3')
      assert.equal(args[args.indexOf('--screen-uuid') + 1], inner.uuid)
      assert.equal(args.includes('--input-mode'), args[2] !== 'screenshot')
      assert.ok(!args.includes('--minimal-keys'))
    }
    assert.equal(result.evidence[0].path, 'mobile/001-tap.png')
  })

  it('waits through startup before sending a single selected tap with a bounded timeout', async () => {
    let reads = 0
    const taps = []
    const sim = simulator({ display: 'inner', handlers: {
      displays: () => axeOk({ activeScreen: inner }),
      'describe-ui': () => ++reads === 1 ? axeError('observationFailed', 'launching') : axeOk([node(FIELD.id)]),
      tap: (args) => { taps.push(args[args.indexOf('--wait-timeout') + 1]) },
      screenshot: (args) => {
        writeFileSync(args[args.lastIndexOf('--output') + 1], PNG)
        return axeOk()
      },
    } })
    const result = await sim.act('tap', { target: FIELD, timeoutMs: 180_000 })
    assert.equal(result.status, 'completed')
    assert.equal(reads, 2)
    assert.deepEqual(taps, ['10'])
  })

  it('requires the field ID and pins it on every selected keyboard operation', async () => {
    const keys = []
    const record = (args) => { keys.push(args[args.indexOf('--focus-id') + 1]) }
    const sim = simulator({ display: 'inner', dropAfter: [1], handlers: {
      displays: () => axeOk({ activeScreen: inner }),
      type: record,
      'key-sequence': record,
    } })
    const bad = await sim.act('type', { target: { label: 'Email' }, secret: 'EMAIL', timeoutMs: 1000 })
    assert.equal(bad.status, 'failed')
    assert.deepEqual(sim.calls, [])
    const result = await sim.act('type', { target: FIELD, secret: 'EMAIL', timeoutMs: 1000 })
    assert.equal(result.status, 'completed')
    assert.ok(keys.length >= 3)
    assert.ok(keys.every((id) => id === FIELD.id))
    assert.deepEqual(sim.pictures(), [])
  })

  it('checks the selected screen between gestures without using legacy scroll flags', async () => {
    const gestures = []
    const sim = simulator({ display: 'inner', handlers: {
      displays: () => axeOk({ activeScreen: inner }),
      'describe-ui': () => axeOk(gestures.length ? [node(FIELD.id)] : []),
      gesture: (args) => { gestures.push(args) },
      screenshot: (args) => {
        writeFileSync(args[args.lastIndexOf('--output') + 1], PNG)
        return axeOk()
      },
    } })
    const result = await sim.act('swipe', { direction: 'up', until: FIELD })
    assert.equal(result.status, 'completed')
    assert.equal(gestures.length, 1)
    assert.ok(!gestures[0].includes('--until-id'))
    assert.ok(gestures[0].includes(inner.uuid))
  })

  it('refuses a wrong screen before sending input or resetting an app', async () => {
    const sim = simulator({ display: 'outer', handlers: { displays: () => axeOk({ activeScreen: inner }) } })
    assert.equal((await sim.act('launch', { clearState: true })).status, 'failed')
    assert.equal((await sim.act('tap', { target: FIELD, timeoutMs: 500 })).status, 'failed')
    assert.deepEqual(sim.calls, [])
    assert.deepEqual(sim.pictures(), [])
  })

  it('reports a fold between tap and capture without a fallback or replay', async () => {
    const sim = simulator({ display: 'inner', handlers: {
      displays: () => axeOk({ activeScreen: inner }),
      screenshot: () => axeError('screenChanged', 'selected screen changed'),
    } })
    const result = await sim.act('tap', { target: FIELD, timeoutMs: 500 })
    assert.equal(result.status, 'failed')
    assert.match(result.raw.error.message, /selected screen changed/)
    assert.deepEqual(result.evidence, [])
    assert.deepEqual(sim.calls, ['tap'])
  })
})

describe('ios-ui actions', () => {
  it('taps and keeps a picture of the screen it left behind, titled by the label', async () => {
    const sim = simulator()
    const res = await sim.act('tap', { target: { id: 'example-submit' }, timeoutMs: 1000, label: 'Submit the sign-in form' })
    assert.equal(res.status, 'completed')
    assert.deepEqual(sim.calls, ['tap', 'screenshot'])
    assert.deepEqual(res.evidence, [{ kind: 'screenshot', path: 'mobile/001-tap.png', label: 'after: Submit the sign-in form' }])
    assert.deepEqual(sim.pictures(), ['001-tap.png'])
    assert.equal(res.subAction.label, 'Submit the sign-in form')
  })

  it('waits for the destination before taking tap evidence and never repeats the tap', async () => {
    const frames = [[], [node('destination')]]
    const sim = simulator({ tree: () => frames.shift() })
    const result = await sim.act('tap', { target: FIELD, ready: { id: 'destination' }, timeoutMs: 1000 })
    assert.equal(result.status, 'completed')
    assert.equal(frames.length, 0)
    assert.deepEqual(sim.calls, ['tap', 'screenshot'])
    const missing = await sim.act('tap', { target: FIELD, ready: { id: 'absent' }, timeoutMs: 500 })
    assert.equal(missing.status, 'timeout')
    assert.equal(missing.evidence[0].path, 'mobile/002-tap.png')
  })

  it('reports a missing element with a kebab-case code Attest accepts, and a picture of the actual screen', async () => {
    const sim = simulator({ handlers: { tap: () => axeError('elementNotFound', 'No accessibility element matched --id example-submit') } })
    const res = await sim.act('tap', { target: { id: 'example-submit' }, timeoutMs: 1000 })
    assert.equal(res.status, 'failed')
    assert.equal(res.raw.error.code, 'element-not-found')
    // Attest rejects an envelope whose diagnostic code is not a dotted/kebab identifier.
    for (const diagnostic of res.diagnostics) assert.match(diagnostic.code, /^[a-z][a-z0-9]*(?:[.-][a-z0-9]+)*$/)
    assert.equal(res.evidence.length, 1)
    assert.match(res.subAction.failureMessage, /No accessibility element matched/)
  })

  it('rejects a matching destination returned after the deadline and captures the failed tap', async () => {
    const budgets = []
    const frames = [[], [node('destination')]]
    const sim = simulator({ tree: () => frames.shift(), readMs: 150, budgets })
    const result = await sim.act('tap', { target: FIELD, ready: { id: 'destination' }, timeoutMs: 500 })
    assert.equal(result.status, 'timeout')
    assert.deepEqual(budgets, [500, 100])
    assert.deepEqual(sim.calls, ['tap', 'screenshot'])
    assert.equal(result.evidence[0].path, 'mobile/001-tap.png')
  })

  it('times out a wait whose element never appears, after its own deadline', async () => {
    let reads = 0
    const sim = simulator({ tree: () => (reads++, [node('something-else')]) })
    const res = await sim.act('waitFor', { target: { id: 'example-home' }, state: 'visible', timeoutMs: 1000 })
    assert.equal(res.status, 'timeout')
    // No new read starts once the 1 s budget has expired.
    assert.equal(reads, 4)
    assert.equal(res.evidence.length, 1)
  })

  it('satisfies a wait once the element appears, treats zero-size frames as invisible, and takes no picture', async () => {
    const hidden = node('example-home', { frame: { x: 0, y: 0, width: 0, height: 0 } })
    const frames = [[hidden], [hidden], [node('example-home')]]
    const sim = simulator({ tree: () => frames.shift() ?? [] })
    const res = await sim.act('waitFor', { target: { id: 'example-home' }, state: 'visible', timeoutMs: 5000 })
    assert.equal(res.status, 'completed')
    assert.equal(res.raw.waitedMs, 500)
    assert.deepEqual(res.evidence, [])
  })

  it('treats a failed tree read as "not yet" and names the last read error on timeout', async () => {
    const sim = simulator({ handlers: { 'describe-ui': () => ok('not json') } })
    const res = await sim.act('waitFor', { target: { id: 'example-home' }, state: 'visible', timeoutMs: 500 })
    assert.equal(res.status, 'timeout')
    assert.match(res.subAction.failureMessage, /last tree read failed: describe-ui: axe printed no JSON/)
  })

  it('refuses an action outside its vocabulary and a session with no simulator', async () => {
    assert.match((await simulator().act('openUrl', { url: 'x' })).subAction.failureMessage, /has no "openUrl" action/)
    const res = await simulator({ unprovisioned: true }).act('tap', { target: FIELD, timeoutMs: 1000 })
    assert.equal(res.status, 'failed')
    assert.match(res.subAction.failureMessage, /not provisioned on a simulator/)
  })

  it('fails a screenshot step that produced no picture, but not a tap that worked', async () => {
    const broken = { handlers: { screenshot: () => ({ code: 1, stdout: '', stderr: 'no display', timedOut: false }) } }
    const shot = await simulator(broken).act('screenshot', { label: 'Screenshot: sample-sheet' })
    assert.equal(shot.status, 'failed')
    assert.equal(shot.raw.screenshotStored, false)
    const tap = await simulator(broken).act('tap', { target: FIELD, timeoutMs: 1000 })
    assert.equal(tap.status, 'completed')
    assert.equal(tap.raw.screenshotStored, false)
  })
})

describe('typing', () => {
  const typeSecret = (sim, secret = 'EMAIL') => sim.act('type', { target: FIELD, text: null, secret, timeoutMs: 1000 })
  const typed = (sim) => sim.calls.filter((call) => /^(type|clear) /.test(call))

  it('types a secret by name only when the app registered it, and never returns the value', async () => {
    const sim = simulator()
    const refused = await typeSecret(sim, 'HOME')
    assert.equal(refused.raw.error.code, 'secret-not-allowed')
    assert.deepEqual(typed(sim), [])
    const res = await typeSecret(sim)
    assert.equal(res.status, 'completed')
    assert.doesNotMatch(JSON.stringify(res), /test\.sample/)
    assert.deepEqual(res.evidence, [])
    assert.deepEqual((await sim.act('screenshot')).evidence, [])
    assert.deepEqual((await sim.act('tap', { target: FIELD, timeoutMs: 10 })).evidence, [])
    assert.deepEqual(sim.pictures(), [])
    await sim.act('evidencePrivacy', { enabled: false })
    assert.equal((await sim.act('screenshot')).evidence.length, 1)
  })

  it('keeps private input out of backend errors, including a later tree read', async () => {
    const sim = simulator({ handlers: {
      type: () => axeError('timeout', `could not type ${EMAIL}`),
      'describe-ui': () => axeError('failed', `unexpected field ${EMAIL}`),
    } })
    const typed = await typeSecret(sim)
    const wait = await sim.act('waitFor', { target: FIELD, state: 'visible', timeoutMs: 500 })
    for (const result of [typed, wait]) {
      assert.equal(result.status, 'timeout')
      assert.equal(result.raw.error.code, 'timeout')
      assert.ok(!JSON.stringify(result).includes(EMAIL))
    }
    assert.deepEqual(sim.pictures(), [])
  })

  it('keeps a failed private read-back diagnostic free of field values', async () => {
    const sim = simulator({ handlers: { 'describe-ui': () => axeError('failed', EMAIL) } })
    const result = await typeSecret(sim)
    assert.equal(result.status, 'failed')
    assert.match(result.subAction.failureMessage, /tree read failed/)
    assert.ok(!JSON.stringify(result).includes(EMAIL))
    assert.deepEqual(sim.pictures(), [])
  })

  it('requires an explicit boolean to resume evidence after private input', async () => {
    const sim = simulator()
    await typeSecret(sim)
    for (const payload of [{}, { enabled: 'false' }, { enabled: null }]) {
      assert.equal((await sim.act('evidencePrivacy', payload)).status, 'failed')
      assert.equal((await sim.act('screenshot')).status, 'failed')
      assert.equal((await sim.act('describe')).status, 'failed')
    }
    assert.deepEqual(sim.pictures(), [])
  })

  it('suppresses accessibility data while private and still allows internal waits', async () => {
    const sim = simulator()
    await typeSecret(sim)
    const result = await sim.act('describe')
    assert.equal(result.status, 'failed')
    assert.equal(result.raw.elements, undefined)
    assert.deepEqual(result.evidence, [])
    const wait = await sim.act('waitFor', { target: FIELD, state: 'visible', timeoutMs: 500 })
    assert.equal(wait.status, 'completed')
    assert.ok(!JSON.stringify([result, wait]).includes(EMAIL))
  })

  it('rejects text longer than the cap before sending a key', async () => {
    const sim = simulator()
    const res = await sim.act('type', { target: null, text: 'x'.repeat(MAX_TYPED_CHARS + 1), secret: null, timeoutMs: 1000 })
    assert.equal(res.raw.error.code, 'invalid-request')
    assert.deepEqual(typed(sim), [])
  })

  it('types once when the field shows the text', async () => {
    const sim = simulator()
    const res = await typeSecret(sim)
    assert.equal(res.raw.typedCharacters, 24)
    assert.equal(res.raw.retyped, false)
    assert.deepEqual(typed(sim), ['type 24'])
  })

  it('clears and retypes in pieces when keys were dropped, as after "+" on the email keyboard', async () => {
    const sim = simulator({ dropAfter: [10] })
    const res = await typeSecret(sim)
    assert.equal(res.status, 'completed')
    assert.equal(res.raw.retyped, true)
    assert.deepEqual(typed(sim), ['type 24', 'clear 10', 'type 7', 'type 3', 'type 5', 'type 7', 'type 2'])
  })

  it('accepts a secure field that shows one bullet per character', async () => {
    const sim = simulator({ secure: true })
    assert.equal((await typeSecret(sim)).status, 'completed')
    assert.deepEqual(typed(sim), ['type 24'])
  })

  it('reads the only text field on screen when the tree drops its id, as AXe does for React Native', async () => {
    const sim = simulator({ fieldId: null })
    assert.equal((await typeSecret(sim)).status, 'completed')
    assert.deepEqual(typed(sim), ['type 24'])
  })

  it('refuses to guess between two text fields with no id', async () => {
    const field = (value) => node(null, { type: 'TextField', AXValue: value })
    const sim = simulator({ tree: () => [field(EMAIL), field('')] })
    const res = await typeSecret(sim)
    assert.equal(res.status, 'failed')
    assert.match(res.subAction.failureMessage, /not in the tree; text field lengths: 24, 0/)
  })

  it('fails after the second short attempt, naming lengths and never the text', async () => {
    const sim = simulator({ dropAfter: [10, 5] })
    const res = await typeSecret(sim)
    assert.equal(res.status, 'failed')
    assert.match(res.subAction.failureMessage, /shows 22 characters after typing 24, twice/)
    assert.doesNotMatch(JSON.stringify(res), /test\.sample/)
    assert.deepEqual(res.evidence, [])
    assert.deepEqual((await sim.act('screenshot')).evidence, [])
    assert.deepEqual((await sim.act('tap', { target: FIELD, timeoutMs: 10 })).evidence, [])
    assert.deepEqual(sim.pictures(), [])
    await sim.act('evidencePrivacy', { enabled: false })
    assert.equal((await sim.act('screenshot')).evidence.length, 1)
  })

  it('splits a slow retype after each symbol and caps the number of pieces', () => {
    assert.deepEqual(slowPieces(EMAIL), ['person+', 'qa@', 'test.', 'sample.', 'io'])
    assert.deepEqual(slowPieces('plain'), ['plain'])
    const many = slowPieces('a.b.c.d.e.f.g.h.i.j')
    assert.equal(many.length, 8)
    assert.equal(many.join(''), 'a.b.c.d.e.f.g.h.i.j')
  })
})

describe('launch', () => {
  it('refuses a destructive reset on a developer simulator', async () => {
    const sim = simulator({ disposable: false })
    assert.equal((await sim.act('launch', { clearState: true })).status, 'failed')
    assert.ok(!sim.calls.includes('uninstall') && !sim.calls.includes('keychain reset'))
  })
  it('keeps a copy of the app, removes it, resets the keychain, then reinstalls for a clean launch', async () => {
    const sim = simulator()
    const res = await sim.act('launch', { clearState: true })
    assert.equal(res.status, 'completed')
    assert.deepEqual(sim.calls, ['terminate', 'locate app', 'cp', 'uninstall', 'get_app_container', 'keychain reset', 'install', 'launch', 'screenshot'])
  })

  it('copies the app once per session', async () => {
    const sim = simulator()
    await sim.act('launch', { clearState: true })
    await sim.act('launch', { clearState: true })
    assert.equal(sim.calls.filter((call) => call === 'cp').length, 1)
  })

  it('fails a clean launch when uninstall left the app installed, before installing over it', async () => {
    const sim = simulator({ handlers: { get_app_container: () => ok('/sim/Data/Application/X\n') } })
    const res = await sim.act('launch', { clearState: true })
    assert.equal(res.status, 'failed')
    assert.match(res.subAction.failureMessage, /left the app installed/)
    assert.ok(!sim.calls.includes('install'))
  })

  it('only relaunches when no clean state is asked for', async () => {
    const sim = simulator()
    await sim.act('launch', { clearState: false })
    assert.deepEqual(sim.calls, ['terminate', 'launch', 'screenshot'])
  })
})

it('runs the tools without the fixture credentials or any token', () => {
  const env = childEnv({ PATH: '/usr/bin', HOME: '/Users/x', MAESTRO_TEST_PASSWORD: 'hunter22', NODE_AUTH_TOKEN: 'ghp_x', AWS_PROFILE: 'test' })
  assert.deepEqual(env, { PATH: '/usr/bin', HOME: '/Users/x' })
})
