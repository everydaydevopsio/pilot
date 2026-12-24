# Website video capture for issue #75

Pilot will capture and package evidence from the active Chrome session. The MCP client will interpret that evidence. Capture and frame processing will work without a commercial API key.

## Existing components

The MCP entry point uses stdio, and the CLI currently handles setup and browser checks. MCP browser operations use the capability-gated BrowserDriver. CdpDriver owns CDP access through BrowserManager, including named Chrome profiles, tab connections, and reconnect behavior. A user can sign in with an existing Pilot profile or connect an authorized Chrome instance.

The existing CDP network inspector keeps a bounded diagnostic buffer. Video capture needs its own bounded observation scope because diagnostic records do not establish which player owns a segment and are not a durable byte stream. Pilot already returns screenshot images through MCP and exposes downloads, but has no recording backend, asynchronous media jobs, or managed capture artifacts. Use existing origin checks, config parsing, and Pino logging.

## Stage 1 — End-to-end capture on a supported Chrome installation

Add a video capture capability to BrowserDriver. Keep CDP subscriptions, player handles, browser events, and crop measurements in the Chrome driver. Use one capture service for the CLI and MCP. Pin a job to its browser session, target, and document, and revalidate those bindings before recording or accepting media bytes. Monitor playback until ended or the first completed loop. Bound detection, live capture, recording, and processing separately.

The strategy lifecycle is detect, validate, prepare, start, monitor, stop, finalize, validate artifacts, and cleanup. Record each decision with a stable reason code. Authentication, origin denials, explicit recording prohibitions, and evidence of protected playback terminate the attempt. Technical failures permit a fallback when recording is authorized. Monitor for restrictions throughout playback and discard unpublishable temporary data.

- **Direct capture.** Start scoped CDP observation before navigation or playback. Associate HTTP responses with the selected player using target, frame, document, source, and request lineage. Start with MP4 and WebM. Probe [CDP response streaming](https://raw.githubusercontent.com/ChromeDevTools/devtools-protocol/master/pdl/domains/Network.pdl) for incremental writes and test event ordering, cache hits, and incomplete responses. Validate complete range coverage, object identity, and size before assembling bytes. Keep media URLs and headers in memory only. Unknown or ambiguous ownership, including an uncorrelated blob player, is a technical failure. Avoid replaying authenticated URLs out of the browser context.
- **Element recording.** Use captureStream and MediaRecorder when both the active element and its audio/video tracks support it. Drain bounded chunks to disk, account for stalls, and validate the finished output.
- **Region recording.** Probe [CDP target screen recording](https://raw.githubusercontent.com/ChromeDevTools/devtools-protocol/master/pdl/domains/Page.pdl) on the supported Chrome versions for a single synchronized video and audio stream. Its protocol definition is experimental. If unavailable, prototype target-scoped CDP screencast video with separately isolated browser audio. Compare synchronization against fixture markers for each backend. Validate viewport, device scale, scroll, zoom, crop changes, occlusion, and missed frames. If tab video cannot meet the timing or crop requirements, use an isolated Linux display with a dedicated audio sink. Require exclusive ownership of the recording surface before using a display backend. Treat missing audio and unmeasurable timing explicitly in the quality report.
- **Timestamped screenshots.** Capture the validated player region through CDP with monotonic timing. Preserve irregular intervals. If a video is reconstructed, label it accordingly.

Queue jobs asynchronously. Store versioned job state and manifests atomically under a private local root. Use opaque capture IDs and authorize every read by the installation or session scope. Keep staging files private and discard them on cancellation or expiry under the configured retention policy. Persist scoped idempotency keys and fingerprint the request. Recover terminal jobs after restart, and mark interrupted active jobs with a reason and any validated partial artifacts. A terminated stdio process cannot continue recording. The CLI must explicitly own a worker lifetime or communicate with the live worker to stop an in-flight capture.

Run FFmpeg and FFprobe with fixed argument construction, deadline and output limits, and local inputs. Commit complete artifact sets atomically. Probe the source and normalized MP4, decode for integrity, extract aligned WAV, and generate timestamped JPEG frames and contact sheets. Store checksums and durations in the manifest. The initial MCP workflow serves metadata and bounded image batches. Artifact access must work without paths from the Pilot host.

**Acceptance.** Two deterministic local fixture pages demonstrate original media capture and forced region recording. Assert duration, crop bounds, audio markers, first-loop termination, artifact hashes, restriction handling, and recovery. From an MCP client, start with a URL, poll, retrieve a manifest and contact sheet, and request detailed timestamped frames without recapture. Validate direct capture and region recording independently. Attempt the authorized Instagram Reel once fixture tests pass. Record its blocker if access is unavailable.

## Stage 2 — Streaming sources and progressive analysis

Add HLS and DASH only when representation and segment ownership can be verified. Resolve segment requests and redirects in the existing browser security boundary. Give FFmpeg local media files and a restricted protocol set. Validate identity and continuity across separate audio/video tracks and reject protected representations. Test MSE, segmented streams, ranges, and live sources on deterministic pages.

Add interval and scene-based presets, then localized frame differences and adaptive sampling for UI demos. Serve representative frames and transcripts at scene level, followed by original-resolution crops and bounded high-rate sequences for detailed inspection. Keep frame timestamps tied to the original media timeline. Add a separate optional transcription provider with timestamped segments and no default outbound transfer. Preserve explicit unavailable or failed transcription status.

**Acceptance.** The fixture suite covers segmented and separate tracks, audio alignment, subtle UI changes, scene boundaries, readable native-resolution crops, and transcript time ranges. Compare overview and detailed retrieval by image count, bytes, tool calls, and timestamped evidence quality.

## Stage 3 — Operational and client validation

Exercise quotas, process cleanup, retention, parallel jobs, disconnects, and browser termination. Correlate logs and timings using the capture ID. Benchmark direct and region capture at 30 seconds, 60 seconds, 3 minutes, and 10 minutes. Publish platform requirements and separately record results for protocol-level MCP, local clients, remote transports, ChatGPT, and Claude. A remote transport requires its own authenticated artifact boundary.

Expose optional product correlation identifiers through the versioned manifest for future Orchael integrations. Product-specific workflows stay outside Pilot. Each stage should reference #75. Keep the issue open until all acceptance criteria are validated.

## Baseline and proof of concept

On Linux with Chrome 155.0.8059.84, the repository's coverage run passed all 498 tests in 43 suites. Coverage was 77.39% lines, 76.34% functions, and 87.90% branches. The existing headless MCP end-to-end run passed all 85 tests in 12 suites.

Run `node scripts/probe-video-capture.mjs` to test native target recording against a local synthetic page. Set `PILOT_CHROME_PATH` if the Chrome executable is outside the default path. The page renders a time counter, color transition, moving object, and audio pulses. One run produced a 48,452-byte recording that Chrome decoded to 28 frames at 640 × 404 over 1.82 seconds and reported 28,895 decoded audio bytes. This establishes target recording and audio decoding on that Chrome build. Crop accuracy, fidelity, synchronization, and Pilot integration require separate validation.

The installed Chrome advertises experimental CDP response streaming, but a loopback WebM experiment timed out waiting for the fixture response to finish. Test the CDP completion and buffering behavior before selecting that path for direct capture. No Instagram, FFprobe, or ChatGPT and Claude client results were collected for this proposal.
