import http from 'node:http';
import type { IncomingMessage, ServerResponse, Server } from 'node:http';
import net from 'node:net';
import type { EgressPolicy } from './egress.js';

interface ProxyLog {
  host: string;
  reason?: string;
  ip?: string;
}

// Forced forward proxy. In production Chrome runs with --proxy-server=<this>, and
// the browser unit's netns has NO other route out — so EVERY request Chrome makes
// (top-level, sub-resource, redirect, fetch, WebSocket CONNECT) passes the egress
// policy. The proxy resolves the host itself (resolve-then-pin) so the page can't
// rebind DNS between check and fetch.
export class ForwardProxy {
  private server: Server | null = null;
  readonly blocks: ProxyLog[] = [];
  readonly allows: ProxyLog[] = [];

  constructor(private readonly policy: EgressPolicy) {}

  async start(port = 0): Promise<number> {
    this.server = http.createServer((req, res) => { void this._http(req, res); });
    this.server.on('connect', (req, socket) => { void this._connect(req, socket as net.Socket); });
    await new Promise<void>((r) => this.server!.listen(port, '127.0.0.1', r));
    const addr = this.server.address();
    if (!addr || typeof addr === 'string') throw new Error('proxy: could not determine listen port');
    return addr.port;
  }

  close(): void {
    try { this.server?.close(); } catch { /* already closed */ }
  }

  private async _http(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let url: URL;
    try { url = new URL(req.url ?? ''); } catch { res.writeHead(400); res.end(); return; }
    const host = url.hostname;
    const port = Number(url.port || 80);
    const d = await this.policy.decide(host);
    if (!d.allow) {
      this.blocks.push({ host, reason: d.reason });
      res.writeHead(403, { 'content-type': 'text/plain' });
      res.end(`egress blocked: ${d.reason}`);
      return;
    }
    this.allows.push({ host, ip: d.ip });
    const opts: http.RequestOptions = {
      host: d.ip,
      port,
      path: url.pathname + url.search,
      method: req.method,
      headers: { ...req.headers, host: url.host },
    };
    const up = http.request(opts, (ur) => { res.writeHead(ur.statusCode ?? 502, ur.headers); ur.pipe(res); });
    up.on('error', () => { if (!res.headersSent) res.writeHead(502); res.end('upstream error'); });
    req.pipe(up);
  }

  private async _connect(req: IncomingMessage, socket: net.Socket): Promise<void> {
    const [host, portStr] = (req.url ?? '').split(':');
    const port = Number(portStr || 443);
    const d = await this.policy.decide(host);
    if (!d.allow) {
      this.blocks.push({ host, reason: d.reason });
      socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
      socket.end();
      return;
    }
    this.allows.push({ host, ip: d.ip });
    const up = net.connect(port, d.ip!, () => {
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      up.pipe(socket);
      socket.pipe(up);
    });
    up.on('error', () => { try { socket.end(); } catch { /* gone */ } });
  }
}
