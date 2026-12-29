// Starts the simulated home of examples/home.ts with the built CLI behind it, on the default ports.
import { spawn, spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const PAGE = 'http://localhost:18600';
export const fromRepo = (file) => fileURLToPath(new URL(`../../${file}`, import.meta.url));
export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Resolves once topicscope is connected. `log()` returns what the CLI printed. */
export async function startHome() {
  const data = await mkdtemp(path.join(os.tmpdir(), 'topicscope-demo-'));
  const child = spawn(process.execPath, [fromRepo('examples/home.ts'), '--data', data], {
    stdio: ['ignore', 'pipe', 'inherit'],
    windowsHide: true,
  });
  let output = '';
  child.stdout.setEncoding('utf8').on('data', (chunk) => {
    output += chunk;
  });
  const stop = async () => {
    if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F']);
    else child.kill('SIGTERM');
    await rm(data, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  };
  const deadline = Date.now() + 20_000;
  while (!output.includes('connected to')) {
    if (child.exitCode !== null || Date.now() > deadline) {
      await stop();
      throw new Error(`The example did not start:\n${output}`);
    }
    await sleep(50);
  }
  const { MqttClient } = await import(pathToFileURL(fromRepo('dist/mqtt/client.js')).href);
  const hand = new MqttClient({ host: '127.0.0.1', port: 18610, tls: null, version: 5, clientId: 'demo-hand' });
  await hand.connect();
  return {
    // The temporary folder of the demo is shown as the default folder.
    log: () => output.slice(output.indexOf('topicscope ')).replace(data, '~/.topicscope/recordings'),
    /** Does what a person in the house would do. */
    send: (topic, payload) => hand.publish({ topic, payload: Buffer.from(payload), qos: 0, retain: false }),
    stop: async () => {
      await hand.end();
      await stop();
    },
  };
}

/** Playwright from PLAYWRIGHT_DIR if set, otherwise from the node_modules of the repository. */
export function loadPlaywright() {
  const base = process.env.PLAYWRIGHT_DIR ? path.resolve(process.env.PLAYWRIGHT_DIR) : fromRepo('.');
  return createRequire(path.join(base, 'noop.js'))('playwright');
}
