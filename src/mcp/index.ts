#!/usr/bin/env node

import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createMcpServer } from './server.js';
import { loadConfig } from '../util/config.js';
import { createLogger } from '../util/logger.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const pkg = JSON.parse(
  readFileSync(join(__dirname, '../../package.json'), 'utf-8')
) as { version: string; description: string; name: string };

const args = process.argv.slice(2);

async function run(): Promise<void> {
  if (args.includes('--version') || args.includes('-v')) {
    console.log(pkg.version);
    return;
  }

  if (args.includes('--help') || args.includes('-h')) {
    console.log(`${pkg.name} v${pkg.version}`);
    console.log(pkg.description);
    console.log('');
    console.log('Usage: pilot [command] [options]');
    console.log('');
    console.log('Commands:');
    console.log('  init [--agent claude|codex|both] [--force]');
    console.log(
      '                    Install the Pilot skill (default: claude)'
    );
    console.log(
      '  check             Run Linux browser-launch preflight checks'
    );
    console.log('  video capture     Capture and process a website video');
    console.log('  (default)         Start the MCP server on stdio');
    console.log('');
    console.log('Options:');
    console.log('  --version, -v     Show version number');
    console.log('  --help, -h        Show this help message');
    console.log('');
    console.log('Environment variables:');
    console.log(
      '  PILOT_CDP_PORT          Chrome DevTools Protocol port (default: 9222)'
    );
    console.log(
      '  PILOT_CDP_HOST          Chrome DevTools Protocol host (default: 127.0.0.1)'
    );
    console.log(
      '  PILOT_MCP_BUFFER_SIZE   Console event buffer size (default: 1000)'
    );
    console.log(
      '  PILOT_LOG_LEVEL         Log level: trace|debug|info|warn|error|fatal (default: info)'
    );
    console.log(
      '  PILOT_PROFILE_NAME      Browser profile name (default: profile1)'
    );
    console.log(
      '  PILOT_CHROME_NO_SANDBOX Override Chrome sandbox (true/false)'
    );
    console.log('  PILOT_VIEWPORT          Viewport preset (default: desktop)');
    console.log(
      '                        Presets: desktop, desktop-small, tablet,'
    );
    console.log(
      '                        tablet-landscape, mobile, mobile-landscape, mobile-small'
    );
    return;
  }

  const subcommand = args[0] && !args[0].startsWith('-') ? args[0] : null;

  const baseConfig = loadConfig();
  createLogger(baseConfig.logLevel);

  if (subcommand === 'init') {
    const { runInit } = await import('../cli/init.js');
    const force = args.includes('--force');
    const agentArg = args.find((arg) => arg.startsWith('--agent='));
    const agentIndex = args.indexOf('--agent');
    const agent =
      agentArg?.slice('--agent='.length) ??
      (agentIndex >= 0 ? args[agentIndex + 1] : undefined) ??
      'claude';
    if (!['claude', 'codex', 'both'].includes(agent)) {
      throw new Error('--agent must be one of: claude, codex, both');
    }
    await runInit({
      force,
      agent: agent as 'claude' | 'codex' | 'both'
    });
    return;
  }

  if (subcommand === 'video') {
    const { runVideo } = await import('../cli/video.js');
    await runVideo(args.slice(1), baseConfig);
    return;
  }

  if (subcommand === 'check') {
    const { runCheck } = await import('../cli/linux-check.js');
    await runCheck();
    return;
  }

  const config = {
    bufferSize: parseInt(process.env.PILOT_MCP_BUFFER_SIZE ?? '1000', 10),
    cdpPort: process.env.PILOT_CDP_PORT
      ? parseInt(process.env.PILOT_CDP_PORT, 10)
      : undefined,
    cdpHost: process.env.PILOT_CDP_HOST
  };

  const { server, cleanup } = await createMcpServer(config);
  const transport = new StdioServerTransport();

  async function shutdown(): Promise<void> {
    await cleanup();
    process.exit(0);
  }

  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());

  await server.connect(transport);
  console.error('[pilot] MCP server running on stdio');
}

run().catch((err) => {
  console.error('[pilot] Failed to start:', err);
  process.exit(1);
});
