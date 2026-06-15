import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

const CANDIDATES: string[] = [
  process.env.CHROME_PATH,
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/usr/bin/google-chrome',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
].filter((p): p is string => Boolean(p));

function findChrome(): string {
  for (const p of CANDIDATES) if (existsSync(p)) return p;
  // Fall back to a Playwright-cached Chromium if present (local dev only).
  const cache = join(homedir(), 'Library/Caches/ms-playwright');
  try {
    const dirs = readdirSync(cache).filter((d) => d.startsWith('chromium-')).sort().reverse();
    for (const d of dirs) {
      const cand = join(cache, d, 'chrome-mac/Chromium.app/Contents/MacOS/Chromium');
      if (existsSync(cand)) return cand;
    }
  } catch { /* no cache */ }
  throw new Error('No Chrome found. Set CHROME_PATH to a Chrome/Chromium executable.');
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

interface DevToolsTarget {
  type: string;
  webSocketDebuggerUrl?: string;
}

async function findPageTarget(port: string): Promise<string> {
  for (let i = 0; i < 50; i++) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json`);
      const list = (await res.json()) as DevToolsTarget[];
      const page = list.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
      if (page?.webSocketDebuggerUrl) return page.webSocketDebuggerUrl;
    } catch { /* not ready */ }
    await sleep(100);
  }
  throw new Error('no page target found on the CDP endpoint');
}

export interface LaunchedChrome {
  chromePath: string;
  browserWsUrl: string;
  pageWsUrl: string;
  kill(): void;
}

export async function launchChrome({ proxyServer }: { proxyServer?: string } = {}): Promise<LaunchedChrome> {
  const chromePath = findChrome();
  // Persistent profile (CHROME_USER_DATA_DIR) keeps a takeover login across runs.
  const ephemeralProfile = !process.env.CHROME_USER_DATA_DIR;
  const userDataDir = process.env.CHROME_USER_DATA_DIR || mkdtempSync(join(tmpdir(), 'nomik-broker-'));
  const args = [
    '--remote-debugging-port=0',
    `--user-data-dir=${userDataDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-dev-shm-usage',
  ];
  // Headless by default; CHROME_HEADFUL=1 opens a VISIBLE window (for takeover login).
  if (!process.env.CHROME_HEADFUL) args.push('--headless=new', '--disable-gpu');
  if (proxyServer) {
    args.push(`--proxy-server=${proxyServer}`);
    // Remove Chrome's implicit loopback bypass so EVERY host is proxied.
    args.push('--proxy-bypass-list=<-loopback>');
  }
  // Extra flags for environments where Chrome's own sandbox can't start — e.g. under
  // gVisor / a Linux host that AppArmor-restricts unprivileged user namespaces. In
  // production the kernel boundary is gVisor (runsc), NOT Chrome's sandbox, so the
  // unit image sets CHROME_EXTRA_ARGS=--no-sandbox by design (the broker is unaffected).
  if (process.env.CHROME_EXTRA_ARGS) {
    args.push(...process.env.CHROME_EXTRA_ARGS.split(/\s+/).filter(Boolean));
  }
  args.push('about:blank');
  const proc = spawn(chromePath, args, { stdio: ['ignore', 'ignore', 'pipe'] });

  const browserWsUrl = await new Promise<string>((resolve, reject) => {
    let buf = '';
    const timer = setTimeout(() => reject(new Error('timed out waiting for the DevTools endpoint')), 15000);
    if (!proc.stderr) { clearTimeout(timer); reject(new Error('Chrome stderr not available')); return; }
    proc.stderr.on('data', (d: Buffer) => {
      buf += d.toString();
      const m = buf.match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (m) { clearTimeout(timer); resolve(m[1]); }
    });
    proc.once('exit', (code) => { clearTimeout(timer); reject(new Error(`Chrome exited early (code ${code})`)); });
  });

  const port = new URL(browserWsUrl).port;
  const pageWsUrl = await findPageTarget(port);

  return {
    chromePath,
    browserWsUrl,
    pageWsUrl,
    kill(): void {
      try { proc.kill('SIGKILL'); } catch { /* already gone */ }
      if (ephemeralProfile) { try { rmSync(userDataDir, { recursive: true, force: true }); } catch { /* ignore */ } }
    },
  };
}
