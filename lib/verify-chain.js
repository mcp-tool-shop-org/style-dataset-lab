/**
 * End-to-end offline provenance chain verifier (G9, §2.2–§2.3).
 *
 * Walks every link required for CC-BY-4.0 release eligibility:
 *   1. owner_and_licence (G5): owner === "mcp-tool-shop", licence === "CC-BY-4.0", ai_assisted_disclosure === true
 *   2. canon_link (G6): canon_sha, entry_id, entry_sha256 match canon-build/<canon_sha>/manifest.json per_entity_hashes
 *   3. run_manifest_link (§2.2.1): run_id, seed, prompt/prompt_sha256, comfy_workflow_sha match runs/<run_id>/manifest.json, and image exists
 *   4. model_licences (G4): all models and LoRAs in pinning have cleared SPDX licence_id, non-empty licence_url, and date_read
 *   5. verdict_separation (§2.2.6): approved records cite a reviewer/judge distinct from the generator model
 */

import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, basename } from 'node:path';
import { STUDIO_OWNER, STUDIO_LICENCE } from './records.js';
import {
  isClearedLicenceEntry,
  hasModelSha256,
  normalizeModelFamilyKey,
} from './model-licences.js';
import { containPath } from './paths.js';
import { verifyImageIntegrity } from './verifier.js';

function resolveSafeRelativeAssetPath(projectRoot, assetPath) {
  if (!assetPath || typeof assetPath !== 'string') return null;
  try {
    return containPath(projectRoot, assetPath, {
      flagName: 'asset_path',
      allowAbsolute: false,
      allowBase: false,
      errorCode: 'ASSET_PATH_TRAVERSAL',
    });
  } catch {
    return null;
  }
}

function loadCachedJson(cache, filePath) {
  if (cache && cache.has(filePath)) return cache.get(filePath);
  let entry;
  if (!existsSync(filePath)) {
    entry = { status: 'missing', data: null, error: null };
  } else {
    try {
      entry = { status: 'ok', data: JSON.parse(readFileSync(filePath, 'utf-8')), error: null };
    } catch (err) {
      entry = { status: 'error', data: null, error: err.message };
    }
  }
  if (cache) cache.set(filePath, entry);
  return entry;
}

/**
 * Verify all provenance links for a single record object against on-disk manifests.
 */
