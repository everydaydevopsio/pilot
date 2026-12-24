import type { Client } from 'chrome-remote-interface';
import { open } from 'node:fs/promises';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import { checkOrigin } from '../security/origins.js';
import {
  CaptureError,
  failureCode,
  type CaptureTask,
  type Crop,
  type RawCapture
} from '../../video/types.js';

interface PlayerState {
  source: string;
  url: string;
  duration: number | null;
  position: number;
  droppedFrames: number;
  ended: boolean;
  protected: boolean;
  restricted: boolean;
  visible: boolean;
  crop: Crop;
}

// The installed CDP type definitions predate these experimental commands.
function recordingCommand(
  client: Client,
  action: 'startScreenRecording' | 'stopScreenRecording',
  params?: {
    audio: boolean;
    maxWidth: number;
    maxHeight: number;
    frameRate: number;
    captureArea: 'target';
  }
): Promise<{ stream?: string }> {
  const send = client.send.bind(client) as unknown as (
    method: string,
    options?: typeof params
  ) => Promise<{ stream?: string }>;
  return send('Page.' + action, params);
}

interface Control {
  player?: string;
  close(): Promise<void>;
}

function allowed(url: string): boolean {
  try {
    const parsed = new URL(url);
    return (
      ['http:', 'https:'].includes(parsed.protocol) &&
      !parsed.username &&
      !parsed.password &&
      checkOrigin(url).allowed
    );
  } catch {
    return false;
  }
}

async function call<T>(
  client: Client,
  player: string,
  code: string,
  args: unknown[] = []
): Promise<T> {
  const { result, exceptionDetails } = await client.Runtime.callFunctionOn({
    objectId: player,
    functionDeclaration: code,
    arguments: args.map((value) => ({ value })),
    returnByValue: true,
    awaitPromise: true
  });
  if (exceptionDetails)
    throw new CaptureError('browser_player_operation_failed');
  return result.value as T;
}

async function findPlayer(
  client: Client,
  selector: string | undefined,
  control: Control
): Promise<boolean> {
  const { frameTree } = await client.Page.getFrameTree();
  const { executionContextId } = await client.Page.createIsolatedWorld({
    frameId: frameTree.frame.id,
    worldName: 'pilot-video'
  });
  const { result, exceptionDetails } = await client.Runtime.evaluate({
    contextId: executionContextId,
    objectGroup: 'pilot-video-capture',
    expression: `(selector => {
      const videos = [];
      function visit(root) {
        for (const node of root.querySelectorAll('*')) {
          if (node instanceof HTMLVideoElement && (!selector || node.matches(selector))) videos.push(node);
          if (node.shadowRoot) visit(node.shadowRoot);
        }
      }
      visit(document);
      return videos.map(video => {
        const r = video.getBoundingClientRect();
        const w = Math.max(0, Math.min(innerWidth, r.right) - Math.max(0, r.left));
        const h = Math.max(0, Math.min(innerHeight, r.bottom) - Math.max(0, r.top));
        const style = getComputedStyle(video);
        const score = (w * h * 3 + Math.max(1, r.width * r.height)) * (video.paused ? 1 : 2);
        return { video, score: style.visibility === 'visible' && style.display !== 'none' ? score : 0 };
      }).filter(choice => choice.score > 0).sort((a, b) => b.score - a.score)[0]?.video;
    })(${JSON.stringify(selector ?? null)})`
  });
  if (exceptionDetails) throw new CaptureError('invalid_video_selector', true);
  control.player = result.objectId;
  return Boolean(control.player);
}

