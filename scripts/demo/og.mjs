// Takes two screenshots of the real page: one for the social card (assets/og-preview.png, 1280x640)
// and one of the dialog before a replay (website/plan.png).
import { copyFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { fromRepo, loadPlaywright, PAGE, sleep, startHome } from './home.mjs';

const { chromium } = loadPlaywright();
const home = await startHome();
let browser;
try {
  browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1160, height: 620 }, deviceScaleFactor: 2, colorScheme: 'dark' });
  await page.goto(PAGE);
  await page.click('#tab-changes');
  await page.click('#quiet');
  await sleep(9000);
  await page.click('#mark');
  await home.send('simulation/door', 'open');
  await sleep(4500);
  await page.click('#changes li:has-text("hallway/door") button');
  await page.click('#tab-history');
  await sleep(600);
  const shot = await page.screenshot();

  await page.click('#record');
  await home.send('zigbee2mqtt/living_room/desk_lamp/set', '{"state":"ON"}');
  await sleep(2000);
  await page.click('#record');
  await page.click('#open-recordings');
  await page.click('#recordings button:has-text("Replay")');
  await page.click('#replay-form summary');
  await page.locator('#recordings-dialog').screenshot({ path: fromRepo('website/plan.png') });

  const card = await browser.newPage({ viewport: { width: 1280, height: 640 } });
  await card.goto(pathToFileURL(fromRepo('scripts/demo/og.html')).href);
  await card.evaluate(async (source) => {
    const image = document.querySelector('img');
    image.src = source;
    await image.decode();
  }, `data:image/png;base64,${shot.toString('base64')}`);
  const target = fromRepo('assets/og-preview.png');
  await card.screenshot({ path: target });
  await copyFile(target, fromRepo('website/og-preview.png'));
} finally {
  await browser?.close();
  await home.stop();
}
