import type { VerbContext } from '@sageox/attest'

export const verbs = {
  async openGeneral(ctx: VerbContext) {
    const launch = await ctx.dispatch({
      executor: 'ios-ui', kind: 'launch', payload: { clearState: false, ready: { id: 'com.apple.settings.general' }, label: 'Launch Settings' },
    })
    if (launch.status !== 'completed') throw new Error('Could not open Settings')
    const tap = await ctx.dispatch({
      executor: 'ios-ui', kind: 'tap',
      payload: { target: { id: 'com.apple.settings.general' }, ready: { label: 'About' }, timeoutMs: 10000, label: 'Open General' },
    })
    return { tapped: tap.status === 'completed' }
  },

  async aboutVisible(ctx: VerbContext) {
    const wait = await ctx.dispatch({
      executor: 'ios-ui', kind: 'waitFor',
      payload: { target: { label: 'About' }, state: 'visible', timeoutMs: 10000, label: 'Find About' },
    })
    if (wait.status !== 'completed') return { visible: false }
    const capture = await ctx.dispatch({
      executor: 'ios-ui', kind: 'screenshot', payload: { label: 'General with About visible' },
    })
    return { visible: true, captured: capture.status === 'completed' }
  },
}
