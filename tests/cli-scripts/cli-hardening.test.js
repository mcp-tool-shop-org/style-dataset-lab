/**
 * Task 4: CLI dispatcher --help across ALL 53+ commands, global flag stripping,
 * --dry-run zero-write safety for run-generate & batch-generate, and non-zero
 * exit codes on missing required arguments.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { REPO_ROOT } from '../../lib/paths.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const BIN = join(__dirname, '..', '..', 'bin', 'sdlab.js');
const PROJECTS_DIR = join(REPO_ROOT, 'projects');

function runCli(args) {
  const res = spawnSync(process.execPath, [BIN, ...args], {
    cwd: REPO_ROOT,
    encoding: 'utf-8',
    env: { ...process.env, SDLAB_QUIET_FALLBACK: '1' },
  });
  return { stdout: res.stdout || '', stderr: res.stderr || '', status: res.status };
}

const ALL_DISPATCH_COMMANDS = [
  ['init'],
  ['generate'],
  ['generate:identity'],
  ['generate:controlnet'],
  ['generate:ipadapter'],
  ['curate'],
  ['ingest'],
  ['sheet'],
  ['measure'],
  ['compare'],
  ['bind'],
  ['canon-bind'],
  ['painterly'],
  ['painterly:test'],
  ['migrate'],
  ['snapshot'],
  ['eligibility'],
  ['split'],
  ['card'],
  ['export'],
  ['eval-pack'],
  ['training-profile'],
  ['training-manifest'],
  ['training-package'],
  ['eval-run'],
  ['checkpoint-eval'],
  ['implementation-pack'],
  ['reingest'],
  ['verify'],
  ['critique'],
  ['refine'],
  ['select'],
  ['project', 'doctor'],
  ['project', 'migrate'],
  ['workflow', 'list'],
  ['workflow', 'show'],
  ['brief', 'compile'],
  ['brief', 'show'],
  ['run', 'generate'],
  ['run', 'show'],
  ['run', 'list'],
  ['critique', 'show'],
  ['batch', 'generate'],
  ['batch', 'show'],
  ['batch', 'sheet'],
  ['selection', 'show'],
  ['canon', 'build'],
  ['canon', 'freeze'],
  ['canon', 'unfreeze'],
  ['canon', 'freeze-status'],
  ['canon', 'drift'],
  ['canon', 'draft'],
  ['asset', 'ingest'],
];

test('ALL 53 dispatch paths intercept --help with exit 0 and never run live mutations', () => {
  for (const cmd of ALL_DISPATCH_COMMANDS) {
    const { stdout, stderr, status } = runCli([...cmd, '--help']);
    assert.equal(status, 0, `"sdlab ${cmd.join(' ')} --help" exited ${status}\nstderr: ${stderr}`);
    assert.ok(stdout.trim().length > 0, `"sdlab ${cmd.join(' ')} --help" printed empty stdout`);
    // Ensure migrate --help never ran live migration
    assert.doesNotMatch(stdout, /APPLYING MIGRATION|DRY RUN ===/);
  }
});

test('sdlab migrate -h and sdlab project migrate --help print migration usage cleanly', () => {
  for (const args of [['migrate', '-h'], ['project', 'migrate', '--help']]) {
    const { stdout, status } = runCli(args);
    assert.equal(status, 0);
    assert.match(stdout, /sdlab project migrate/);
    assert.doesNotMatch(stdout, /APPLYING MIGRATION/);
  }
});

test('sdlab --version and -V print package version and exit 0', () => {
  for (const flag of ['--version', '-V']) {
    const { stdout, status } = runCli([flag]);
    assert.equal(status, 0);
    assert.match(stdout.trim(), /^\d+\.\d+\.\d+/);
  }
});

test('global flags (--quiet, -q, --verbose, -v, --debug, --log-level) are stripped before downstream strict parseArgs', () => {
  // Leading --quiet before two-word command
  const q1 = runCli(['--quiet', 'project', 'doctor', '--project', 'star-freight']);
  assert.equal(q1.status, 0, `stderr: ${q1.stderr}`);
  assert.match(q1.stdout, /HEALTHY/);

  // Trailing --quiet, -q, --debug, --verbose, -v, --log-level on strict parseArgs scripts
  for (const args of [
    ['-q', 'verify', '--help'],
    ['--debug', 'workflow', 'list', '--project', 'star-freight'],
    ['workflow', 'list', '--project', 'star-freight', '--quiet'],
    ['--verbose', 'workflow', 'list', '--project', 'star-freight'],
    ['-v', 'workflow', 'list', '--project', 'star-freight'],
    ['--log-level', 'quiet', 'workflow', 'list', '--project', 'star-freight'],
    ['--log-level=debug', 'workflow', 'list', '--project', 'star-freight'],
  ]) {
    const res = runCli(args);
    assert.equal(res.status, 0, `"sdlab ${args.join(' ')}" exited ${res.status}\nstderr: ${res.stderr}`);
    assert.doesNotMatch(res.stderr, /UNKNOWN_FLAG/);
  }

  // Invalid --log-level exits 1
  const badLevel = runCli(['--log-level', 'loud', 'workflow', 'list', '--project', 'star-freight']);
  assert.equal(badLevel.status, 1);
  assert.match(badLevel.stderr, /INPUT_INVALID_LOG_LEVEL/);
});

test('missing required arguments on CLI scripts exit non-zero (1) with INPUT_MISSING_ARGS', () => {
  const missingArgInvocations = [
    ['batch', 'generate', '--project', 'star-freight'],
    ['batch', 'sheet', '--project', 'star-freight'],
    ['brief', 'show', '--project', 'star-freight'],
    ['critique', '--project', 'star-freight'],
    ['critique', 'show', '--project', 'star-freight'],
    ['refine', '--project', 'star-freight'],
    ['reingest', 'selected', '--project', 'star-freight'],
    ['run', 'generate', '--project', 'star-freight'],
    ['select', '--project', 'star-freight'],
    ['workflow', 'show', '--project', 'star-freight'],
  ];

  for (const args of missingArgInvocations) {
    const { status, stderr } = runCli(args);
    assert.equal(status, 1, `"sdlab ${args.join(' ')}" must exit 1 when required args are missing, got ${status}`);
    assert.match(stderr, /INPUT_MISSING_ARGS/, `"sdlab ${args.join(' ')}" stderr: ${stderr}`);
  }
});

test('run-generate --dry-run and batch-generate --dry-run NEVER create runs/ or batches/ directories on disk', async () => {
  const name = '__sdl_dryrun_run_batch__';
  const dir = join(PROJECTS_DIR, name);
  mkdirSync(join(dir, 'briefs'), { recursive: true });
  mkdirSync(join(dir, 'workflows', 'profiles'), { recursive: true });
  mkdirSync(join(dir, 'workflows', 'batch-modes'), { recursive: true });

  writeFileSync(join(dir, 'project.json'), JSON.stringify({
    name,
    display_name: 'Dry Run Fixture',
    domain: 'test',
    defaults: { checkpoint: 'dummy.safetensors', loras: [] },
  }));
  writeFileSync(join(dir, 'constitution.json'), JSON.stringify({ rules: [] }));
  writeFileSync(join(dir, 'lanes.json'), JSON.stringify({ default_lane: 'concept', lanes: [{ id: 'concept', label: 'Concept' }] }));
  writeFileSync(join(dir, 'rubric.json'), JSON.stringify({ dimensions: ['quality'], thresholds: { pass: 0.7 } }));
  writeFileSync(join(dir, 'terminology.json'), JSON.stringify({ groups: {} }));

  writeFileSync(join(dir, 'briefs', 'brief_test_001.json'), JSON.stringify({
    brief_id: 'brief_test_001',
    project_id: name,
    workflow_id: 'portrait-set',
    lane_id: 'concept',
    prompt: 'test prompt',
    negative_prompt: 'bad quality',
    expected_outputs: { output_mode: 'portrait_set', output_count: 2 },
    runtime_plan: { seed_mode: 'increment', output_count: 2 },
  }));

  writeFileSync(join(dir, 'workflows', 'profiles', 'portrait-set.json'), JSON.stringify({
    workflow_id: 'portrait-set',
    label: 'Portrait Set',
    lane_id: 'concept',
    subject_mode: 'optional',
    output_mode: 'portrait_set',
    output_count: 1,
    prompt_strategy: { style_prefix: ['painted'], structure: 'style_prefix', must_include: [] },
    negative_strategy: { must_avoid: ['blurry'] },
    canon_focus: ['silhouette'],
    drift_guards: [],
    runtime_defaults: { adapter_target: 'comfyui', seed_mode: 'increment', width: 512, height: 512, steps: 10, cfg: 5 },
  }));

  writeFileSync(join(dir, 'workflows', 'batch-modes', 'test-batch.json'), JSON.stringify({
    mode_id: 'test-batch',
    label: 'Test Batch',
    batch_type: 'expression_sheet',
    base_workflow_id: 'portrait-set',
    subject_mode: 'optional',
    variant_plan: [{ slot_id: 'slot_a', label: 'Slot A', prompt_suffix: 'calm' }],
    assembly: { layout: 'grid', columns: 1 },
  }));

  try {
    const runRes = runCli(['run', 'generate', '--brief', 'brief_test_001', '--project', name, '--dry-run']);
    assert.equal(runRes.status, 0, `run generate --dry-run failed: ${runRes.stderr}\n${runRes.stdout}`);
    assert.equal(existsSync(join(dir, 'runs')), false, 'run generate --dry-run MUST NOT create runs/ directory');

    const batchRes = runCli(['batch', 'generate', '--mode', 'test-batch', '--project', name, '--dry-run']);
    assert.equal(batchRes.status, 0, `batch generate --dry-run failed: ${batchRes.stderr}\n${batchRes.stdout}`);
    assert.equal(existsSync(join(dir, 'batches')), false, 'batch generate --dry-run MUST NOT create batches/ directory');
    assert.equal(existsSync(join(dir, 'runs')), false, 'batch generate --dry-run MUST NOT create runs/ directory');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
