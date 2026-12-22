#!/usr/bin/env node
// Automated Release & Studio Governance Consistency Check for Cure
// Verifies:
// 1. Single-source version alignment across root package.json, package-lock.json, workspace package.json files, CHANGELOG.md, and git tag (when on tag).
// 2. Presence of built desktop and sync-server bundles.
// 3. Presence of required long-term studio maintenance documents (AGENTS.md, ROADMAP.md, CHANGELOG.md, BACKLOG.md, RELEASE.md, docs/decisions/*.md).
// 4. Zero leaked API keys, forbidden brand terms, or machine-specific personal paths in tracked files.

import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

const errors = [];
function check(cond, msg) {
  if (!cond) errors.push(msg);
}

const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const lock = JSON.parse(fs.readFileSync(path.join(ROOT, 'package-lock.json'), 'utf8'));
const version = pkg.version;

check(/^\d+\.\d+\.\d+$/.test(version), `Invalid semver in package.json: "${version}"`);
check(lock.version === version, `package-lock.json root version (${lock.version}) !== package.json (${version})`);
check(
  lock.packages?.['']?.version === version,
  `package-lock.json packages[""].version (${lock.packages?.['']?.version}) !== package.json (${version})`
);

const workspaceDirs = [
  'apps/desktop',
  'apps/mobile',
  'apps/sync-server',
  'packages/cli',
  'packages/core',
  'packages/design-tokens',
  'packages/sync-protocol'
];

for (const wsDir of workspaceDirs) {
  const wsPkgPath = path.join(ROOT, wsDir, 'package.json');
  if (!fs.existsSync(wsPkgPath)) continue;
  const wsPkg = JSON.parse(fs.readFileSync(wsPkgPath, 'utf8'));
  check(
    wsPkg.version === version,
    `${wsDir}/package.json version (${wsPkg.version}) !== root package.json (${version})`
  );
  const lockEntry = lock.packages?.[wsDir];
  if (lockEntry) {
    check(
      lockEntry.version === version,
      `package-lock.json packages["${wsDir}"].version (${lockEntry.version}) !== root package.json (${version})`
    );
  }
}

const desktopMainOut = path.join(ROOT, 'apps', 'desktop', 'out', 'main', 'index.js');
const mobileIndexOut = path.join(ROOT, 'apps', 'mobile', 'dist', 'index.html');
const syncServerOut = path.join(ROOT, 'apps', 'sync-server', 'dist', 'index.mjs');
check(
  fs.existsSync(desktopMainOut),
  'Missing apps/desktop/out/main/index.js — run `npm run build` before `npm run verify:release`.'
);
check(
  fs.existsSync(mobileIndexOut),
  'Missing apps/mobile/dist/index.html — run `npm run build` before `npm run verify:release`.'
);
check(
  fs.existsSync(syncServerOut),
  'Missing apps/sync-server/dist/index.mjs — run `npm run build` before `npm run verify:release`.'
);

const requiredDocs = ['AGENTS.md', 'ROADMAP.md', 'CHANGELOG.md', 'BACKLOG.md', 'RELEASE.md', 'docs/ENGINEERING_CONSTITUTION.md'];
for (const doc of requiredDocs) {
  const p = path.join(ROOT, doc);
  check(fs.existsSync(p) && fs.statSync(p).size > 80, `Missing or empty required governance file: ${doc}`);
}

const decisionsDir = path.join(ROOT, 'docs', 'decisions');
check(
  fs.existsSync(decisionsDir) && fs.readdirSync(decisionsDir).some((f) => f.endsWith('.md')),
  'Missing ADR files under docs/decisions/*.md'
);

const changelogPath = path.join(ROOT, 'CHANGELOG.md');
if (fs.existsSync(changelogPath)) {
  const changelog = fs.readFileSync(changelogPath, 'utf8');
  const firstHeading = /^##\s+\[?v?(\d+\.\d+\.\d+)\]?/m.exec(changelog);
  check(
    Boolean(firstHeading && firstHeading[1] === version),
    `Latest CHANGELOG.md version (${firstHeading?.[1] ?? 'none'}) !== package.json (${version})`
  );
}

if (process.env.GITHUB_REF_TYPE === 'tag' && process.env.GITHUB_REF_NAME) {
  const expectedTag = `v${version}`;
  check(
    process.env.GITHUB_REF_NAME === expectedTag,
    `Git tag (${process.env.GITHUB_REF_NAME}) !== expected tag (${expectedTag})`
  );
}

const ciPath = path.join(ROOT, '.github', 'workflows', 'ci.yml');
check(fs.existsSync(ciPath) && fs.statSync(ciPath).size > 80, 'Missing or empty .github/workflows/ci.yml');

const forbiddenPatterns = [
  { name: 'OpenAI/Anthropic/DeepSeek key', re: /\b(?:sk-proj-|sk-svcacct-|sk-ant-|sk-)[A-Za-z0-9_-]{20,}\b/ },
  { name: 'Groq key', re: /\bgsk_[A-Za-z0-9]{20,}\b/ },
  { name: 'Google API key', re: /\bAIza[0-9A-Za-z_-]{35}\b/ },
  { name: 'GitHub token', re: /\b(?:ghp_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{40,})\b/ },
  { name: 'AWS access key', re: /\bAKIA[0-9A-Z]{16}\b/ },
  { name: 'HuggingFace token', re: /\bhf_[A-Za-z0-9]{25,}\b/ },
  {
    name: 'Personal OS home path',
    re: /(?:[A-Za-z]:[\\/]Users[\\/](?!Public\b|Default\b|All Users\b|runneradmin\b|YourName\b|username\b|user\b)[A-Za-z0-9._-]+|\/Users\/(?!Shared\b|runner\b|username\b|user\b)[A-Za-z0-9._-]+)/i
  },
  { name: 'Disallowed third-party product name', re: new RegExp('hepta' + 'base', 'i') }
];

try {
  const tracked = execSync('git ls-files', { cwd: ROOT, encoding: 'utf8' })
    .split(/\r?\n/)
    .filter((f) => f && f !== 'scripts/check-release.mjs' && /\.(ts|tsx|js|mjs|json|md|yml|yaml|html|css)$/i.test(f));
  for (const rel of tracked) {
    const abs = path.join(ROOT, rel);
    if (!fs.existsSync(abs)) continue;
    const text = fs.readFileSync(abs, 'utf8');
    for (const pat of forbiddenPatterns) {
      if (pat.re.test(text)) {
        errors.push(`Potential ${pat.name} detected in tracked file: ${rel}`);
      }
    }
  }
} catch {
  // git ls-files optional outside git checkout
}

if (errors.length > 0) {
  console.error('[verify:release] FAILED:');
  for (const err of errors) console.error(`  - ${err}`);
  process.exit(1);
}

console.log(
  `[verify:release] OK — version v${version} aligned across package.json, workspaces, lockfile, build outputs, and CHANGELOG.md.`
);
