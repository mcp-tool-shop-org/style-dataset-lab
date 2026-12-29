/**
 * Canon-aware eval pack builder.
 *
 * Eval packs are curated test instruments that verify a model's
 * relationship with project canon. Four task types:
 *
 * 1. Lane coverage — representative approved records per lane
 * 2. Forbidden drift — rejected/borderline records paired with violated rules
 * 3. Anchor/gold — highest pass-ratio records per faction
 * 4. Subject continuity — same-subject records for identity testing
 */

import { readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { existsSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { loadProjectConfig, detectLane, detectGroup } from './config.js';
import { computeConfigFingerprint, SCHEMA_VERSION, checkManifestVersion, claimIdDir } from './snapshot.js';
import { listSplits, loadSplit, loadSplitPartition } from './split.js';
import { inputError } from './errors.js';

const ALLOWED_EVAL_PARTITIONS = Object.freeze(['val', 'test']);

/**
 * Generate an eval-pack ID: eval-YYYYMMDD-HHMMSS-XXXX
 */
function generateEvalId() {
  const now = new Date();
  const date = now.toISOString().replace(/[-:T]/g, '').slice(0, 14);
  const rand = randomBytes(2).toString('hex');
  return `eval-${date.slice(0, 8)}-${date.slice(8, 14)}-${rand}`;
}

/**
 * Build an eval pack from project records.
 *
 * Strictly isolates `val` / `test` evaluation splits so training records NEVER
 * contaminate eval packs:
 *   - Rejects any `options.partitions` entry outside `['val', 'test']` (e.g. `'train'`).
 *   - Uses `options.splitId` when given, or automatically resolves the latest
 *     split under `splits/` when one exists.
 *   - When `options.requireSplit === true` and no split exists, fails closed.
 *   - Excludes ALL `train` partition records from every eval task and restricts
 *     approved/continuity pools strictly to the selected `val`/`test` partitions.
 *
 * @param {string} projectRoot
 * @param {Object} options — { maxPerLane?, maxPerFaction?, maxDrift?, maxContinuity?, splitId?, partitions?, requireSplit? }
 * @returns {Promise<{evalId: string, tasks: Object, splitId: string|null}>}
 */
export async function buildEvalPack(projectRoot, options = {}) {
  const config = loadProjectConfig(projectRoot);
  const recordsDir = join(projectRoot, 'records');
  const files = (await readdir(recordsDir)).filter(f => f.endsWith('.json')).sort();

  const maxPerLane = options.maxPerLane || 5;
  const maxPerFaction = options.maxPerFaction || 3;
  const maxDrift = options.maxDrift || 20;
  const maxContinuity = options.maxContinuity || 10;

  const requestedPartitions = options.partitions || ALLOWED_EVAL_PARTITIONS;
  if (!Array.isArray(requestedPartitions) || requestedPartitions.length === 0) {
    throw inputError(
      'EVAL_PACK_INVALID_PARTITIONS',
      'Eval pack partitions must be a non-empty subset of ["val", "test"].',
      'Pass partitions: ["val", "test"], ["val"], or ["test"].'
    );
  }
  for (const p of requestedPartitions) {
    if (!ALLOWED_EVAL_PARTITIONS.includes(p)) {
      throw inputError(
        'EVAL_PACK_TRAIN_PARTITION_FORBIDDEN',
        `Partition "${p}" is forbidden in eval packs — only ["val", "test"] evaluation splits are allowed (training records must never contaminate eval packs).`,
        'Use only "val" and/or "test" partitions.'
      );
    }
  }
  const evalPartitions = [...new Set(requestedPartitions)];

  // Resolve split for strict train/eval isolation
  let resolvedSplitId = options.splitId || null;
  if (!resolvedSplitId) {
    const splits = await listSplits(projectRoot);
    if (splits.length > 0) {
      resolvedSplitId = splits[splits.length - 1].id;
    } else if (options.requireSplit === true) {
      throw inputError(
        'EVAL_PACK_SPLIT_REQUIRED',
        'No dataset split found — eval packs require a split to isolate val/test from train records.',
        'Run `sdlab split build --project <name>` first, or pass --split <split-id>.'
      );
    }
  }

  let trainRecordIds = null;
  let evalPartitionRecordIds = null;
  if (resolvedSplitId) {
    // Validate the split exists and its schema version is supported
    await loadSplit(projectRoot, resolvedSplitId);
    const trainEntries = await loadSplitPartition(projectRoot, resolvedSplitId, 'train');
    trainRecordIds = new Set(trainEntries.map(e => e.record_id));
    evalPartitionRecordIds = new Set();
    for (const part of evalPartitions) {
      const partEntries = await loadSplitPartition(projectRoot, resolvedSplitId, part);
      for (const e of partEntries) {
        if (!trainRecordIds.has(e.record_id)) {
          evalPartitionRecordIds.add(e.record_id);
        }
      }
    }
  }

  // Load all records (DB-003-adjacent: skip unparseable files rather than
  // aborting the entire eval-pack build — same graceful-degradation shape
  // snapshot.js uses).
  const allLoadedRecords = [];
  for (const file of files) {
    try {
      const record = JSON.parse(await readFile(join(recordsDir, file), 'utf-8'));
      allLoadedRecords.push(record);
    } catch {
      // Skip unreadable records; eval pack is a best-effort selection and
      // one bad file must not kill the whole build.
    }
  }

  // Strictly strip every training-split record from ALL eval pools, and
  // restrict approved/continuity tasks strictly to the val/test partition IDs
  // whenever a split is active.
  const nonTrainRecords = trainRecordIds
    ? allLoadedRecords.filter(r => !trainRecordIds.has(r.id))
    : allLoadedRecords;
  const evalSplitRecords = evalPartitionRecordIds
    ? nonTrainRecords.filter(r => evalPartitionRecordIds.has(r.id))
    : nonTrainRecords;

  // Task 1: Lane coverage (val/test isolated)
  const laneCoverage = buildLaneCoverage(evalSplitRecords, config, maxPerLane);

  // Task 2: Forbidden drift (rejected/borderline records; strictly excludes any train record)
  const forbiddenDrift = buildForbiddenDrift(nonTrainRecords, config, maxDrift);

  // Task 3: Anchor/gold (val/test isolated)
  const anchorGold = buildAnchorGold(evalSplitRecords, config, maxPerFaction);

  // Task 4: Subject continuity (val/test isolated)
  const subjectContinuity = buildSubjectContinuity(evalSplitRecords, maxContinuity);

  // Write eval pack
  // SDL-M10: atomically claim the eval-pack id/dir — closes the
  // check-then-act race the old existsSync+recursive-mkdir pattern had
  // (D-005's intent, now actually race-proof; see claimIdDir in snapshot.js).
  const { id: evalId, dir: evalDir } = await claimIdDir(
    join(projectRoot, 'eval-packs'),
    generateEvalId,
    {
      code: 'EVAL_PACK_ID_COLLISION',
      message: 'Could not claim a unique eval-pack ID — every candidate collided with an existing eval-pack directory.',
      hint: 'Retry; if this persists, another sdlab process may be creating eval packs in a tight loop.',
    },
  );

  // DB-014: compute `records_available` so the manifest reports sampled vs.
  // available. Operators can see when they're leaving records on the table.
  const laneAvailable = countLaneCoverageCandidates(evalSplitRecords, config);
  const driftAvailable = countForbiddenDriftCandidates(nonTrainRecords);
  const anchorAvailable = countAnchorGoldCandidates(evalSplitRecords, config);
  const continuityAvailable = countSubjectContinuityCandidates(evalSplitRecords);

  const manifest = {
    // DB-001 / DB-006: stamp manifest schema version
    schema_version: SCHEMA_VERSION,
    eval_id: evalId,
    created_at: new Date().toISOString(),
    created_by: 'sdlab-eval-v1',
    project: config.meta.name,
    split_id: resolvedSplitId,
    eval_partitions: resolvedSplitId ? evalPartitions : null,
    excluded_train_records: trainRecordIds ? trainRecordIds.size : 0,
    // D-017: capture config fingerprint so eval verdicts can detect canon drift.
    config_fingerprint: computeConfigFingerprint(projectRoot),
    task_counts: {
      lane_coverage: laneCoverage.length,
      forbidden_drift: forbiddenDrift.length,
      anchor_gold: anchorGold.length,
      subject_continuity: subjectContinuity.length,
    },
    // DB-014: coverage — sampled vs. available per task
    records_sampled: {
      lane_coverage: laneCoverage.length,
      forbidden_drift: forbiddenDrift.length,
      anchor_gold: anchorGold.length,
      subject_continuity: subjectContinuity.length,
      total: laneCoverage.length + forbiddenDrift.length +
        anchorGold.length + subjectContinuity.length,
    },
    records_available: {
      lane_coverage: laneAvailable,
      forbidden_drift: driftAvailable,
      anchor_gold: anchorAvailable,
      subject_continuity: continuityAvailable,
      total: laneAvailable + driftAvailable + anchorAvailable + continuityAvailable,
    },
    caps: {
      max_per_lane: maxPerLane,
      max_per_faction: maxPerFaction,
      max_drift: maxDrift,
      max_continuity: maxContinuity,
    },
    total_records: laneCoverage.length + forbiddenDrift.length +
      anchorGold.length + subjectContinuity.length,
  };

  await writeFile(join(evalDir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
  await writeFile(join(evalDir, 'lane-coverage.jsonl'), laneCoverage.map(r => JSON.stringify(r)).join('\n') + '\n');
  await writeFile(join(evalDir, 'forbidden-drift.jsonl'), forbiddenDrift.map(r => JSON.stringify(r)).join('\n') + '\n');
  await writeFile(join(evalDir, 'anchor-gold.jsonl'), anchorGold.map(r => JSON.stringify(r)).join('\n') + '\n');
  await writeFile(join(evalDir, 'subject-continuity.jsonl'), subjectContinuity.map(r => JSON.stringify(r)).join('\n') + '\n');

  return {
    evalId,
    splitId: resolvedSplitId,
    tasks: manifest.task_counts,
  };
}

/** DB-014: count approved+canon-bound records (the lane-coverage candidate pool). */
function countLaneCoverageCandidates(records, _config) {
  let n = 0;
  for (const r of records) {
    if (r.judgment?.status === 'approved' && r.canon?.assertions?.length) n++;
  }
  return n;
}

/** DB-014: count records that qualify as forbidden-drift candidates. */
function countForbiddenDriftCandidates(records) {
  let n = 0;
  for (const r of records) {
    const status = r.judgment?.status;
    if (status !== 'rejected' && status !== 'borderline') continue;
    const failureModes = r.judgment?.failure_modes || [];
    const failedAssertions = (r.canon?.assertions || [])
      .filter(a => a.verdict === 'fail').length;
    if (failureModes.length > 0 || failedAssertions > 0 || r.judgment?.explanation) n++;
  }
  return n;
}

/** DB-014: count approved+canon-bound records (also anchor-gold pool). */
function countAnchorGoldCandidates(records, _config) {
  return countLaneCoverageCandidates(records, _config);
}

/** DB-014: count named subjects (subject-continuity pool). */
function countSubjectContinuityCandidates(records) {
  const subjects = new Set();
  for (const r of records) {
    const s = r.identity?.subject_name;
    if (s) subjects.add(s);
  }
  return subjects.size;
}

/**
 * Task 1: Lane coverage — best approved record per lane.
 */
function buildLaneCoverage(records, config, maxPerLane) {
  const byLane = new Map();

  for (const record of records) {
    if (record.judgment?.status !== 'approved') continue;
    if (!record.canon?.assertions?.length) continue;

    const prompt = record.provenance?.prompt || '';
    const lane = detectLane(record.id, prompt, config.lanes);
    if (!byLane.has(lane)) byLane.set(lane, []);
    byLane.get(lane).push(record);
  }

  const result = [];
  for (const [lane, recs] of [...byLane].sort((a, b) => a[0].localeCompare(b[0]))) {
    // Sort by pass ratio descending
    const sorted = recs.sort((a, b) => {
      const ratioA = a.canon.assertion_count > 0 ? a.canon.pass_count / a.canon.assertion_count : 0;
      const ratioB = b.canon.assertion_count > 0 ? b.canon.pass_count / b.canon.assertion_count : 0;
      return ratioB - ratioA;
    });

    for (const record of sorted.slice(0, maxPerLane)) {
      result.push({
        task: 'lane_coverage',
        record_id: record.id,
        lane,
        pass_ratio: record.canon.assertion_count > 0
          ? +(record.canon.pass_count / record.canon.assertion_count).toFixed(3) : 0,
        asset_path: record.asset_path,
      });
    }
  }

  return result;
}

/**
 * Task 2: Forbidden drift — rejected/borderline records with violated rules.
 */
function buildForbiddenDrift(records, config, maxDrift) {
  const candidates = [];

  for (const record of records) {
    const status = record.judgment?.status;
    if (status !== 'rejected' && status !== 'borderline') continue;

    // Collect failure modes from judgment
    const failureModes = record.judgment?.failure_modes || [];
    // Collect failed canon assertions
    const failedAssertions = (record.canon?.assertions || [])
      .filter(a => a.verdict === 'fail')
      .map(a => a.rule_id || a.rule);

    const violations = [...new Set([...failureModes, ...failedAssertions])];
    if (violations.length === 0 && !record.judgment?.explanation) continue;

    candidates.push({
      task: 'forbidden_drift',
      record_id: record.id,
      status,
      violations,
      explanation: record.judgment?.explanation || null,
      asset_path: record.asset_path,
    });
  }

  // Sort by number of violations descending (most instructive first)
  candidates.sort((a, b) => b.violations.length - a.violations.length);
  return candidates.slice(0, maxDrift);
}

/**
 * Task 3: Anchor/gold — highest pass-ratio records per faction.
 */
function buildAnchorGold(records, config, maxPerFaction) {
  const byFaction = new Map();

  for (const record of records) {
    if (record.judgment?.status !== 'approved') continue;
    if (!record.canon?.assertions?.length) continue;

    const prompt = record.provenance?.prompt || '';
    const faction = detectGroup(record.id, prompt, config.terminology) || 'unknown';
    if (!byFaction.has(faction)) byFaction.set(faction, []);
    byFaction.get(faction).push(record);
  }

  const result = [];
  for (const [faction, recs] of [...byFaction].sort((a, b) => a[0].localeCompare(b[0]))) {
    const sorted = recs.sort((a, b) => {
      const ratioA = a.canon.assertion_count > 0 ? a.canon.pass_count / a.canon.assertion_count : 0;
      const ratioB = b.canon.assertion_count > 0 ? b.canon.pass_count / b.canon.assertion_count : 0;
      return ratioB - ratioA;
    });

    for (const record of sorted.slice(0, maxPerFaction)) {
      result.push({
        task: 'anchor_gold',
        record_id: record.id,
        faction,
        pass_ratio: record.canon.assertion_count > 0
          ? +(record.canon.pass_count / record.canon.assertion_count).toFixed(3) : 0,
        assertion_count: record.canon.assertion_count,
        asset_path: record.asset_path,
      });
    }
  }

  return result;
}

/**
 * Task 4: Subject continuity — groups of same-subject records for identity testing.
 */
function buildSubjectContinuity(records, maxGroups) {
  const bySubject = new Map();

  for (const record of records) {
    const subject = record.identity?.subject_name;
    if (!subject) continue;
    if (!bySubject.has(subject)) bySubject.set(subject, []);
    bySubject.get(subject).push(record);
  }

  const result = [];
  // Sort subjects by record count descending (richest clusters first)
  const sorted = [...bySubject].sort((a, b) => b[1].length - a[1].length);

  for (const [subject, recs] of sorted.slice(0, maxGroups)) {
    result.push({
      task: 'subject_continuity',
      subject_name: subject,
      record_count: recs.length,
      record_ids: recs.map(r => r.id).sort(),
      subject_type: recs[0].identity?.subject_type || 'unknown',
      faction: recs[0].identity?.faction || null,
    });
  }

  return result;
}

/**
 * List all eval packs in a project.
 */
export async function listEvalPacks(projectRoot) {
  const evalDir = join(projectRoot, 'eval-packs');
  if (!existsSync(evalDir)) return [];

  const entries = await readdir(evalDir, { withFileTypes: true });
  const packs = [];

  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.startsWith('eval-')) continue;
    const manifestPath = join(evalDir, entry.name, 'manifest.json');
    if (!existsSync(manifestPath)) continue;
    try {
      const manifest = JSON.parse(await readFile(manifestPath, 'utf-8'));
      packs.push({
        id: manifest.eval_id,
        created_at: manifest.created_at,
        total: manifest.total_records,
        tasks: manifest.task_counts,
      });
    } catch {
      // Skip malformed
    }
  }

  return packs.sort((a, b) => a.created_at.localeCompare(b.created_at));
}

/**
 * Load an eval pack manifest.
 */
export async function loadEvalPack(projectRoot, evalId) {
  const path = join(projectRoot, 'eval-packs', evalId, 'manifest.json');
  if (!existsSync(path)) {
    throw new Error(`Eval pack "${evalId}" not found at ${path}`);
  }
  const manifest = JSON.parse(await readFile(path, 'utf-8'));
  checkManifestVersion(manifest, 'eval-pack');
  return manifest;
}
