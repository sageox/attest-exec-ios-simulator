/**
 * The macOS simulator backend: Attest's SessionProvider for a session that is a
 * process on this Mac with one booted iOS simulator.
 *
 * `provision` boots the selected simulator, checks the app is on it,
 * loads the session bundle Attest generated for this run and starts Attest's own
 * session daemon in this process.
 * Screenshots go back to Attest through the daemon client, as its contract
 * requires, never through a path the two happen to share.
 *
 * What it does not claim: it enforces no network allowlist and has no browser,
 * and says so in `capabilities`, so Attest refuses a project that needs either.
 * It leaves nothing behind that `attest prune` would reclaim. The simulator is
 * left booted, since it is a person's device and not this session's.
 */
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, statSync } from 'node:fs'
import { readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  createDaemonSession, hostPathFor, loadBundle, materializeSessionFiles, readBundleManifest, sessionBundleDirOf,
  type DaemonArtifact, type DaemonClient, type SessionProvider, type SessionSpec,
} from '@sageox/attest'

export type SimulatorProviderOptions = {
  /** A simulator's name as Xcode lists it, or its UDID. */
  device: string
  /** Bundle id that must already be installed on it. */
  appId: string
  xcrunBin?: string
  /** Ceiling for one verb; must outlast the executor's own flow timeout. */
  perInvocationTimeoutMs?: number
}

type Simulator = { name: string; udid: string }
type Inventory = { devices?: Record<string, { name?: string; udid?: string; isAvailable?: boolean }[]> }

/** Pick the simulator a person named, by UDID or by exact name. */
export function resolveSimulator(inventory: Inventory, device: string): Simulator {
  const available = Object.values(inventory.devices ?? {}).flat()
    .filter((candidate): candidate is { name: string; udid: string; isAvailable: boolean } =>
      candidate.isAvailable === true && typeof candidate.name === 'string' && typeof candidate.udid === 'string')
  const match = available.find((candidate) => candidate.udid === device) ?? available.find((candidate) => candidate.name === device)
  if (!match) {
    const names = [...new Set(available.map((candidate) => candidate.name))].sort()
    throw new Error(`no available iOS simulator named or identified ${JSON.stringify(device)}. Available: ${names.join(', ') || 'none (install a simulator runtime in Xcode)'}`)
  }
  return { name: match.name, udid: match.udid }
}

/** What the session wrote for Attest to collect, as the daemon client lists it. */
export function mobileArtifacts(mobileDir: string): DaemonArtifact[] {
  if (!existsSync(mobileDir)) return []
  return readdirSync(mobileDir, { withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => entry.name)
    .sort()
    .map((name) => ({
      id: `mobile/${name}`,
      kind: /\.png$/i.test(name) ? 'screenshot' : 'maestro-log',
      name,
      bytes: statSync(join(mobileDir, name)).size,
    }))
}

/**
 * Limits for each simctl call. Attest has no provision timeout of its own, so
 * a wedged CoreSimulator would otherwise hang the run with no verdict.
 * `bootstatus -b` gets the most: a cold first boot of a fresh runtime has taken
 * minutes; a boot that has not finished in 5 is not going to.
 */
const SIMCTL_TIMEOUT_MS = { list: 30_000, boot: 120_000, bootstatus: 300_000, appContainer: 30_000 } as const

function exec(command: string, args: string[], timeoutMs: number): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    let stdout = ''
    let stderr = ''
    let settled = false
    const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'] })
    const done = (result: { code: number | null; stdout: string; stderr: string }) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(result)
    }
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      done({ code: null, stdout, stderr: `${command} ${args.join(' ')} did not finish within ${timeoutMs / 1000}s` })
    }, timeoutMs)
    child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString() })
    child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString() })
    child.on('error', (error) => done({ code: null, stdout, stderr: `could not start ${command}: ${error.message}` }))
    child.on('close', (code) => done({ code, stdout, stderr }))
  })
}

