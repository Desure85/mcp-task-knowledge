/**
 * Minimal MCP-over-HTTP client for the bench: the measurements must run against the instance under
 * test, never the user's own service, so the address and the credentials come from the environment
 * (`BENCH_BASE`, `BENCH_USER`, `BENCH_PASSWORD`) and nothing is defaulted to a running prod port.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function envFile() {
  const file = process.env.KB_ENV || path.join(os.homedir(), '.config/mcp-tk-core/env');
  const out = {};
  if (!fs.existsSync(file)) return out;
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    if (!line || line.startsWith('#') || !line.includes('=')) continue;
    const at = line.indexOf('=');
    out[line.slice(0, at)] = line.slice(at + 1);
  }
  return out;
}

export class BenchClient {
  constructor(base = process.env.BENCH_BASE ?? 'http://127.0.0.1:47399') {
    const env = envFile();
    this.base = base.replace(/\/$/, '');
    this.user = process.env.BENCH_USER ?? env.MCP_LOGIN_USER ?? 'agents';
    this.password = process.env.BENCH_PASSWORD ?? env.MCP_LOGIN_PASSWORD;
    this.id = 0;
  }

  async post(url, body, headers) {
    const res = await fetch(this.base + url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
    });
    const raw = await res.text();
    const session = res.headers.get('mcp-session-id');
    let payload = raw;
    for (const line of raw.split('\n')) if (line.startsWith('data: ')) payload = line.slice(6);
    return { json: payload.trim() ? JSON.parse(payload) : null, session };
  }

  async open() {
    const login = await this.post('/auth/login', { username: this.user, password: this.password }, {});
    this.token = login.json.token ?? login.json.data?.token;
    this.headers = {
      authorization: `Bearer ${this.token}`,
      accept: 'application/json, text/event-stream',
    };
    const init = await this.post(
      '/mcp',
      { jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'bench', version: '1' } } },
      this.headers,
    );
    this.headers['mcp-session-id'] = init.session;
    await this.post('/mcp', { jsonrpc: '2.0', method: 'notifications/initialized' }, this.headers);
    await this.call('mcp.authenticate', { token: this.token });
    return this;
  }

  /** One tool call; returns the parsed payload and how long the call took, in ms. */
  async call(name, args) {
    const started = performance.now();
    const res = await this.post('/mcp', { jsonrpc: '2.0', id: ++this.id, method: 'tools/call', params: { name, arguments: args } }, this.headers);
    const ms = performance.now() - started;
    if (res.json.error) throw new Error(JSON.stringify(res.json.error));
    const text = res.json.result?.content?.[0]?.text ?? '';
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      data = text;
    }
    if (res.json.result?.isError) throw new Error(String(text).slice(0, 400));
    // The server answers `{ok, data}`; callers want the payload, and one of them is itself `data`.
    if (data && typeof data === 'object' && 'ok' in data && 'data' in data) data = data.data;
    return { data, ms };
  }
}
