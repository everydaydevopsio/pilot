import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pilotDataDir } from '../browser/sessions.js';
import { getLogger } from '../util/logger.js';
import {
  contactSheetName,
  getOriginalFrame,
  probe,
  processCapture,
  readImage,
  verifyDirect
} from './media.js';
import {
  CaptureError,
  failureCode,
  sanitizeSource,
  type CaptureOptions,
  type CaptureTask,
  type RawCapture,
  type Strategy
} from './types.js';

type State =
  | 'queued'
  | 'detecting'
  | 'recording'
  | 'processing'
  | 'completed'
  | 'partially_completed'
  | 'failed'
  | 'cancelled';
const active = new Set<State>([
  'queued',
  'detecting',
  'recording',
  'processing'
]);
type Capture = (
  task: CaptureTask,
  validate: (raw: RawCapture) => Promise<void>
) => Promise<RawCapture>;
type Bundle = Awaited<ReturnType<typeof processCapture>>;
type Manifest = Bundle & {
  schemaVersion: 1;
  captureId: string;
  sourceUrl: string;
  strategy: Strategy;
  attempts: Attempt[];
  status: 'completed' | 'partially_completed';
};
type Attempt = { strategy: Strategy; reason?: string };

interface Job {
  id: string;
  state: State;
  started: number;
  attempts: Attempt[];
  progress: number;
  stop: boolean;
  abort: AbortController;
  done: Promise<void>;
  readers: number;
  manifest?: Manifest;
  error?: string;
}

export interface FrameQuery {
  from: number;
  to?: number;
  limit: number;
  offset: number;
  interval?: number;
  originalResolution: boolean;
}

const responseBudget = 2_000_000;

export class VideoJobs {
  private readonly jobs = new Map<string, Job>();
  private readonly root: string;
  private closed = false;

  constructor(
    root = process.env.PILOT_CAPTURE_DIR ?? join(pilotDataDir(), 'captures')
  ) {
    this.root = root;
  }

  private get(id: string): Job {
    const job = this.jobs.get(id);
    if (!job) throw new CaptureError('capture_not_found', true);
    return job;
  }

  start(options: CaptureOptions, capture: Capture) {
    if (this.closed) throw new CaptureError('capture_service_closed', true);
    if ([...this.jobs.values()].some((job) => active.has(job.state)))
      throw new CaptureError('capture_already_running', true);
    const job: Job = {
      id: randomUUID(),
      state: 'queued',
      started: Date.now(),
      attempts: [],
      progress: 0,
      stop: false,
      abort: new AbortController(),
      done: Promise.resolve(),
      readers: 0
    };
    this.jobs.set(job.id, job);
    job.done = this.run(job, options, capture);
    return this.status(job.id);
  }

  status(id: string) {
    const job = this.get(id);
    return {
      captureId: job.id,
      state: job.state,
      attempts: [...job.attempts],
      strategy: job.attempts.at(-1)?.strategy ?? null,
      playbackSeconds: job.progress,
      elapsedSeconds: (Date.now() - job.started) / 1000,
      error: job.error ?? null,
      artifacts: job.manifest?.artifacts ?? [],
      warnings: job.manifest?.warnings ?? []
    };
  }

  stop(id: string) {
    const job = this.get(id);
    job.stop = true;
    return this.status(id);
  }

  cancel(id: string) {
    const job = this.get(id);
    if (active.has(job.state)) job.abort.abort();
    return this.status(id);
  }

  async wait(id: string): Promise<void> {
    await this.get(id).done;
  }

  async close(): Promise<void> {
    this.closed = true;
    for (const job of this.jobs.values())
      if (active.has(job.state)) job.abort.abort();
    await Promise.all([...this.jobs.values()].map((job) => job.done));
  }

  manifest(id: string): Manifest {
    const manifest = this.get(id).manifest;
    if (!manifest) throw new CaptureError('capture_artifacts_not_ready');
    return manifest;
  }

