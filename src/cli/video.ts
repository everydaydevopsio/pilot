import { parseArgs } from 'node:util';
import { createMcpServer, type BrowserContext } from '../mcp/server.js';
import { createDriver } from '../browser/driver/factory.js';
import { loadConfig, type Config } from '../util/config.js';
import { CaptureOptionsSchema } from '../video/types.js';
import { VideoJobs } from '../video/jobs.js';

export async function runVideo(args: string[], config: Config): Promise<void> {
  if (args[0] !== 'capture')
    throw new Error('Use pilot video capture --url <url>.');
  const { values } = parseArgs({
    args: args.slice(1),
    options: {
      url: { type: 'string' },
      selector: { type: 'string' },
      strategy: { type: 'string' },
      'max-duration': { type: 'string' },
      'max-bytes': { type: 'string' },
      interval: { type: 'string' },
      'recording-permitted': { type: 'boolean' },
      json: { type: 'boolean' }
    }
  });
  if (!values.url) throw new Error('--url is required.');
  const options = CaptureOptionsSchema.parse({
    url: values.url,
    selector: values.selector,
    strategy: values.strategy,
    maxDuration:
      values['max-duration'] === undefined
        ? undefined
        : Number(values['max-duration']),
    maxBytes:
      values['max-bytes'] === undefined
        ? undefined
        : Number(values['max-bytes']),
    interval:
      values.interval === undefined ? undefined : Number(values.interval),
    recordingPermitted: values['recording-permitted']
  });
  const jobs = new VideoJobs();
  let context: BrowserContext | undefined;
  const { cleanup } = await createMcpServer({ bufferSize: 1000 }, (created) => {
    context = created;
  });
  const driver = createDriver('chrome', loadConfig(config), context!);
  let id: string | undefined;
  let interrupted = false;
  const stop = () => {
    if (!id) return;
    if (interrupted) jobs.cancel(id);
    else jobs.stop(id);
    interrupted = true;
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  try {
    await driver.launch();
    if (!driver.captureVideo)
      throw new Error('Video capture is unavailable for this driver.');
    id = jobs.start(options, driver.captureVideo.bind(driver)).captureId;
    await jobs.wait(id);
    const status = jobs.status(id);
    const result = ['completed', 'partially_completed'].includes(status.state)
      ? jobs.manifest(id)
      : status;
    process.stdout.write(
      JSON.stringify(result, null, values.json ? 0 : 2) + '\n'
    );
    if (status.state === 'failed' || status.state === 'cancelled')
      process.exitCode = 1;
  } finally {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
    await jobs.close();
    await driver.destroy();
    await cleanup();
  }
}
