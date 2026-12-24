import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { BrowserContext } from '../server.js';
import type { VideoJobs } from '../../video/jobs.js';
import { captureOptions } from '../../video/types.js';
import { requireDriver } from './driver-context.js';

const idShape = { captureId: z.string().uuid() };
const text = (data: unknown) => ({
  type: 'text' as const,
  text: JSON.stringify(data)
});
const image = (data: Buffer) => ({
  type: 'image' as const,
  mimeType: 'image/jpeg',
  data: data.toString('base64')
});

export function registerVideoTools(
  server: McpServer,
  context: BrowserContext,
  jobs: VideoJobs
): void {
  server.tool(
    'video_capture_start',
    'Start an asynchronous capture in the active browser tab. Set recordingPermitted only when recording is authorized.',
    captureOptions,
    async (options) => {
      const driver = requireDriver(context);
      if (!driver.captureVideo)
        throw new Error('Video capture is unavailable for this driver.');
      const capture = driver.captureVideo.bind(driver);
      return {
        content: [
          text({
            ...jobs.start(options, capture),
            pollWith: 'video_capture_status'
          })
        ]
      };
    }
  );
  server.tool(
    'video_capture_status',
    'Poll a video capture owned by this Pilot server.',
    idShape,
    async ({ captureId }) => ({ content: [text(jobs.status(captureId))] })
  );
  server.tool(
    'video_capture_stop',
    'Stop recording gracefully and process any usable partial result.',
    idShape,
    async ({ captureId }) => ({ content: [text(jobs.stop(captureId))] })
  );
  server.tool(
    'video_capture_cancel',
    'Cancel a running video capture and discard its temporary artifacts.',
    idShape,
    async ({ captureId }) => ({ content: [text(jobs.cancel(captureId))] })
  );
  server.tool(
    'video_capture_get_manifest',
    'Get the manifest and artifact inventory for a completed or partial capture.',
    idShape,
    async ({ captureId }) => ({ content: [text(jobs.manifest(captureId))] })
  );
  server.tool(
    'video_capture_get_frames',
    'Get timestamped JPEG images. Pass nextOffset with the same time range to continue.',
    {
      ...idShape,
      from: z.number().min(0).max(600).default(0),
      to: z.number().min(0).max(600).optional(),
      limit: z.number().int().min(1).max(8).default(4),
      offset: z.number().int().min(0).max(2400).default(0),
      interval: z.number().min(0.25).max(60).optional(),
      originalResolution: z.boolean().default(false)
    },
    async ({ captureId, ...query }) => {
      const { images, nextOffset } = await jobs.frames(captureId, query);
      return {
        content: [
          text({
            frames: images.map(({ timestampMs }) => ({ timestampMs })),
            nextOffset
          }),
          ...images.map(({ data }) => image(data))
        ]
      };
    }
  );
  server.tool(
    'video_capture_get_contact_sheet',
    'Get a timestamped contact sheet as a JPEG image.',
    idShape,
    async ({ captureId }) => ({
      content: [image(await jobs.contactSheet(captureId))]
    })
  );
  server.tool(
    'video_capture_delete',
    'Permanently delete the capture and its artifacts.',
    { ...idShape, confirm: z.literal(true) },
    async ({ captureId }) => {
      await jobs.delete(captureId);
      return { content: [text({ captureId, deleted: true })] };
    }
  );
}