async function state(client: Client, player: string): Promise<PlayerState> {
  const current = await call<PlayerState>(
    client,
    player,
    `function () {
    const rect = this.getBoundingClientRect();
    const viewport = window.visualViewport;
    const width = viewport.width;
    const height = viewport.height;
    const left = rect.left - viewport.offsetLeft;
    const top = rect.top - viewport.offsetTop;
    const style = getComputedStyle(this);
    const clear = [[0.1, 0.1], [0.9, 0.1], [0.5, 0.5], [0.1, 0.9], [0.9, 0.9]]
      .every(([x, y]) => this.getRootNode().elementFromPoint(rect.left + x * rect.width, rect.top + y * rect.height) === this);
    return {
      source: this.currentSrc, url: location.href,
      duration: Number.isFinite(this.duration) && this.duration > 0 ? this.duration : null,
      position: this.currentTime, ended: this.ended,
      droppedFrames: this.getVideoPlaybackQuality().droppedVideoFrames,
      protected: !!this.mediaKeys || !!this.pilotEncrypted,
      restricted: this.controlsList.contains('nodownload'),
      visible: this.isConnected && clear && style.visibility === 'visible' &&
        rect.width > 0 && rect.height > 0 && left >= -0.5 && top >= -0.5 &&
        left + rect.width <= width + 0.5 && top + rect.height <= height + 0.5,
      crop: { x: left / width, y: top / height, width: rect.width / width, height: rect.height / height }
    };
  }`
  );
  if (!allowed(current.url))
    throw new CaptureError('source_origin_denied', true);
  if (current.protected) throw new CaptureError('protected_media', true);
  if (current.restricted) throw new CaptureError('recording_restricted', true);
  return current;
}

function sameCrop(left: Crop, right: Crop): boolean {
  return (
    Math.max(
      Math.abs(left.x - right.x),
      Math.abs(left.y - right.y),
      Math.abs(left.width - right.width),
      Math.abs(left.height - right.height)
    ) < 0.002
  );
}

async function save(
  client: Client,
  handle: string,
  task: CaptureTask
): Promise<void> {
  const output = await open(task.destination, 'w', 0o600);
  try {
    let size = 0;
    for (;;) {
      task.signal.throwIfAborted();
      const result = await client.IO.read({ handle, size: 128 * 1024 });
      const bytes = Buffer.from(
        result.data,
        result.base64Encoded ? 'base64' : 'utf8'
      );
      size += bytes.length;
      if (size > task.options.maxBytes)
        throw new CaptureError('artifact_size_limit', true);
      await output.writeFile(bytes);
      if (result.eof) break;
      if (!bytes.length) throw new CaptureError('empty_recording_stream');
    }
  } finally {
    await Promise.allSettled([output.close(), client.IO.close({ handle })]);
  }
}

async function direct(
  client: Client,
  player: string,
  initial: PlayerState,
  task: CaptureTask,
  responses: Map<string, string>
): Promise<RawCapture> {
  if (!allowed(initial.source) || !initial.duration)
    throw new CaptureError('no_supported_progressive_media');
  const requestId = responses.get(initial.source);
  let bytes: Buffer | undefined;
  if (requestId) {
    const result = await client.Network.getResponseBody({ requestId }).catch(
      () => undefined
    );
    if (result?.base64Encoded) bytes = Buffer.from(result.body, 'base64');
  }
  if (bytes) {
    if (bytes.length > task.options.maxBytes)
      throw new CaptureError('artifact_size_limit', true);
    await usingFile(task.destination, async (output) =>
      output.writeFile(bytes)
    );
  } else {
    // Reuse the selected element's browser context, including normal cookie and CORS rules.
    // Redirects are rejected so an origin decision applies to every re-request.
    const outcome = await call<string>(
      client,
      player,
      `async function (source) {
      this.pilotFetchAbort = new AbortController();
      const timeout = setTimeout(() => this.pilotFetchAbort.abort(), 12000);
      try {
        const response = await fetch(source, {
          credentials: 'include', redirect: 'error', signal: this.pilotFetchAbort.signal
        });
        if ([401, 403, 451].includes(response.status)) return 'access_denied';
        const mime = response.headers.get('Content-Type')?.split(';')[0]?.trim().toLowerCase();
        if (response.status !== 200 || !['video/mp4', 'video/webm'].includes(mime) || !response.body) return 'unsupported';
        this.pilotMediaReader = response.body.getReader();
        this.pilotMediaTimeout = timeout;
        return 'ok';
      } catch { return 'unavailable'; }
      finally { if (!this.pilotMediaReader) clearTimeout(timeout); }
    }`,
      [initial.source]
    );
    if (outcome === 'access_denied')
      throw new CaptureError('media_access_denied', true);
    if (outcome !== 'ok') throw new CaptureError('direct_response_unavailable');

    try {
      await usingFile(task.destination, async (output) => {
        let size = 0;
        for (;;) {
          task.signal.throwIfAborted();
          if (task.stopRequested())
            throw new CaptureError('stopped_before_capture', true);
          const chunk = await call<{ data: string; done: boolean }>(
            client,
            player,
            `async function () {
            const { done, value } = await this.pilotMediaReader.read();
            let text = '';
            if (value) for (let i = 0; i < value.length; i += 8192) text += String.fromCharCode(...value.subarray(i, i + 8192));
            return { data: btoa(text), done };
          }`
          );
          const data = Buffer.from(chunk.data, 'base64');
          size += data.length;
          if (size > task.options.maxBytes)
            throw new CaptureError('artifact_size_limit', true);
          await output.writeFile(data);
          if (chunk.done) break;
        }
      });
    } finally {
      await call(
        client,
        player,
        `function () {
        clearTimeout(this.pilotMediaTimeout);
        this.pilotFetchAbort?.abort();
        delete this.pilotMediaReader;
      }`
      ).catch(() => undefined);
    }
  }
  const current = await state(client, player);
  if (current.url !== initial.url || current.source !== initial.source)
    throw new CaptureError('video_changed', true);
  return {
    strategy: 'direct',
    source: initial.url,
    expectedDuration: initial.duration,
    complete: true,
    warnings: []
  };
}

