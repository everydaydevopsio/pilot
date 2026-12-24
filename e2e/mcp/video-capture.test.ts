import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { McpTestClient } from './client.js';

const videoSuite =
  process.env.PILOT_VIDEO_E2E === '1' ? describe : describe.skip;
const duration = Number(process.env.PILOT_VIDEO_FIXTURE_SECONDS ?? 30);
const previousRoot = process.env.PILOT_CAPTURE_DIR;

function fixture(output: string, portrait: boolean): void {
  const dimensions = portrait ? '240x360' : '480x270';
  const webm = output.endsWith('.webm');
  execFileSync(
    'ffmpeg',
    [
      '-nostdin',
      '-hide_banner',
      '-loglevel',
      'error',
      '-f',
      'lavfi',
      '-i',
      `color=c=blue:s=${dimensions}:r=30:d=${duration}`,
      '-f',
      'lavfi',
      '-i',
      'aevalsrc=if(lt(mod(t\\,3)\\,0.15)\\,0.45*sin(2*PI*740*t)\\,0):s=48000',
      '-vf',
      "drawbox=x=0:y=0:w=iw:h=ih:color=yellow:t=5,drawbox=x=10:y=50:w=80:h=20:color=lime:t=fill:enable='lt(mod(t,3),0.15)',drawtext=text='PILOT FIXTURE':x=16:y=12:fontsize=20:fontcolor=white,drawtext=text='%{pts\\:hms}  frame %{n}':x=16:y=86:fontsize=14:fontcolor=white,drawtext=text='Scene B':x=16:y=115:fontsize=18:fontcolor=white:enable='gte(t,2)',drawtext=text='o':x='120+50*sin(t*4)':y=150:fontsize=24:fontcolor=white",
      '-t',
      String(duration),
      '-threads',
      '2',
      '-pix_fmt',
      'yuv420p',
      ...(webm
        ? ['-c:v', 'libvpx-vp9', '-deadline', 'realtime', '-c:a', 'libopus']
        : [
            '-c:v',
            'libx264',
            '-preset',
            'ultrafast',
            '-c:a',
            'aac',
            '-movflags',
            '+faststart'
          ]),
      output
    ],
    { timeout: 30000 }
  );
}