export function verifyRecordProvenance(projectRoot, record, options = {}) {
  const manifestCache = options._manifestCache || null;
  const recordId = record?.id || record?.record_id || '<unknown>';
  const failures = [];
  const links = {
    owner_and_licence: 'pass',
    canon_link: 'pass',
    run_manifest_link: 'pass',
    model_licences: 'pass',
    verdict_separation: 'pass',
  };

  function fail(link, code, message) {
    links[link] = 'fail';
    failures.push({ record_id: recordId, link, code, message });
  }

  // 1. G5: Owner and CC-BY-4.0 licence stamp
  const owner = record?.owner ?? record?.rights?.owner ?? null;
  const licence = record?.licence ?? record?.rights?.licence ?? null;
  const disclosure = record?.rights?.ai_assisted_disclosure === true;
  if (owner !== STUDIO_OWNER || licence !== STUDIO_LICENCE || !disclosure) {
    fail(
      'owner_and_licence',
      'MISSING_OWNER_OR_LICENCE',
      `Record "${recordId}" must carry owner="${STUDIO_OWNER}", licence="${STUDIO_LICENCE}", and rights.ai_assisted_disclosure=true (got owner=${JSON.stringify(owner)}, licence=${JSON.stringify(licence)}, disclosure=${JSON.stringify(disclosure)})`,
    );
  }

  const genProv =
    record?.generation_provenance ||
    record?.provenance?.generation_provenance ||
    record?.provenance ||
    {};

  // 2. G6: Canon link (canon_sha, entry_id, entry_sha256 -> canon-build/<canon_sha>/manifest.json)
  const canonSha = record?.canon?.canon_sha ?? genProv?.canon_sha ?? null;
  const entryId = record?.canon?.entry_id ?? genProv?.entry_id ?? null;
  const entrySha256 = record?.canon?.entry_sha256 ?? genProv?.entry_sha256 ?? null;

  if (!canonSha || !entryId || !entrySha256) {
    fail(
      'canon_link',
      'BROKEN_CANON_LINK',
      `Record "${recordId}" is missing canon link fields (canon_sha=${canonSha}, entry_id=${entryId}, entry_sha256=${entrySha256})`,
    );
  } else {
    const dirName = String(canonSha).replace(/:/g, '-');
    const exactCanonPath = join(projectRoot, 'canon-build', String(canonSha), 'manifest.json');
    const canonCacheKey = `${canonSha}`;
    let canonEntry = manifestCache ? manifestCache.canon.get(canonCacheKey) : undefined;
    if (!canonEntry) {
      const canonManifestPath = existsSync(exactCanonPath)
        ? exactCanonPath
        : join(projectRoot, 'canon-build', dirName, 'manifest.json');
      canonEntry = loadCachedJson(null, canonManifestPath);
      if (manifestCache) manifestCache.canon.set(canonCacheKey, canonEntry);
    }
    if (canonEntry.status === 'missing') {
      fail(
        'canon_link',
        'BROKEN_CANON_LINK',
        `Canon build manifest not found at canon-build/${canonSha}/manifest.json for record "${recordId}"`,
      );
    } else if (canonEntry.status === 'error') {
      fail(
        'canon_link',
        'BROKEN_CANON_LINK',
        `Canon build manifest canon-build/${canonSha}/manifest.json could not be parsed: ${canonEntry.error}`,
      );
    } else {
      const canonManifest = canonEntry.data;
      const hashes = canonManifest?.per_entity_hashes || {};
      const bareId = String(entryId).includes('/') ? String(entryId).split('/').pop() : null;
      const expectedSha = hashes[entryId] ?? (bareId ? hashes[bareId] : undefined);
      if (!expectedSha || expectedSha !== entrySha256) {
        fail(
          'canon_link',
          'BROKEN_CANON_LINK',
          `Record "${recordId}" entry_sha256 (${entrySha256}) does not match canon-build/${canonSha}/manifest.json per_entity_hashes["${entryId}"] (${expectedSha || 'missing'})`,
        );
      }
    }
  }

  // 3. §2.2.1: Run manifest link + workflow sha + image existence
  const runId = genProv?.run_id ?? null;
  const recWorkflowSha = genProv?.comfy_workflow_sha ?? record?.provenance?.pinning?.comfy_workflow_sha ?? null;
  const hasSeed = Number.isFinite(genProv?.seed);
  const hasPrompt =
    (typeof genProv?.prompt === 'string' && genProv.prompt.length > 0) ||
    (typeof genProv?.prompt_sha256 === 'string' && genProv.prompt_sha256.length > 0);

  let runManifest = null;
  if (!runId || !recWorkflowSha || !hasSeed || !hasPrompt) {
    fail(
      'run_manifest_link',
      'BROKEN_RUN_MANIFEST_LINK',
      `Record "${recordId}" provenance is missing run_id (${runId}), comfy_workflow_sha (${recWorkflowSha}), seed (${genProv?.seed}), or prompt`,
    );
  } else {
    const runManifestPath = join(projectRoot, 'runs', String(runId), 'manifest.json');
    const runEntry = loadCachedJson(manifestCache ? manifestCache.runs : null, runManifestPath);
    if (runEntry.status === 'missing') {
      fail(
        'run_manifest_link',
        'BROKEN_RUN_MANIFEST_LINK',
        `Run manifest runs/${runId}/manifest.json not found for record "${recordId}"`,
      );
    } else if (runEntry.status === 'error') {
      fail(
        'run_manifest_link',
        'BROKEN_RUN_MANIFEST_LINK',
        `Run manifest runs/${runId}/manifest.json could not be parsed: ${runEntry.error}`,
      );
    } else {
      runManifest = runEntry.data;
      const manifestWfSha = runManifest?.pinning?.comfy_workflow_sha ?? null;
      if (!manifestWfSha || manifestWfSha !== recWorkflowSha) {
        fail(
          'run_manifest_link',
          'BROKEN_RUN_MANIFEST_LINK',
          `Record "${recordId}" comfy_workflow_sha (${recWorkflowSha}) does not match runs/${runId}/manifest.json (${manifestWfSha})`,
        );
      }
    }
  }

  const assetPath = record?.asset_path ?? record?.image_path ?? null;
  const absAssetPath = resolveSafeRelativeAssetPath(projectRoot, assetPath);
  if (!absAssetPath || !existsSync(absAssetPath)) {
    fail(
      'run_manifest_link',
      'BROKEN_RUN_MANIFEST_LINK',
      `Record "${recordId}" asset_path (${assetPath}) does not exist inside the project`,
    );
  } else {
    const selectedName = genProv?.selected_filename || basename(assetPath);
    const matchedOutput = Array.isArray(runManifest?.outputs)
      ? runManifest.outputs.find((o) => o && (o.filename === selectedName || o.comfy_filename === selectedName))
      : null;
    const expectedImageSha =
      record?.asset_sha256 ??
      record?.image_sha256 ??
      record?.sha256 ??
      genProv?.image_sha256 ??
      genProv?.asset_sha256 ??
      genProv?.output_sha256 ??
      matchedOutput?.sha256 ??
      matchedOutput?.image_sha256 ??
      null;
    const requirePngStamp =
      record?.provenance?.png_stamped === true ||
      genProv?.png_stamped === true ||
      matchedOutput?.png_stamped === true;
    const expectedStamp = {
      owner,
      licence,
      canon_sha: canonSha,
      entry_id: entryId,
      entry_sha256: entrySha256,
      run_id: runId,
      workflow_sha: recWorkflowSha,
    };
    const integrity = verifyImageIntegrity(absAssetPath, {
      sha256: expectedImageSha,
      requireSha256: options.allowUnhashed !== true,
      requirePngStamp,
      pngStamp: expectedStamp,
      recordId,
    });
    if (!integrity.ok) {
      for (const f of integrity.failures) {
        fail('run_manifest_link', f.code, f.message);
      }
    }
  }

  // 4. G4: Model and LoRA licences and sha256 digests
  const pinning = runManifest?.pinning ?? record?.provenance?.pinning ?? null;
  const modelEntries = Object.entries(pinning?.models || {}).map(([role, entry]) => ({ role, ...entry }));
  const loraEntries = (pinning?.loras || []).map((entry, idx) => ({ role: `lora[${idx}]`, ...entry }));
  const allWeightEntries = [...modelEntries, ...loraEntries];

  const recModelLicences =
    record?.generation_provenance?.model_licences ?? genProv?.model_licences ?? null;
  const recModelEntries = recModelLicences
    ? Object.entries(recModelLicences.models || {}).map(([role, entry]) => ({
        role: `generation_provenance.model_licences.models.${role}`,
        ...entry,
      }))
    : [];
  const recLoraEntries = recModelLicences
    ? (recModelLicences.loras || []).map((entry, idx) => ({
        role: `generation_provenance.model_licences.loras[${idx}]`,
        ...entry,
      }))
    : [];
  const allCheckedEntries = [...allWeightEntries, ...recModelEntries, ...recLoraEntries];

  if (!pinning || allWeightEntries.length === 0) {
    fail(
      'model_licences',
      'UNLICENSED_OR_EXCLUDED_MODEL',
      `Record "${recordId}" has no pinned model weights to verify licences against`,
    );
  } else {
    const missingShaWeights = allCheckedEntries.filter((entry) => !hasModelSha256(entry));
    if (
      record?.generation_provenance &&
      (!recModelLicences || recModelEntries.length < modelEntries.length || recLoraEntries.length < loraEntries.length)
    ) {
      missingShaWeights.push({
        role: 'generation_provenance.model_licences',
        name: '<missing>',
      });
    }
    if (missingShaWeights.length > 0) {
      const shaDesc = missingShaWeights
        .map((w) => `${w.role}:${w.name || '<unnamed>'}`)
        .join(', ');
      fail(
        'model_licences',
        'MISSING_MODEL_SHA256',
        `Record "${recordId}" is missing a non-empty sha256 for model/LoRA weights: ${shaDesc}`,
      );
    }

    const invalidLicenceWeights = allCheckedEntries.filter(
      (entry) => !isClearedLicenceEntry(entry, { requireSha256: false }),
    );
    if (
      invalidLicenceWeights.length > 0 ||
      (missingShaWeights.length === 0 &&
        (pinning.cc_by_4_eligible === false || recModelLicences?.cc_by_4_eligible === false))
    ) {
      const desc = invalidLicenceWeights
        .map((w) => `${w.role}:${w.name || '<unnamed>'}(licence=${w.licence_id || 'missing'})`)
        .join(', ');
      fail(
        'model_licences',
        'UNLICENSED_OR_EXCLUDED_MODEL',
        `Record "${recordId}" uses unlicensed or excluded model/LoRA weights: ${desc || 'cc_by_4_eligible=false'}`,
      );
    }
  }

  // 5. §2.2.6 / §12.5: Verdict separation (judge family != generator family on approved records)
  if (record?.judgment && record.judgment.status === 'approved') {
    const judge = record.judgment.judged_by_model || record.judgment.reviewed_by || null;
    const generator =
      record.judgment.generator_model ||
      (pinning?.models?.unet?.name ? `qwen-image:${pinning.models.unet.name}` : null);
    const judgeFamily = normalizeModelFamilyKey(judge);
    const generatorFamily = normalizeModelFamilyKey(generator);
    const sameFamily =
      Boolean(judgeFamily && generatorFamily) &&
      judgeFamily !== 'human' &&
      judgeFamily !== 'rule-based' &&
      judgeFamily === generatorFamily;
    if (!judge || (generator && (judge === generator || sameFamily))) {
      fail(
        'verdict_separation',
        'INVALID_VERDICT_PROVENANCE',
        `Record "${recordId}" has an invalid approval verdict (judge=${judge} [${judgeFamily || 'none'}], generator=${generator} [${generatorFamily || 'none'}])`,
      );
    }
  }

  return {
    record_id: recordId,
    ok: failures.length === 0,
    links,
    failures,
  };
}

