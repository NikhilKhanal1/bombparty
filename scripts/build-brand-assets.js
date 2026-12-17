// Batch 82: draws the link preview image and the install icons from SITE in
// site.js, so a rename or re-skin is: edit SITE, run this, bump assetVersion.
//
//   node scripts/build-brand-assets.js
//
// Needs Playwright with Chromium (a dev machine tool, not a server dependency):
// each image is a small HTML/SVG page screenshotted at its exact pixel size.
// Output (committed): public/og.png and public/icons/*.png.
// The art is deliberately plain: a flat dark card, the name, a bomb from circles.
const path = require('path');
const fs = require('fs');
const { SITE, escapeHtml } = require('../site');

let chromium;
try { ({ chromium } = require('playwright')); }
catch (e) { console.error('Playwright is not installed. Install it (npm i -g playwright) and rerun.'); process.exit(1); }

const PUBLIC = path.join(__dirname, '..', 'public');

// Bomb glyph in a 100x100 box: body, highlight, cap, fuse, spark. `scale`
// shrinks it around the centre (maskable icons keep art inside the middle 80%).
function bombSvg(size, scale) {
  const k = scale == null ? 1 : scale;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 100 100">
  <g transform="translate(50 50) scale(${k}) translate(-50 -50)">
    <path d="M62 30 Q70 14 82 18" fill="none" stroke="${SITE.mutedColor}" stroke-width="4.5" stroke-linecap="round"/>
    <rect x="50" y="24" width="18" height="13" rx="3" transform="rotate(28 59 30)" fill="#2c2f36"/>
    <circle cx="46" cy="58" r="30" fill="#0e0f12" stroke="#3e424b" stroke-width="2.5"/>
    <path d="M26 50 A22 22 0 0 1 40 35" fill="none" stroke="${SITE.textColor}" stroke-opacity="0.35" stroke-width="4" stroke-linecap="round"/>
    <circle cx="84" cy="17" r="6.5" fill="${SITE.accentColor}"/>
    <circle cx="84" cy="17" r="2.8" fill="#ffd23f"/>
  </g>
</svg>`;
}

function page(w, h, body) {
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><style>
  html,body{margin:0;width:${w}px;height:${h}px;overflow:hidden;background:${SITE.backgroundColor};}
  body{font-family:"DejaVu Sans","Helvetica Neue",Arial,sans-serif;color:${SITE.textColor};}
  </style></head><body>${body}</body></html>`;
}

function ogHtml() {
  const len = Array.from(SITE.name).length;
  const nameSize = len <= 10 ? 104 : len <= 16 ? 84 : 64;
  return page(1200, 630, `
  <div style="position:absolute;inset:0;display:flex;align-items:center;gap:56px;padding:0 90px;box-sizing:border-box;">
    <div style="flex:none;width:300px;height:300px;">${bombSvg(300)}</div>
    <div style="min-width:0;">
      <div style="font-size:${nameSize}px;font-weight:700;letter-spacing:-2px;line-height:1.05;">${escapeHtml(SITE.name)}</div>
      <div style="margin-top:26px;font-size:36px;line-height:1.3;color:${SITE.mutedColor};max-width:660px;">${escapeHtml(SITE.tagline)}</div>
    </div>
  </div>
  <div style="position:absolute;left:0;right:0;bottom:0;height:12px;background:${SITE.accentColor};"></div>`);
}

// rounded: transparent corners for the plain icons; maskable and Apple icons
// are full-bleed squares (the OS cuts its own shape).
function iconHtml(size, { rounded, scale }) {
  const radius = rounded ? Math.round(size * 0.22) : 0;
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><style>
  html,body{margin:0;width:${size}px;height:${size}px;overflow:hidden;background:transparent;}
  .tile{width:${size}px;height:${size}px;border-radius:${radius}px;background:${SITE.backgroundColor};}
  </style></head><body><div class="tile">${bombSvg(size, scale)}</div></body></html>`;
}

(async () => {
  fs.mkdirSync(path.join(PUBLIC, 'icons'), { recursive: true });
  const jobs = [
    { file: 'og.png', w: 1200, h: 630, html: ogHtml(), opaque: true },
    { file: 'icons/icon-192.png', w: 192, h: 192, html: iconHtml(192, { rounded: true, scale: 0.9 }) },
    { file: 'icons/icon-512.png', w: 512, h: 512, html: iconHtml(512, { rounded: true, scale: 0.9 }) },
    { file: 'icons/icon-maskable-512.png', w: 512, h: 512, html: iconHtml(512, { rounded: false, scale: 0.62 }), opaque: true },
    { file: 'icons/apple-touch-icon.png', w: 180, h: 180, html: iconHtml(180, { rounded: false, scale: 0.8 }), opaque: true },
    { file: 'icons/favicon-32.png', w: 32, h: 32, html: iconHtml(32, { rounded: true, scale: 1 }) },
  ];
  const browser = await chromium.launch();
  try {
    for (const j of jobs) {
      const pg = await browser.newPage({ viewport: { width: j.w, height: j.h }, deviceScaleFactor: 1 });
      await pg.setContent(j.html);
      const out = path.join(PUBLIC, j.file);
      await pg.screenshot({ path: out, omitBackground: !j.opaque, clip: { x: 0, y: 0, width: j.w, height: j.h } });
      await pg.close();
      console.log(`${j.file}  ${j.w}x${j.h}  ${fs.statSync(out).size} bytes`);
    }
  } finally { await browser.close(); }
})().catch(err => { console.error(err); process.exit(1); });
