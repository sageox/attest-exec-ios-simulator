/**
 * Boots the selected iOS simulator and checks the app is on it. Attest's host
 * backend runs the session itself, in this process on this Mac.
 *
 * The simulator is left booted, since it is a person's device and not this
 * session's.
 */
import { spawn } from 'node:child_process'

import type { SessionProvider } from '@sageox/attest'
import { hostSessionProvider } from '@sageox/attest/backends/host'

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

  return hostSessionProvider({
    name: 'ios-simulator (macOS host)',
    ...(options.perInvocationTimeoutMs ? { perInvocationTimeoutMs: options.perInvocationTimeoutMs } : {}),
    async prepare({ dir }) {
      // A failed boot is not remembered: the next session tries again.
      ready ??= boot()
      const simulator = await ready.catch((error: unknown) => { ready = undefined; throw error })
      return {
        env: { ATTEST_IOS_UDID: simulator.udid, ATTEST_IOS_DEVICE_NAME: simulator.name, ATTEST_IOS_WORK_DIR: dir },
        diagnostics: [{ severity: 'info', code: 'mobile.simulator.device', message: `ran on ${simulator.name} (${simulator.udid})` }],
      }
    },
  })
}
