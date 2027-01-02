/**
 * Wave GG8 hardening regression suite (offline, CPU-only, zero GPU/network).
 *
 * Covers:
 * - Path traversal / bare-dot ID guards (lib/export.js, lib/canon-build/build.js)
 * - Training manifest checksums.txt containment (lib/training-manifests.js)
 * - Training package fail-closed missing export_manifest_hash (lib/training-packages.js)
 * - Fail-closed image SHA-256 verification (lib/verifier.js, lib/verify-chain.js)
 * - Split-backed automatic holdout contamination guard (lib/memory-store.js)
 * - Loopback URL & proxy/scheme/userinfo guards (lib/comfyui.js, lib/canon-author.js, lib/lane1-render.js)
 * - POSIX `--` option terminator + strict unknown-flag rejection (lib/args.js, scripts/init.js, scripts/doctor.js)
 * - Deduplicated titleFromId helper (lib/canon-build/emitters/base.js)
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, rm, cp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

import { assertSafeId } from '../../lib/export.js';
import { validateTrainingManifest } from '../../lib/training-manifests.js';
import { buildTrainingPackage } from '../../lib/training-packages.js';
import { verifyImageIntegrity, hashImageFile } from '../../lib/verifier.js';
import { discoverSplitHoldoutIds, appendMemoryEntry } from '../../lib/memory-store.js';
import { assertLoopbackUrl, assertNoLoopbackProxy } from '../../lib/comfyui.js';
import { assertLoopbackEndpoint } from '../../lib/canon-author.js';
import { assertLoopbackComfyUrl } from '../../lib/lane1-render.js';
import { parseArgs } from '../../lib/args.js';
import { titleFromId } from '../../lib/canon-build/emitters/base.js';
import { runBuild } from '../../lib/canon-build/build.js';
import { REPO_ROOT } from '../../lib/paths.js';
import {
  atomicCopyFile,
  atomicWriteFile,
  atomicWriteJson,
  normalizeSha256,
  sha256FileHex,
  sha256Hex,
  sha256Prefixed,
} from '../../lib/records.js';
import { codedInputError, SdlabError } from '../../lib/errors.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const BIN = join(__dirname, '..', '..', 'bin', 'sdlab.js');

function runCli(args, envOverrides = {}) {
  const res = spawnSync(process.execPath, [BIN, ...args], {
    cwd: REPO_ROOT,
    encoding: 'utf-8',
    env: { ...process.env, SDLAB_QUIET_FALLBACK: '1', ...envOverrides },
  });
  return { stdout: res.stdout || '', stderr: res.stderr || '', status: res.status };
}

test('assertSafeId rejects bare dot segments and embedded double dots', () => {
  assert.doesNotThrow(() => assertSafeId('rec_001', 'record_id'));
  assert.doesNotThrow(() => assertSafeId('brig-v1.2', 'record_id'));

  for (const bad of ['.', '..', '...', 'a..b', '../escape', 'a/b', 'a\\b', '']) {
    assert.throws(
      () => assertSafeId(bad, 'record_id'),
      (err) => err.code === 'UNSAFE_RECORD_ID',
      `expected UNSAFE_RECORD_ID for ${JSON.stringify(bad)}`
    );
  }
});

test('canon-build rejects traversal payloads in entity id and lane before writing', async () => {
  const tmp = await mkdtemp(join(tmpdir(), 'sdl-gg8-cb-'));
  try {
    const proj = join(tmp, 'proj');
    await cp(join(REPO_ROOT, 'projects', 'portlight-ships'), proj, { recursive: true });
    // Overwrite one ship entry with a traversal id and a traversal art_lane
    await writeFile(
      join(proj, 'canon', 'ships', 'brig.md'),
      [
        '---',
        'id: ../pwned',
        'schema: ship',
        'ship_class: brig',
        'era: age-of-sail',
        'visual:',
        '  art_lane: ../escape-lane',
        '  silhouette_cue: twin-masted hull',
        '  palette: [ochre, tar]',
        '  rig_plan: square-rigged two-master',
        '  material_dominant: seasoned oak',
        'damage_ladder: [intact, battered]',
        'signature_features: [twin masts]',
        'forbidden_inputs: [modern steel]',
        'sources: [studio-canon]',
        '---',
        'Notes.',
      ].join('\n')
    );

    await assert.rejects(
      () => runBuild({ projectRoot: proj, dryRun: false }),
      (err) => /UNSAFE_RECORD_ID|UNSAFE_CANON_ID|CANON_BUILD_PATH_TRAVERSAL/.test(err.code || err.message)
    );
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('validateTrainingManifest rejects checksums.txt entries that traverse outside exportDir', async () => {
  const tmp = await mkdtemp(join(tmpdir(), 'sdl-gg8-tm-'));
  try {
    const proj = join(tmp, 'proj');
    const expId = 'export-20270102-000000-abcd';
    const expDir = join(proj, 'exports', expId);
    await mkdir(expDir, { recursive: true });
    await mkdir(join(proj, 'training', 'manifests'), { recursive: true });
    await writeFile(join(proj, 'project.json'), JSON.stringify({ name: 'proj' }));
    await writeFile(join(proj, 'constitution.json'), JSON.stringify({ version: '1.0.0', rules: [] }));
    await writeFile(join(proj, 'lanes.json'), JSON.stringify({ lanes: [] }));
    await writeFile(join(proj, 'rubric.json'), JSON.stringify({ thresholds: {} }));
    await writeFile(join(proj, 'terminology.json'), JSON.stringify({ groups: {} }));
    await writeFile(join(proj, 'secret.txt'), 'outside-export');

    const expManifest = JSON.stringify({ export_id: expId, schema_version: '2.0.0' });
    await writeFile(join(expDir, 'manifest.json'), expManifest);
    const badChecksums = `SHA256 (../../secret.txt) = ${'0'.repeat(64)}\n`;
    await writeFile(join(expDir, 'checksums.txt'), badChecksums);

    const { createHash } = await import('node:crypto');
    const mh = createHash('sha256').update(expManifest).digest('hex');
    const ch = createHash('sha256').update(badChecksums).digest('hex');
    const tmId = 'tm-20270102-000000-abcd';
    await writeFile(
      join(proj, 'training', 'manifests', `${tmId}.json`),
      JSON.stringify({
        training_manifest_id: tmId,
        training_profile_id: 'prof1',
        source_export_id: expId,
        source_split_id: 'split1',
        adapter_target: 'ai-toolkit',
        config_fingerprint: 'fake',
        export_manifest_hash: mh,
        export_checksums_hash: ch,
      })
    );

    const result = await validateTrainingManifest(proj, tmId);
    assert.equal(result.valid, false);
    assert.ok(
      result.issues.some((msg) => /escapes|traversal|checksums\.txt/i.test(msg)),
      `expected traversal issue in ${JSON.stringify(result.issues)}`
    );
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('buildTrainingPackage fails closed when on-disk export exists but export_manifest_hash is stripped', async () => {
  const tmp = await mkdtemp(join(tmpdir(), 'sdl-gg8-tp-'));
  try {
    const proj = join(tmp, 'proj');
    const expId = 'export-20270102-000000-beef';
    await mkdir(join(proj, 'exports', expId), { recursive: true });
    await mkdir(join(proj, 'training', 'manifests'), { recursive: true });
    await writeFile(join(proj, 'exports', expId, 'manifest.json'), JSON.stringify({ export_id: expId }));

    const tmId = 'tm-20270102-000000-beef';
    await writeFile(
      join(proj, 'training', 'manifests', `${tmId}.json`),
      JSON.stringify({
        training_manifest_id: tmId,
        training_profile_id: 'prof1',
        source_export_id: expId,
        source_split_id: 'split1',
        adapter_target: 'ai-toolkit',
        config_fingerprint: 'abc123',
      })
    );

    await assert.rejects(
      () => buildTrainingPackage(proj, tmId),
      (err) => err.code === 'TRAINING_MANIFEST_INVALID' && /export_manifest_hash/.test(err.message)
    );
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('verifyImageIntegrity fails closed with IMAGE_HASH_MISSING when requireSha256 is true', async () => {
  const tmp = await mkdtemp(join(tmpdir(), 'sdl-gg8-img-'));
  try {
    const imgPath = join(tmp, 'sample.png');
    await writeFile(imgPath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));

    const missingRes = verifyImageIntegrity(imgPath, { requireSha256: true, recordId: 'rec_01' });
    assert.equal(missingRes.ok, false);
    assert.equal(missingRes.failures[0].code, 'IMAGE_HASH_MISSING');

    const goodSha = hashImageFile(imgPath);
    const okRes = verifyImageIntegrity(imgPath, { sha256: goodSha, requireSha256: true, recordId: 'rec_01' });
    assert.equal(okRes.ok, true);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('memory-store auto-discovers split val/test holdout IDs and refuses holdout citations even without explicit holdoutIds', async () => {
  const tmp = await mkdtemp(join(tmpdir(), 'sdl-gg8-mem-'));
  try {
    const projDir = join(tmp, 'projects', 'demo');
    const splitDir = join(projDir, 'splits', 'split-20270102-0001');
    await mkdir(splitDir, { recursive: true });
    await writeFile(join(splitDir, 'val.jsonl'), JSON.stringify({ record_id: 'rec_val_01' }) + '\n');
    await writeFile(join(splitDir, 'test.jsonl'), JSON.stringify({ id: 'rec_test_99' }) + '\n');

    const discovered = discoverSplitHoldoutIds(projDir);
    assert.equal(discovered.includes('rec_val_01'), true);
    assert.equal(discovered.includes('rec_test_99'), true);

    assert.throws(
      () =>
        appendMemoryEntry({
          rootDir: tmp,
          entry: {
            id: 'mem_leak_01',
            scope: 'project',
            project: 'demo',
            kind: 'failure_example',
            status: 'proposed',
            author: 'human:director',
            approver: null,
            statement: 'Do not leak split test records.',
            evidence_refs: ['rec_test_99'],
          },
        }),
      /MEMORY_HOLDOUT_CITATION_FORBIDDEN/
    );
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('loopback URL guards reject bad schemes, userinfo, invalid ports, and unbypassed HTTP_PROXY', () => {
  const savedProxy = process.env.HTTP_PROXY;
  const savedNoProxy = process.env.NO_PROXY;
  try {
    delete process.env.HTTP_PROXY;
    delete process.env.http_proxy;
    delete process.env.ALL_PROXY;
    delete process.env.all_proxy;
    delete process.env.NO_PROXY;
    delete process.env.no_proxy;

    // Valid loopback passes
    assert.equal(assertLoopbackUrl('http://127.0.0.1:8188'), 'http://127.0.0.1:8188');
    assert.equal(assertLoopbackEndpoint('http://127.0.0.1:11434/v1/chat/completions').hostname, '127.0.0.1');
    assert.equal(assertLoopbackComfyUrl('http://127.0.0.1:8188').hostname, '127.0.0.1');

    // Scheme & userinfo rejected across all 3 guards
    assert.throws(() => assertLoopbackUrl('file:///etc/passwd'), (e) => e.code === 'COMFYUI_URL_INVALID');
    assert.throws(() => assertLoopbackEndpoint('file:///etc/passwd'), (e) => e.code === 'LANE2_NON_LOOPBACK_ENDPOINT');
    assert.throws(() => assertLoopbackEndpoint('http://user:pass@127.0.0.1:11434'), (e) => e.code === 'LANE2_NON_LOOPBACK_ENDPOINT');
    assert.throws(() => assertLoopbackComfyUrl('file:///etc/passwd'), (e) => e.code === 'LANE1_NON_LOOPBACK_BIND');
    assert.throws(() => assertLoopbackComfyUrl('http://user:pass@127.0.0.1:8188'), (e) => e.code === 'LANE1_NON_LOOPBACK_BIND');

    // Outbound HTTP_PROXY blocks loopback unless NO_PROXY explicitly covers 127.0.0.1
    process.env.HTTP_PROXY = 'http://proxy.example.com:8080';
    assert.throws(
      () => assertNoLoopbackProxy(new URL('http://127.0.0.1:8188')),
      (e) => e.code === 'COMFYUI_PROXY_FORBIDDEN'
    );
    assert.throws(
      () => assertLoopbackEndpoint('http://127.0.0.1:11434'),
      (e) => e.code === 'LANE2_PROXY_FORBIDDEN'
    );
    assert.throws(
      () => assertLoopbackComfyUrl('http://127.0.0.1:8188'),
      (e) => e.code === 'LANE1_PROXY_FORBIDDEN'
    );

    process.env.NO_PROXY = 'localhost,127.0.0.1';
    assert.doesNotThrow(() => assertLoopbackComfyUrl('http://127.0.0.1:8188'));
    assert.doesNotThrow(() => assertLoopbackEndpoint('http://127.0.0.1:11434'));
  } finally {
    if (savedProxy === undefined) delete process.env.HTTP_PROXY;
    else process.env.HTTP_PROXY = savedProxy;
    if (savedNoProxy === undefined) delete process.env.NO_PROXY;
    else process.env.NO_PROXY = savedNoProxy;
  }
});

test('parseArgs honors POSIX -- terminator and init/doctor reject unknown flags & support --quiet', () => {
  const parsed = parseArgs(['--project', 'demo', '--', '--not-a-flag', 'pos2'], {
    flags: { project: { type: 'string' } },
  });
  assert.equal(parsed.flags.project, 'demo');
  assert.deepEqual(parsed.positionals, ['--not-a-flag', 'pos2']);

  // Unknown flags rejected loudly by init and doctor
  const badInit = runCli(['init', 'my-proj', '--bogus-flag']);
  assert.notEqual(badInit.status, 0);
  assert.match(badInit.stderr, /UNKNOWN_FLAG/);

  const badDoc = runCli(['project', 'doctor', '--project', 'star-freight', '--bogus-flag']);
  assert.notEqual(badDoc.status, 0);
  assert.match(badDoc.stderr, /UNKNOWN_FLAG/);

  // Quiet mode suppresses per-check ✓ lines on doctor while keeping HEALTHY summary
  const quietDoc = runCli(['project', 'doctor', '--project', 'star-freight', '--quiet']);
  assert.equal(quietDoc.status, 0, `doctor --quiet failed: ${quietDoc.stderr}`);
  assert.match(quietDoc.stdout, /HEALTHY/);
  assert.doesNotMatch(quietDoc.stdout, /Project directory exists/);
});

test('shared titleFromId formats kebab-case ids and falls back to Untitled', () => {
  assert.equal(titleFromId('iron-barque'), 'Iron Barque');
  assert.equal(titleFromId(''), 'Untitled');
  assert.equal(titleFromId(null), 'Untitled');
});

test('shared atomic I/O, SHA-256, and codedInputError helpers work and clean up on failure', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sdlab-shared-helpers-'));
  try {
    const textPath = join(dir, 'hello.txt');
    await atomicWriteFile(textPath, 'hello world\n');
    assert.equal(await readFile(textPath, 'utf-8'), 'hello world\n');

    const jsonPath = join(dir, 'meta.json');
    await atomicWriteJson(jsonPath, { ok: true, count: 2 });
    assert.deepEqual(JSON.parse(await readFile(jsonPath, 'utf-8')), { ok: true, count: 2 });

    const copiedPath = join(dir, 'hello-copy.txt');
    await atomicCopyFile(textPath, copiedPath);
    assert.equal(await readFile(copiedPath, 'utf-8'), 'hello world\n');

    // Error paths reject cleanly without leaving stray files
    await assert.rejects(() => atomicWriteFile(join(dir, 'missing-dir', 'x.txt'), 'nope'));
    await assert.rejects(() => atomicCopyFile(join(dir, 'does-not-exist.txt'), join(dir, 'dest.txt')));

    // SHA-256 helpers: string, buffer, file, and normalizeSha256
    const strHex = sha256Hex('hello world\n');
    const bufHex = sha256Hex(Buffer.from('hello world\n', 'utf-8'));
    const fileHex = await sha256FileHex(textPath);
    assert.equal(strHex, bufHex);
    assert.equal(fileHex, strHex);
    assert.equal(sha256Prefixed('hello world\n'), `sha256:${strHex}`);
    assert.equal(normalizeSha256(strHex.toUpperCase()), `sha256:${strHex}`);
    assert.equal(normalizeSha256(`  SHA256:${strHex}  `), `sha256:${strHex}`);
    assert.equal(normalizeSha256('not-a-hash'), null);
    assert.equal(normalizeSha256(42), null);

    // codedInputError preserves SdlabError shape and `${code}: ${message}` convention
    const err = codedInputError('SAMPLE_CODE', 'bad input', 'try again');
    assert.ok(err instanceof SdlabError);
    assert.equal(err.code, 'SAMPLE_CODE');
    assert.equal(err.message, 'SAMPLE_CODE: bad input');
    assert.equal(err.hint, 'try again');
    assert.equal(err.exitCode, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