/**
 * Verify the provenance chain across a project (or a single record / snapshot).
 */
export async function verifyProvenanceChain(
  projectRoot,
  { recordId = null, snapshotId = null, allowEmpty = false, allowUnhashed = false } = {},
) {
  const recordsDir = join(projectRoot, 'records');
  const recordsToCheck = [];
  const globalFailures = [];

  if (recordId) {
    const recPath = join(recordsDir, `${recordId}.json`);
    if (!existsSync(recPath)) {
      globalFailures.push({
        record_id: recordId,
        link: 'scope',
        code: 'RECORD_NOT_FOUND',
        message: `Record "${recordId}" not found at records/${recordId}.json`,
      });
    } else {
      recordsToCheck.push(JSON.parse(readFileSync(recPath, 'utf-8')));
    }
  } else if (snapshotId) {
    const incPath = join(projectRoot, 'snapshots', snapshotId, 'included.jsonl');
    if (!existsSync(incPath)) {
      globalFailures.push({
        record_id: null,
        link: 'scope',
        code: 'SNAPSHOT_NOT_FOUND',
        message: `Snapshot "${snapshotId}" included.jsonl not found`,
      });
    } else {
      const lines = readFileSync(incPath, 'utf-8')
        .split('\n')
        .filter((l) => l.trim())
        .map((l) => JSON.parse(l));
      for (const item of lines) {
        const rid = item.record_id || item.id;
        const recPath = join(recordsDir, `${rid}.json`);
        if (!existsSync(recPath)) {
          globalFailures.push({
            record_id: rid,
            link: 'scope',
            code: 'RECORD_NOT_FOUND',
            message: `Snapshot record "${rid}" not found at records/${rid}.json`,
          });
        } else {
          recordsToCheck.push(JSON.parse(readFileSync(recPath, 'utf-8')));
        }
      }
    }
  } else if (existsSync(recordsDir)) {
    const files = readdirSync(recordsDir)
      .filter((f) => f.endsWith('.json'))
      .sort();
    for (const file of files) {
      recordsToCheck.push(JSON.parse(readFileSync(join(recordsDir, file), 'utf-8')));
    }
  }

  if (recordsToCheck.length === 0 && globalFailures.length === 0 && !allowEmpty) {
    globalFailures.push({
      record_id: null,
      link: 'scope',
      code: 'NO_RECORDS_IN_SCOPE',
      message: 'No records found in scope to verify',
    });
  }

  const results = [];
  const failures = [...globalFailures];
  const manifestCache = { canon: new Map(), runs: new Map() };

  for (const rec of recordsToCheck) {
    const res = verifyRecordProvenance(projectRoot, rec, {
      allowUnhashed,
      _manifestCache: manifestCache,
    });
    results.push(res);
    failures.push(...res.failures);
  }

  const passedCount = results.filter((r) => r.ok).length;
  const failedCount = results.length - passedCount;

  return {
    ok: failures.length === 0,
    project_root: projectRoot,
    records_checked: results.length,
    passed_count: passedCount,
    failed_count: failedCount,
    results,
    failures,
  };
}