async function usingFile(
  path: string,
  action: (file: Awaited<ReturnType<typeof open>>) => Promise<void>
): Promise<void> {
  const file = await open(path, 'w', 0o600);
  try {
    await action(file);
  } finally {
    await file.close();
  }
}

async function screen(
  client: Client,
  player: string,
  initial: PlayerState,
  task: CaptureTask
): Promise<RawCapture> {
  if (!task.options.recordingPermitted)
    throw new CaptureError('recording_permission_required', true);
  if (initial.duration !== null && initial.duration > task.options.maxDuration)
    throw new CaptureError('playback_exceeds_recording_limit', true);
  const restoration = await call<{
    paused: boolean;
    loop: boolean;
    position: number;
  }>(
    client,
    player,
    `function () {
    const previous = { paused: this.paused, loop: this.loop, position: this.currentTime };
    this.pause();
    this.loop = false;
    this.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
    if (this.seekable.length && Number.isFinite(this.duration)) this.currentTime = 0;
    return previous;
  }`
  );
  let started: { stream?: string } | undefined;
  let handle: string | undefined;
  try {
    await delay(150, undefined, { signal: task.signal });
    const first = await state(client, player);
    if (!first.visible)
      throw new CaptureError('video_region_not_fully_visible', true);
    started = await recordingCommand(client, 'startScreenRecording', {
      audio: true,
      maxWidth: 1920,
      maxHeight: 1080,
      frameRate: 30,
      captureArea: 'target'
    }).catch(() => {
      throw new CaptureError('chrome_target_recording_unavailable');
    });
    // Browser policy remains in force. Leave playback to a prior user interaction when blocked.
    await call(
      client,
      player,
      `async function () {
      await Promise.race([this.play(), new Promise((_, reject) => setTimeout(reject, 5000))]);
    }`
    ).catch(() => {
      throw new CaptureError('playback_blocked_or_stalled');
    });
    const deadline = performance.now() + 1000 * task.options.maxDuration;
    let last = first;
    let complete = false;
    const warnings: string[] = [];
    while (performance.now() < deadline && !task.stopRequested()) {
      task.signal.throwIfAborted();
      const current = await state(client, player);
      if (current.url !== first.url || current.source !== first.source)
        throw new CaptureError('video_changed', true);
      if (!current.visible || !sameCrop(first.crop, current.crop))
        throw new CaptureError('video_region_moved_or_obscured', true);
      task.progress(current.position);
      if (
        current.ended ||
        (current.position + 0.5 < last.position &&
          first.duration !== null &&
          last.position >= first.duration - 0.5)
      ) {
        last = current;
        complete = true;
        break;
      }
      last = current;
      await delay(100, undefined, { signal: task.signal });
    }
    if (!complete)
      warnings.push(
        task.stopRequested() ? 'stopped_by_client' : 'recording_timeout'
      );
    const stopped = await recordingCommand(client, 'stopScreenRecording');
    handle = stopped.stream ?? started.stream;
    if (!handle) throw new CaptureError('recording_stream_unavailable');
    await save(client, handle, task);
    return {
      strategy: 'screen',
      source: initial.url,
      expectedDuration: initial.duration,
      complete,
      crop: first.crop,
      droppedFrames: Math.max(0, last.droppedFrames - first.droppedFrames),
      warnings
    };
  } finally {
    if (started && !handle) {
      const stopped = await recordingCommand(
        client,
        'stopScreenRecording'
      ).catch(() => undefined);
      const discard = stopped?.stream ?? started.stream;
      if (discard)
        await client.IO.close({ handle: discard }).catch(() => undefined);
    }
    await call(
      client,
      player,
      `function (previous) {
      this.pause();
      this.loop = previous.loop;
      if (this.seekable.length && Number.isFinite(this.duration)) this.currentTime = previous.position;
      if (!previous.paused) void this.play().catch(() => {});
    }`,
      [restoration]
    ).catch(() => undefined);
  }
}

