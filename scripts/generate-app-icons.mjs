#!/usr/bin/env node
/**
 * Generate every Huntian app-icon asset from the committed source sprites.
 *
 * Refresh the checked-in PNG sources from public/icons/orbit.svg with --orbit:
 *   public/icons/source-mark.png     transparent mark (glyph + orbit ring)
 *   public/icons/source-lockup.png   transparent horizontal lockup (mark + 浑天)
 *
 * Outputs:
 *   public/icon.svg / public/logo.svg        canonical vector+raster masters
 *   public/icon.png                          1024 desktop icon (HIG margins)
 *   public/icon-win.png                      1024 full-bleed icon (Win/Linux)
 *   public/icons/variants/*.png              12 runtime dock/taskbar variants
 *   public/icons/variants/macos/*.png        same, on the 824px macOS grid
 *   public/brand/mark.png                    in-app brand mark (sidebar/logo)
 *   public/brand/wordmark-mask.png           in-app 浑天 wordmark silhouette
 *   build/icons/{16..512}.png                Linux hicolor sizes
 *   public/tray-icon.png / @2x.png           tray color (16/32)
 *   public/tray-iconTemplate.png / @2x.png   macOS menu-bar template (22/44)
 *   public/tray-icon.ico                     multi-size Windows tray icon
 *
 * Run: node scripts/generate-app-icons.mjs
 * Requires devDependencies: @resvg/resvg-js, pngjs
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Resvg } from "@resvg/resvg-js";
import { PNG } from "pngjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PUB = path.join(ROOT, "public");
const MARK_SRC = path.join(PUB, "icons", "source-mark.png");
const LOCKUP_SRC = path.join(PUB, "icons", "source-lockup.png");

const BRAND_BG = "#1C2526";
const RAINBOW_STOPS = [
  [239, 68, 68],
  [249, 115, 22],
  [234, 179, 8],
  [34, 197, 94],
  [6, 182, 212],
  [59, 130, 246],
  [168, 85, 247],
];

const VARIANTS = {
  original: { bg: BRAND_BG, border: "#ffffff", borderOpacity: 0.08, sprite: "original" },
  bright: { bg: "#0EA5E9", border: "#ffffff", borderOpacity: 0.55, sprite: "white" },
  dark: { bg: "#0F172A", border: "#ffffff", borderOpacity: 0.35, sprite: "original" },
  colorful: { bg: "#EA580C", border: "#ffffff", borderOpacity: 0.5, sprite: "white" },
  "high-contrast": { bg: "#000000", border: "#ffffff", borderOpacity: 0.9, sprite: "original" },
  "white-navy": { bg: "#FFFFFF", border: "#CBD5E1", borderOpacity: 0.85, sprite: "tint:#0A1A3A" },
  "white-sky": { bg: "#FFFFFF", border: "#CBD5E1", borderOpacity: 0.85, sprite: "tint:#0284C7" },
  "white-rose": { bg: "#FFFFFF", border: "#CBD5E1", borderOpacity: 0.85, sprite: "tint:#E11D48" },
  "white-emerald": { bg: "#FFFFFF", border: "#CBD5E1", borderOpacity: 0.85, sprite: "tint:#059669" },
  "white-amber": { bg: "#FFFFFF", border: "#CBD5E1", borderOpacity: 0.85, sprite: "tint:#D97706" },
  "white-violet": { bg: "#FFFFFF", border: "#CBD5E1", borderOpacity: 0.85, sprite: "tint:#7C3AED" },
  rainbow: { bg: "#FFFFFF", border: "#CBD5E1", borderOpacity: 0.85, sprite: "rainbow" },
};

const lum = (d, i) => 0.2126 * d[i] + 0.7152 * d[i + 1] + 0.0722 * d[i + 2];

function readPng(file) {
  return PNG.sync.read(fs.readFileSync(file));
}

function writePng(png, file) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, PNG.sync.write(png));
}

/* ---------------------------------------------------------------- extract */

function alphaBounds(png, threshold) {
  const { width: w, height: h, data } = png;
  let minX = w, minY = h, maxX = -1, maxY = -1;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (data[(y * w + x) * 4 + 3] > threshold) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }
  return { minX, minY, maxX, maxY };
}

