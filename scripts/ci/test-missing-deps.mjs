#!/usr/bin/env node
// Per-service missing-dep gate.
//
// Catches the class of bug where:
//   - a service's src/ imports `zod` (or any npm pkg)
//   - the workspace root happens to have `zod` because some OTHER package
//     declares it, so the import resolves locally via pnpm hoisting,
//     tsc passes, the dev runs fine
//   - the container build does a SELECTIVE COPY of only this service's
//     source + a SCOPED pnpm install, where ONLY the deps in this
//     service's package.json get symlinked into node_modules/
//   - `pnpm --filter ./services/<svc> run build` fails inside the
//     container at tsc: "Cannot find module 'zod'"
//
// This is the live failure mode that bit `accounts-api` in commit bf907bb
// and `agents-api` in this very deploy. The fix is always trivial (add the
// dep to package.json), but the failure is expensive — caught only by
// docker build, after a 25-min push to GHCR.
//
// This gate runs in <1s, statically, and catches it before push.
//
// Algorithm:
//   1. For each services/*/package.json + apps/*/package.json:
//      a. Collect declared deps (deps + devDeps + peerDeps + optionalDeps),
//         plus the workspace package names (workspace:* deps).
//      b. Walk src/**/*.{ts,tsx,mts,cts} and parse every `from '...'` and
//         `require('...')` and `import('...')` (dynamic).
//      c. For each import specifier, extract the package name:
//         - scoped: '@scope/pkg' or '@scope/pkg/sub'      → '@scope/pkg'
//         - bare:   'pkg' or 'pkg/sub'                    → 'pkg'
//         - relative: skip (./foo, ../bar, /abs)
//         - node: skip ('node:fs', 'node:path', etc)
//         - builtin node modules: skip (fs, path, crypto, etc) — see BUILTINS
//      d. For each non-skipped package name, assert it's in declared deps
//         OR is a workspace package.
//   2. Print one ✗ per violation. Exit 1 if any. Print ✓ summary otherwise.
//
// Spec: AUDIT-2026-05-30 follow-up — closing the hoisted-zod class.

import { readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

// Node.js builtin modules (no node: prefix). These never need a package.json
// entry. List is intentionally complete for Node 22 LTS.
const BUILTINS = new Set([
  'assert', 'assert/strict', 'async_hooks', 'buffer', 'child_process',
  'cluster', 'console', 'constants', 'crypto', 'dgram', 'dns', 'dns/promises',
  'domain', 'events', 'fs', 'fs/promises', 'http', 'http2', 'https',
  'inspector', 'inspector/promises', 'module', 'net', 'os', 'path',
  'path/posix', 'path/win32', 'perf_hooks', 'process', 'punycode',
  'querystring', 'readline', 'readline/promises', 'repl', 'stream',
  'stream/consumers', 'stream/promises', 'stream/web', 'string_decoder',
  'sys', 'timers', 'timers/promises', 'tls', 'trace_events', 'tty', 'url',
  'util', 'util/types', 'v8', 'vm', 'wasi', 'worker_threads', 'zlib'
]);

// Packages we *intentionally* don't gate. These are types-only imports
// where the runtime is a different package, AND TypeScript-internal pragmas.
const SKIPLIST = new Set([
  // type-only imports that some files use as a path:
  //   import type { Express } from 'express-serve-static-core'
  // We don't enforce these because @types/express transitively brings
  // the runtime, and the build always finds them.
  'express-serve-static-core',
]);

// Targets — every JS/TS package that builds inside a container.
const TARGETS = [
  'services/accounts-api',
  'services/agents-api',
  'services/workspaces-api',
  'services/runtime-api',
  'services/backoffice-api',
  'apps/workspace-web',
  'apps/backoffice-web',
];

function readPackageJson(dir) {
  const path = join(ROOT, dir, 'package.json');
  return JSON.parse(readFileSync(path, 'utf8'));
}

// Set of all workspace package names (workspace:* resolves to these).
function loadWorkspaceNames() {
  const names = new Set();
  for (const dir of ['packages/platform', 'packages/ui', 'packages/widgets', ...TARGETS]) {
    try {
      names.add(readPackageJson(dir).name);
    } catch { /* package may not exist */ }
  }
  return names;
}

function collectDeclaredDeps(pkg) {
  const declared = new Set();
  for (const key of ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']) {
    const obj = pkg[key] || {};
    for (const name of Object.keys(obj)) declared.add(name);
  }
  return declared;
}

function* walkSourceFiles(dir) {
  let entries;
  try {
    entries = readdirSync(dir);
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = join(dir, entry);
    let st;
    try { st = statSync(full); } catch { continue; }
    if (st.isDirectory()) {
      if (entry === 'node_modules' || entry === 'dist' || entry === '.next') continue;
      yield* walkSourceFiles(full);
    } else if (/\.(ts|tsx|mts|cts|js|mjs|cjs)$/.test(entry)) {
      yield full;
    }
  }
}

// Extract package-name imports from a file. We use regex because it's
// faster + dep-free; the patterns cover ESM/CJS/dynamic-import forms.
const PATTERNS = [
  // `import X from 'pkg'` / `import { a } from 'pkg'` / `import 'pkg'`
  /\bfrom\s+['"]([^'"]+)['"]/g,
  /\bimport\s*['"]([^'"]+)['"]/g,
  // `import('pkg')` — dynamic
  /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
  // `require('pkg')`
  /\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
];

// Mark which character positions of a line sit INSIDE a string or template
// literal, so the import regexes never match a `from`/`import`/`require` keyword
// that is really plain text — e.g. SQL `substring(x from '...')` inside a `db.query(`...`)`
// template, or an object-literal label like '...bulk import'. Template literals
// (backtick) span lines, so the open state is threaded across the file.
function computeStringMask(line, startInTemplate) {
  const inside = new Array(line.length).fill(false);
  let quote = startInTemplate ? '`' : null;
  for (let j = 0; j < line.length; j++) {
    const ch = line[j];
    if (quote) {
      inside[j] = true;
      if (ch === '\\') { if (j + 1 < line.length) inside[j + 1] = true; j++; continue; }
      if (ch === quote) quote = null;
    } else if (ch === "'" || ch === '"' || ch === '`') {
      inside[j] = true;
      quote = ch;
    }
  }
  // Only backtick templates carry across lines; a dangling '/" is malformed, so
  // reset rather than mask the rest of the file.
  return { inside, endsInTemplate: quote === '`' };
}

function specifierToPackageName(spec) {
  if (spec.startsWith('.') || spec.startsWith('/')) return null;      // relative/abs
  if (spec.startsWith('node:')) return null;                           // node: prefix
  if (BUILTINS.has(spec.split('/')[0])) return null;                   // bare builtin
  if (SKIPLIST.has(spec.split('/')[0])) return null;
  // @scope/pkg/sub → @scope/pkg ; pkg/sub → pkg
  if (spec.startsWith('@')) {
    const [scope, name] = spec.split('/');
    if (!name) return null;
    return `${scope}/${name}`;
  }
  return spec.split('/')[0];
}

// JSONC → JSON via a tiny state-machine tokenizer. Must respect strings,
// because tsconfig path values like "./src/*" contain `/*` that a regex
// stripper would mistake for a block comment, destroying the path map.
function stripJsoncComments(src) {
  let out = '';
  let i = 0;
  const n = src.length;
  while (i < n) {
    const c = src[i];
    const n1 = src[i + 1];
    // double-quoted string — copy through, honor backslash escapes
    if (c === '"') {
      out += c; i++;
      while (i < n) {
        const k = src[i];
        out += k;
        if (k === '\\' && i + 1 < n) { out += src[i + 1]; i += 2; continue; }
        i++;
        if (k === '"') break;
      }
      continue;
    }
    // line comment // ...\n
    if (c === '/' && n1 === '/') {
      while (i < n && src[i] !== '\n') i++;
      continue;
    }
    // block comment /* ... */
    if (c === '/' && n1 === '*') {
      i += 2;
      while (i < n && !(src[i] === '*' && src[i + 1] === '/')) i++;
      i += 2;
      continue;
    }
    out += c;
    i++;
  }
  // drop trailing commas before } or ]
  return out.replace(/,(\s*[}\]])/g, '$1');
}

