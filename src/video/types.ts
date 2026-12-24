import { z } from 'zod';

export const captureOptions = {
  url: z.string().url().optional(),
  selector: z.string().min(1).max(1000).optional(),
  strategy: z.enum(['auto', 'direct', 'screen']).default('auto'),
  recordingPermitted: z.boolean().default(false),
  maxDuration: z.number().int().min(1).max(600).default(120),
  maxBytes: z
    .number()
    .int()
    .min(1_000_000)
    .max(512_000_000)
    .default(100_000_000),
  interval: z.number().min(0.25).max(30).default(1)
};

export const CaptureOptionsSchema = z.object(captureOptions);
export type CaptureOptions = z.infer<typeof CaptureOptionsSchema>;
export type Strategy = 'direct' | 'screen';

export interface Crop {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface RawCapture {
  strategy: Strategy;
  source: string;
  expectedDuration: number | null;
  complete: boolean;
  crop?: Crop;
  droppedFrames?: number;
  warnings: string[];
}

export interface CaptureTask {
  options: CaptureOptions;
  destination: string;
  signal: AbortSignal;
  stopRequested(): boolean;
  report(strategy: Strategy, reason?: string): void;
  progress(seconds: number): void;
}

export class CaptureError extends Error {
  constructor(
    readonly code: string,
    readonly terminal = false
  ) {
    super(code);
  }
}

export function failureCode(error: unknown, fallback: string): string {
  return error instanceof CaptureError ? error.code : fallback;
}

export function sanitizeSource(source: string): string {
  // The path can contain bearer tokens too. Only persist the origin.
  return new URL(source).origin;
}
