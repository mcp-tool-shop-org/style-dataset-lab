/**
 * EXTERNAL_VERIFIER support (Kambhampati arXiv:2402.01817; Huang / DeepMind
 * arXiv:2310.01798): a judgment records WHO judged it (`judged_by_model`) and
 * WHAT produced the artifact (`generator_model`), and we WARN when they are the
 * same — the self-verification failure mode a verifier must never fall into.
 *
 * Today the two judges are `human` (curate) and a rule-based engine
 * (critique-engine) — both a different artifact class from the image generator,
 * so the warning does not fire in practice and the standard's spirit is already
 * met. Recording the fields + wiring the warning installs the muscle: the moment
 * an LLM critique mode enters the loop sharing the generator's base, the WARN
 * fires, and the standard's remediation flips it from a warning to a hard gate.
 */

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { warn } from './log.js';
import { assertNoSelfVerification } from './canon-review-gate.js';
import { readPngProvenance, verifyPngProvenanceStamp, PNG_STAMP_KEYS } from './png-meta.js';

export { assertNoSelfVerification };

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function normalizeHexSha256(val) {
  if (typeof val !== 'string') return null;
  const trimmed = val.trim().toLowerCase();
  const hex = trimmed.startsWith('sha256:') ? trimmed.slice(7) : trimmed;
  if (!/^[0-9a-f]{64}$/.test(hex)) return null;
  return `sha256:${hex}`;
}

/**
 * Compute `sha256:<64hex>` over the actual bytes of an image file.
 * @param {string} imagePath
 * @returns {string}
 */
export function hashImageFile(imagePath) {
  const bytes = readFileSync(imagePath);
  return 'sha256:' + createHash('sha256').update(bytes).digest('hex');
}

/**
 * Verify an on-disk image's actual byte SHA-256 against any recorded hash
 * AND verify embedded PNG `sdlab:*` provenance chunks when stamped or expected.
 *
 * Never trusts file existence alone: tampered/altered bytes or mismatched
 * embedded provenance chunks produce explicit structured failures.
 *
 * @param {string} imagePath — absolute path to the image on disk
 * @param {Object} [expected]
 * @param {string|null} [expected.sha256] — recorded SHA-256 (with or without `sha256:` prefix)
 * @param {boolean} [expected.requirePngStamp] — fail if PNG provenance stamp is missing
 * @param {Object|null} [expected.pngStamp] — expected provenance stamp fields (`owner`, `licence`, `canon_sha`, `entry_id`, `entry_sha256`, `run_id`, `workflow_sha`, `window_id`)
 * @param {string} [expected.recordId] — record identifier for diagnostics
 * @returns {{ ok: boolean, actual_sha256: string|null, expected_sha256: string|null, png_stamped: boolean, stamp: Object|null, failures: Array<{code: string, message: string}> }}
 */