// Load tsconfig.json and return the path-alias prefixes declared in
// compilerOptions.paths. These are NOT npm packages — TypeScript resolves
// them locally. The gate must skip them.
function loadTsconfigPathPrefixes(dir) {
  const prefixes = new Set();
  const tsconfigPath = join(ROOT, dir, 'tsconfig.json');
  let raw;
  try { raw = readFileSync(tsconfigPath, 'utf8'); } catch { return prefixes; }
  let cfg;
  try { cfg = JSON.parse(stripJsoncComments(raw)); } catch { return prefixes; }
  const paths = cfg.compilerOptions?.paths || {};
  for (const key of Object.keys(paths)) {
    // 'foo/*' → 'foo' ; '@/*' → '@' ; '@scope/*' → '@scope'
    const trimmed = key.replace(/\/\*$/, '');
    prefixes.add(trimmed);
  }
  return prefixes;
}

function scanTarget(dir) {
  const pkg = readPackageJson(dir);
  const declared = collectDeclaredDeps(pkg);
  const workspaceNames = loadWorkspaceNames();
  const pathAliases = loadTsconfigPathPrefixes(dir);
  const violations = new Map(); // pkgName → [filepath:line ...]

  const srcDir = join(ROOT, dir, 'src');
  for (const file of walkSourceFiles(srcDir)) {
    const text = readFileSync(file, 'utf8');
    const lines = text.split('\n');
    let inBlockComment = false;
    let inTemplate = false;
    for (let i = 0; i < lines.length; i++) {
      const raw = lines[i];
      // Track multi-line block comments — a /* ... */ may span lines.
      let line = raw;
      if (inBlockComment) {
        const end = line.indexOf('*/');
        if (end < 0) continue;
        line = line.slice(end + 2);
        inBlockComment = false;
      }
      // Strip single-line // comments + open block comments on this line.
      const slashIdx = line.indexOf('//');
      if (slashIdx >= 0) line = line.slice(0, slashIdx);
      const blockOpen = line.indexOf('/*');
      if (blockOpen >= 0) {
        const blockClose = line.indexOf('*/', blockOpen + 2);
        if (blockClose >= 0) {
          line = line.slice(0, blockOpen) + line.slice(blockClose + 2);
        } else {
          line = line.slice(0, blockOpen);
          inBlockComment = true;
        }
      }

      // Per-line opt-out marker for intentional optional-peer imports
      // (e.g. workspaces-api lazily requires `dockerode` inside a try/catch,
      // resolved at runtime via the workspace-shared hoisted modules). The
      // marker can be on this line OR the line immediately above.
      const IGNORE = /\bgate:missing-deps:ignore\b/;
      const hasIgnoreHere = IGNORE.test(raw);
      const hasIgnoreAbove = i > 0 && IGNORE.test(lines[i - 1]);
      if (hasIgnoreHere || hasIgnoreAbove) continue;

      // Positions inside string/template literals — a `from`/`import`/`require`
      // keyword there is plain text (SQL inside db.query(`…`), a label like
      // '…bulk import'), not a module import. Threaded across lines for templates.
      const mask = computeStringMask(line, inTemplate);
      inTemplate = mask.endsInTemplate;

      for (const pat of PATTERNS) {
        pat.lastIndex = 0;
        let m;
        while ((m = pat.exec(line)) !== null) {
          // Skip when the matched keyword sits inside a string/template literal.
          if (mask.inside[m.index]) continue;
          const spec = m[1];
          // Vite virtual modules (vite-plugin-pwa registers `virtual:pwa-register`).
          if (spec.startsWith('virtual:')) continue;
          // tsconfig path aliases (e.g. '@/foo' when compilerOptions.paths
          // has '@/*'). These resolve locally, not from node_modules.
          const head = spec.split('/')[0];
          if (pathAliases.has(head)) continue;
          if (pathAliases.has(spec)) continue;

          const pkgName = specifierToPackageName(spec);
          if (!pkgName) continue;
          if (declared.has(pkgName)) continue;
          if (workspaceNames.has(pkgName)) continue;
          const where = `${relative(ROOT, file)}:${i + 1}`;
          if (!violations.has(pkgName)) violations.set(pkgName, []);
          violations.get(pkgName).push(where);
        }
      }
    }
  }

  // ── package.json script binaries ────────────────────────────────────────────
  // Same failure mode, different entry point: `build` runs `tsc-alias` (or any
  // npm-shipped binary). The workspace root happens to hoist it, so the script
  // works in dev — but the container's SCOPED install only links binaries from
  // THIS package.json into node_modules/.bin, and the build dies there. This
  // exact gap shipped the missing `tsc-alias` devDep fleet-wide (W2 fixed the
  // deps; this scan keeps the class closed).
  const BIN_TO_PKG = { tsc: 'typescript' }; // binaries whose owning package differs
  const SYSTEM_BINS = new Set([
    'node', 'npm', 'pnpm', 'npx', 'corepack', 'yarn',
    'bash', 'sh', 'env', 'echo', 'rm', 'cp', 'mkdir', 'cd', 'test', 'true', 'false',
    'docker', 'git', 'curl', 'psql',
  ]);
  for (const [scriptName, command] of Object.entries(pkg.scripts ?? {})) {
    // Split compound commands; inspect each segment's leading binary.
    for (const segment of String(command).split(/&&|\|\||[;|]/)) {
      const tokens = segment.trim().split(/\s+/);
      // Skip leading VAR=value env assignments (PORT=3106 tsx …).
      let bin = '';
      for (const t of tokens) {
        if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(t)) continue;
        bin = t;
        break;
      }
      if (!bin || bin.startsWith('.') || bin.startsWith('/') || bin.startsWith('$')) continue;
      if (SYSTEM_BINS.has(bin)) continue;
      const owner = BIN_TO_PKG[bin] ?? bin;
      if (declared.has(owner)) continue;
      if (workspaceNames.has(owner)) continue;
      const where = `${dir}/package.json → scripts.${scriptName} runs '${bin}'`;
      if (!violations.has(owner)) violations.set(owner, []);
      violations.get(owner).push(where);
    }
  }

  return violations;
}

let totalViolations = 0;
for (const dir of TARGETS) {
  const violations = scanTarget(dir);
  if (violations.size === 0) {
    console.log(`[missing-deps] ✓ ${dir}: all imports declared`);
  } else {
    for (const [pkgName, sites] of violations) {
      console.log(`[missing-deps] ✗ ${dir}: imports '${pkgName}' but not in package.json`);
      for (const site of sites.slice(0, 3)) console.log(`               at ${site}`);
      if (sites.length > 3) console.log(`               ...and ${sites.length - 3} more`);
      totalViolations++;
    }
  }
}

if (totalViolations > 0) {
  console.log('');
  console.log(`[missing-deps] ${totalViolations} undeclared-dep violation(s)`);
  console.log('[missing-deps] fix: add each pkg to the service\'s package.json (deps or devDeps)');
  console.log('[missing-deps] then: pnpm install --lockfile-only && commit pnpm-lock.yaml');
  process.exit(1);
}

console.log('');
console.log('[missing-deps] all targets clean — no undeclared imports');
