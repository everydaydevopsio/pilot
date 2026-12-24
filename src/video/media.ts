import { execFile } from 'node:child_process';
import {
  stat,
  open,
  readdir,
  rename,
  readFile,
  unlink,
  mkdir
} from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import {
  CaptureError,
  type CaptureOptions,
  type Crop,
  type RawCapture
} from './types.js';

const runFile = promisify(execFile);
const maxFrames = 300;
const videoName = 'video.mp4';
export const contactSheetName = 'contact-sheet.jpg';

interface Stream {
  codec_type: string;
  codec_name: string;
  width?: number;
  height?: number;
  avg_frame_rate?: string;
  duration?: string;
  start_time?: string;
  side_data_list?: Array<{ rotation?: number }>;
}

interface MediaInfo {
  video: Stream & { width: number; height: number };
  audio?: Stream;
  duration: number;
}

async function mediaCommand(
  program: 'ffmpeg' | 'ffprobe',
  args: string[],
  signal: AbortSignal
): Promise<Buffer> {
  try {
    const { stdout } = await runFile(program, args, {
      signal,
      encoding: 'buffer',
      maxBuffer: 4 * 1024 * 1024,
      timeout: 90_000,
      killSignal: 'SIGKILL',
      windowsHide: true
    });
    return stdout;
  } catch (error) {
    signal.throwIfAborted();
    if ((error as NodeJS.ErrnoException).code === 'ENOENT')
      throw new CaptureError(`${program}_not_installed`, true);
    throw new CaptureError(`${program}_processing_failed`);
  }
}

async function ffmpeg(args: string[], signal: AbortSignal): Promise<Buffer> {
  return mediaCommand(
    'ffmpeg',
    [
      '-nostdin',
      '-hide_banner',
      '-loglevel',
      'error',
      '-xerror',
      '-y',
      ...args
    ],
    signal
  );
}

async function inputFormat(path: string): Promise<'mov' | 'matroska'> {
  const file = await open(path, 'r');
  try {
    const prefix = Buffer.alloc(12);
    if ((await file.read(prefix, 0, prefix.length, 0)).bytesRead < 8)
      throw new CaptureError('invalid_media_header');
    if (prefix.subarray(4, 8).toString() === 'ftyp') return 'mov';
    if (prefix.readUInt32BE(0) === 0x1a45dfa3) return 'matroska';
    throw new CaptureError('unsupported_media_container');
  } finally {
    await file.close();
  }
}

export async function probe(
  path: string,
  signal: AbortSignal
): Promise<MediaInfo> {
  const output = await mediaCommand(
    'ffprobe',
    [
      '-v',
      'error',
      '-protocol_whitelist',
      'file',
      '-f',
      await inputFormat(path),
      '-show_streams',
      '-show_format',
      '-of',
      'json',
      path
    ],
    signal
  );
  const parsed = JSON.parse(output.toString()) as {
    streams: Stream[];
    format: { duration?: string };
  };
  const video = parsed.streams.find((stream) => stream.codec_type === 'video');
  const duration = Number(video?.duration ?? parsed.format.duration);
  if (
    !video?.width ||
    !video.height ||
    !Number.isFinite(duration) ||
    duration <= 0
  )
    throw new CaptureError('invalid_video_stream');
  if (video.width * video.height > 4096 * 4096)
    throw new CaptureError('video_resolution_limit', true);
  return {
    video: { ...video, width: video.width, height: video.height },
    audio: parsed.streams.find((stream) => stream.codec_type === 'audio'),
    duration
  };
}

export function cropPixels(region: Crop, width: number, height: number): Crop {
  const evenUp = (value: number) => Math.ceil(value / 2) * 2;
  const evenDown = (value: number) => Math.floor(value / 2) * 2;
  const x = evenUp(Math.max(0, region.x) * width);
  const y = evenUp(Math.max(0, region.y) * height);
  const right = evenDown(Math.min(1, region.x + region.width) * width);
  const bottom = evenDown(Math.min(1, region.y + region.height) * height);
  if (
    ![x, y, right, bottom].every(Number.isFinite) ||
    right - x < 2 ||
    bottom - y < 2
  )
    throw new CaptureError('invalid_recording_crop', true);
  return { x, y, width: right - x, height: bottom - y };
}