/** Dark backgrounds become transparent; bright artwork keeps full alpha. */
function extractAlpha(png, x0, y0, x1, y1) {
  const w = x1 - x0 + 1;
  const h = y1 - y0 + 1;
  const out = new PNG({ width: w, height: h });
  // Alpha comes from the max channel: luminance would treat saturated blues
  // as translucent and wash them out when unpremultiplied.
  const BG = [0, 10, 25];
  const NOISE = 45;
  const FULL = 140;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const si = ((y + y0) * png.width + (x + x0)) * 4;
      const di = (y * w + x) * 4;
      const l = Math.max(png.data[si], png.data[si + 1], png.data[si + 2]);
      let a = (l - NOISE) / (FULL - NOISE);
      a = a <= 0 ? 0 : a >= 1 ? 1 : a;
      out.data[di + 3] = Math.round(a * 255);
      if (a > 0.004) {
        for (let c = 0; c < 3; c++) {
          const un = (png.data[si + c] - BG[c] * (1 - a)) / a;
          out.data[di + c] = Math.max(0, Math.min(255, Math.round(un)));
        }
      } else {
        out.data[di] = out.data[di + 1] = out.data[di + 2] = 0;
      }
    }
  }
  return out;
}

/** Zero near-invisible alpha: the noise floor would widen bounds and smudge variants. */
function denoiseAlpha(png, floor) {
  for (let i = 3; i < png.data.length; i += 4) {
    if (png.data[i] < floor) png.data[i - 3] = png.data[i - 2] = png.data[i - 1] = png.data[i] = 0;
  }
  return png;
}

/** Drop small fragments the cut column sliced off a text glyph. */
function dropCutShards(png, maxSize) {
  const { width: w, height: h, data } = png;
  const seen = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const id = y * w + x;
      if (seen[id] || data[id * 4 + 3] <= 30) continue;
      const stack = [[x, y]];
      seen[id] = 1;
      const px = [];
      let maxX = x;
      while (stack.length) {
        const [cx, cy] = stack.pop();
        px.push([cx, cy]);
        if (cx > maxX) maxX = cx;
        for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1]]) {
          const nx = cx + dx;
          const ny = cy + dy;
          if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
          const nid = ny * w + nx;
          if (!seen[nid] && data[nid * 4 + 3] > 30) {
            seen[nid] = 1;
            stack.push([nx, ny]);
          }
        }
      }
      if (px.length < maxSize && maxX >= w - 2) {
        for (const [cx, cy] of px) {
          const i = (cy * w + cx) * 4;
          data[i] = data[i + 1] = data[i + 2] = data[i + 3] = 0;
        }
      }
    }
  }
  return png;
}

function cropPng(png, b) {
  const w = b.maxX - b.minX + 1;
  const h = b.maxY - b.minY + 1;
  const out = new PNG({ width: w, height: h });
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const si = ((y + b.minY) * png.width + (x + b.minX)) * 4;
      const di = (y * w + x) * 4;
      out.data[di] = png.data[si];
      out.data[di + 1] = png.data[si + 1];
      out.data[di + 2] = png.data[si + 2];
      out.data[di + 3] = png.data[si + 3];
    }
  }
  return out;
}

function extract(artworkPath) {
  const src = readPng(artworkPath);
  const { width: w, height: h, data } = src;
  const counts = new Array(w).fill(0);
  for (let x = 0; x < w; x++) {
    for (let y = 0; y < h; y++) if (lum(data, (y * w + x) * 4) > 60) counts[x]++;
  }
  // The mark/text separator is the quietest column between the two clusters.
  let cut = -1;
  let best = Infinity;
  for (let x = Math.floor(w * 0.4); x < Math.floor(w * 0.65); x++) {
    if (counts[x] < best) {
      best = counts[x];
      cut = x;
    }
  }
  const markRaw = extractAlpha(src, 0, 0, cut, h - 1);
  denoiseAlpha(markRaw, 35);
  dropCutShards(markRaw, 1000);
  const mark = cropPng(markRaw, alphaBounds(markRaw, 30));
  const lockRaw = extractAlpha(src, 0, 0, w - 1, h - 1);
  denoiseAlpha(lockRaw, 35);
  const lockup = cropPng(lockRaw, alphaBounds(lockRaw, 30));
  writePng(mark, MARK_SRC);
  writePng(lockup, LOCKUP_SRC);
  console.log(`cut column ${cut}; mark ${mark.width}x${mark.height}; lockup ${lockup.width}x${lockup.height}`);
}

/* ----------------------------------------------------------- brand assets */

/**
 * The in-app chrome (sidebar logo, wordmark) needs the raw brand artwork
 * rather than the packaged app icons. The wordmark is emitted as an
 * alpha-only silhouette so the renderer can tint it with the theme
 * foreground colour instead of baking in the white-on-dark artwork.
 */
