# Demo media

Regenerates `assets/demo.mp4`, `assets/demo.gif`, `assets/og-preview.png` `website/poster.jpg` and `website/plan.png`, and copies the video and the card to `website/`.

Needs Node.js 22.18 or later, `ffmpeg` and `ffprobe` on PATH, and the free ports 18600 and 18610. From the root of the repository:

```sh
npm ci && npm run build
npx playwright install chromium
node scripts/demo/record.mjs
node scripts/demo/og.mjs
```

To use another Playwright install, set `PLAYWRIGHT_DIR` to the folder that contains its `node_modules`.

- Everything shown is the real page connected to the simulated home in `examples/home.ts`. No real device is involved.
- The recording only adds the caption bar and the pointer. The opening card shows the real output, with the temporary recordings folder replaced by the default one.

`assets/logo.svg` is written by hand; `website/logo.svg` is a copy.
