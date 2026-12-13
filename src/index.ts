import { relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineExecutor, type JsonObject } from '@sageox/attest'

export { simulatorProvider, type SimulatorProviderOptions } from './simulator-provider.js'
export { ActionError, createIosUi } from './ios-ui.js'
export type { ActionKind, ActionPayloads, IosUiBackend, IosUiDeps, Key, SwipeDirection, Target, UiElement } from './ios-ui.js'

export type IosUiOptions = {
  /** Directory containing attest.server.ts. */
  appRoot: URL
  appId: string
  axeBin?: string
  xcrunBin?: string
  /** Pin AXe input, accessibility reads and screenshots to one active Duo display. */
  display?: 'inner' | 'outer'
  /** Public, non-secret arguments passed to the app on launch. */
  launchArgs?: string[]
  devServerUrl?: string
  secretNames?: string[]
}

export function iosUiExecutor(options: IosUiOptions) {
  // Both the original host CLI and public Attest bundle a project-relative
  // module. Resolve it here so consumers need no knowledge of the package layout.
  const runtime = fileURLToPath(new URL('./ios-ui.js', import.meta.url))
  const source = relative(fileURLToPath(options.appRoot), runtime)
  return defineExecutor({
    id: 'ios-ui',
    defaults: {
      appId: options.appId,
      axeBin: options.axeBin ?? 'axe',
      display: options.display ?? null,
      launchArgs: options.launchArgs ?? [],
      xcrunBin: options.xcrunBin ?? 'xcrun',
      devServerUrl: options.devServerUrl ?? null,
      secretNames: options.secretNames ?? [],
    },
    actions: {
      act: (kind: string, payload: JsonObject) => ({ executor: 'ios-ui' as const, kind, payload }),
    },
    runtime: { module: './' + source, exportName: 'createIosUiExecutor' },
  })
}
