import { createAttestApp, defineSurface } from '@sageox/attest'
import { iosUiExecutor, simulatorProvider } from '@sageox/attest-exec-ios-simulator'

const device = process.env.ATTEST_MOBILE_DEVICE
if (!device) throw new Error('Set ATTEST_MOBILE_DEVICE to a dedicated iPhone simulator UDID.')
const appId = 'com.apple.Preferences'
const app = createAttestApp({
  project: {
    name: 'ios-settings',
    acceptanceRoot: new URL('./acceptance/', import.meta.url),
    features: 'features/**/*.feature',
    businessActions: 'business-actions/**/*.md',
    verifications: 'verifications/**/*.md',
    compiledRoot: 'compiled',
  },
  compiler: {
    excludedTags: [],
    phaseBuckets: { Given: 'fast', When: 'primary', Then: 'verification' },
    ambiguity: 'fail',
    requireFreshBeforeExpand: true,
    runSpecVersion: 2,
  },
  personas: 'personas.md',
  evidence: { runsRoot: '.context/runs', cacheRoot: '.context/cache' },
})
const mobile = app.registerSurface(defineSurface({ id: 'mobile' }))
app.registerDrivers({ surface: mobile, root: new URL('./drivers/mobile/', import.meta.url) })
app.registerExecutor(iosUiExecutor({ appRoot: new URL('.', import.meta.url), appId }))
app.useSessionProvider(simulatorProvider({ device, appId }))

export default app
