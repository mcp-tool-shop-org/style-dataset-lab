/**
 * Task 3: Holdout guard (lib/memory-store.js) & eval-pack split isolation (lib/eval-pack.js) tests.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  checkSealedHoldoutCitations,
  appendMemoryEntry,
} from '../../lib/memory-store.js';
import { buildEvalPack, loadEvalPack } from '../../lib/eval-pack.js';
import { createSnapshot } from '../../lib/snapshot.js';
import { createSplit, loadSplitPartition } from '../../lib/split.js';
import { createTmpProject, makeRecord } from './fixtures/make-project.js';

// ─── Sealed holdout guard (case-insensitive across ALL fields + fail-closed) ───

test('checkSealedHoldoutCitations matches case-insensitively across ALL fields', () => {
  const holdouts = ['holdout_ship_099'];
  const base = {
    id: 'mem_001',
    scope: 'project',
    project: 'portlight-ships',
    kind: 'rule',
    status: 'proposed',
    statement: 'Keep hull waterline crisp.',
    evidence_refs: ['run:run_01'],
    author: 'model:glimmer',
  };

  // Clean entry passes
  assert.doesNotThrow(() => checkSealedHoldoutCitations(base, holdouts));

  // Case-insensitive match in statement
  assert.throws(
    () => checkSealedHoldoutCitations({ ...base, statement: 'Saw drift on HOLDOUT_SHIP_099.' }, holdouts),
    (e) => e.code === 'MEMORY_HOLDOUT_CITATION_FORBIDDEN'
  );
  // Match in reason
  assert.throws(
    () => checkSealedHoldoutCitations({ ...base, reason: 'Based on Holdout_Ship_099 check' }, holdouts),
    (e) => e.code === 'MEMORY_HOLDOUT_CITATION_FORBIDDEN'
  );
  // Match in rule_key
  assert.throws(
    () => checkSealedHoldoutCitations({ ...base, rule_key: 'rule.HOLDOUT_SHIP_099' }, holdouts),
    (e) => e.code === 'MEMORY_HOLDOUT_CITATION_FORBIDDEN'
  );
  // Match in id
  assert.throws(
    () => checkSealedHoldoutCitations({ ...base, id: 'mem_HOLDOUT_SHIP_099' }, holdouts),
    (e) => e.code === 'MEMORY_HOLDOUT_CITATION_FORBIDDEN'
  );
  // Match in evidence_refs (mixed case)
  assert.throws(
    () => checkSealedHoldoutCitations({ ...base, evidence_refs: ['record:Holdout_Ship_099'] }, holdouts),
    (e) => e.code === 'MEMORY_HOLDOUT_CITATION_FORBIDDEN'
  );
  // Match in nested object field
  assert.throws(
    () => checkSealedHoldoutCitations({ ...base, promoted_from: { entry_id: 'ref_HOLDOUT_SHIP_099' } }, holdouts),
    (e) => e.code === 'MEMORY_HOLDOUT_CITATION_FORBIDDEN'
  );
});

test('checkSealedHoldoutCitations and appendMemoryEntry fail CLOSED on invalid or missing required holdout config', async () => {
  const tmp = await mkdtemp(join(tmpdir(), 'sdl-holdout-cfg-'));
  try {
    const entry = {
      id: 'mem_002',
      scope: 'project',
      project: 'portlight-ships',
      kind: 'checklist',
      status: 'proposed',
      statement: 'Verify mast rake.',
      evidence_refs: ['run:run_02'],
      author: 'model:glimmer',
    };

    // Non-array sealedHoldoutIds fails closed
    assert.throws(
      () => checkSealedHoldoutCitations(entry, null),
      (e) => e.code === 'MEMORY_HOLDOUT_CONFIG_INVALID'
    );
    assert.throws(
      () => checkSealedHoldoutCitations(entry, 'holdout_1'),
      (e) => e.code === 'MEMORY_HOLDOUT_CONFIG_INVALID'
    );
    assert.throws(
      () => checkSealedHoldoutCitations(entry, ['']),
      (e) => e.code === 'MEMORY_HOLDOUT_CONFIG_INVALID'
    );

    // requireSealedHoldouts: true with empty or missing holdout list fails closed
    assert.throws(
      () => appendMemoryEntry({ rootDir: tmp, entry, requireSealedHoldouts: true }),
      (e) => e.code === 'MEMORY_HOLDOUT_CONFIG_REQUIRED'
    );
    assert.throws(
      () => appendMemoryEntry({ rootDir: tmp, entry, sealedHoldoutIds: [], requireSealedHoldouts: true }),
      (e) => e.code === 'MEMORY_HOLDOUT_CONFIG_REQUIRED'
    );

    // Missing holdoutConfigPath fails closed
    assert.throws(
      () => appendMemoryEntry({ rootDir: tmp, entry, holdoutConfigPath: join(tmp, 'nonexistent.json') }),
      (e) => e.code === 'MEMORY_HOLDOUT_CONFIG_MISSING'
    );

    // Corrupt project sealed-holdouts.json auto-discovered on disk fails closed!
    const projDir = join(tmp, 'projects', 'portlight-ships');
    await mkdir(projDir, { recursive: true });
    await writeFile(join(projDir, 'sealed-holdouts.json'), '{ corrupt json');
    assert.throws(
      () => appendMemoryEntry({ rootDir: tmp, entry }),
      (e) => e.code === 'MEMORY_HOLDOUT_CONFIG_INVALID'
    );

    // Valid project sealed-holdouts.json auto-enforces holdout ban
    await writeFile(
      join(projDir, 'sealed-holdouts.json'),
      JSON.stringify({ sealed_holdout_ids: ['holdout_brig_42'] })
    );
    assert.throws(
      () => appendMemoryEntry({
        rootDir: tmp,
        entry: { ...entry, reason: 'Checked against HOLDOUT_BRIG_42' },
      }),
      (e) => e.code === 'MEMORY_HOLDOUT_CITATION_FORBIDDEN'
    );
    // Clean entry succeeds when project sealed-holdouts.json is valid
    const ok = appendMemoryEntry({ rootDir: tmp, entry });
    assert.equal(ok.id, 'mem_002');
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

// ─── Eval pack strict val/test isolation (train records NEVER contaminate) ───

test('buildEvalPack strictly isolates val/test splits so ZERO train records contaminate any eval task', async () => {
  const records = [];
  for (let i = 0; i < 15; i++) {
    records.push(makeRecord({
      id: `subj_${String(i).padStart(2, '0')}_v1`,
      identity: { subject_name: `subj_${String(i).padStart(2, '0')}` },
      lane: i % 2 === 0 ? 'concept' : 'portrait',
    }));
  }
  // Add a rejected record for forbidden-drift
  records.push({
    ...makeRecord({ id: 'rejected_drift_01', lane: 'concept' }),
    judgment: { status: 'rejected', failure_modes: ['palette_drift'], explanation: 'off-palette' },
  });

  const proj = createTmpProject({ records });
  try {
    const snap = await createSnapshot(proj.projectRoot, {
      profile_id: 'sel',
      require_judgment: true,
      require_status: ['approved'],
      require_canon_bound: true,
      minimum_pass_ratio: 0.5,
    });
    const split = await createSplit(proj.projectRoot, snap.snapshotId, {
      train_ratio: 0.6, val_ratio: 0.2, test_ratio: 0.2, seed: 42,
    });

    const trainIds = new Set(
      (await loadSplitPartition(proj.projectRoot, split.splitId, 'train')).map((e) => e.record_id)
    );
    const valTestIds = new Set([
      ...(await loadSplitPartition(proj.projectRoot, split.splitId, 'val')).map((e) => e.record_id),
      ...(await loadSplitPartition(proj.projectRoot, split.splitId, 'test')).map((e) => e.record_id),
    ]);
    assert.ok(trainIds.size > 0 && valTestIds.size > 0);

    // Auto-detects latest split and isolates strictly to val/test
    const built = await buildEvalPack(proj.projectRoot, { maxPerLane: 50, maxPerFaction: 50, maxContinuity: 50 });
    assert.equal(built.splitId, split.splitId);

    const manifest = await loadEvalPack(proj.projectRoot, built.evalId);
    assert.equal(manifest.split_id, split.splitId);
    assert.deepEqual(manifest.eval_partitions, ['val', 'test']);
    assert.equal(manifest.excluded_train_records, trainIds.size);

    const evalDir = join(proj.projectRoot, 'eval-packs', built.evalId);
    const readJsonl = async (name) =>
      (await readFile(join(evalDir, name), 'utf-8'))
        .trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));

    const laneRows = await readJsonl('lane-coverage.jsonl');
    const goldRows = await readJsonl('anchor-gold.jsonl');
    const contRows = await readJsonl('subject-continuity.jsonl');
    const driftRows = await readJsonl('forbidden-drift.jsonl');

    assert.ok(laneRows.length > 0, 'eval pack must contain val/test lane coverage records');
    for (const row of [...laneRows, ...goldRows]) {
      assert.ok(!trainIds.has(row.record_id), `train record ${row.record_id} leaked into eval pack!`);
      assert.ok(valTestIds.has(row.record_id), `record ${row.record_id} must belong to val/test`);
    }
    for (const row of contRows) {
      for (const rid of row.record_ids) {
        assert.ok(!trainIds.has(rid), `train record ${rid} leaked into subject-continuity!`);
      }
    }
    // Rejected record is preserved in forbidden-drift and not in train
    assert.ok(driftRows.some((r) => r.record_id === 'rejected_drift_01'));
    for (const row of driftRows) {
      assert.ok(!trainIds.has(row.record_id), `train record ${row.record_id} leaked into forbidden-drift!`);
    }

    // Requesting train partition MUST be rejected
    await assert.rejects(
      () => buildEvalPack(proj.projectRoot, { splitId: split.splitId, partitions: ['train'] }),
      (e) => e.code === 'EVAL_PACK_TRAIN_PARTITION_FORBIDDEN'
    );
  } finally {
    proj.cleanup();
  }
});

test('buildEvalPack with requireSplit:true fails closed when no split exists', async () => {
  const proj = createTmpProject({ records: [makeRecord({ id: 'only_one' })] });
  try {
    await assert.rejects(
      () => buildEvalPack(proj.projectRoot, { requireSplit: true }),
      (e) => e.code === 'EVAL_PACK_SPLIT_REQUIRED'
    );
  } finally {
    proj.cleanup();
  }
});
