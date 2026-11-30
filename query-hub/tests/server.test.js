import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, cp, writeFile, rm } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
test('concurrent writes are preserved and local security boundaries hold', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'query-hub-test-'));
  let child;
  try {
    await cp(path.join(root, 'server.js'), path.join(dir, 'server.js'));
    await cp(path.join(root, 'scripts'), path.join(dir, 'scripts'), { recursive: true });
    await writeFile(path.join(dir, 'package.json'), '{"type":"module"}');
    const server = net.createServer();
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    await new Promise(resolve => server.close(resolve));
    child = spawn(process.execPath, [path.join(dir, 'server.js')], { env: { ...process.env, PORT: String(port) }, stdio: ['ignore', 'pipe', 'pipe'] });
    await new Promise((resolve, reject) => {
      child.stdout.once('data', resolve);
      child.once('exit', code => reject(new Error(`server exited: ${code}`)));
    });
    const base = `http://127.0.0.1:${port}`;
    const post = (url, body, headers = {}) => fetch(base + url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
    const results = await Promise.all(Array.from({ length: 12 }, (_, i) => post('/api/queries', { title: `q${i}` })));
    assert.ok(results.every(r => r.status === 201));
    assert.equal((await (await fetch(base + '/api/queries')).json()).queries.length, 12);
    assert.equal((await post('/api/queries', {}, { Origin: 'https://evil.example' })).status, 403);
    assert.equal((await post('/api/export/files', { targetPath: '../../escape' })).status, 403);
  } finally {
    if (child) { child.kill(); await new Promise(resolve => child.once('exit', resolve)); }
    await rm(dir, { recursive: true, force: true });
  }
});