function quietColumn(png) {
  const counts = new Array(png.width).fill(0);
  for (let x = 0; x < png.width; x++) {
    for (let y = 0; y < png.height; y++) {
      if (png.data[(y * png.width + x) * 4 + 3] > 30) counts[x]++;
    }
  }
  let cut = -1;
  let best = Infinity;
  for (let x = Math.floor(png.width * 0.35); x < Math.floor(png.width * 0.7); x++) {
    if (counts[x] < best) {
      best = counts[x];
      cut = x;
    }
  }
  return cut;
}

function silhouette(png) {
  const out = new PNG({ width: png.width, height: png.height });
  for (let i = 0; i < png.data.length; i += 4) {
    out.data[i] = 255;
    out.data[i + 1] = 255;
    out.data[i + 2] = 255;
    out.data[i + 3] = png.data[i + 3];
  }
  return out;
}

function writeBrandAssets(mark, lockup) {
  const brandDir = path.join(PUB, "brand");
  const bounds = alphaBounds(lockup, 30);
  const cut = quietColumn(lockup);
  const wordmark = cropPng(lockup, {
    minX: cut + 1,
    minY: bounds.minY,
    maxX: bounds.maxX,
    maxY: bounds.maxY,
  });
  writePng(transformSprite(mark, "tint:#1C2526"), path.join(brandDir, "mark.png"));
  writePng(mark, path.join(brandDir, "mark-dark.png"));
  const cropped = cropPng(wordmark, alphaBounds(wordmark, 30));
  writePng(silhouette(cropped), path.join(brandDir, "wordmark-mask.png"));
  console.log(
    `wrote public/brand/mark.png (${mark.width}x${mark.height}) and wordmark-mask.png (${cropped.width}x${cropped.height})`,
  );
}

/* --------------------------------------------------------------- sprites */

function transformSprite(base, mode) {
  if (mode === "original") return base;
  const out = new PNG({ width: base.width, height: base.height });
  base.data.copy(out.data);
  const { width: w, height: h, data } = out;
  const tint = mode.startsWith("tint:") ? hexToRgb(mode.slice(5)) : null;
  for (let i = 0; i < data.length; i += 4) {
    const a = data[i + 3];
    if (a === 0) continue;
    const [r, g, b] = [data[i], data[i + 1], data[i + 2]];
    const whiteness = Math.min(r, g, b) / 255;
    if (mode === "white") {
      data[i] = 255; data[i + 1] = 255; data[i + 2] = 255;
    } else if (mode === "mono") {
      data[i] = 0; data[i + 1] = 0; data[i + 2] = 0;
    } else if (tint) {
      if (whiteness > 0.55) {
        [data[i], data[i + 1], data[i + 2]] = tint;
      }
    } else if (mode === "rainbow") {
      const x = (i / 4) % w;
      const y = Math.floor(i / 4 / w);
      if (whiteness > 0.55) {
        const k = Math.min(1, (whiteness - 0.55) / 0.45);
        data[i] = Math.round(r + (51 - r) * k);
        data[i + 1] = Math.round(g + (65 - g) * k);
        data[i + 2] = Math.round(b + (85 - b) * k);
      } else if (g > r + 20) {
        const t = Math.max(0, Math.min(1, x / w));
        const seg = t * (RAINBOW_STOPS.length - 1);
        const i0 = Math.min(RAINBOW_STOPS.length - 2, Math.floor(seg));
        const f = seg - i0;
        const shade = Math.max(r, g, b) / 255;
        for (let c = 0; c < 3; c++) {
          const stop = RAINBOW_STOPS[i0][c] + (RAINBOW_STOPS[i0 + 1][c] - RAINBOW_STOPS[i0][c]) * f;
          data[i + c] = Math.round(stop * (0.35 + 0.65 * shade));
        }
        void y;
      }
    }
  }
  return out;
}

function hexToRgb(hex) {
  return [parseInt(hex.slice(1, 3), 16), parseInt(hex.slice(3, 5), 16), parseInt(hex.slice(5, 7), 16)];
}

/* ---------------------------------------------------------------- render */

