import { spawn } from 'node:child_process';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const serve = fileURLToPath(new URL('../serve.mjs', import.meta.url));

/** GET `path` from the demo server with the given Host header; resolves with the status. */
function get(port: number, host: string, path = '/'): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path, headers: { Host: host } }, (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    req.on('error', reject);
    req.end();
  });
}

describe('demo server', () => {
  it('R2-D11 answers only requests addressed to it by a loopback name', async () => {
    // A page that makes its own host name resolve to 127.0.0.1 sends that name as Host.
    const child = spawn(process.execPath, [serve, '--port', '0'], { stdio: ['ignore', 'pipe', 'inherit'] });
    try {
      const port = await new Promise<number>((resolve, reject) => {
        let out = '';
        child.stdout.on('data', (d) => {
          out += String(d);
          const m = /127\.0\.0\.1:(\d+)/.exec(out);
          if (m) resolve(Number(m[1]));
        });
        child.on('exit', () => reject(new Error('the demo server exited')));
      });
      expect(await get(port, `127.0.0.1:${port}`)).toBe(200);
      expect(await get(port, `localhost:${port}`)).toBe(200);
      expect(await get(port, `LOCALHOST:${port}`)).toBe(200);
      for (const host of ['rebind.example', `rebind.example:${port}`, `127.0.0.1:${port + 1}`, '127.0.0.1', `127.0.0.1.rebind.example:${port}`]) {
        expect(await get(port, host), host).toBe(403);
        expect(await get(port, host, '/surface-key.js'), host).toBe(403);
      }
    } finally {
      child.kill();
    }
  });
});
