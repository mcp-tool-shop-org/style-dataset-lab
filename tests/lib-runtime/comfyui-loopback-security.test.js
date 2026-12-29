/**
 * Task 1: ComfyUI loopback guard & no-redirect hardening tests (`lib/comfyui.js`).
 *
 * Covers:
 *   - assertLoopbackUrl accepts 127.0.0.1, localhost, [::1] (http & https loopback)
 *   - rejects remote hosts, embedded userinfo credentials, non-HTTP schemes
 *   - honors allowRemote: true and SDLAB_ALLOW_REMOTE_COMFYUI=1 (while STILL rejecting credentials & bad schemes)
 *   - enforces loopback guard across ALL entrypoints (comfyHealthDetailed, comfyHealth, submitAndWait, downloadImage, uploadImage)
 *   - real HTTP 302 redirect server on loopback is rejected with COMFYUI_REDIRECT_FORBIDDEN (redirect: 'error')
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  assertLoopbackUrl,
  comfyHealthDetailed,
  comfyHealth,
  submitAndWait,
  downloadImage,
  uploadImage,
} from '../../lib/comfyui.js';

test('assertLoopbackUrl accepts 127.0.0.1, localhost, [::1] (http and https loopback)', () => {
  assert.equal(assertLoopbackUrl('http://127.0.0.1:8188/'), 'http://127.0.0.1:8188');
  assert.equal(assertLoopbackUrl('http://localhost:8188'), 'http://localhost:8188');
  assert.equal(assertLoopbackUrl('http://[::1]:8188'), 'http://[::1]:8188');
  assert.equal(assertLoopbackUrl('https://127.0.0.1:8443'), 'https://127.0.0.1:8443');
  assert.equal(assertLoopbackUrl('https://localhost:8443'), 'https://localhost:8443');
  assert.equal(assertLoopbackUrl('https://[::1]:8443'), 'https://[::1]:8443');
});

test('assertLoopbackUrl rejects non-loopback hosts by default', () => {
  for (const bad of [
    'http://192.168.1.50:8188',
    'https://evil.example.com',
    'http://0.0.0.0:8188',
    'http://169.254.169.254/latest/meta-data/',
    'http://127.0.0.2:8188',
  ]) {
    assert.throws(
      () => assertLoopbackUrl(bad),
      (err) => err.code === 'COMFYUI_NON_LOOPBACK_URL',
      `expected COMFYUI_NON_LOOPBACK_URL for ${bad}`
    );
  }
});

test('assertLoopbackUrl allows remote hosts ONLY when allowRemote:true or SDLAB_ALLOW_REMOTE_COMFYUI=1', () => {
  assert.equal(
    assertLoopbackUrl('https://gpu.internal.example:8188/', { allowRemote: true }),
    'https://gpu.internal.example:8188'
  );

  const prev = process.env.SDLAB_ALLOW_REMOTE_COMFYUI;
  try {
    process.env.SDLAB_ALLOW_REMOTE_COMFYUI = '1';
    assert.equal(
      assertLoopbackUrl('http://10.0.0.5:8188'),
      'http://10.0.0.5:8188'
    );
  } finally {
    if (prev === undefined) delete process.env.SDLAB_ALLOW_REMOTE_COMFYUI;
    else process.env.SDLAB_ALLOW_REMOTE_COMFYUI = prev;
  }
});

test('assertLoopbackUrl rejects embedded userinfo credentials even when allowRemote:true', () => {
  for (const credUrl of [
    'http://user:pass@127.0.0.1:8188',
    'http://token@localhost:8188',
    'http://:secret@[::1]:8188',
    'https://user:pass@remote.example.com:8188',
  ]) {
    assert.throws(
      () => assertLoopbackUrl(credUrl, { allowRemote: true }),
      (err) => err.code === 'COMFYUI_URL_CREDENTIALS_FORBIDDEN',
      `expected COMFYUI_URL_CREDENTIALS_FORBIDDEN for ${credUrl}`
    );
  }
});

test('assertLoopbackUrl rejects non-HTTP schemes and malformed/empty URLs', () => {
  for (const bad of [
    '',
    null,
    'not a url',
    'file:///etc/passwd',
    'ftp://127.0.0.1:21',
    'javascript:alert(1)',
  ]) {
    assert.throws(
      () => assertLoopbackUrl(bad),
      (err) => err.code === 'COMFYUI_URL_INVALID',
      `expected COMFYUI_URL_INVALID for ${String(bad)}`
    );
  }
});

test('ALL ComfyUI entrypoints reject remote URLs and credentialed URLs before any network call', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sdl-comfy-guard-'));
  const filePath = join(dir, 'sample.png');
  await writeFile(filePath, 'png');
  try {
    const remote = 'http://evil.example.com:8188';
    const cred = 'http://user:pass@127.0.0.1:8188';

    await assert.rejects(() => comfyHealthDetailed(remote), (e) => e.code === 'COMFYUI_NON_LOOPBACK_URL');
    await assert.rejects(() => comfyHealth(remote), (e) => e.code === 'COMFYUI_NON_LOOPBACK_URL');
    await assert.rejects(() => submitAndWait({}, remote), (e) => e.code === 'COMFYUI_NON_LOOPBACK_URL');
    await assert.rejects(() => downloadImage('a.png', '', remote), (e) => e.code === 'COMFYUI_NON_LOOPBACK_URL');
    await assert.rejects(() => uploadImage(filePath, 'a.png', remote), (e) => e.code === 'COMFYUI_NON_LOOPBACK_URL');

    await assert.rejects(() => comfyHealthDetailed(cred), (e) => e.code === 'COMFYUI_URL_CREDENTIALS_FORBIDDEN');
    await assert.rejects(() => comfyHealth(cred), (e) => e.code === 'COMFYUI_URL_CREDENTIALS_FORBIDDEN');
    await assert.rejects(() => submitAndWait({}, cred), (e) => e.code === 'COMFYUI_URL_CREDENTIALS_FORBIDDEN');
    await assert.rejects(() => downloadImage('a.png', '', cred), (e) => e.code === 'COMFYUI_URL_CREDENTIALS_FORBIDDEN');
    await assert.rejects(() => uploadImage(filePath, 'a.png', cred), (e) => e.code === 'COMFYUI_URL_CREDENTIALS_FORBIDDEN');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('3xx HTTP redirects from loopback are rejected with COMFYUI_REDIRECT_FORBIDDEN (real HTTP server)', async () => {
  const server = http.createServer((_req, res) => {
    res.writeHead(302, { Location: 'http://169.254.169.254/latest/meta-data/' });
    res.end();
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  const dir = await mkdtemp(join(tmpdir(), 'sdl-comfy-redir-'));
  const filePath = join(dir, 'sample.png');
  await writeFile(filePath, 'png');

  try {
    await assert.rejects(
      () => comfyHealthDetailed(baseUrl, { timeoutMs: 2000 }),
      (e) => e.code === 'COMFYUI_REDIRECT_FORBIDDEN'
    );
    await assert.rejects(
      () => comfyHealth(baseUrl, { timeoutMs: 2000 }),
      (e) => e.code === 'COMFYUI_REDIRECT_FORBIDDEN'
    );
    await assert.rejects(
      () => submitAndWait({}, baseUrl, { timeoutMs: 2000, requestTimeoutMs: 2000 }),
      (e) => e.code === 'COMFYUI_REDIRECT_FORBIDDEN'
    );
    await assert.rejects(
      () => downloadImage('a.png', '', baseUrl, 'output', { timeoutMs: 2000 }),
      (e) => e.code === 'COMFYUI_REDIRECT_FORBIDDEN'
    );
    await assert.rejects(
      () => uploadImage(filePath, 'a.png', baseUrl, { timeoutMs: 2000 }),
      (e) => e.code === 'COMFYUI_REDIRECT_FORBIDDEN'
    );
  } finally {
    server.close();
    await rm(dir, { recursive: true, force: true });
  }
});
