import { spawn, execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import CDP from 'chrome-remote-interface';

const chromePath = process.env.PILOT_CHROME_PATH ?? 'google-chrome';
const profile = await mkdtemp(join(tmpdir(), 'pilot-video-probe-'));
const byteLimit = 8 * 1024 * 1024;

async function readRecording(client, handle) {
  const chunks = [];
  let total = 0;
  try {
    while (total < byteLimit) {
      const chunk = await client.IO.read({ handle, size: 65536 });
      const bytes = Buffer.from(
        chunk.data,
        chunk.base64Encoded ? 'base64' : 'utf8'
      );
      total += bytes.length;
      chunks.push(bytes);
      if (total > byteLimit) break;
      if (chunk.eof) return Buffer.concat(chunks, total);
      if (bytes.length === 0)
        throw new Error('Unexpected empty recording read');
    }
    throw new Error('Recording exceeded probe byte limit');
  } finally {
    await client.IO.close({ handle });
  }
}

async function evaluate(client, expression) {
  const result = await client.Runtime.evaluate({
    expression,
    returnByValue: true,
    awaitPromise: true
  });
  if (result.exceptionDetails) {
    throw new Error(
      result.exceptionDetails.exception?.description ??
        result.exceptionDetails.text
    );
  }
  return result.result.value;
}

async function startFixture(client) {
  await evaluate(
    client,
    `(async () => {
    const canvas = document.body.appendChild(document.createElement('canvas'));
    canvas.width = 480;
    canvas.height = 270;
    const context = canvas.getContext('2d');
    const audio = new AudioContext();
    const gain = audio.createGain();
    const oscillator = audio.createOscillator();
    oscillator.connect(gain);
    gain.connect(audio.destination);
    oscillator.start();
    await audio.resume();
    const start = performance.now();
    setInterval(() => {
      const milliseconds = performance.now() - start;
      context.fillStyle = milliseconds < 900 ? 'navy' : 'maroon';
      context.fillRect(0, 0, 480, 270);
      context.fillStyle = 'white';
      context.font = '28px monospace';
      context.fillText(milliseconds.toFixed(0) + ' ms', 80, 120);
      context.fillRect(milliseconds % 460, 160, 20, 20);
      gain.gain.value = milliseconds % 500 < 95 ? 0.05 : 0;
    }, 30);
  })()`
  );
}

async function recordTarget(client) {
  await startFixture(client);
  const started = await client.send('Page.startScreenRecording', {
    audio: true,
    maxWidth: 640,
    frameRate: 15
  });
  await delay(1800);
  const stopped = await client.send('Page.stopScreenRecording');
  const handle = stopped.stream ?? started.stream;
  if (!handle) throw new Error('Chrome did not provide a recording stream');
  return readRecording(client, handle);
}

async function probePlayback(client, bytes) {
  await client.Page.enable();
  let unsubscribe;
  const loaded = new Promise((resolve) => {
    unsubscribe = client.Page.loadEventFired(resolve);
  });
  try {
    const { errorText } = await client.Page.navigate({
      url: 'about:blank?decode'
    });
    if (errorText) throw new Error(errorText);
    await Promise.race([loaded, delay(1500)]);
  } finally {
    unsubscribe();
  }
  const encoded = bytes.toString('base64');
  const media = await evaluate(
    client,
    `(async () => {
      const video = document.body.appendChild(document.createElement('video'));
      video.src = 'data:video/webm;base64,${encoded}';
      video.volume = 0.01;
      await video.play();
      await Promise.race([
        new Promise(resolve => video.addEventListener('ended', resolve, { once: true })),
        new Promise(resolve => setTimeout(resolve, 3000))
      ]);
      return {
        width: video.videoWidth,
        height: video.videoHeight,
        playedSeconds: video.currentTime,
        decodedFrames: video.getVideoPlaybackQuality().totalVideoFrames,
        decodedAudioBytes: video.webkitAudioDecodedByteCount,
        ended: video.ended
      };
    })()`
  );
  if (!media.ended || media.decodedFrames < 2 || !media.decodedAudioBytes) {
    throw new Error('Chrome did not decode the expected audio and video');
  }
  return {
    bytes: bytes.length,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    ...media
  };
}

let chrome;
let exited;
let client;
try {
  const { stdout: browserVersion } = await promisify(execFile)(
    chromePath,
    ['--version'],
    { timeout: 5000 }
  );
  chrome = spawn(
    chromePath,
    [
      '--headless',
      '--remote-debugging-port=0',
      '--autoplay-policy=no-user-gesture-required',
      '--no-first-run',
      '--disable-background-networking',
      '--user-data-dir=' + profile,
      'about:blank'
    ],
    { stdio: 'ignore' }
  );
  exited = new Promise((resolve) => chrome.once('close', resolve));
  let port;
  for (let i = 0; i < 60 && !port && chrome.exitCode === null; i++) {
    port = await readFile(join(profile, 'DevToolsActivePort'), 'utf8').then(
      (input) => Number(input.split('\n')[0]),
      () => undefined
    );
    if (!port) await delay(100);
  }
  if (!port) throw new Error('Chrome did not open a DevTools port');
  client = await CDP({ port });
  const result = await probePlayback(client, await recordTarget(client));
  process.stdout.write(
    JSON.stringify(
      { browserVersion: browserVersion.trim(), ...result },
      null,
      2
    ) + '\n'
  );
} finally {
  await client?.close();
  chrome?.kill();
  await exited;
  await rm(profile, {
    force: true,
    recursive: true,
    maxRetries: 5,
    retryDelay: 100
  });
}