videoSuite('website video capture via MCP', () => {
  let client: McpTestClient;
  let server: Server;
  let root: string;
  let base: string;

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), 'pilot-video-e2e-'));
    const artifacts = join(root, 'captures');
    mkdirSync(artifacts);
    process.env.PILOT_CAPTURE_DIR = artifacts;
    fixture(join(root, 'landscape.mp4'), false);
    fixture(join(root, 'portrait.webm'), true);
    server = createServer((request, response) => {
      const path = new URL(request.url ?? '/', 'http://localhost').pathname;
      if (path === '/landscape.mp4' || path === '/portrait.webm') {
        const body = readFileSync(join(root, path.slice(1)));
        const range = /^bytes=(\d+)-(\d*)$/.exec(request.headers.range ?? '');
        const start = range ? Number(range[1]) : 0;
        if (start >= body.length) {
          response
            .writeHead(416, { 'Content-Range': `bytes */${body.length}` })
            .end();
          return;
        }
        const last = range?.[2]
          ? Math.min(Number(range[2]), body.length - 1)
          : body.length - 1;
        response.writeHead(range ? 206 : 200, {
          'Content-Type': path.endsWith('.mp4') ? 'video/mp4' : 'video/webm',
          'Content-Length': last - start + 1,
          'Accept-Ranges': 'bytes',
          ...(range
            ? { 'Content-Range': `bytes ${start}-${last}/${body.length}` }
            : {})
        });
        response.end(body.subarray(start, last + 1));
        return;
      }
      const portrait = path === '/portrait';
      const media = portrait ? '/portrait.webm' : '/landscape.mp4';
      response.writeHead(200, { 'Content-Type': 'text/html' });
      response.end(`<!doctype html><style>
        body { background: #ff00ff; margin: 0; font: 40px sans-serif; }
        video { display: block; margin: 0 0 0 24px; width: ${portrait ? 240 : 480}px; }
        header { height: 100px; }
        </style><header>Unrelated content</header><video loop preload="auto" src="${media}"></video>
        <p>Unrelated footer</p>`);
    });
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve)
    );
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    client = new McpTestClient();
    await client.connect();
    await client.startBrowser(true);
  }, 60000);

  afterAll(async () => {
    await client?.stopBrowser();
    await client?.close();
    if (server) {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    if (root) rmSync(root, { recursive: true, force: true });
    if (previousRoot === undefined) delete process.env.PILOT_CAPTURE_DIR;
    else process.env.PILOT_CAPTURE_DIR = previousRoot;
  });

  async function json(name: string, input: Record<string, unknown>) {
    const response = await client.callTool(name, input);
    if (response.isError) throw new Error(client.getText(response));
    return JSON.parse(client.getText(response));
  }

  async function completed(input: Record<string, unknown>) {
    const { captureId } = await json('video_capture_start', {
      maxDuration: Math.ceil(duration) + 8,
      ...input
    });
    const deadline = Date.now() + (duration + 40) * 1000;
    while (Date.now() < deadline) {
      const status = await json('video_capture_status', { captureId });
      if (status.state === 'failed' || status.state === 'cancelled')
        throw new Error(JSON.stringify(status));
      if (
        status.state === 'completed' ||
        status.state === 'partially_completed'
      ) {
        return {
          captureId,
          manifest: await json('video_capture_get_manifest', { captureId })
        };
      }
      await delay(200);
    }
    throw new Error('Capture did not finish before the fixture deadline');
  }

  test.each(['landscape', 'portrait'])(
    'preserves direct %s media and delivers JPEGs',
    async (layout) => {
      const { captureId, manifest } = await completed({
        url: base + '/' + layout,
        strategy: 'direct'
      });
      expect(manifest.strategy).toBe('direct');
      expect(manifest.status).toBe('completed');
      expect(manifest.audioAvailable).toBe(true);
      expect(Math.abs(manifest.duration - duration)).toBeLessThan(0.3);
      const contact = client.getImage(
        await client.callTool('video_capture_get_contact_sheet', { captureId })
      );
      expect(contact?.mimeType).toBe('image/jpeg');
      const image = Buffer.from(contact?.data ?? '', 'base64');
      const decoded = execFileSync(
        'ffprobe',
        [
          '-v',
          'error',
          '-f',
          'mjpeg',
          '-select_streams',
          'v:0',
          '-show_entries',
          'stream=width,height',
          '-of',
          'csv=p=0',
          'pipe:0'
        ],
        { input: image }
      )
        .toString()
        .trim();
      expect(decoded).toBe('1215,522');
      const response = await client.callTool('video_capture_get_frames', {
        captureId,
        limit: 1
      });
      expect(
        response.content.filter((item) => item.type === 'image')
      ).toHaveLength(1);
      expect(JSON.parse(client.getText(response))).toMatchObject({
        frames: [{ timestampMs: 0 }],
        nextOffset: 1
      });
      const next = await client.callTool('video_capture_get_frames', {
        captureId,
        limit: 2,
        offset: 1
      });
      expect(next.content.filter((item) => item.type === 'image')).toHaveLength(
        2
      );
      expect(JSON.parse(client.getText(next)).frames[0].timestampMs).toBe(1000);
      const other = new McpTestClient();
      try {
        await other.connect();
        expect(
          (await other.callTool('video_capture_get_manifest', { captureId }))
            .isError
        ).toBe(true);
      } finally {
        await other.close();
      }
      await json('video_capture_delete', { captureId, confirm: true });
    },
    60000
  );

  test.each(['landscape', 'portrait'])(
    'records and crops the %s tab through its first playback',
    async (layout) => {
      const { captureId, manifest } = await completed({
        url: base + '/' + layout,
        strategy: 'screen',
        recordingPermitted: true
      });
      expect(manifest.strategy).toBe('screen');
      expect(manifest.status).toBe('completed');
      expect(manifest.audioAvailable).toBe(true);
      expect(Math.abs(manifest.duration - duration)).toBeLessThan(1.25);
      const expectedRatio = layout === 'portrait' ? 240 / 360 : 480 / 270;
      expect(
        Math.abs(manifest.width / manifest.height - expectedRatio)
      ).toBeLessThan(0.03);
      expect(manifest.frameRate).toBeGreaterThan(15);
      const path = join(root, 'captures', captureId, 'video.mp4');
      const center = execFileSync('ffmpeg', [
        '-v',
        'error',
        '-ss',
        '1',
        '-i',
        path,
        '-frames:v',
        '1',
        '-vf',
        'crop=2:2:2:2,format=rgb24',
        '-f',
        'rawvideo',
        'pipe:1'
      ]);
      expect(center[0]).toBeGreaterThan(100);
      expect(center[1]).toBeGreaterThan(100);
      expect(center[2]).toBeLessThan(130);
      process.stderr.write(
        JSON.stringify({
          layout,
          duration: manifest.duration,
          width: manifest.width,
          height: manifest.height,
          fps: manifest.frameRate,
          crop: manifest.crop,
          droppedFrames: manifest.droppedFrames,
          warnings: manifest.warnings
        }) + '\n'
      );
      await json('video_capture_delete', { captureId, confirm: true });
    },
    90000
  );
});