export async function captureChromeVideo(
  client: Client,
  task: CaptureTask,
  navigate: (url: string) => Promise<{ status: number }>,
  confidence: (raw: RawCapture) => Promise<void>
): Promise<RawCapture> {
  const control: Control = {
    close: () =>
      client.Runtime.releaseObjectGroup({
        objectGroup: 'pilot-video-capture'
      }).then(() => undefined)
  };
  const candidates = new Map<string, { url: string; length: number }>();
  const finished = new Map<string, string>();
  const offResponse = client.Network.responseReceived(
    ({ requestId, response }) => {
      const mime = response.mimeType.toLowerCase();
      if (!allowed(response.url) || !['video/mp4', 'video/webm'].includes(mime))
        return;
      const length = Number(
        Object.entries(response.headers).find(
          ([name]) => name.toLowerCase() === 'content-length'
        )?.[1]
      );
      if (
        response.status === 200 &&
        length > 0 &&
        length <= Math.min(task.options.maxBytes, 8 * 1024 * 1024) &&
        candidates.size < 32
      )
        candidates.set(requestId, { url: response.url, length });
    }
  );
  const offFinish = client.Network.loadingFinished(({ requestId }) => {
    const candidate = candidates.get(requestId);
    if (candidate) finished.set(candidate.url, requestId);
  });
  try {
    if (task.options.url) {
      if (!allowed(task.options.url))
        throw new CaptureError('source_origin_denied', true);
      const result = await navigate(task.options.url);
      if (result.status >= 400)
        throw new CaptureError(
          [401, 403, 451].includes(result.status)
            ? 'page_access_denied'
            : 'page_http_error',
          true
        );
    }
    const deadline = performance.now() + 12000;
    let initial: PlayerState | undefined;
    while (performance.now() < deadline && !task.stopRequested()) {
      task.signal.throwIfAborted();
      if (
        !control.player &&
        !(await findPlayer(client, task.options.selector, control))
      ) {
        await delay(250, undefined, { signal: task.signal });
        continue;
      }
      const player = control.player!;
      await call(
        client,
        player,
        `function () {
        if (this.pilotGuard) return;
        this.pilotGuard = () => { this.pilotEncrypted = true; };
        this.addEventListener('encrypted', this.pilotGuard);
      }`
      );
      initial = await state(client, player);
      if (initial.source && initial.duration) break;
      await delay(250, undefined, { signal: task.signal });
    }
    if (task.stopRequested())
      throw new CaptureError('stopped_before_capture', true);
    if (!control.player || !initial)
      throw new CaptureError('video_not_found', true);
    if (task.options.strategy !== 'screen') {
      task.report('direct');
      try {
        const raw = await direct(
          client,
          control.player,
          initial,
          task,
          finished
        );
        await confidence(raw);
        return raw;
      } catch (error) {
        task.signal.throwIfAborted();
        task.report('direct', failureCode(error, 'direct_media_invalid'));
        if (
          task.options.strategy === 'direct' ||
          (error instanceof CaptureError && error.terminal)
        )
          throw error;
      }
    }
    task.report('screen');
    try {
      return await screen(client, control.player, initial, task);
    } catch (error) {
      task.report('screen', failureCode(error, 'region_recording_failed'));
      throw error;
    }
  } finally {
    offResponse();
    offFinish();
    if (control.player)
      await call(
        client,
        control.player,
        `function () {
      this.removeEventListener('encrypted', this.pilotGuard);
      delete this.pilotGuard;
    }`
      ).catch(() => undefined);
    await control.close().catch(() => undefined);
  }
}
