/**
 * Task 2: Provenance byte/stamp verifier, export & training-package checksums,
 * and canonical symlink/cross-platform path containment tests.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, writeFile, readFile, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { verifyImageIntegrity, hashImageFile } from '../../lib/verifier.js';
import { verifyRecordProvenance } from '../../lib/verify-chain.js';
import { stampPngProvenance } from '../../lib/png-meta.js';
import { containPath, resolveSafeProjectPath } from '../../lib/paths.js';
import { buildExport } from '../../lib/export.js';
import { createSnapshot } from '../../lib/snapshot.js';
import { createSplit } from '../../lib/split.js';
import { createTrainingManifest, validateTrainingManifest } from '../../lib/training-manifests.js';
import { buildTrainingPackage, loadTrainingPackage } from '../../lib/training-packages.js';
import { encodePng } from '../lib-asset/fixtures/make-png.js';
import { createTmpProject, makeRecord } from '../lib-dataset/fixtures/make-project.js';

const CANON_SHA = 'sha256:' + 'aa'.repeat(32);
const ENTRY_SHA = 'sha256:' + 'bb'.repeat(32);
const WF_SHA = 'sha256:' + 'cc'.repeat(32);

function makeSamplePng() {
  return encodePng({
    width: 2,
    height: 2,
    colorType: 2,
    data: new Uint8Array(2 * 2 * 3).fill(120),
  });
}

test('verifyImageIntegrity verifies real SHA-256 bytes and detects single-byte tampering', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sdl-verify-img-'));
  try {
    const imgPath = join(dir, 'render.png');
    const png = makeSamplePng();
    await writeFile(imgPath, png);

    const expectedSha = hashImageFile(imgPath);
    const ok = verifyImageIntegrity(imgPath, { sha256: expectedSha, recordId: 'rec_1' });
    assert.equal(ok.ok, true);
    assert.equal(ok.actual_sha256, expectedSha);

    // Tamper 1 byte in the file -> MUST fail with IMAGE_HASH_MISMATCH
    const tampered = Buffer.from(png);
    tampered[tampered.length - 1] ^= 0xff;
    await writeFile(imgPath, tampered);

    const bad = verifyImageIntegrity(imgPath, { sha256: expectedSha, recordId: 'rec_1' });
    assert.equal(bad.ok, false);
    assert.ok(bad.failures.some((f) => f.code === 'IMAGE_HASH_MISMATCH'));

    // Invalid expected digest format -> IMAGE_HASH_INVALID
    const invalidDigest = verifyImageIntegrity(imgPath, { sha256: 'not-a-sha256' });
    assert.equal(invalidDigest.ok, false);
    assert.ok(invalidDigest.failures.some((f) => f.code === 'IMAGE_HASH_INVALID'));

    // Missing file -> IMAGE_UNREADABLE
    const unreadable = verifyImageIntegrity(join(dir, 'missing.png'), { sha256: expectedSha });
    assert.equal(unreadable.ok, false);
    assert.ok(unreadable.failures.some((f) => f.code === 'IMAGE_UNREADABLE'));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('verifyImageIntegrity verifies PNG provenance tEXt chunks and catches tampered/missing stamps', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sdl-verify-stamp-'));
  try {
    const stamp = {
      owner: 'mcp-tool-shop',
      licence: 'CC-BY-4.0',
      canon_sha: CANON_SHA,
      entry_id: 'ships/brig',
      entry_sha256: ENTRY_SHA,
      run_id: 'run_2026-12-29_001',
      workflow_sha: WF_SHA,
    };

    const stampedPng = stampPngProvenance(makeSamplePng(), stamp, 'stamped.png');
    const imgPath = join(dir, 'stamped.png');
    await writeFile(imgPath, stampedPng);

    // Matching stamp passes
    const pass = verifyImageIntegrity(imgPath, {
      sha256: hashImageFile(imgPath),
      requirePngStamp: true,
      pngStamp: stamp,
    });
    assert.equal(pass.ok, true);
    assert.equal(pass.png_stamped, true);

    // Mismatched expected stamp (e.g. swapped entry_id or canon_sha) -> PNG_PROVENANCE_MISMATCH
    const mismatch = verifyImageIntegrity(imgPath, {
      pngStamp: { ...stamp, entry_id: 'ships/sloop' },
    });
    assert.equal(mismatch.ok, false);
    assert.ok(mismatch.failures.some((f) => f.code === 'PNG_PROVENANCE_MISMATCH'));

    // Unstamped PNG when requirePngStamp: true -> PNG_STAMP_MISSING
    const unstampedPath = join(dir, 'unstamped.png');
    await writeFile(unstampedPath, makeSamplePng());
    const missingStamp = verifyImageIntegrity(unstampedPath, { requirePngStamp: true });
    assert.equal(missingStamp.ok, false);
    assert.ok(missingStamp.failures.some((f) => f.code === 'PNG_STAMP_MISSING'));

    // Non-PNG bytes when requirePngStamp: true -> PNG_STAMP_MISSING
    const nonPngPath = join(dir, 'plain.txt');
    await writeFile(nonPngPath, 'not a png');
    const nonPng = verifyImageIntegrity(nonPngPath, { requirePngStamp: true });
    assert.equal(nonPng.ok, false);
    assert.ok(nonPng.failures.some((f) => f.code === 'PNG_STAMP_MISSING'));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('verifyRecordProvenance catches altered image bytes and tampered PNG stamp on disk', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sdl-verify-chain-img-'));
  try {
    const runId = 'run_2026-12-29_001';
    const canonDir = join(root, 'canon-build', 'abc123');
    await mkdir(canonDir, { recursive: true });
    await writeFile(join(canonDir, 'manifest.json'), JSON.stringify({
      per_entity_hashes: { 'ships/brig': ENTRY_SHA },
    }));

    await mkdir(join(root, 'runs', runId), { recursive: true });
    await writeFile(join(root, 'runs', runId, 'manifest.json'), JSON.stringify({
      run_id: runId,
      pinning: {
        comfy_workflow_sha: WF_SHA,
        cc_by_4_eligible: true,
        models: {
          unet: {
            name: 'qwen_image.safetensors',
            sha256: 'sha256:' + '11'.repeat(32),
            licence_id: 'Apache-2.0',
            licence_url: 'https://example.com/LICENSE',
            date_read: '2026-12-01',
          },
        },
        loras: [],
      },
      outputs: [{ filename: 'brig.png', seed: 1, prompt: 'brig' }],
    }));

    await mkdir(join(root, 'outputs', 'approved'), { recursive: true });
    const imgPath = join(root, 'outputs', 'approved', 'brig.png');
    const stamped = stampPngProvenance(makeSamplePng(), {
      owner: 'mcp-tool-shop',
      licence: 'CC-BY-4.0',
      canon_sha: 'abc123',
      entry_id: 'ships/brig',
      entry_sha256: ENTRY_SHA,
      run_id: runId,
      workflow_sha: WF_SHA,
    });
    await writeFile(imgPath, stamped);
    const sha = 'sha256:' + createHash('sha256').update(stamped).digest('hex');

    const record = {
      id: 'rec_brig',
      owner: 'mcp-tool-shop',
      licence: 'CC-BY-4.0',
      rights: { owner: 'mcp-tool-shop', licence: 'CC-BY-4.0', ai_assisted_disclosure: true },
      asset_path: 'outputs/approved/brig.png',
      asset_sha256: sha,
      canon: { canon_sha: 'abc123', entry_id: 'ships/brig', entry_sha256: ENTRY_SHA },
      generation_provenance: {
        run_id: runId,
        seed: 1,
        prompt: 'brig',
        comfy_workflow_sha: WF_SHA,
        png_stamped: true,
        model_licences: {
          cc_by_4_eligible: true,
          models: {
            unet: {
              name: 'qwen_image.safetensors',
              sha256: 'sha256:' + '11'.repeat(32),
              licence_id: 'Apache-2.0',
              licence_url: 'https://example.com/LICENSE',
              date_read: '2026-12-01',
            },
          },
          loras: [],
        },
      },
    };

    const good = verifyRecordProvenance(root, record);
    assert.equal(good.ok, true, `expected ok, got: ${JSON.stringify(good.failures)}`);

    // Overwrite image with altered bytes -> fails IMAGE_HASH_MISMATCH
    await writeFile(imgPath, Buffer.concat([stamped, Buffer.from([0x00])]));
    const tampered = verifyRecordProvenance(root, record);
    assert.equal(tampered.ok, false);
    assert.ok(tampered.failures.some((f) => f.code === 'IMAGE_HASH_MISMATCH'));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('containPath rejects null bytes, Windows drive letters, UNC paths, backslash traversal, and symlink escapes', async () => {
  const tmp = await mkdtemp(join(tmpdir(), 'sdl-contain-'));
  const baseDir = join(tmp, 'project');
  const outsideDir = join(tmp, 'outside');
  await mkdir(join(baseDir, 'sub'), { recursive: true });
  await mkdir(outsideDir, { recursive: true });
  await writeFile(join(outsideDir, 'secret.txt'), 'top-secret');

  try {
    // Valid existing and not-yet-created nested paths pass
    const nested = containPath(baseDir, 'sub/new-dir/file.png');
    assert.ok(nested.endsWith(join('sub', 'new-dir', 'file.png')));

    // Null byte
    assert.throws(() => containPath(baseDir, 'sub/a\0b.png'), (e) => e.code === 'INPUT_PATH_TRAVERSAL');
    // Windows drive letters
    assert.throws(() => containPath(baseDir, 'C:\\Windows\\System32\\cmd.exe'), (e) => e.code === 'INPUT_PATH_TRAVERSAL');
    assert.throws(() => containPath(baseDir, 'D:relative\\file.png'), (e) => e.code === 'INPUT_PATH_TRAVERSAL');
    // UNC paths
    assert.throws(() => containPath(baseDir, '\\\\server\\share\\file.png'), (e) => e.code === 'INPUT_PATH_TRAVERSAL');
    assert.throws(() => containPath(baseDir, '//server/share/file.png'), (e) => e.code === 'INPUT_PATH_TRAVERSAL');
    // Backslash traversal
    assert.throws(() => containPath(baseDir, '..\\outside\\secret.txt'), (e) => e.code === 'INPUT_PATH_TRAVERSAL');
    assert.throws(() => resolveSafeProjectPath(baseDir, 'sub\\..\\..\\outside\\secret.txt'), (e) => e.code === 'INPUT_PATH_TRAVERSAL');

    // Canonical symlink containment (skip only if OS denies unprivileged symlink creation)
    const linkPath = join(baseDir, 'sub', 'escape-link');
    let symlinkCreated = false;
    try {
      await symlink(outsideDir, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
      symlinkCreated = true;
    } catch {
      // Unprivileged Windows without Developer Mode may refuse symlinks; junction usually works
    }
    if (symlinkCreated) {
      assert.throws(
        () => containPath(baseDir, 'sub/escape-link/secret.txt'),
        (e) => e.code === 'INPUT_PATH_TRAVERSAL',
        'symlink/junction escaping baseDir must be rejected'
      );
      assert.throws(
        () => containPath(baseDir, 'sub/escape-link/future/nonexistent.png'),
        (e) => e.code === 'INPUT_PATH_TRAVERSAL',
        'not-yet-created path underneath an escaping symlink must be caught via ancestor realpath'
      );
    }
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('buildExport and buildTrainingPackage write accurate non-zero counts.checksums and pass manifest validation', async () => {
  const records = [];
  for (let i = 0; i < 6; i++) {
    records.push(makeRecord({
      id: `subj_${i}_v1`,
      identity: { subject_name: `subj_${i}` },
      assetPath: `inputs/subj_${i}.png`,
      lane: i % 2 === 0 ? 'concept' : 'portrait',
    }));
  }
  const proj = createTmpProject({ records });
  try {
    await mkdir(join(proj.projectRoot, 'inputs'), { recursive: true });
    const png = makeSamplePng();
    for (let i = 0; i < 6; i++) {
      await writeFile(join(proj.projectRoot, 'inputs', `subj_${i}.png`), png);
    }

    const snap = await createSnapshot(proj.projectRoot, {
      profile_id: 'sel',
      require_judgment: true,
      require_status: ['approved'],
      require_canon_bound: true,
      minimum_pass_ratio: 0.5,
    });
    const split = await createSplit(proj.projectRoot, snap.snapshotId, {
      train_ratio: 0.6, val_ratio: 0.2, test_ratio: 0.2, seed: 7,
    });

    await mkdir(join(proj.projectRoot, 'export-profiles'), { recursive: true });
    await writeFile(join(proj.projectRoot, 'export-profiles', 'default.json'), JSON.stringify({
      profile_id: 'default',
      metadata_fields: ['id', 'asset_path'],
      include_images: true,
      include_splits: true,
      include_card: true,
      include_checksums: true,
    }));

    const exp = await buildExport(proj.projectRoot, snap.snapshotId, split.splitId, { copy: true });
    const expManifest = JSON.parse(await readFile(join(proj.projectRoot, 'exports', exp.exportId, 'manifest.json'), 'utf-8'));
    const expChecksums = (await readFile(join(proj.projectRoot, 'exports', exp.exportId, 'checksums.txt'), 'utf-8'))
      .trim().split('\n').filter(Boolean);

    assert.ok(expManifest.counts.checksums > 0, 'export manifest counts.checksums must never stay 0');
    assert.equal(expManifest.counts.checksums, expChecksums.length, 'export counts.checksums must match checksums.txt line count');

    await mkdir(join(proj.projectRoot, 'training', 'profiles'), { recursive: true });
    await writeFile(join(proj.projectRoot, 'training', 'profiles', 'tp1.json'), JSON.stringify({
      profile_id: 'tp1',
      label: 'test',
      asset_type: 'concept',
      target_family: 'sdxl',
      adapter_targets: ['generic-image-caption'],
      eligible_lanes: [],
      caption_strategy: 'filename',
    }));

    const tm = await createTrainingManifest(proj.projectRoot, exp.exportId, 'tp1', {});
    const validation = await validateTrainingManifest(proj.projectRoot, tm.manifestId);
    assert.equal(validation.valid, true, `validateTrainingManifest must pass on fresh export: ${JSON.stringify(validation.issues)}`);

    const pkg = await buildTrainingPackage(proj.projectRoot, tm.manifestId, { copy: true });
    const pkgManifest = await loadTrainingPackage(proj.projectRoot, pkg.packageId);
    const pkgChecksums = (await readFile(join(proj.projectRoot, 'training', 'packages', pkg.packageId, 'checksums.txt'), 'utf-8'))
      .trim().split('\n').filter(Boolean);

    assert.ok(pkgManifest.counts.checksums > 0, 'training-package manifest counts.checksums must never stay 0');
    assert.equal(pkgManifest.counts.checksums, pkgChecksums.length, 'training-package counts.checksums must match checksums.txt line count');

    // Tamper an exported image -> buildTrainingPackage must fail closed with TRAINING_MANIFEST_INVALID
    const expImg = join(proj.projectRoot, 'exports', exp.exportId, 'images', 'subj_0_v1.png');
    await writeFile(expImg, Buffer.from([1, 2, 3, 4]));
    await assert.rejects(
      () => buildTrainingPackage(proj.projectRoot, tm.manifestId, { copy: true }),
      (e) => e.code === 'TRAINING_MANIFEST_INVALID'
    );
  } finally {
    proj.cleanup();
  }
});
