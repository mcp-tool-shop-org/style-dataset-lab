import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { deflateSync } from 'node:zlib';

import {
  appendMemoryEntry,
  clearMemoryStoreCaches,
  discoverSplitHoldoutIds,
  readStoreEntries,
} from '../lib/memory-store.js';
import {
  crc32Png,
  decodePng,
  readPngProvenance,
  stampPngProvenance,
  verifyPngProvenanceStamp,
} from '../lib/png-meta.js';
import { paletteGate, classShares, srgbToLab } from '../lib/asset-masks.js';
import { verifyImageIntegrity } from '../lib/verifier.js';
import { verifyProvenanceChain } from '../lib/verify-chain.js';

function makeChunk(type, data) {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 'latin1');
  data.copy(out, 8);
  const crc = crc32Png(out.subarray(4, 8 + data.length));
  out.writeUInt32BE(crc, 8 + data.length);
  return out;
}

function buildFilteredPng(width, height, colorType, pixels, rowFilters, palette = null) {
  const channels = colorType === 0 ? 1 : colorType === 2 ? 3 : colorType === 6 ? 4 : 1;
  const bpp = channels;
  const bpl = width * channels;
  const raw = Buffer.alloc(height * (bpl + 1));
  const paethPred = (a, b, c) => {
    const p = a + b - c;
    const pa = Math.abs(p - a);
    const pb = Math.abs(p - b);
    const pc = Math.abs(p - c);
    return pa <= pb && pa <= pc ? a : (pb <= pc ? b : c);
  };
  for (let y = 0; y < height; y++) {
    const f = rowFilters[y % rowFilters.length];
    const rowOut = y * (bpl + 1);
    raw[rowOut] = f;
    for (let x = 0; x < bpl; x++) {
      const cur = pixels[y * bpl + x];
      const left = x >= bpp ? pixels[y * bpl + x - bpp] : 0;
      const up = y > 0 ? pixels[(y - 1) * bpl + x] : 0;
      const upLeft = y > 0 && x >= bpp ? pixels[(y - 1) * bpl + x - bpp] : 0;
      let enc;
      if (f === 0) enc = cur;
      else if (f === 1) enc = (cur - left) & 0xff;
      else if (f === 2) enc = (cur - up) & 0xff;
      else if (f === 3) enc = (cur - ((left + up) >> 1)) & 0xff;
      else enc = (cur - paethPred(left, up, upLeft)) & 0xff;
      raw[rowOut + 1 + x] = enc;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = colorType;
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const parts = [sig, makeChunk('IHDR', ihdr)];
  if (palette) {
    const plte = Buffer.alloc(palette.length * 3);
    palette.forEach(([r, g, b], i) => {
      plte[i * 3] = r; plte[i * 3 + 1] = g; plte[i * 3 + 2] = b;
    });
    parts.push(makeChunk('PLTE', plte));
  }
  parts.push(makeChunk('IDAT', deflateSync(raw)), makeChunk('IEND', Buffer.alloc(0)));
  return Buffer.concat(parts);
}

test('Wave G37: decodePng hoisted filters 0..4 match exact pixels across color types', () => {
  const width = 4;
  const height = 5;
  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0; i < rgba.length; i++) rgba[i] = (i * 37 + 13) & 0xff;

  const png = buildFilteredPng(width, height, 6, rgba, [0, 1, 2, 3, 4]);
  const decoded = decodePng(png, 'filters.png');
  assert.equal(decoded.width, width);
  assert.equal(decoded.height, height);
  assert.deepEqual(Array.from(decoded.data), Array.from(rgba));

  // Verify y=0 paths for filters 1, 2, 3, 4 as well.
  for (const f of [1, 2, 3, 4]) {
    const p1 = buildFilteredPng(width, 2, 2, rgba.subarray(0, width * 2 * 3), [f, f]);
    const d1 = decodePng(p1, `f${f}.png`);
    assert.deepEqual(Array.from(d1.data), Array.from(rgba.subarray(0, width * 2 * 3)));
  }
});

test('Wave G37: paletteGate and classShares zero-alloc loops match LUT Lab and exact counts', () => {
  const [L, a, b] = srgbToLab(200, 120, 60);
  assert.ok(L > 50 && a > 20 && b > 30);

  const w = 4, h = 2;
  const sil = { width: w, height: h, colorType: 0, data: new Uint8Array(w * h).fill(255), palette: null };
  // Mix warm (in-band) and vivid blue (off-palette) pixels in RGBA
  const rgba = new Uint8Array(w * h * 4);
  for (let i = 0; i < w * h; i++) {
    const off = i < 2;
    rgba[i * 4] = off ? 20 : 210;
    rgba[i * 4 + 1] = off ? 40 : 140;
    rgba[i * 4 + 2] = off ? 230 : 70;
    rgba[i * 4 + 3] = 255;
  }
  const renderImg = { width: w, height: h, colorType: 6, data: rgba, palette: null };
  const palette = {
    min_chroma: 8,
    allowed_bands: [{ name: 'warm', hue_deg: [0, 90] }],
    gate: { max_offpalette_pct: 50, max_offpalette_blob_px: 10 },
  };
  const gate = paletteGate(renderImg, sil, palette, 'test');
  assert.equal(gate.figure_px, 8);
  assert.equal(gate.offpalette_px, 2);
  assert.equal(gate.largest_blob_px, 2);
  assert.equal(gate.pass, true);
  assert.deepEqual(gate.dominant.median_rgb, [20, 40, 230]);

  // classShares with transparent RGBA pixel excluded + RGB + indexed
  rgba[7 * 4 + 3] = 0;
  const decl = {
    filter: 'nearest',
    palette: [
      { name: 'blue', rgb: [20, 40, 230] },
      { name: 'warm', rgb: [210, 140, 70] },
    ],
  };
  const shares = classShares(renderImg, sil, decl, 'ch');
  assert.equal(shares.figure_px, 7);
  assert.equal(shares.classes.blue.px, 2);
  assert.equal(shares.classes.warm.px, 5);
  assert.equal(shares.unclassified.px, 0);
});

test('Wave G37: single-scan PNG provenance stamp verification and verifyImageIntegrity', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sdlab-g37-png-'));
  try {
    const basePng = buildFilteredPng(2, 2, 0, new Uint8Array([10, 20, 30, 40]), [0]);
    const stamped = stampPngProvenance(basePng, {
      owner: 'mcp-tool-shop',
      licence: 'CC-BY-4.0',
      canon_sha: 'sha256:' + 'a'.repeat(64),
      entry_id: 'hero',
      entry_sha256: 'sha256:' + 'b'.repeat(64),
      run_id: 'run_01',
    });
    const imgPath = join(dir, 'stamped.png');
    writeFileSync(imgPath, stamped);

    const read = readPngProvenance(stamped, imgPath);
    const verified = verifyPngProvenanceStamp(read, { owner: 'mcp-tool-shop', run_id: 'run_01' }, imgPath);
    assert.equal(verified.ok, true);

    const integrity = verifyImageIntegrity(imgPath, {
      requirePngStamp: true,
      pngStamp: { owner: 'mcp-tool-shop', run_id: 'run_01' },
    });
    assert.equal(integrity.ok, true);
    assert.equal(integrity.png_stamped, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Wave G37: memory-store split holdout and store caches invalidate on disk change', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sdlab-g37-mem-'));
  try {
    clearMemoryStoreCaches();
    const projectDir = join(dir, 'projects', 'demo');
    const splitDir = join(projectDir, 'splits', 'v1');
    mkdirSync(splitDir, { recursive: true });
    writeFileSync(join(splitDir, 'val.jsonl'), JSON.stringify({ record_id: 'HOLD_001' }) + '\n', 'utf-8');

    const ids1 = discoverSplitHoldoutIds(projectDir);
    const ids2 = discoverSplitHoldoutIds(projectDir);
    assert.deepEqual(ids1, ['HOLD_001']);
    assert.deepEqual(ids2, ['HOLD_001']);

    // Mutate split file with different size -> cache auto-invalidates.
    writeFileSync(
      join(splitDir, 'val.jsonl'),
      JSON.stringify({ record_id: 'HOLD_001' }) + '\n' + JSON.stringify({ record_id: 'HOLD_002' }) + '\n',
      'utf-8'
    );
    const ids3 = discoverSplitHoldoutIds(projectDir);
    assert.deepEqual(ids3, ['HOLD_001', 'HOLD_002']);

    // Appending global + project entries invalidates store cache and enforces holdout guard.
    appendMemoryEntry({
      rootDir: dir,
      entry: {
        id: 'g1',
        scope: 'global',
        kind: 'rule',
        rule_key: 'rk_palette',
        status: 'active',
        statement: 'Keep warm palette.',
        author: 'human:director',
        approver: 'human:director',
      },
    });
    const globalEntries = readStoreEntries(join(dir, 'memory', 'global', 'entries.jsonl'));
    assert.equal(globalEntries.length, 1);

    assert.throws(
      () =>
        appendMemoryEntry({
          rootDir: dir,
          entry: {
            id: 'p_bad',
            scope: 'project',
            project: 'demo',
            kind: 'rule',
            status: 'proposed',
            statement: 'Leaks hold_002 record',
            author: 'model:test',
          },
        }),
      (err) => err.code === 'MEMORY_HOLDOUT_CITATION_FORBIDDEN'
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Wave G37: verifyProvenanceChain reuses cached canon and run manifests across records', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sdlab-g37-chain-'));
  try {
    mkdirSync(join(dir, 'records'), { recursive: true });
    mkdirSync(join(dir, 'canon-build', 'csha1'), { recursive: true });
    mkdirSync(join(dir, 'runs', 'run1'), { recursive: true });

    writeFileSync(
      join(dir, 'canon-build', 'csha1', 'manifest.json'),
      JSON.stringify({ per_entity_hashes: { e1: 'sha1', e2: 'sha2' } }),
      'utf-8'
    );
    writeFileSync(
      join(dir, 'runs', 'run1', 'manifest.json'),
      JSON.stringify({ pinning: { comfy_workflow_sha: 'wf1', models: [] } }),
      'utf-8'
    );

    for (const [id, ent, sha] of [['r1', 'e1', 'sha1'], ['r2', 'e2', 'sha2']]) {
      writeFileSync(
        join(dir, 'records', `${id}.json`),
        JSON.stringify({
          id,
          owner: 'mcp-tool-shop',
          licence: 'CC-BY-4.0',
          rights: { ai_assisted_disclosure: true },
          canon: { canon_sha: 'csha1', entry_id: ent, entry_sha256: sha },
          generation_provenance: { run_id: 'run1', comfy_workflow_sha: 'wf1', seed: 1, prompt: 'test' },
          verdict: 'pending',
        }),
        'utf-8'
      );
    }

    const report = await verifyProvenanceChain(dir, { allowUnhashed: true });
    assert.equal(report.records_checked, 2);
    assert.equal(report.results.every((r) => r.links.canon_link === 'pass'), true);
    assert.equal(report.results.every((r) => r.links.owner_and_licence === 'pass'), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
