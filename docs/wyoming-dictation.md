# Dictation through a Wyoming speech-to-text server

This fork adds a third dictation speech-to-text provider, `wyoming`, alongside the built-in
`local` (sherpa-onnx) and `openai` providers. It lets the app's dictation button — the speaker
button next to the message box — transcribe through any server that speaks the
[Wyoming](https://github.com/rhasspy/wyoming) protocol, such as a self-hosted Home Assistant
Assist STT pipeline.

Nothing about the address is baked into the app: the server address is a runtime setting you type
into **Settings → Voice → Speech-to-text**, and the daemon it configures is the one you are
connected to.

## Configure it

In the app, open **Settings → Voice**, tap **Speech-to-text**, pick **Speech server** as the
provider, and type the server address in **Server address**:

```
tcp://speech.example.internal:10300
```

The equivalent daemon-side settings, if you prefer to configure the daemon directly:

| Setting          | Value                                                                                    |
| ---------------- | ---------------------------------------------------------------------------------------- |
| Persisted config | `features.dictation.stt = { "provider": "wyoming", "uri": "tcp://…", "language": "en" }` |
| Environment      | `WYOMING_STT_URI`, `WYOMING_STT_LANGUAGE`, `PASEO_DICTATION_LANGUAGE`                    |

`language` is advisory: it is sent in the Wyoming `transcribe` request, and a server is free to
ignore it and detect the language per utterance.

Audio is captured by the app as 16 kHz mono 16-bit little-endian PCM, which is exactly what the
Wyoming providers here expect, so no resampling happens. The daemon streams it to the server as
`audio-start` / `audio-chunk` / `audio-stop` events and takes the single `transcript` event the
server replies with.

There is no authentication in the protocol path this fork uses; keep the server on a network you
trust.

## Behaviour when it is not configured

Selecting the Wyoming provider without a server address is an error, not a fallback: the daemon
logs `Wyoming speech-to-text selected but no server address is set`, the app's Voice page shows
**Address missing** next to the provider, and dictation stays unavailable until you set an
address. It never silently transcribes with a different engine.

## Scope

This provider covers **dictation only**. Voice mode (hands-free two-way conversation) still uses
the `local` and `openai` providers.

## Building the app APK

The `.github/workflows/android-apk-only.yml` workflow builds the Android APK and nothing else. It
runs on pushes to the APK branches and on demand, produces a universal APK covering every ABI, and
uploads it as the `paseo-android-apk` artifact. To build locally instead:

```bash
npm ci
node scripts/build-apk.mjs universal   # or arm64 for a smaller, ARM-only APK
```

The result lands in `artifacts/`. It is signed with the debug keystore, so it cannot update a
Play Store installation in place — uninstall the store build first if one is present.