export function simulatorProvider(options: SimulatorProviderOptions): SessionProvider {
  const xcrun = options.xcrunBin ?? 'xcrun'
  let ready: Promise<Simulator> | undefined
  // One simulator runs one flow at a time. Sessions queue here, so the run is
  // serial whatever `--sessions` says.
  let queue: Promise<void> = Promise.resolve()

  async function boot(): Promise<Simulator> {
    const listed = await exec(xcrun, ['simctl', 'list', 'devices', 'available', '--json'], SIMCTL_TIMEOUT_MS.list)
    if (listed.code !== 0) throw new Error(`could not list iOS simulators: ${listed.stderr.trim()}`)
    const simulator = resolveSimulator(JSON.parse(listed.stdout) as Inventory, options.device)
    const booted = await exec(xcrun, ['simctl', 'boot', simulator.udid], SIMCTL_TIMEOUT_MS.boot)
    if (booted.code !== 0 && !booted.stderr.includes('Booted')) throw new Error(`could not boot ${simulator.name}: ${booted.stderr.trim()}`)
    const status = await exec(xcrun, ['simctl', 'bootstatus', simulator.udid, '-b'], SIMCTL_TIMEOUT_MS.bootstatus)
    if (status.code !== 0) throw new Error(`${simulator.name} did not finish booting: ${status.stderr.trim()}`)
    const installed = await exec(xcrun, ['simctl', 'get_app_container', simulator.udid, options.appId], SIMCTL_TIMEOUT_MS.appContainer)
    if (installed.code !== 0) {
      throw new Error(`${options.appId} is not installed on ${simulator.name}. Install the simulator build with xcrun simctl install ${simulator.udid} <app-path>`)
    }
    return simulator
  }

  return {
    name: 'ios-simulator (macOS host)',
    capabilities: { enforcesNetworkAllowlist: false, supportsRealBrowser: false },
    async provision(spec: SessionSpec) {
      let release: () => void = () => {}
      const turn = queue
      queue = new Promise((resolve) => { release = resolve })
      await turn
      let root: string | undefined
      try {
        // A failed boot is not remembered: the next session tries again.
        ready ??= boot()
        const simulator = await ready.catch((error: unknown) => { ready = undefined; throw error })
        root = mkdtempSync(join(tmpdir(), 'attest-ios-'))
        const hostRoot = join(root, 'session')
        materializeSessionFiles(spec.files, hostRoot)
        const bundleDir = hostPathFor(hostRoot, sessionBundleDirOf(spec.files))
        const manifest = readBundleManifest(bundleDir)
        const modules = await loadBundle(bundleDir, manifest)
        const artifactsDir = join(root, 'artifacts')
        const mobileDir = join(artifactsDir, 'mobile')
        const daemon = await createDaemonSession({
          sessionId: spec.sessionId, manifest, modules, artifactsDir, baseUrl: spec.baseUrl,
          env: { ...(spec.env ?? {}), ATTEST_IOS_UDID: simulator.udid, ATTEST_IOS_DEVICE_NAME: simulator.name, ATTEST_IOS_ARTIFACTS_DIR: mobileDir },
          secretNames: spec.secretNames ?? [],
          // The session is this process, so its environment is this one.
          resolveSecret: (name: string) => process.env[name],
          ...(options.perInvocationTimeoutMs ? { perInvocationTimeoutMs: options.perInvocationTimeoutMs } : {}),
        })
        // The daemon serves a fixed set of artifact channels. `mobile/` is this
        // backend's own, so its listing and reads are added here.
        const client: DaemonClient = {
          sessionId: daemon.sessionId,
          health: () => daemon.health(),
          inventory: () => daemon.inventory(),
          invoke: (...args) => daemon.invoke(...args),
          artifacts: () => [...daemon.artifacts(), ...mobileArtifacts(mobileDir)],
          readArtifact: async (id) => {
            const own = mobileArtifacts(mobileDir).find((artifact) => artifact.id === id)
            return own ? new Uint8Array(await readFile(join(mobileDir, own.name))) : daemon.readArtifact(id)
          },
          prepareForCollection: () => daemon.prepareForCollection(),
          dispose: () => daemon.dispose(),
        }
        const sessionRoot = root
        let torn = false
        return {
          client,
          async teardown() {
            if (torn) return
            torn = true
            try {
              await daemon.dispose()
            } finally {
              await rm(sessionRoot, { recursive: true, force: true }).finally(release)
            }
          },
          diagnostics: [{ severity: 'info', code: 'mobile.simulator.device', message: `ran on ${simulator.name} (${simulator.udid})` }],
        }
      } catch (error) {
        try {
          if (root) await rm(root, { recursive: true, force: true })
        } finally {
          release()
        }
        throw error
      }
    },
  }
}