function svgWithSprite(spritePng, opts) {
  const b64 = PNG.sync.write(spritePng).toString("base64");
  const { viewBox, width, height, bg, border, borderOpacity, place } = opts;
  const image = place
    ? `<image href="data:image/png;base64,${b64}" x="${place.x}" y="${place.y}" width="${place.w}" height="${place.h}"/>`
    : `<image href="data:image/png;base64,${b64}" x="0" y="0" width="${spritePng.width}" height="${spritePng.height}"/>`;
  const squircle = bg
    ? `<defs><clipPath id="round"><rect x="100" y="100" width="824" height="824" rx="185" ry="185"/></clipPath></defs>` +
      `<g clip-path="url(#round)"><rect x="100" y="100" width="824" height="824" fill="${bg}"/>${image}</g>` +
      `\n<rect x="104.0" y="104.0" width="816" height="816" rx="181.0" ry="181.0" fill="none" stroke="${border}" stroke-opacity="${borderOpacity}" stroke-width="8"/>\n`
    : image;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${viewBox}" width="${width}" height="${height}">${squircle}</svg>`;
}

function render(svg, size) {
  const r = new Resvg(svg, { fitTo: { mode: "width", value: size } });
  return Buffer.from(r.render().asPng());
}

function writeBuffer(buf, file) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, buf);
}

function markPlacement(sprite, box, fraction) {
  const target = box * fraction;
  const scale = Math.min(target / sprite.width, target / sprite.height);
  const w = sprite.width * scale;
  const h = sprite.height * scale;
  return { x: 512 - w / 2, y: 512 - h / 2, w, h };
}

/* ------------------------------------------------------------------- ico */

function writeIco(pngBuffers, file) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(pngBuffers.length, 4);
  const entries = [];
  const payloads = [];
  let offset = 6 + 16 * pngBuffers.length;
  for (const { size, buf } of pngBuffers) {
    const e = Buffer.alloc(16);
    e.writeUInt8(size >= 256 ? 0 : size, 0);
    e.writeUInt8(size >= 256 ? 0 : size, 1);
    e.writeUInt16LE(1, 4);
    e.writeUInt16LE(32, 6);
    e.writeUInt32LE(buf.length, 8);
    e.writeUInt32LE(offset, 12);
    entries.push(e);
    payloads.push(buf);
    offset += buf.length;
  }
  fs.writeFileSync(file, Buffer.concat([header, ...entries, ...payloads]));
}

/* ------------------------------------------------------------------ main */

// Small ICNS entries are planar ARGB. Each run here is a literal block
// (length - 1 followed by at most 128 bytes), per the ICNS RLE format.
function smallArgb(png) {
  const { data } = PNG.sync.read(png);
  const bytes = [];
  for (const channel of [3, 0, 1, 2]) {
    for (let start = 0; start < data.length / 4; start += 128) {
      const count = Math.min(128, data.length / 4 - start);
      bytes.push(count - 1);
      for (let i = 0; i < count; i++) bytes.push(data[4 * (start + i) + channel]);
    }
  }
  return Buffer.concat([Buffer.from('ARGB'), Buffer.from(bytes)]);
}

function icnsChunk(id, payload) {
  const header = Buffer.alloc(8);
  header.write(id, 0, 4, 'ascii');
  header.writeUInt32BE(8 + payload.length, 4);
  return Buffer.concat([header, payload]);
}

function writeMacIcon(svg) {
  const sizes = { ic04: 16, ic05: 32, ic11: 32, ic12: 64, ic07: 128,
    ic08: 256, ic13: 256, ic09: 512, ic14: 512, ic10: 1024 };
  const entries = Object.entries(sizes).map(([id, size]) => {
    const png = render(svg, size);
    return icnsChunk(id, id === 'ic04' || id === 'ic05' ? smallArgb(png) : png);
  });
  writeBuffer(icnsChunk('icns', Buffer.concat(entries)), path.join(ROOT, 'build', 'icon.icns'));
}

function refreshOrbitSources() {
  const lockup = fs.readFileSync(path.join(PUB, 'icons', 'orbit.svg'), 'utf8');
  const glyph = lockup.match(/<g id="orbit">([\s\S]*?)<\/g>/)?.[1];
  if (!glyph) throw new Error('Missing Orbit glyph');
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="90" height="90">' + glyph + '</svg>';
  writeBuffer(render(svg, 720), MARK_SRC);
  writeBuffer(render(lockup, 2056), LOCKUP_SRC);
}

