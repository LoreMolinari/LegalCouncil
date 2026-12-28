import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const guard = join(dirname(fileURLToPath(import.meta.url)), 'offline-guard.cjs');

test('offline guard permits loopback TCP and blocks external connections, UDP and DNS', () => {
  const program = `
    const assert = require('node:assert/strict');
    const net = require('node:net');
    const dgram = require('node:dgram');
    const dns = require('node:dns');
    const dnsPromises = require('node:dns/promises');
    const server = net.createServer(socket => socket.end('ok'));
    server.listen(0, '127.0.0.1', () => {
      const socket = net.connect(server.address().port, '127.0.0.1');
      socket.on('data', data => assert.equal(data.toString(), 'ok'));
      socket.on('end', () => server.close());
      assert.throws(() => net.connect(443, '198.51.100.1'), /External network/);
      assert.throws(() => net.connect({ port: 443, host: 'example.com' }), /External network/);
      assert.throws(() => net.connect({ port: 443, host: 'example.com', path: '/bypass' }), /External network/);
      const udp = dgram.createSocket('udp4');
      assert.throws(() => udp.send(Buffer.from('test'), 53, '198.51.100.1'), /UDP network/);
      assert.throws(() => udp.send(Buffer.from('test'), 53, '127.0.0.1'), /UDP network/);
      assert.throws(() => udp.connect(53, '198.51.100.1'), /UDP network/);
      udp.close();
      assert.throws(() => dns.lookup('example.com', () => {}), /External DNS/);
      assert.throws(() => dnsPromises.lookup('example.com'), /External DNS/);
      assert.throws(() => dns.lookupService('198.51.100.1', 443, () => {}), /DNS resolver/);
      assert.throws(() => dnsPromises.lookupService('198.51.100.1', 443), /DNS resolver/);
      for (const resolver of [dns, new dns.Resolver(), dnsPromises, new dnsPromises.Resolver()]) {
        assert.throws(() => resolver.resolve('example.com', () => {}), /DNS resolver/);
        assert.throws(() => resolver.resolve4('example.com', () => {}), /DNS resolver/);
        assert.throws(() => resolver.reverse('198.51.100.1', () => {}), /DNS resolver/);
      }
    });
  `;
  const result = spawnSync(process.execPath, ['--require', guard, '-e', program], {
    encoding: 'utf8',
    timeout: 10_000,
    env: { ...process.env, NODE_OPTIONS: '' },
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
});

test('offline guard survives inheritance by a spawned Node worker', () => {
  const program = `
    const { spawnSync } = require('node:child_process');
    const child = spawnSync(process.execPath, ['-e',
      "require('node:net').connect(443, '198.51.100.1')"], { encoding: 'utf8' });
    if (child.status === 0 || !child.stderr.includes('External network')) process.exit(1);
  `;
  const result = spawnSync(process.execPath, ['-e', program], {
    encoding: 'utf8',
    timeout: 10_000,
    env: { ...process.env, NODE_OPTIONS: `--require=${JSON.stringify(guard)}` },
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
});

test('caught denials in a spawned worker are recorded while loopback is not', () => {
  const directory = mkdtempSync(join(tmpdir(), 'lc-live-network-test-'));
  const attempts = join(directory, 'attempts');
  try {
    const program = `
      const assert = require('node:assert/strict');
      const net = require('node:net');
      const fs = require('node:fs');
      const { spawnSync } = require('node:child_process');
      const server = net.createServer(socket => socket.end());
      server.listen(0, '127.0.0.1', () => {
        const socket = net.connect(server.address().port, '127.0.0.1');
        socket.on('end', () => {
          server.close();
          assert.equal(fs.existsSync(process.env.LC_LIVE_NETWORK_ATTEMPTS), false);
          const child = spawnSync(process.execPath, ['-e',
            "try { require('node:net').connect(443, '198.51.100.1'); } catch {}"]);
          assert.equal(child.status, 0);
        });
        socket.resume();
      });
    `;
    const result = spawnSync(process.execPath, ['-e', program], {
      encoding: 'utf8',
      timeout: 10_000,
      env: {
        ...process.env,
        NODE_OPTIONS: `--require=${JSON.stringify(guard)}`,
        LC_LIVE_NETWORK_ATTEMPTS: attempts,
      },
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(existsSync(attempts), true);
    assert.match(readFileSync(attempts, 'utf8'), /External network access is forbidden/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