export function frameName(milliseconds: number): string {
  return `frame-${String(milliseconds).padStart(6, '0')}.jpg`;
}

function rate(value = '0/1'): number {
  const [n, d] = value.split('/').map(Number);
  return d && Number.isFinite(n / d) ? n / d : 0;
}

export function verifyDirect(
  info: MediaInfo,
  raw: RawCapture,
  options: CaptureOptions
): void {
  if (
    !raw.expectedDuration ||
    Math.abs(info.duration - raw.expectedDuration) >
      Math.max(0.5, raw.expectedDuration * 0.03)
  )
    throw new CaptureError('progressive_media_incomplete');
  if (info.duration > options.maxDuration + 0.5)
    throw new CaptureError('playback_exceeds_recording_limit', true);
}

export async function processCapture(
  directory: string,
  raw: RawCapture,
  options: CaptureOptions,
  signal: AbortSignal
) {
  const input = join(directory, 'source.media');
  const output = join(directory, videoName);
  const media = await probe(input, signal);
  const crop =
    raw.crop && cropPixels(raw.crop, media.video.width, media.video.height);
  const needsRotation = media.video.side_data_list?.some(
    (side) => side.rotation
  );
  const copyVideo =
    !crop && !needsRotation && media.video.codec_name === 'h264';
  const cropFilter = crop
    ? `crop=${crop.width}:${crop.height}:${crop.x}:${crop.y}`
    : 'pad=ceil(iw/2)*2:ceil(ih/2)*2';
  await ffmpeg(
    [
      '-protocol_whitelist',
      'file',
      '-f',
      await inputFormat(input),
      '-i',
      input,
      '-map',
      '0:v:0',
      '-map',
      '0:a:0?',
      '-map_metadata',
      '-1',
      '-map_chapters',
      '-1',
      ...(copyVideo
        ? ['-c:v', 'copy']
        : [
            '-vf',
            cropFilter,
            '-c:v',
            'libx264',
            '-threads',
            '2',
            '-preset',
            'veryfast',
            '-pix_fmt',
            'yuv420p'
          ]),
      '-c:a',
      media.audio?.codec_name === 'aac' ? 'copy' : 'aac',
      '-movflags',
      '+faststart',
      '-fs',
      String(options.maxBytes),
      output
    ],
    signal
  );
  const normalized = await probe(output, signal);
  if (Math.abs(normalized.duration - media.duration) > 0.35)
    throw new CaptureError('normalization_truncated', true);
  await ffmpeg(
    [
      '-protocol_whitelist',
      'file',
      '-i',
      output,
      '-map',
      '0:v:0',
      '-map',
      '0:a:0?',
      '-f',
      'null',
      '-'
    ],
    signal
  );
  await unlink(input);
  const warnings = [...raw.warnings];
  const artifacts: Array<{ name: string; bytes: number }> = [];
  async function artifact(name: string): Promise<void> {
    const { size } = await stat(join(directory, name));
    artifacts.push({ name, bytes: size });
    if (artifacts.reduce((sum, item) => sum + item.bytes, 0) > options.maxBytes)
      throw new CaptureError('artifact_size_limit', true);
  }
  await artifact(videoName);
  if (normalized.audio) {
    await ffmpeg(
      [
        '-protocol_whitelist',
        'file',
        '-i',
        output,
        '-vn',
        '-ac',
        '1',
        '-ar',
        '16000',
        '-c:a',
        'pcm_s16le',
        join(directory, 'audio.wav')
      ],
      signal
    );
    await artifact('audio.wav');
  } else {
    warnings.push('audio_unavailable');
  }
  const frameDirectory = join(directory, 'frames');
  await mkdir(frameDirectory, { mode: 0o700 });
  const interval = Math.max(
    Math.round(options.interval * 1000),
    Math.ceil((normalized.duration * 1000) / maxFrames)
  );
  if (interval > options.interval * 1000 + 1)
    warnings.push('frame_interval_increased_to_limit_count');
  const frameScale = "scale='min(1280,iw)':-2";
  await ffmpeg(
    [
      '-protocol_whitelist',
      'file',
      '-i',
      output,
      '-an',
      '-vf',
      `fps=1000/${interval}:start_time=0:round=up,${frameScale}`,
      '-frames:v',
      String(maxFrames),
      '-q:v',
      '3',
      '-threads',
      '1',
      join(frameDirectory, 'sample-%06d.jpg')
    ],
    signal
  );
  const files = (await readdir(frameDirectory)).sort();
  if (!files.length) throw new CaptureError('no_frames_generated');
  const frames = [];
  for (const [index, file] of files.entries()) {
    const timestampMs = index * interval;
    const filename = frameName(timestampMs);
    await rename(join(frameDirectory, file), join(frameDirectory, filename));
    const name = `frames/${filename}`;
    await artifact(name);
    frames.push({ timestampMs, name });
  }
  const sheetInterval = Math.max(
    1000,
    Math.ceil((normalized.duration * 1000) / 12)
  );
  await ffmpeg(
    [
      '-protocol_whitelist',
      'file',
      '-i',
      output,
      '-an',
      '-vf',
      `fps=1000/${sheetInterval}:start_time=0:round=up,scale=300:170:force_original_aspect_ratio=decrease,pad=300:170:(ow-iw)/2:(oh-ih)/2,drawtext=text='%{pts\\:hms}':x=8:y=h-th-8:fontsize=17:fontcolor=white:box=1:boxcolor=black@0.75,tile=4x3:padding=3:margin=3`,
      '-frames:v',
      '1',
      '-q:v',
      '3',
      '-threads',
      '1',
      join(directory, contactSheetName)
    ],
    signal
  );
  await artifact(contactSheetName);
  const complete =
    raw.complete &&
    (raw.expectedDuration === null ||
      normalized.duration >=
        raw.expectedDuration - Math.max(0.5, raw.expectedDuration * 0.05));
  if (!complete && !warnings.length)
    warnings.push('recording_shorter_than_expected');
  const audioDuration = Number(normalized.audio?.duration);
  if (
    Number.isFinite(audioDuration) &&
    Math.abs(audioDuration - normalized.duration) > 0.35
  )
    warnings.push('audio_video_duration_mismatch');
  return {
    duration: normalized.duration,
    width: normalized.video.width,
    height: normalized.video.height,
    frameRate: rate(normalized.video.avg_frame_rate),
    audioAvailable: Boolean(normalized.audio),
    videoCodec: normalized.video.codec_name,
    audioCodec: normalized.audio?.codec_name ?? null,
    droppedFrames: raw.droppedFrames ?? null,
    expectedDuration: raw.expectedDuration,
    crop: crop ?? null,
    frames,
    artifacts,
    complete,
    warnings
  };
}

export async function getOriginalFrame(
  directory: string,
  timestampMs: number,
  signal: AbortSignal
): Promise<Buffer> {
  return ffmpeg(
    [
      '-ss',
      (timestampMs / 1000).toFixed(3),
      '-protocol_whitelist',
      'file',
      '-i',
      join(directory, videoName),
      '-map',
      '0:v:0',
      '-frames:v',
      '1',
      '-q:v',
      '2',
      '-threads',
      '1',
      '-f',
      'image2pipe',
      '-c:v',
      'mjpeg',
      'pipe:1'
    ],
    signal
  );
}

export async function readImage(
  directory: string,
  name: string,
  maxBytes: number
): Promise<Buffer | null> {
  const file = join(directory, name);
  if ((await stat(file)).size > maxBytes) return null;
  return readFile(file);
}