  private async run(
    job: Job,
    options: CaptureOptions,
    capture: Capture
  ): Promise<void> {
    const logger = getLogger().child({ captureId: job.id });
    let directory: string | undefined;
    const captureSignal = AbortSignal.any([
      job.abort.signal,
      AbortSignal.timeout((options.maxDuration + 45) * 1000)
    ]);
    try {
      await mkdir(this.root, { mode: 0o700, recursive: true });
      directory = await mkdtemp(join(this.root, '.pending-'));
      const source = join(directory, 'source.media');
      job.state = 'detecting';
      logger.info('Video capture attempt started');
      const raw = await capture(
        {
          options,
          destination: source,
          signal: captureSignal,
          stopRequested: () => job.stop,
          progress: (seconds) => {
            job.progress = seconds;
          },
          report: (strategy, reason) => {
            if (reason) {
              const attempt = job.attempts.at(-1);
              if (attempt?.strategy === strategy) attempt.reason = reason;
            } else {
              job.state = 'recording';
              job.attempts.push({ strategy });
            }
            logger.info({ strategy, reason }, 'Video capture strategy');
          }
        },
        async (raw) =>
          verifyDirect(await probe(source, captureSignal), raw, options)
      );
      captureSignal.throwIfAborted();
      job.state = 'processing';
      const start = Date.now();
      const processingSignal = AbortSignal.any([
        job.abort.signal,
        AbortSignal.timeout(150_000)
      ]);
      const bundle = await processCapture(
        directory,
        raw,
        options,
        processingSignal
      );
      const status = bundle.complete ? 'completed' : 'partially_completed';
      const manifest: Manifest = {
        schemaVersion: 1,
        captureId: job.id,
        sourceUrl: sanitizeSource(raw.source),
        strategy: raw.strategy,
        attempts: job.attempts,
        status,
        ...bundle
      };
      await writeFile(
        join(directory, 'manifest.json'),
        JSON.stringify(manifest, null, 2),
        { mode: 0o600 }
      );
      job.abort.signal.throwIfAborted();
      await rename(directory, join(this.root, job.id));
      directory = undefined;
      job.manifest = manifest;
      job.state = status;
      logger.info(
        {
          strategy: raw.strategy,
          state: status,
          duration: bundle.duration,
          processingMs: Date.now() - start,
          audio: bundle.audioAvailable,
          droppedFrames: bundle.droppedFrames,
          artifactBytes: bundle.artifacts.reduce(
            (sum, item) => sum + item.bytes,
            0
          )
        },
        'Video capture finalized'
      );
    } catch (error) {
      job.state = job.abort.signal.aborted ? 'cancelled' : 'failed';
      job.error = job.abort.signal.aborted
        ? 'cancelled'
        : captureSignal.aborted
          ? 'capture_timeout'
          : failureCode(error, 'video_capture_failed');
      logger.warn(
        { state: job.state, reason: job.error },
        'Video capture ended without artifacts'
      );
    } finally {
      if (directory)
        await rm(directory, { recursive: true, force: true }).catch(() =>
          logger.warn('Capture cleanup failed')
        );
    }
  }

  async delete(id: string): Promise<void> {
    const job = this.get(id);
    if (active.has(job.state) || job.readers)
      throw new CaptureError('capture_busy');
    this.jobs.delete(id);
    try {
      await rm(join(this.root, id), { recursive: true, force: true });
    } catch (error) {
      this.jobs.set(id, job);
      throw error;
    }
  }

  async contactSheet(id: string) {
    const job = this.get(id);
    this.manifest(id);
    job.readers++;
    try {
      const data = await readImage(
        join(this.root, id),
        contactSheetName,
        responseBudget
      );
      if (!data) throw new CaptureError('image_response_budget_exceeded');
      getLogger().info(
        { captureId: id, bytes: data.length },
        'Video contact sheet retrieved'
      );
      return data;
    } finally {
      job.readers--;
    }
  }

  async frames(id: string, query: FrameQuery) {
    const job = this.get(id);
    const manifest = this.manifest(id);
    const to = Math.min(query.to ?? manifest.duration, manifest.duration);
    const from = Math.round(query.from * 1000);
    const end = Math.round(to * 1000);
    const interval = Math.round((query.interval ?? 1) * 1000);
    const dynamic = query.originalResolution || query.interval !== undefined;
    const timestamps = dynamic
      ? Array.from(
          { length: Math.max(0, Math.ceil((end - from) / interval)) },
          (_, i) => ({ timestampMs: from + interval * i, name: '' })
        )
      : manifest.frames.filter(
          (frame) => frame.timestampMs >= from && frame.timestampMs <= end
        );
    const signal = AbortSignal.timeout(15_000);
    const images = [];
    let size = 0;
    let cursor = query.offset;
    job.readers++;
    try {
      for (
        ;
        cursor < timestamps.length && images.length < query.limit;
        cursor++
      ) {
        const frame = timestamps[cursor];
        const data = dynamic
          ? await getOriginalFrame(
              join(this.root, id),
              frame.timestampMs,
              signal
            )
          : await readImage(
              join(this.root, id),
              frame.name,
              responseBudget - size
            );
        if (!data || size + data.length > responseBudget) {
          if (!images.length)
            throw new CaptureError('image_response_budget_exceeded');
          break;
        }
        if (!data.length) throw new CaptureError('frame_unavailable');
        size += data.length;
        images.push({ timestampMs: frame.timestampMs, data });
      }
    } finally {
      job.readers--;
    }
    getLogger().info(
      { captureId: id, bytes: size, images: images.length },
      'Video frames retrieved'
    );
    return { images, nextOffset: cursor < timestamps.length ? cursor : null };
  }
}