export function verifyImageIntegrity(imagePath, expected = {}) {
  const label = expected.recordId ? `Record "${expected.recordId}" (${imagePath})` : imagePath;
  const failures = [];

  let bytes;
  try {
    bytes = readFileSync(imagePath);
  } catch (err) {
    return {
      ok: false,
      actual_sha256: null,
      expected_sha256: normalizeHexSha256(expected.sha256),
      png_stamped: false,
      stamp: null,
      failures: [{
        code: 'IMAGE_UNREADABLE',
        message: `${label}: image could not be read (${err.message})`,
      }],
    };
  }

  const actualSha = 'sha256:' + createHash('sha256').update(bytes).digest('hex');
  const rawExpectedSha = expected.sha256 ?? expected.image_sha256 ?? expected.asset_sha256 ?? null;
  const expectedSha = normalizeHexSha256(rawExpectedSha);

  if (rawExpectedSha != null && rawExpectedSha !== '') {
    if (!expectedSha) {
      failures.push({
        code: 'IMAGE_HASH_INVALID',
        message: `${label}: recorded image sha256 "${rawExpectedSha}" is not a valid 64-hex SHA-256 digest`,
      });
    } else if (actualSha !== expectedSha) {
      failures.push({
        code: 'IMAGE_HASH_MISMATCH',
        message: `${label}: image bytes tampered/altered — actual ${actualSha} does not match recorded ${expectedSha}`,
      });
    }
  } else if (expected.requireSha256 === true) {
    failures.push({
      code: 'IMAGE_HASH_MISSING',
      message: `${label}: missing recorded SHA-256 digest for fail-closed image verification`,
    });
  }

  const isPngHeader = bytes.length >= 8 && bytes.subarray(0, 8).equals(PNG_MAGIC);
  const requirePngStamp = expected.requirePngStamp === true;
  let pngStamped = false;
  let stamp = null;

  if (isPngHeader && (bytes.length > 8 || requirePngStamp)) {
    try {
      const read = readPngProvenance(bytes, imagePath);
      const hasAnySdlabChunk = Object.values(PNG_STAMP_KEYS).some(
        (chunkKey) => read.rawChunks && Object.hasOwn(read.rawChunks, chunkKey)
      );
      pngStamped = hasAnySdlabChunk;
      stamp = read;

      if (hasAnySdlabChunk || requirePngStamp) {
        verifyPngProvenanceStamp(read, expected.pngStamp || {}, imagePath);
      }
    } catch (err) {
      const code =
        err?.code === 'PNG_STAMP_MISMATCH'
          ? 'PNG_PROVENANCE_MISMATCH'
          : err?.code === 'PNG_STAMP_MISSING'
            ? 'PNG_STAMP_MISSING'
            : 'IMAGE_CORRUPT_PNG';
      failures.push({
        code,
        message: `${label}: ${err.message}`,
      });
    }
  } else if (requirePngStamp) {
    failures.push({
      code: 'PNG_STAMP_MISSING',
      message: `${label}: expected PNG provenance stamp, but file is not a valid PNG`,
    });
  }

  return {
    ok: failures.length === 0,
    actual_sha256: actualSha,
    expected_sha256: expectedSha,
    png_stamped: pngStamped,
    stamp,
    failures,
  };
}

/** The rule-based critique engine's judge id. Bump vN when the rule set changes. */
export const RULE_BASED_JUDGE = 'rule-based:sdlab-critique-v1';

/** The human curator's judge id (curate.js reviewer is "human:mike"). */
export const HUMAN_JUDGE = 'human';

const MODEL_EXT_RE = /\.(safetensors|ckpt|pt|pth|bin|gguf)$/i;

/**
 * Derive a stable generator model id from a record `provenance` (or any object
 * carrying {base, unet|checkpoint}): `<base>:<model-basename-without-ext>`, e.g.
 * "qwen-image:qwen_image_fp8_e4m3fn" or "sdxl:dreamshaperXL". Returns null when
 * neither a base nor a model file is known (legacy/hand-migrated records).
 */
export function deriveGeneratorModel(provenance) {
  if (!provenance || typeof provenance !== 'object') return null;
  const base = provenance.base || null;
  const modelFile = provenance.unet || provenance.checkpoint || null;
  const stripped = modelFile ? String(modelFile).replace(MODEL_EXT_RE, '') : null;
  if (base && stripped) return `${base}:${stripped}`;
  return base || stripped || null;
}

/**
 * Derive the generator model id from a run manifest (comfyui-runner shape).
 * Prefers the pinning block's model identity, falling back to the top-level
 * checkpoint. Qwen manifests carry pinning.models.unet; SDXL carry checkpoint.
 */
export function generatorModelFromManifest(manifest) {
  if (!manifest || typeof manifest !== 'object') return null;
  const unet = manifest.pinning?.models?.unet?.name;
  const checkpoint = manifest.checkpoint || manifest.pinning?.models?.checkpoint?.name;
  const base = unet ? 'qwen-image' : (checkpoint ? 'sdxl' : null);
  return deriveGeneratorModel({ base, unet, checkpoint });
}

/**
 * Emit a WARN when the judge and the generator are the same model — the
 * self-verification failure mode. No-op when either is null or they differ.
 * Returns true when the warning fired, so callers/tests can assert on it without
 * capturing stderr.
 */
export function warnIfSelfVerification(judgedByModel, generatorModel, context = '') {
  if (!judgedByModel || !generatorModel) return false;
  if (judgedByModel !== generatorModel) return false;
  warn(
    `EXTERNAL_VERIFIER: judged_by_model === generator_model ("${judgedByModel}")${context ? ` for ${context}` : ''} — ` +
    'a model must not verify its own output. Use a different-family judge (ai-eyes-mcp or a cross-family LLM).',
  );
  return true;
}
