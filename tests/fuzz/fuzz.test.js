/**
 * Property-based fuzz tests (fast-check) covering CLI parsing, path
 * containment, binary PNG/NPY decoders, provenance stamps, split ID
 * normalization, caption building, and ComfyUI output selection.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { relative, isAbsolute, resolve, sep } from 'node:path';
import { tmpdir } from 'node:os';
import fc from 'fast-check';

import {
  parseArgs,
  getProjectName,
  levenshtein,
  findClosest,
  takeFlagValue,
  sliceAfterSubcommand,
} from '../../lib/args.js';
import { resolveSafeProjectPath } from '../../lib/paths.js';
import {
  parsePngMeta,
  decodePng,
  readPngTextChunks,
  stampPngProvenance,
  readPngProvenance,
  verifyPngProvenance,
  crc32Png,
} from '../../lib/png-meta.js';
import { parseNpyHeader, readNpyValues } from '../../lib/npy-meta.js';
import { normalizeIdStem } from '../../lib/split.js';
import { pickOutputImage } from '../../lib/comfyui-output.js';
import { buildCaption, deriveStyleTrigger } from '../../lib/captions.js';
import { encodePng, forwardFilter } from '../lib-asset/fixtures/make-png.js';

const PROTOTYPE_KEYS = ['__proto__', 'constructor', 'toString', 'valueOf', 'hasOwnProperty'];

test('fuzz: parseArgs never throws uncaught errors or pollutes Object.prototype', () => {
  const tokenArb = fc.oneof(
    fc.string({ maxLength: 32 }),
    fc.constantFrom(...PROTOTYPE_KEYS).map((k) => `--${k}`),
    fc.constantFrom(...PROTOTYPE_KEYS).map((k) => `--${k}=val`),
    fc.constant('--'),
    fc.constant('--project=demo')
  );

  fc.assert(
    fc.property(fc.array(tokenArb, { maxLength: 20 }), (argv) => {
      const res = parseArgs(argv, {
        flags: {
          project: { type: 'string', alias: 'p' },
          dryRun: { type: 'boolean', default: false },
        },
        positionals: ['cmd'],
        deprecated: { game: 'project' },
        allowUnknown: true,
      });
      assert.ok(res && typeof res.flags === 'object');
      assert.ok(Array.isArray(res.positionals));
      assert.equal(({}).polluted, undefined);
      assert.equal(typeof ({}).toString, 'function');
    }),
    { numRuns: 200 }
  );

  fc.assert(
    fc.property(fc.array(tokenArb, { maxLength: 12 }), (argv) => {
      try {
        parseArgs(argv, {
          flags: {
            project: { type: 'string' },
            verbose: { type: 'boolean' },
          },
          allowUnknown: false,
        });
      } catch (err) {
        assert.ok(
          err && (err.code === 'UNKNOWN_FLAG' || err.code === 'INPUT_MISSING_VALUE'),
          `Unexpected error in strict parseArgs: ${err?.stack || err}`
        );
      }
    }),
    { numRuns: 150 }
  );
});

test('fuzz: getProjectName, takeFlagValue, sliceAfterSubcommand, and levenshtein invariants', () => {
  fc.assert(
    fc.property(
      fc.string({ maxLength: 18 }),
      fc.string({ maxLength: 18 }),
      fc.string({ maxLength: 18 }),
      (a, b, c) => {
        assert.equal(levenshtein(a, a), 0);
        const dab = levenshtein(a, b);
        assert.equal(dab, levenshtein(b, a));
        assert.ok(dab >= 0 && dab <= Math.max(a.length, b.length));
        assert.ok(levenshtein(a, c) <= dab + levenshtein(b, c));
      }
    ),
    { numRuns: 150 }
  );

  fc.assert(
    fc.property(
      fc.array(fc.string({ maxLength: 24 }), { maxLength: 15 }),
      fc.option(fc.string({ maxLength: 12 }), { nil: undefined }),
      (argv, sub) => {
        const snapshot = [...argv];
        const sliced = sliceAfterSubcommand(argv, sub);
        assert.deepEqual(argv, snapshot);
        assert.ok(sliced.length <= argv.length);

        const found = findClosest(sub || '', argv);
        assert.ok(found === null || typeof found === 'string');

        try {
          takeFlagValue(argv, 'project');
        } catch (err) {
          assert.equal(err?.code, 'INPUT_MISSING_VALUE');
        }

        const saved = process.env.SDLAB_QUIET_FALLBACK;
        process.env.SDLAB_QUIET_FALLBACK = '1';
        try {
          const p = getProjectName(argv);
          assert.equal(typeof p, 'string');
        } catch (err) {
          assert.equal(err?.code, 'INPUT_MISSING_VALUE');
        } finally {
          if (saved === undefined) delete process.env.SDLAB_QUIET_FALLBACK;
          else process.env.SDLAB_QUIET_FALLBACK = saved;
        }
      }
    ),
    { numRuns: 150 }
  );
});

test('fuzz: resolveSafeProjectPath strictly contains resolved paths inside baseRoot', () => {
  const baseRoot = resolve(tmpdir(), 'sdlab-fuzz-project-root');
  const pathArb = fc.oneof(
    fc.string({ maxLength: 40 }),
    fc.constantFrom(
      '../outside',
      '..\\outside',
      'a/../../outside',
      '/etc/passwd',
      'C:\\Windows\\System32',
      'runs/run_1/manifest.json',
      './ok/file.txt',
      '.. ',
      '. ',
      '...',
      ''
    )
  );

  fc.assert(
    fc.property(pathArb, (userPath) => {
      try {
        const resolved = resolveSafeProjectPath(baseRoot, userPath);
        const rel = relative(baseRoot, resolved);
        assert.ok(
          rel !== '..' && !rel.startsWith(`..${sep}`) && !rel.startsWith('../'),
          `Path escaped baseRoot: ${userPath} -> ${resolved}`
        );
        assert.ok(!isAbsolute(rel) || rel === '', `Relative escape: ${rel}`);
      } catch (err) {
        assert.ok(
          err?.code === 'INPUT_PATH_TRAVERSAL' || err?.code === 'INPUT_MISSING_VALUE',
          `Unexpected error: ${err?.stack || err}`
        );
      }
    }),
    { numRuns: 200 }
  );
});

test('resolveSafeProjectPath rejects Windows-ambiguous trailing-space/dot traversal segments', () => {
  const baseRoot = resolve(tmpdir(), 'sdlab-fuzz-project-root');
  for (const ambiguous of ['.. ', '. ', '...', '.. .', 'a/.. /b', '..\\ ']) {
    assert.throws(
      () => resolveSafeProjectPath(baseRoot, ambiguous),
      (err) => err?.code === 'INPUT_PATH_TRAVERSAL',
      `Expected INPUT_PATH_TRAVERSAL for ${JSON.stringify(ambiguous)}`
    );
  }
});

test('fuzz: parsePngMeta, decodePng, and readPngTextChunks reject arbitrary bytes structurally', () => {
  const pngSig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

  // Also build a PNG carrying a corrupt zTXt chunk to verify structured error handling
  const badZtxtPayload = Buffer.from('key\x00\x00not-valid-zlib', 'latin1');
  const badZtxtChunk = Buffer.alloc(12 + badZtxtPayload.length);
  badZtxtChunk.writeUInt32BE(badZtxtPayload.length, 0);
  badZtxtChunk.write('zTXt', 4, 'latin1');
  badZtxtPayload.copy(badZtxtChunk, 8);
  badZtxtChunk.writeUInt32BE(crc32Png(badZtxtChunk.subarray(4, 8 + badZtxtPayload.length)), 8 + badZtxtPayload.length);

  const validMinimal = encodePng({ width: 1, height: 1, colorType: 0, data: [42] });
  const pngWithBadZtxt = Buffer.concat([
    validMinimal.subarray(0, validMinimal.length - 12),
    badZtxtChunk,
    validMinimal.subarray(validMinimal.length - 12),
  ]);
  assert.throws(() => readPngTextChunks(pngWithBadZtxt, 'corrupt-ztxt.png'), (err) => err?.code === 'PNG_INVALID');

  const bufArb = fc.oneof(
    fc.uint8Array({ maxLength: 256 }).map((u) => Buffer.from(u)),
    fc.uint8Array({ maxLength: 128 }).map((u) => Buffer.concat([pngSig, Buffer.from(u)]))
  );

  fc.assert(
    fc.property(bufArb, (buf) => {
      for (const fn of [parsePngMeta, decodePng, readPngTextChunks]) {
        try {
          fn(buf, 'fuzz.png');
        } catch (err) {
          assert.ok(
            err?.code === 'PNG_INVALID' || err?.code === 'PNG_UNSUPPORTED',
            `Uncaught non-structured PNG error: ${err?.stack || err}`
          );
        }
      }
    }),
    { numRuns: 200 }
  );
});

test('fuzz: valid PNG encode/decode and provenance stamp roundtrips', () => {
  fc.assert(
    fc.property(
      fc.integer({ min: 1, max: 12 }),
      fc.integer({ min: 1, max: 12 }),
      fc.constantFrom(0, 2, 6),
      fc.array(fc.integer({ min: 0, max: 4 }), { minLength: 12, maxLength: 12 }),
      fc.uint8Array({ minLength: 12 * 12 * 4, maxLength: 12 * 12 * 4 }),
      (width, height, colorType, filters, pool) => {
        const channels = colorType === 0 ? 1 : colorType === 2 ? 3 : 4;
        const pixels = pool.subarray(0, width * height * channels);
        const scanlines = forwardFilter(pixels, width, height, channels, filters.slice(0, height));
        const png = encodePng({ width, height, colorType, scanlines });
        const decoded = decodePng(png, 'roundtrip.png');
        assert.equal(decoded.width, width);
        assert.equal(decoded.height, height);
        assert.equal(decoded.channels, channels);
        assert.deepEqual([...decoded.data], [...pixels]);
      }
    ),
    { numRuns: 100 }
  );

  // Safe non-NUL, non-quote-wrapped ASCII stamp values
  const safeValArb = fc
    .string({ minLength: 1, maxLength: 32 })
    .map((s) => s.replace(/[^\x21-\x7e]/g, 'x').replace(/^"|"$/g, 'a'))
    .filter((s) => s.trim().length > 0);

  fc.assert(
    fc.property(
      safeValArb,
      safeValArb,
      safeValArb,
      safeValArb,
      safeValArb,
      safeValArb,
      (owner, licence, canon_sha, entry_id, entry_sha256, run_id) => {
        const base = encodePng({ width: 2, height: 2, colorType: 2, data: new Uint8Array(12) });
        const stamp = { owner, licence, canon_sha, entry_id, entry_sha256, run_id };
        const stamped = stampPngProvenance(base, stamp, 'stamp.png');
        const readBack = readPngProvenance(stamped, 'stamp.png');
        for (const [k, v] of Object.entries(stamp)) {
          assert.equal(readBack[k], v);
        }
        const verified = verifyPngProvenance(stamped, stamp, 'stamp.png');
        assert.equal(verified.ok, true);
      }
    ),
    { numRuns: 100 }
  );
});

test('fuzz: parseNpyHeader and readNpyValues handle arbitrary bytes and valid roundtrips', () => {
  const npyMagic = Buffer.from('\x93NUMPY', 'latin1');
  const bufArb = fc.oneof(
    fc.uint8Array({ maxLength: 128 }).map((u) => Buffer.from(u)),
    fc.uint8Array({ maxLength: 128 }).map((u) => Buffer.concat([npyMagic, Buffer.from(u)]))
  );

  fc.assert(
    fc.property(bufArb, (buf) => {
      try {
        const hdr = parseNpyHeader(buf, 'fuzz.npy');
        if (['|i1', '|u1', '|b1'].includes(hdr.dtype)) {
          readNpyValues(buf, hdr, 'fuzz.npy');
        }
      } catch (err) {
        assert.equal(err?.code, 'NPY_INVALID', `Unexpected NPY error: ${err?.stack || err}`);
      }
    }),
    { numRuns: 200 }
  );

  fc.assert(
    fc.property(
      fc.integer({ min: 1, max: 16 }),
      fc.integer({ min: 1, max: 16 }),
      fc.constantFrom('|u1', '|i1', '|b1'),
      fc.boolean(),
      fc.uint8Array({ minLength: 256, maxLength: 256 }),
      (rows, cols, dtype, fortranOrder, pool) => {
        const dict = `{'descr': '${dtype}', 'fortran_order': ${fortranOrder ? 'True' : 'False'}, 'shape': (${rows}, ${cols}), }\n`;
        const headerBytes = Buffer.from(dict, 'latin1');
        const count = rows * cols;
        const payload = pool.subarray(0, count);
        const buf = Buffer.alloc(10 + headerBytes.length + count);
        buf.write('\x93NUMPY', 0, 'latin1');
        buf[6] = 1;
        buf[7] = 0;
        buf.writeUInt16LE(headerBytes.length, 8);
        headerBytes.copy(buf, 10);
        Buffer.from(payload).copy(buf, 10 + headerBytes.length);

        const hdr = parseNpyHeader(buf, 'ok.npy');
        assert.equal(hdr.dtype, dtype);
        assert.equal(hdr.fortranOrder, fortranOrder);
        assert.deepEqual(hdr.shape, [rows, cols]);
        const vals = readNpyValues(buf, hdr, 'ok.npy');
        assert.equal(vals.length, count);
      }
    ),
    { numRuns: 100 }
  );
});

test('fuzz: normalizeIdStem, pickOutputImage, and buildCaption invariants', () => {
  fc.assert(
    fc.property(fc.string({ minLength: 1, maxLength: 48 }), (id) => {
      const stem = normalizeIdStem(id);
      assert.ok(stem.length > 0);
      assert.equal(normalizeIdStem(stem), stem);
      assert.equal(normalizeIdStem(id.toUpperCase()), stem);
    }),
    { numRuns: 200 }
  );

  fc.assert(
    fc.property(
      fc.array(
        fc.record({
          id: fc.integer({ min: 1, max: 9999 }).map(String),
          filename: fc.string({ minLength: 1, maxLength: 16 }),
          subfolder: fc.string({ maxLength: 12 }),
        }),
        { minLength: 1, maxLength: 10 }
      ),
      (entries) => {
        const unique = new Map();
        for (const e of entries) unique.set(e.id, { images: [{ filename: e.filename, subfolder: e.subfolder }] });
        const fwd = Object.fromEntries([...unique.entries()]);
        const rev = Object.fromEntries([...unique.entries()].reverse());
        assert.deepEqual(pickOutputImage(fwd), pickOutputImage(rev));
      }
    ),
    { numRuns: 100 }
  );

  fc.assert(
    fc.property(
      fc.constantFrom('legacy', 'structured-metadata', 'flux-natural-language', 'subject-natural-language'),
      fc.string({ maxLength: 32 }),
      fc.option(fc.string({ maxLength: 20 }), { nil: null }),
      fc.option(fc.string({ maxLength: 20 }), { nil: null }),
      fc.option(fc.string({ minLength: 1, maxLength: 32 }), { nil: undefined }),
      (strategy, id, lane, group, subject) => {
        const profile = { profile_id: 'char-style-lora', caption_strategy: strategy, prompt_strategy: 'trigger-word' };
        const record = {
          id,
          provenance: { prompt: 'sample test prompt' },
          judgment: { explanation: 'clean shape' },
          canon: subject !== undefined ? { subject } : undefined,
        };
        try {
          const caption = buildCaption(record, lane, group, profile);
          assert.equal(typeof caption, 'string');
        } catch (err) {
          assert.equal(err?.code, 'CAPTION_SUBJECT_MISSING');
        }
        const trig = deriveStyleTrigger(profile);
        assert.equal(typeof trig, 'string');
      }
    ),
    { numRuns: 100 }
  );
});
