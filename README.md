# Attest iOS Simulator driver

Run [Attest](https://github.com/sageox/attest) scenarios on a dedicated iPhone
or iPad simulator on macOS. The provider boots the selected device and runs
trusted driver code on the Mac.
The `ios-ui` executor uses AXe for input and accessibility and Apple's
`simctl` for app lifecycle and PNG capture.

## Try the local package

This source release builds locally. The package keeps `private: true` to
prevent npm publication. Use Node 22.18+, Xcode with an iOS
runtime, and AXe (`brew install cameroncooke/axe/axe`). The example opens
General in Settings and checks for About on an English iPhone simulator.
Use a dedicated simulator because screenshots can show account information.

Clone the driver, run its unit tests and install the resulting tarball beside
public Attest in a fresh project. Replace the placeholder with the UDID of
your dedicated simulator.

```sh
git clone https://github.com/sageox/attest-exec-ios-simulator.git
cd attest-exec-ios-simulator
npm ci
npm test
archive="$(pwd)/$(npm pack --silent)"
cd "$(mktemp -d)"
npm init -y
npm pkg set type=module
npm pkg set 'overrides.@ai-sdk/provider-utils@3.undici=6.29.2'
npm install @sageox/attest@0.4.0 "$archive"
cp -R node_modules/@sageox/attest-exec-ios-simulator/example settings
xcrun simctl list devices available
export ATTEST_MOBILE_DEVICE="<dedicated simulator UDID>"
npx attest compile --app settings --strict
npx attest exec --app settings --sessions 1 --no-serve
```

The override selects Undici 6.29.2 for a transitive dependency of Attest
0.4.0. npm applies overrides from the root project. The command above is
for the empty example project only.

Open the printed run directory with `npx attest report <run-directory>`.
Inspect the launch, tap and final screenshot rows. To check a failure, change
the tap's `ready` selector in the copied example to a nonexistent ID and
rerun the compile and exec commands. The tap should time out and retain the
actual screen.

## Use your own app

Start from [the registration](example/attest.server.ts). Set `appId` to
the installed bundle ID and use the directory containing `attest.server.ts`
as `appRoot`. Keep identifiers and business logic in your driver verbs.
Import `ActionPayloads` and `Target` as types only in those verbs.
The executor accepts launch, terminate, tap, type, swipe, pressKey, waitFor,
describe and screenshot. A launch or tap with `ready` waits for that target
before capturing evidence. A timeout fails the action without retrying input.

The provider serializes sessions per instance and leaves the device booted.
Run one process per simulator. Only use trusted scenarios on this host.
A clean launch removes the app and resets the simulator keychain. It requires
a temporary device named `Attest Actions <UUID>` with its exact UDID in
`ATTEST_ACTIONS_DISPOSABLE_UDID`. The example uses a normal launch.

Register secret names in both the Attest session and `iosUiExecutor`.
Pass a name via `type.secret`, keeping the value in the host environment.
Screenshot suppression starts with secret entry. Use `evidencePrivacy`
with `enabled: true` before entering sensitive screens and `enabled: false`
only after verifying that private content has disappeared. While private, the executor
suppresses screenshots, rejects explicit `describe` requests and hides backend
error text. Only an explicit boolean `false` resumes capture. Internal
element waits can still confirm when the sensitive screen has closed.

## Select a Duo display

Use AXe 2.2.0 and an iPhone Duo simulator with iOS 27.1 or newer. Set the
posture on a dedicated booted simulator before starting the session.

```sh
axe hinge set open --udid "$ATTEST_MOBILE_DEVICE" --timeout 15
axe displays --udid "$ATTEST_MOBILE_DEVICE"
```

Pass `display: 'inner'` to `iosUiExecutor` for the open Duo or `'outer'` for
the closed Duo. The driver binds reads, input and screenshots to the active
screen's ID and UUID. If the screen changes, the driver refuses to redirect
the operation to the other display. A missing screenshot fails a visible
action in this mode. Private steps continue to suppress screenshots.
Omit `display` for ordinary single-screen simulators.

Selected typing requires a text field with a stable accessibility ID. AXe
checks the focused field against that ID. For an app that accepts startup
arguments, set `launchArgs` in the executor options. Use only non-secret
values because these arguments appear in the process list.

## Implement another device backend

Implement `IosUiBackend` for one device and pass it to `createIosUi` in the
session factory. Bind the device and the session's mobile artifact directory
in the provider. The backend supplies app lifecycle, accessibility elements,
input and PNG bytes. It must refuse a clean launch on a persistent device,
keep typed values out of diagnostics and use the same display for input,
accessibility and screenshots. Throw `ActionError` for classified failures.

The shared executor serializes actions through screenshot capture, waits for
destinations, checks typed fields and handles privacy. Driver verbs continue
to dispatch `ios-ui` actions. The bundled factory uses AXe and simctl on macOS.

## License

[MIT](LICENSE). Install AXe and Xcode separately. Each has its own license.
