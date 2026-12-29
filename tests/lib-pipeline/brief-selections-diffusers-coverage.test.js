/**
 * Coverage and boundary tests for brief-render, selections, refine-briefs,
 * and diffusers-lora adapter.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { renderBriefMarkdown, renderBriefText } from '../../lib/brief-render.js';
import {
  claimSelectionId,
  createSelectionFromRun,
  createSelectionFromBatch,
  saveSelection,
  loadSelection,
  listSelections,
} from '../../lib/selections.js';
import {
  renderRefinedPrompt,
  renderRefinedNegative,
  extractDelta,
  buildRefinedBrief,
  renderRefinedBriefMarkdown,
  saveRefinedBrief,
} from '../../lib/refine-briefs.js';
import { buildPackage as buildDiffusersPackage } from '../../lib/adapters/diffusers-lora.js';

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

// ─── lib/brief-render.js ─────────────────────────────────────────

test('renderBriefMarkdown and renderBriefText render full and minimal briefs cleanly', () => {
  const fullBrief = {
    brief_id: 'brief_2026-12-29_001',
    workflow_id: 'portrait-set',
    project_id: 'star-freight',
    lane_id: 'portrait',
    subject_id: 'renna_vasik',
    training_asset_ref: 'tp-20261229-001',
    implementation_pack_ref: 'impl-001',
    prompt: 'weathered flight jacket, brass collar clasp',
    negative_prompt: 'plastic gloss, watermark',
    canon_constraints: ['muted ochre palette', 'no neon glow'],
    subject_constraints: ['left cheek scar'],
    drift_warnings: ['watch collar silhouette'],
    runtime_plan: {
      adapter_target: 'comfyui',
      width: 1024,
      height: 1024,
      steps: 24,
      cfg: 3.5,
      sampler: 'euler',
      seed_mode: 'increment',
    },
    expected_outputs: {
      output_mode: 'portrait_set',
      output_count: 4,
      review_surface: 'contact-sheet',
    },
    reference_selection: [
      { record_id: 'rec_001', role: 'anchor', reason: 'strongest silhouette' },
    ],
    compiled_at: '2026-12-29T00:00:00.000Z',
    config_fingerprint: 'abcdef0123456789',
  };

  const md = renderBriefMarkdown(fullBrief);
  assert.match(md, /# Brief: brief_2026-12-29_001/);
  assert.match(md, /\*\*Subject:\*\* renna_vasik/);
  assert.match(md, /\*\*Training Asset:\*\* tp-20261229-001/);
  assert.match(md, /\*\*Implementation Pack:\*\* impl-001/);
  assert.match(md, /## Canon Constraints/);
  assert.match(md, /## Subject Constraints/);
  assert.match(md, /## Drift Warnings/);
  assert.match(md, /## Selected References/);
  assert.match(md, /rec_001/);

  const txt = renderBriefText(fullBrief);
  assert.match(txt, /Brief: brief_2026-12-29_001/);
  assert.match(txt, /Subject:\s+renna_vasik/);
  assert.match(txt, /Asset:\s+tp-20261229-001/);
  assert.match(txt, /1024×1024/);
  assert.match(txt, /rec_001 \(anchor\)/);

  // Minimal brief with optional arrays omitted
  const minBrief = {
    brief_id: 'brief_min',
    workflow_id: 'wf',
    project_id: 'proj',
    lane_id: 'concept',
    prompt: 'plain',
    negative_prompt: '',
    compiled_at: '2026-12-29T00:00:00.000Z',
    config_fingerprint: '1234',
  };
  assert.match(renderBriefMarkdown(minBrief), /# Brief: brief_min/);
  assert.match(renderBriefText(minBrief), /Brief: brief_min/);
});

// ─── lib/selections.js ───────────────────────────────────────────

test('selections: run selection, batch selection, save/load/list, claimSelectionId, and validation guards', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sdl-selections-'));
  try {
    assert.deepEqual(listSelections(root), []);

    // Set up a run with 2 outputs
    const runId = 'run_2026-12-29_001';
    const runDir = join(root, 'runs', runId);
    await mkdir(join(runDir, 'outputs'), { recursive: true });
    await writeFile(join(runDir, 'outputs', '001.png'), PNG_MAGIC);
    await writeFile(join(runDir, 'outputs', '002.png'), PNG_MAGIC);
    await writeFile(join(runDir, 'manifest.json'), JSON.stringify({
      run_id: runId,
      workflow_template_id: 'portrait-set',
      outputs: [
        { filename: '001.png', seed: 101 },
        { filename: '002.png', seed: 102 },
      ],
    }));
    await writeFile(join(runDir, 'brief.json'), JSON.stringify({ subject_id: 'renna_vasik' }));

    // Run selection happy path
    const runSel = await createSelectionFromRun({
      projectRoot: root,
      projectId: 'star-freight',
      runId,
      approvedFiles: ['001.png', '002.png'],
      reason: 'clean silhouette',
      tags: ['keeper', 'anchor'],
    });
    assert.equal(runSel.manifest.source_type, 'run');
    assert.equal(runSel.manifest.subject_id, 'renna_vasik');
    assert.equal(runSel.manifest.items.length, 2);
    assert.equal(runSel.manifest.items[0].seed, 101);

    await saveSelection(runSel.selectionDir, runSel.manifest);
    assert.ok(existsSync(join(runSel.selectionDir, 'summary.json')));
    assert.ok(existsSync(join(runSel.selectionDir, 'summary.md')));

    const loaded = loadSelection(root, runSel.selectionId);
    assert.equal(loaded.selection_id, runSel.selectionId);
    assert.deepEqual(listSelections(root), [runSel.selectionId]);

    // Error paths for run selection
    await assert.rejects(
      () => createSelectionFromRun({ projectRoot: root, projectId: 'p', runId: 'run_missing', approvedFiles: ['001.png'] }),
      (e) => e.code === 'RUN_NOT_FOUND'
    );
    await assert.rejects(
      () => createSelectionFromRun({ projectRoot: root, projectId: 'p', runId, approvedFiles: ['../evil.png'] }),
      (e) => e.code === 'UNSAFE_FILENAME'
    );
    await assert.rejects(
      () => createSelectionFromRun({ projectRoot: root, projectId: 'p', runId, approvedFiles: ['999.png'] }),
      (e) => e.code === 'OUTPUT_NOT_FOUND'
    );

    // Batch selection happy path
    const batchId = 'batch_2026-12-29_001';
    const batchDir = join(root, 'batches', batchId);
    await mkdir(batchDir, { recursive: true });
    await writeFile(join(batchDir, 'manifest.json'), JSON.stringify({
      batch_id: batchId,
      mode_id: 'expression-sheet',
      subject_id: 'renna_vasik',
      slots: [{ slot_id: 'calm', label: 'Calm', run_id: runId }],
    }));

    const batchSel = await createSelectionFromBatch({
      projectRoot: root,
      projectId: 'star-freight',
      batchId,
      approvedSlots: [{ slotId: 'calm', filename: '001.png' }],
      tags: ['expr'],
    });
    assert.equal(batchSel.manifest.source_type, 'batch');
    assert.equal(batchSel.manifest.items[0].slot_or_output, 'calm:001.png');
    await saveSelection(batchSel.selectionDir, batchSel.manifest);
    assert.equal(listSelections(root).length, 2);

    // Batch selection error paths
    await assert.rejects(
      () => createSelectionFromBatch({ projectRoot: root, projectId: 'p', batchId: 'missing', approvedSlots: [] }),
      (e) => e.code === 'BATCH_NOT_FOUND'
    );
    await assert.rejects(
      () => createSelectionFromBatch({ projectRoot: root, projectId: 'p', batchId, approvedSlots: [{ slotId: 'nope', filename: '001.png' }] }),
      (e) => e.code === 'SLOT_NOT_FOUND'
    );
    await assert.rejects(
      () => createSelectionFromBatch({ projectRoot: root, projectId: 'p', batchId, approvedSlots: [{ slotId: 'calm', filename: 'missing.png' }] }),
      (e) => e.code === 'OUTPUT_NOT_FOUND'
    );

    // loadSelection missing throws SELECTION_NOT_FOUND
    assert.throws(() => loadSelection(root, 'selection_nope'), (e) => e.code === 'SELECTION_NOT_FOUND');

    // claimSelectionId claims distinct sequential directories atomically
    const claimed = await claimSelectionId(join(root, 'selections'));
    assert.ok(existsSync(claimed.selectionDir));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// ─── lib/refine-briefs.js ────────────────────────────────────────

test('refine-briefs: extractDelta, buildRefinedBrief, renderRefinedBriefMarkdown, and saveRefinedBrief', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sdl-refine-'));
  try {
    const critique = {
      run_id: 'run_2026-12-29_001',
      candidates: [
        {
          filename: '001.png',
          preserve_next_pass: ['sharp coat silhouette'],
          correct_next_pass: ['stronger faction insignia'],
          drift_issues: [
            '[palette] check: neon trim',
            'negative check: glossy armor',
          ],
        },
      ],
    };

    assert.throws(
      () => extractDelta(critique, '999.png'),
      (e) => e.code === 'REFINE_CANDIDATE_NOT_FOUND'
    );

    const delta = extractDelta(critique, '001.png', {
      preserve: ['sharp coat silhouette', 'warm rim light'],
      push: ['weathered brass buckle'],
      suppress: ['lens flare'],
    });
    assert.deepEqual(delta.preserve, ['sharp coat silhouette', 'warm rim light']);
    assert.deepEqual(delta.push, ['stronger faction insignia', 'weathered brass buckle']);
    assert.deepEqual(delta.suppress, ['neon trim', 'glossy armor', 'lens flare']);

    const prompt = renderRefinedPrompt('base prompt', delta);
    assert.match(prompt, /\[preserve: sharp coat silhouette, warm rim light\]/);
    assert.match(prompt, /\[emphasize: stronger faction insignia, weathered brass buckle\]/);

    const neg = renderRefinedNegative('watermark, neon trim', delta);
    assert.equal(neg, 'watermark, neon trim, glossy armor, lens flare');

    const parentBrief = {
      brief_id: 'brief_2026-12-29_001',
      project_id: 'star-freight',
      workflow_id: 'portrait-set',
      lane_id: 'portrait',
      subject_id: 'renna_vasik',
      subject_constraints: ['left cheek scar'],
      reference_selection: [{ record_id: 'rec_1', role: 'anchor' }],
      config_fingerprint: 'abc123',
      prompt: 'base prompt',
      negative_prompt: 'watermark',
      canon_constraints: ['muted ochre'],
      drift_warnings: ['watch lighting'],
      runtime_plan: { adapter_target: 'comfyui', width: 1024, height: 1024, steps: 22, cfg: 3.5, sampler: 'euler', seed_mode: 'increment' },
      expected_outputs: { output_mode: 'portrait_set', output_count: 4 },
    };

    const refineDir = join(root, 'runs', 'run_2026-12-29_001', 'refine');
    const refined1 = buildRefinedBrief({
      parentBrief,
      critique,
      pickedCandidate: '001.png',
      delta,
      runId: 'run_2026-12-29_001',
      refineDir,
    });
    assert.equal(refined1.brief_id, 'brief_2026-12-29_001_refine_01');
    assert.equal(refined1.subject_id, 'renna_vasik');

    const saved = await saveRefinedBrief(root, 'run_2026-12-29_001', refined1);
    assert.ok(existsSync(saved.jsonPath));
    assert.ok(existsSync(saved.mdPath));

    const md = renderRefinedBriefMarkdown(refined1);
    assert.match(md, /# Refined Brief: brief_2026-12-29_001_refine_01/);
    assert.match(md, /### Preserve/);
    assert.match(md, /### Push/);
    assert.match(md, /### Suppress/);

    // Second refined brief increments sequence to _02
    const refined2 = buildRefinedBrief({
      parentBrief,
      critique,
      pickedCandidate: '001.png',
      delta,
      runId: 'run_2026-12-29_001',
      refineDir,
    });
    assert.equal(refined2.brief_id, 'brief_2026-12-29_001_refine_02');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// ─── lib/adapters/diffusers-lora.js ──────────────────────────────

test('diffusers-lora adapter copies images, writes .txt sidecars + metadata JSONL, and reports missing sources', async () => {
  const projectRoot = await mkdtemp(join(tmpdir(), 'sdl-diffusers-src-'));
  const packageDir = await mkdtemp(join(tmpdir(), 'sdl-diffusers-pkg-'));
  try {
    await mkdir(join(projectRoot, 'inputs'), { recursive: true });
    await writeFile(join(projectRoot, 'inputs', 'brig.png'), PNG_MAGIC);

    const rows = [
      {
        entity_id: 'brig_01',
        lane: 'concept',
        partition: 'train',
        asset_path: 'inputs/brig.png',
        caption: 'painted wooden brig in profile',
        group: 'compact',
        subject_filter_key: 'brig',
        pass_ratio: 0.95,
      },
      {
        entity_id: 'ghost_01',
        lane: 'concept',
        partition: 'val',
        asset_path: 'inputs/missing.png',
        caption: 'missing image',
      },
      {
        entity_id: 'no_path',
        lane: 'concept',
        partition: 'test',
        asset_path: '',
        caption: 'empty path',
      },
    ];

    const res = await buildDiffusersPackage({
      packageDir,
      rows,
      profile: { profile_id: 'sdxl-lora', target_family: 'sdxl' },
      manifest: {},
      config: {},
      projectRoot,
      copy: true,
    });

    assert.equal(res.imageCount, 1);
    assert.equal(res.imagesFailed.length, 2);
    assert.ok(existsSync(join(packageDir, 'dataset', 'train', 'brig_01.png')));
    const sidecar = await readFile(join(packageDir, 'dataset', 'train', 'brig_01.txt'), 'utf-8');
    assert.equal(sidecar.trim(), 'painted wooden brig in profile');

    const metaLines = (await readFile(join(packageDir, 'metadata', 'train.jsonl'), 'utf-8'))
      .trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(metaLines.length, 1);
    assert.equal(metaLines[0].caption_file, 'dataset/train/brig_01.txt');
    assert.equal(metaLines[0].subject, 'brig');
  } finally {
    await rm(projectRoot, { recursive: true, force: true });
    await rm(packageDir, { recursive: true, force: true });
  }
});
