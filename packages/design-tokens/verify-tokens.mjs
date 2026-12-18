import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const css = fs.readFileSync(path.join(__dirname, 'tokens.css'), 'utf8');

function oklchToSrgb(L, C, hDeg) {
  const h = (hDeg * Math.PI) / 180;
  const a = C * Math.cos(h);
  const b = C * Math.sin(h);
  const l_ = L + 0.3963377774 * a + 0.2158037573 * b;
  const m_ = L - 0.1055613458 * a - 0.0638541728 * b;
  const s_ = L - 0.0894841775 * a - 1.2914855480 * b;
  const l = l_ ** 3;
  const m = m_ ** 3;
  const s = s_ ** 3;
  const rl = +4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s;
  const gl = -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s;
  const bl = -0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s;
  const inGamut = [rl, gl, bl].every((x) => x >= -1e-4 && x <= 1 + 1e-4);
  const enc = (c) => {
    const v = Math.max(0, Math.min(1, c));
    return v <= 0.0031308 ? 12.92 * v : 1.055 * v ** (1 / 2.4) - 0.055;
  };
  const dec = (c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
  const [r, g, b8] = [rl, gl, bl].map((x) => Math.round(enc(x) * 255));
  const lum = 0.2126 * dec(r / 255) + 0.7152 * dec(g / 255) + 0.0722 * dec(b8 / 255);
  const hex = `#${[r, g, b8].map((x) => x.toString(16).padStart(2, '0')).join('')}`;
  return { hex, inGamut, lum };
}

function contrast(a, b) {
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

function extractBlock(marker) {
  const start = css.indexOf(marker);
  if (start === -1) throw new Error(`Missing block: ${marker}`);
  const open = css.indexOf('{', start);
  let depth = 1;
  let i = open + 1;
  while (i < css.length && depth > 0) {
    if (css[i] === '{') depth++;
    else if (css[i] === '}') depth--;
    i++;
  }
  const body = css.slice(open + 1, i - 1);
  const map = new Map();
  const rx = /--([a-z0-9-]+)\s*:\s*oklch\(\s*([\d.]+)\s+([\d.]+)\s+([\d.]+)(?:\s*\/\s*([\d.]+))?\s*\)/gi;
  let m;
  while ((m = rx.exec(body))) {
    map.set(m[1], { L: +m[2], C: +m[3], h: +m[4], alpha: m[5] ? +m[5] : 1 });
  }
  return map;
}

const light = extractBlock("[data-theme='light']");
const dark = extractBlock("[data-theme='dark']");
const errors = [];

for (const [mode, map] of [
  ['light', light],
  ['dark', dark]
]) {
  for (const [name, c] of map) {
    if (c.alpha < 1) continue;
    const info = oklchToSrgb(c.L, c.C, c.h);
    if (!info.inGamut) errors.push(`[${mode}] --${name} (${info.hex}) is out of sRGB gamut`);
  }

  const lum = (name) => {
    const c = map.get(name);
    if (!c) throw new Error(`Missing [${mode}] --${name}`);
    return oklchToSrgb(c.L, c.C, c.h).lum;
  };

  const checks = [
    ['ink-primary', 'surface-paper', 7.0],
    ['ink-primary', 'surface-canvas', 7.0],
    ['ink-secondary', 'surface-paper', 7.0],
    ['ink-muted', 'surface-paper', 4.5],
    ['ink-muted', 'surface-canvas', 4.5],
    ['accent-seal', 'surface-paper', 4.5],
    ['accent-seal', 'surface-canvas', 4.5],
    ['ink-on-seal', 'accent-seal', 4.5],
    ['accent-indigo', 'surface-paper', 4.5],
    ['sem-success', 'surface-paper', 4.5],
    ['sem-warning', 'surface-paper', 4.5],
    ['sem-danger', 'surface-paper', 4.5]
  ];
  for (const tint of ['ginkgo', 'camellia', 'bamboo', 'celadon', 'wisteria', 'walnut']) {
    checks.push(['ink-primary', `tint-${tint}-bg`, 10.0]);
  }
  for (const [fg, bg, min] of checks) {
    const ratio = contrast(lum(fg), lum(bg));
    if (ratio < min) {
      errors.push(`[${mode}] --${fg} on --${bg} contrast ${ratio.toFixed(2)} < ${min}`);
    }
  }
}

if (errors.length > 0) {
  console.error('Token verification FAILED:\n' + errors.map((e) => `  - ${e}`).join('\n'));
  process.exit(1);
}
console.log(
  `OK: verified ${light.size} light + ${dark.size} dark OKLCH tokens (100% sRGB gamut, all WCAG AA+/AAA checks passed).`
);