function main() {
  const mark = readPng(MARK_SRC);
  const lockup = readPng(LOCKUP_SRC);

  writeBrandAssets(mark, lockup);

  const desktopViewBox = "44 44 936 936";
  const macosViewBox = "0 0 1024 1024";
  const tightViewBox = "100 100 824 824";

  const spriteCache = new Map();
  const spriteFor = (mode) => {
    if (!spriteCache.has(mode)) spriteCache.set(mode, transformSprite(mark, mode));
    return spriteCache.get(mode);
  };

  const iconSvg = svgWithSprite(mark, {
    viewBox: desktopViewBox,
    width: 1024,
    height: 1024,
    bg: BRAND_BG,
    border: "#ffffff",
    borderOpacity: VARIANTS.original.borderOpacity,
    place: markPlacement(mark, 824, 90 / 128),
  });
  fs.writeFileSync(path.join(PUB, "icon.svg"), `<?xml version="1.0" encoding="UTF-8"?>\n${iconSvg}\n`);

  const lightLockup = transformSprite(lockup, 'tint:#1C2526');
  writeBuffer(svgWithSprite(lightLockup, {
    viewBox: '0 0 ' + lockup.width + ' ' + lockup.height,
    width: lockup.width, height: lockup.height,
  }), path.join(PUB, 'icons', 'orbit-light.svg'));
  const logoSvg =
    `<?xml version="1.0" encoding="UTF-8"?>\n` +
    svgWithSprite(lockup, {
      viewBox: `0 0 ${lockup.width} ${lockup.height}`,
      width: lockup.width,
      height: lockup.height,
    }) +
    `\n`;
  fs.writeFileSync(path.join(PUB, "logo.svg"), logoSvg);

  writeBuffer(render(iconSvg, 1024), path.join(PUB, "icon.png"));
  console.log("wrote public/icon.png");
  writeMacIcon(iconSvg);

  const tightSvg = svgWithSprite(mark, {
    viewBox: tightViewBox,
    width: 1024,
    height: 1024,
    bg: BRAND_BG,
    border: "#ffffff",
    borderOpacity: VARIANTS.original.borderOpacity,
    place: markPlacement(mark, 824, 90 / 128),
  });
  writeBuffer(render(tightSvg, 1024), path.join(PUB, "icon-win.png"));
  console.log("wrote public/icon-win.png");

  for (const [id, spec] of Object.entries(VARIANTS)) {
    const sprite = spriteFor(spec.sprite);
    const place = markPlacement(sprite, 824, 90 / 128);
    const desktop = svgWithSprite(sprite, {
      viewBox: desktopViewBox, width: 1024, height: 1024,
      bg: spec.bg, border: spec.border, borderOpacity: spec.borderOpacity, place,
    });
    const macos = svgWithSprite(sprite, {
      viewBox: macosViewBox, width: 1024, height: 1024,
      bg: spec.bg, border: spec.border, borderOpacity: spec.borderOpacity, place,
    });
    writeBuffer(render(desktop, 1024), path.join(PUB, "icons", "variants", `${id}.png`));
    writeBuffer(render(macos, 1024), path.join(PUB, "icons", "variants", "macos", `${id}.png`));
    console.log(`wrote variants ${id}`);
  }

  for (const size of [16, 32, 48, 64, 128, 256, 512]) {
    writeBuffer(render(tightSvg, size), path.join(ROOT, "build", "icons", `${size}x${size}.png`));
  }
  console.log("wrote build/icons/*");

  writeBuffer(render(tightSvg, 16), path.join(PUB, "tray-icon.png"));
  writeBuffer(render(tightSvg, 32), path.join(PUB, "tray-icon@2x.png"));

  const mono = transformSprite(mark, "mono");
  const mb = alphaBounds(mono, 8);
  const side = Math.max(mb.maxX - mb.minX, mb.maxY - mb.minY) * 1.06;
  const cx = (mb.minX + mb.maxX) / 2;
  const cy = (mb.minY + mb.maxY) / 2;
  const templateSvg = svgWithSprite(mono, {
    viewBox: `${cx - side / 2} ${cy - side / 2} ${side} ${side}`,
    width: 22,
    height: 22,
  });
  writeBuffer(templateSvg, path.join(PUB, "tray-iconTemplate.svg"));
  writeBuffer(render(templateSvg, 22), path.join(PUB, "tray-iconTemplate.png"));
  writeBuffer(render(templateSvg, 44), path.join(PUB, "tray-iconTemplate@2x.png"));
  console.log("wrote tray templates");

  const icoSizes = [16, 20, 24, 32, 40, 48, 64];
  writeIco(
    icoSizes.map((size) => ({ size, buf: render(tightSvg, size) })),
    path.join(PUB, "tray-icon.ico"),
  );
  console.log(`wrote public/tray-icon.ico (${icoSizes.join(", ")})`);
}

const argv = process.argv.slice(2);
if (argv[0] === "--orbit") refreshOrbitSources();
if (argv[0] === "--extract") {
  extract(argv[1]);
} else {
  main();
}
