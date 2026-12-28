// Records the real page while the simulated home runs, and produces demo.mp4, demo.gif and poster.jpg.
import { spawn } from 'node:child_process';
import { copyFile, mkdtemp, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { fromRepo, loadPlaywright, PAGE, sleep, startHome } from './home.mjs';

const SIZE = { width: 1920, height: 1080 };
/** The page is laid out as if it were 1280x720, so that the text stays readable in the GIF. */
const ZOOM = 1.5;
const MP4_LIMIT = 10_000_000;
const GIF_LIMIT = 5_000_000;
const GIF_ATTEMPTS = [
  { fps: 10, width: 960 },
  { fps: 8, width: 960 },
  { fps: 8, width: 800 },
  { fps: 6, width: 800 },
];
/** The GIF ends after the diff of the door, to stay small enough for the README. */
const GIF_PART = ['-ss', '3.5', '-t', '22'];
const LAMP = 'zigbee2mqtt/living_room/desk_lamp';

const mb = (bytes) => `${(bytes / 1e6).toFixed(2)} MB`;

function run(cmd, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let out = '';
    let err = '';
    child.stdout.on('data', (chunk) => (out += chunk));
    child.stderr.on('data', (chunk) => (err += chunk));
    child.on('error', (error) => reject(new Error(`${cmd} could not start (is it on PATH?): ${error.message}`)));
    child.on('close', (code) => (code === 0 ? resolve(out) : reject(new Error(`${cmd} exited with ${code}:\n${err}`))));
  });
}
const ffmpeg = (...args) => run('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...args]);

/** Types the command on the opening card and prints the real output below it. */
async function intro(page, output) {
  await page.goto(pathToFileURL(fromRepo('scripts/demo/intro.html')).href);
  await sleep(700);
  await page.evaluate(async (text) => {
    const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    const line = document.querySelector('span');
    for (const char of 'npx topicscope mqtt://localhost:18610') {
      line.textContent += char;
      await wait(40);
    }
    await wait(300);
    document.querySelector('pre').append(`\n${text}`);
  }, output);
  await sleep(1400);
}

/** Zooms the page and adds a caption line and a visible pointer. */
async function dress(page) {
  await page.evaluate((zoom) => {
    const style = document.createElement('style');
    style.textContent = `
      html { overflow: hidden; }
      body { zoom: ${zoom}; height: calc(100vh / ${zoom}) !important; padding-bottom: 54px; }
      #demo-caption { position: fixed; inset: auto 0 0; margin: 0; border: 0; width: auto; height: 54px; display: grid; place-items: center;
        background: #b8e34a; color: #131a04; font: 650 21px system-ui, "Segoe UI", sans-serif; }
      #demo-pointer { position: fixed; inset: 0 auto auto 0; padding: 0; z-index: 9; width: 22px; height: 22px; margin: -11px; border-radius: 50%;
        background: rgb(79 211 196 / 0.4); border: 2px solid #4fd3c4; pointer-events: none; transition: transform 0.35s ease; }`;
    document.head.append(style);
    for (const id of ['demo-caption', 'demo-pointer']) {
      const element = Object.assign(document.createElement('div'), { id, popover: 'manual' });
      document.body.append(element);
      element.showPopover();
    }
    document.querySelector('#demo-pointer').style.transform = 'translate(640px, 330px)';
    // Popovers are drawn in the order in which they were shown. A dialog would cover both.
    const { showModal } = HTMLDialogElement.prototype;
    HTMLDialogElement.prototype.showModal = function () {
      showModal.call(this);
      for (const id of ['demo-caption', 'demo-pointer']) {
        const element = document.getElementById(id);
        element.hidePopover();
        element.showPopover();
      }
    };
  }, ZOOM);
}

const say = (page, text) =>
  page.evaluate((value) => {
    document.querySelector('#demo-caption').textContent = value;
  }, text);

/** Moves the pointer to an element, waits for it to arrive, and clicks. */
async function click(page, selector) {
  const locator = page.locator(selector).first();
  const box = await locator.boundingBox();
  if (!box) throw new Error(`Not on screen: ${selector}`);
  const at = { x: box.x + Math.min(box.width / 2, 260), y: box.y + box.height / 2 };
  await page.evaluate(
    ([x, y]) => {
      document.querySelector('#demo-pointer').style.transform = `translate(${x}px, ${y}px)`;
    },
    [at.x / ZOOM, at.y / ZOOM],
  );
  await sleep(450);
  await locator.click();
}

async function type(page, selector, text) {
  await click(page, selector);
  await page.keyboard.type(text, { delay: 50 });
}

async function tour(page, home) {
  await intro(page, home.log());
  await page.goto(PAGE);
  await page.waitForSelector('#tree .row');
  await dress(page);
  await say(page, 'Everything on the broker, as a tree. Device names come from the discovery messages.');
  await sleep(1200);
  await click(page, '#open-all');
  await sleep(1500);
  await type(page, '#search', '+/+/climate');
  await say(page, 'Search by text, by topic filter or by device name.');
  await sleep(1100);
  await click(page, '[data-path="zigbee2mqtt/kitchen/climate"]');
  await sleep(1000);
  await click(page, '#tab-chart');
  await say(page, 'Any numeric field is a chart.');
  await sleep(1800);

  await click(page, '#tab-changes');
  await page.fill('#search', '');
  await say(page, 'Which topic is the front door? Press Mark now, then open the door.');
  await sleep(500);
  await click(page, '#quiet');
  await click(page, '#mark');
  await sleep(900);
  await home.send('simulation/door', 'open');
  await sleep(2000);
  await click(page, '#changes li:has-text("hallway/door") button');
  await say(page, 'There it is. The diff shows what the door sent.');
  await click(page, '#tab-history');
  await sleep(2500);

  await say(page, 'Record a session, here somebody switching the lamp on.');
  await click(page, '#record');
  await sleep(700);
  await home.send(`${LAMP}/set`, '{"state":"ON"}');
  await sleep(700);
  await click(page, '#record');
  await home.send(`${LAMP}/set`, '{"state":"OFF"}');
  await sleep(500);
  await click(page, '#open-recordings');
  await sleep(500);
  await click(page, '#recordings button:has-text("Replay")');
  await say(page, 'A replay moves real devices. So you see the plan, and type the broker name first.');
  await sleep(2600);
  await type(page, '#replay-form [name=confirm]', 'localhost');
  await sleep(500);
  await click(page, '#replay-form [type=submit]');
  await page.waitForSelector('#job-text:has-text("Replay finished")');
  await sleep(800);

  await say(page, 'Clear what old devices left behind. A backup is written first.');
  await click(page, '#open-clear');
  await page.fill('#clear-find [name=filter]', '');
  await type(page, '#clear-find [name=filter]', 'old-weather-station/#');
  await click(page, '#clear-find [type=submit]');
  await page.waitForSelector('#clear-form .warning');
  await sleep(1500);
  await type(page, '#clear-form [name=confirm]', 'localhost');
  await click(page, '#clear-form [type=submit]');
  await page.waitForSelector('#job-text:has-text("Cleared 12 of 12")');
  await sleep(2000);
}

async function record(workDir) {
  const { chromium } = loadPlaywright();
  const home = await startHome();
  let browser;
  try {
    // Something for the history and the chart.
    await sleep(25_000);
    browser = await chromium.launch();
    const context = await browser.newContext({
      viewport: SIZE,
      colorScheme: 'dark',
      bypassCSP: true, // for the caption and the pointer, which are not part of the product
      recordVideo: { dir: workDir, size: SIZE },
    });
    const page = await context.newPage();
    page.on('pageerror', (error) => console.error(`page error: ${error.message}`));
    await tour(page, home);
    await context.close();
    return await page.video().path();
  } finally {
    await browser?.close();
    await home.stop();
  }
}

async function makeGif(source, target, workDir) {
  const palette = path.join(workDir, 'palette.png');
  for (const { fps, width } of GIF_ATTEMPTS) {
    const filter = `fps=${fps},scale=${width}:-2:flags=lanczos`;
    await ffmpeg(...GIF_PART, '-i', source, '-vf', `${filter},palettegen=stats_mode=full`, '-frames:v', '1', '-update', '1', palette);
    await ffmpeg(...GIF_PART, '-i', source, '-i', palette, '-lavfi', `${filter}[v];[v][1:v]paletteuse=dither=none:diff_mode=rectangle`, '-loop', '0', target);
    const { size } = await stat(target);
    console.log(`demo.gif: ${width} px, ${fps} fps, ${mb(size)}`);
    if (size < GIF_LIMIT) return;
  }
  throw new Error('demo.gif is 5 MB or more');
}

const workDir = await mkdtemp(path.join(os.tmpdir(), 'topicscope-video-'));
try {
  const video = await record(workDir);
  const mp4 = fromRepo('assets/demo.mp4');
  // The first moments are a blank page.
  await ffmpeg('-i', video, '-ss', '0.6', '-an', '-vf', 'fps=30,scale=in_color_matrix=bt601:out_color_matrix=bt709,format=yuv420p',
    '-c:v', 'libx264', '-preset', 'slow', '-crf', '21', '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709',
    '-movflags', '+faststart', mp4);
  const seconds = Number(await run('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', mp4]));
  const { size } = await stat(mp4);
  console.log(`demo.mp4: ${seconds.toFixed(1)} s, ${mb(size)}`);
  if (seconds < 30 || seconds > 60 || size >= MP4_LIMIT) throw new Error('demo.mp4 must be 30-60 s and under 10 MB');
  await makeGif(mp4, fromRepo('assets/demo.gif'), workDir);
  await copyFile(mp4, fromRepo('website/demo.mp4'));
  await ffmpeg('-ss', '23', '-i', mp4, '-vf', 'scale=1280:-2', '-frames:v', '1', '-q:v', '5', fromRepo('website/poster.jpg'));
} finally {
  await rm(workDir, { recursive: true, force: true, maxRetries: 5 });
}
