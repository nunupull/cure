import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Cure design-token verifier (v0.8.0).
 * Checks every `[data-paper] x [data-theme]` matrix (4 stocks x 2 polarities = 8) for:
 *   - 100% sRGB gamut
 *   - WCAG 2.1 contrast thresholds (AA+/AAA)
 *   - APCA-W3 |Lc| thresholds (body >= 75, muted and accents >= 55)
 * and asserts that `paperStocks.ts` and `theme-bootstrap.js` chrome hex values equal the computed `--surface-shell`.
 * Run `node verify-tokens.mjs --print-chrome` to print the chrome hex table.
 */

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const css = fs.readFileSync(path.join(__dirname, 'tokens.css'), 'utf8');
const PAPERS = ['xuan', 'linen', 'porcelain', 'travertine'];

export function oklchToSrgb(L, C, hDeg) {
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
  const inGamut = [rl, gl, bl].every((x) => x >= -1e-3 && x <= 1 + 1e-3);
  const enc = (c) => {
    const v = Math.max(0, Math.min(1, c));
    return v <= 0.0031308 ? 12.92 * v : 1.055 * v ** (1 / 2.4) - 0.055;
  };
  const dec = (c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
  const [r, g, b8] = [rl, gl, bl].map((x) => Math.round(enc(x) * 255));
  const lum = 0.2126 * dec(r / 255) + 0.7152 * dec(g / 255) + 0.0722 * dec(b8 / 255);
  const yApca =
    0.2126729 * (r / 255) ** 2.4 + 0.7151522 * (g / 255) ** 2.4 + 0.072175 * (b8 / 255) ** 2.4;
  const hex = `#${[r, g, b8].map((x) => x.toString(16).padStart(2, '0')).join('').toUpperCase()}`;
  return { hex, inGamut, lum, yApca };
}

export function wcagContrast(a, b) {
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

/** APCA-W3 0.0.98G-4g lightness contrast (signed Lc). */
export function apcaLc(txtY, bgY) {
  const blkThrs = 0.022;
  const blkClmp = 1.414;
  const t = txtY > blkThrs ? txtY : txtY + (blkThrs - txtY) ** blkClmp;
  const b = bgY > blkThrs ? bgY : bgY + (blkThrs - bgY) ** blkClmp;
  if (Math.abs(b - t) < 0.0005) return 0;
  if (b > t) {
    const sapc = (b ** 0.56 - t ** 0.57) * 1.14;
    return (sapc < 0.1 ? 0 : sapc - 0.027) * 100;
  }
  const sapc = (b ** 0.65 - t ** 0.62) * 1.14;
  return (sapc > -0.1 ? 0 : sapc + 0.027) * 100;
}

function parseRules() {
  const layerAt = css.indexOf('@layer theme');
  if (layerAt === -1) throw new Error('Missing @layer theme');
  let i = css.indexOf('{', layerAt) + 1;
  const rules = [];
  while (i < css.length) {
    while (i < css.length && /\s/.test(css[i])) i++;
    if (css[i] === '}') break;
    // skip comments
    if (css.startsWith('/*', i)) {
      i = css.indexOf('*/', i) + 2;
      continue;
    }
    const open = css.indexOf('{', i);
    if (open === -1) break;
    const selector = css.slice(i, open).trim();
    let depth = 1;
    let j = open + 1;
    while (j < css.length && depth > 0) {
      if (css[j] === '{') depth++;
      else if (css[j] === '}') depth--;
      j++;
    }
    rules.push({ selector, body: css.slice(open + 1, j - 1) });
    i = j;
  }
  return rules;
}

function parseTokens(body) {
  const map = new Map();
  const rx = /--([a-z0-9-]+)\s*:\s*oklch\(\s*([\d.]+)\s+([\d.]+)\s+([\d.]+)(?:\s*\/\s*([\d.]+))?\s*\)/gi;
  let m;
  while ((m = rx.exec(body))) {
    map.set(m[1], { L: +m[2], C: +m[3], h: +m[4], alpha: m[5] ? +m[5] : 1 });
  }
  return map;
}

function classify(selector) {
  const paperMatch = /\[data-paper='([a-z]+)'\]/.exec(selector);
  if (paperMatch) {
    const dark = /\[data-theme='dark'\]/.test(selector) && !/:not\(\[data-theme='dark'\]\)/.test(selector);
    return { kind: 'paper', paper: paperMatch[1], mode: dark ? 'dark' : 'light' };
  }
  if (/^\[data-theme='dark'\]$/.test(selector)) return { kind: 'base', mode: 'dark' };
  if (/\[data-theme='light'\]/.test(selector) && /:root/.test(selector)) return { kind: 'base', mode: 'light' };
  return { kind: 'other' };
}

function buildMatrices() {
  const rules = parseRules();
  const base = { light: new Map(), dark: new Map() };
  const overrides = {};
  for (const rule of rules) {
    const c = classify(rule.selector);
    if (c.kind === 'base') base[c.mode] = parseTokens(rule.body);
    else if (c.kind === 'paper') {
      overrides[c.paper] ??= { light: new Map(), dark: new Map() };
      for (const [k, v] of parseTokens(rule.body)) overrides[c.paper][c.mode].set(k, v);
    }
  }
  const matrices = [];
  for (const paper of PAPERS) {
    for (const mode of ['light', 'dark']) {
      const merged = new Map(base[mode]);
      if (paper !== 'xuan') {
        const ov = overrides[paper]?.[mode];
        if (!ov || ov.size === 0) throw new Error(`Missing [data-paper='${paper}'] ${mode} block`);
        for (const [k, v] of ov) merged.set(k, v);
      }
      matrices.push({ paper, mode, map: merged });
    }
  }
  return matrices;
}

function lintTypographyTokens(errors) {
  const need = [
    ["data-reading-scale='compact'", '--type-manuscript: 15px'],
    ["data-reading-scale='standard'", '--type-manuscript: 16px'],
    ["data-reading-scale='relaxed'", '--type-manuscript: 17.5px'],
    ["data-reading-voice='mixed'", '--font-mixed'],
    ['--type-code: max(12px', ''],
    ['--type-pre: max(12px', ''],
    ['--type-table: max(12px', ''],
    ['--type-quote: max(12px', ''],
    ['--type-chip: max(12px', ''],
    ['--radius-xs: 4px', ''],
    ['--radius-sm: 8px', ''],
    ['--radius-md: 12px', ''],
    ['--radius-lg: 16px', ''],
    ['--radius-xl: 20px', '']
  ];
  for (const [a, b] of need) {
    if (!css.includes(a) || (b && !css.includes(b))) errors.push(`tokens.css is missing "${a}${b ? ` / ${b}` : ''}"`);
  }
  if (/\b[\d.]+rem\b/.test(css)) errors.push('tokens.css must not use rem units (deterministic px only)');
}

const matrices = buildMatrices();
const errors = [];
const chrome = {};

for (const { paper, mode, map } of matrices) {
  const tag = `${paper}/${mode}`;
  const info = new Map();
  for (const [name, c] of map) {
    if (c.alpha < 1) continue;
    const r = oklchToSrgb(c.L, c.C, c.h);
    info.set(name, r);
    if (!r.inGamut) errors.push(`[${tag}] --${name} (${r.hex}) is out of sRGB gamut`);
  }
  const get = (name) => {
    const v = info.get(name);
    if (!v) throw new Error(`Missing [${tag}] --${name}`);
    return v;
  };
  chrome[paper] ??= {};
  chrome[paper][mode] = get('surface-shell').hex;

  // [fg, bg, minWcag, minApca]
  const checks = [
    ['ink-primary', 'surface-paper', 7.0, 75],
    ['ink-primary', 'surface-canvas', 7.0, 75],
    ['ink-secondary', 'surface-paper', 7.0, 75],
    ['ink-muted', 'surface-paper', 4.5, 55],
    ['ink-muted', 'surface-canvas', 4.5, 55],
    ['accent-seal', 'surface-paper', 4.5, 55],
    ['accent-seal', 'surface-canvas', 4.5, 55],
    ['ink-on-seal', 'accent-seal', 4.5, 55],
    ['accent-indigo', 'surface-paper', 4.5, 55],
    ['sem-success', 'surface-paper', 4.5, 50],
    ['sem-warning', 'surface-paper', 4.5, 50],
    ['sem-danger', 'surface-paper', 4.5, 50]
  ];
  for (const tint of ['ginkgo', 'camellia', 'bamboo', 'celadon', 'wisteria', 'walnut']) {
    checks.push(['ink-primary', `tint-${tint}-bg`, 10.0, 75]);
  }
  for (const [fg, bg, minCr, minLc] of checks) {
    const f = get(fg);
    const b = get(bg);
    const cr = wcagContrast(f.lum, b.lum);
    const lc = Math.abs(apcaLc(f.yApca, b.yApca));
    if (cr < minCr) errors.push(`[${tag}] --${fg} on --${bg} WCAG ${cr.toFixed(2)} < ${minCr}`);
    if (lc < minLc) errors.push(`[${tag}] --${fg} on --${bg} APCA |Lc| ${lc.toFixed(1)} < ${minLc}`);
  }
}

lintTypographyTokens(errors);

if (process.argv.includes('--print-chrome')) {
  console.log(JSON.stringify(chrome, null, 2));
  process.exit(0);
}

// Chrome hex parity: paperStocks.ts and theme-bootstrap.js must mirror computed --surface-shell
const stocksSrc = fs.existsSync(path.join(__dirname, 'paperStocks.ts'))
  ? fs.readFileSync(path.join(__dirname, 'paperStocks.ts'), 'utf8')
  : '';
const bootSrc = fs.readFileSync(path.join(__dirname, 'theme-bootstrap.js'), 'utf8');
if (!stocksSrc) errors.push('paperStocks.ts is missing');
for (const paper of PAPERS) {
  for (const mode of ['light', 'dark']) {
    const want = chrome[paper][mode];
    const rx = new RegExp(`${paper}:\\s*\\{[^}]*${mode}:\\s*'(#[0-9A-Fa-f]{6})'`);
    const fromStocks = rx.exec(stocksSrc)?.[1]?.toUpperCase();
    const fromBoot = rx.exec(bootSrc)?.[1]?.toUpperCase();
    if (fromStocks !== want) errors.push(`paperStocks.ts ${paper}.${mode} = ${fromStocks ?? 'missing'}, expected ${want}`);
    if (fromBoot !== want) errors.push(`theme-bootstrap.js ${paper}.${mode} = ${fromBoot ?? 'missing'}, expected ${want}`);
  }
}

if (errors.length > 0) {
  console.error('Token verification FAILED:\n' + errors.map((e) => `  - ${e}`).join('\n'));
  process.exit(1);
}
console.log(
  `OK: verified ${matrices.length} paper x polarity matrices (4 stocks x 2 themes): 100% sRGB gamut, WCAG 2.1 AA+/AAA, APCA-W3 |Lc|, chrome hex parity, 12px floor guards.`
);
