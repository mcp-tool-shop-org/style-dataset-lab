#!/usr/bin/env node

/**
 * sdlab — CLI entry point for Style Dataset Lab.
 *
 * Thin dispatcher that routes subcommands to existing scripts.
 * Each script exports run(argv) and is lazy-loaded on demand.
 */

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { enableDebug, handleCliError, inputError } from '../lib/errors.js';
import { getLogLevel, installQuietConsoleFilter, setLogLevel, verbose } from '../lib/log.js';
import { findClosest } from '../lib/args.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

function getPackageVersion() {
  try {
    const pkg = JSON.parse(readFileSync(join(__dirname, '..', 'package.json'), 'utf-8'));
    return pkg.version || '0.0.0';
  } catch {
    return '0.0.0';
  }
}

const COMMANDS = {
  'init':                '../scripts/init.js',
  'generate':            '../scripts/generate.js',
  'generate:identity':   '../scripts/generate-identity.js',
  'generate:controlnet': '../scripts/generate-controlnet.js',
  'generate:ipadapter':  '../scripts/generate-ipadapter.js',
  'curate':              '../scripts/curate.js',
  // Bring images that were generated OUTSIDE sdlab into the pipeline. The
  // documented production loop (brief→run→critique→batch→select→reingest) has
  // never run on any project in this repo — real generation happens in
  // external Python against Comfy Cloud, and until now those images had no
  // CLI path in. `reingest generated` needs a trained LoRA's manifest;
  // `reingest selected` needs a selection only the loop can mint.
  'ingest':              '../scripts/ingest.js',
  // Contact sheet over ANY directory of candidates. The renderer already
  // existed (lib/batch-sheet-render.js) but was reachable only via
  // `batch sheet`, which needs a batch manifest nothing has ever produced —
  // so five hand-rolled PIL contact-sheet scripts grew up in projects/ instead.
  'sheet':               '../scripts/sheet.js',
  // Deterministic pixel measurement. Nothing in this tool opened an image
  // before this: critique scores brief TEXT, not pixels.
  'measure':             '../scripts/measure.js',
  'compare':             '../scripts/compare.js',
  'bind':                '../scripts/canon-bind.js',
  'canon-bind':          '../scripts/canon-bind.js',
  'painterly':           '../scripts/painterly.js',
  'painterly:test':      '../scripts/painterly-test.js',
  'migrate':             '../scripts/migrate-records.js',
  'snapshot':            '../scripts/snapshot.js',
  'eligibility':         '../scripts/eligibility.js',
  'split':               '../scripts/split.js',
  'card':                '../scripts/card.js',
  'export':              '../scripts/export.js',
  'eval-pack':           '../scripts/eval-pack.js',
  'training-profile':    '../scripts/training-profile.js',
  'training-manifest':   '../scripts/training-manifest.js',
  'training-package':    '../scripts/training-package.js',
  'eval-run':            '../scripts/eval-run.js',
  'checkpoint-eval':     '../scripts/checkpoint-eval.js',
  'implementation-pack': '../scripts/implementation-pack.js',
  'reingest':            '../scripts/reingest.js',
  'verify':              '../scripts/verify.js',
};

// Two-word commands under "project" namespace
const PROJECT_COMMANDS = {
  'doctor':  '../scripts/doctor.js',
  'migrate': '../scripts/migrate-records.js',
};

// Two-word commands under "workflow" namespace
const WORKFLOW_COMMANDS = {
  'list': '../scripts/workflow-list.js',
  'show': '../scripts/workflow-show.js',
};

// Two-word commands under "brief" namespace
const BRIEF_COMMANDS = {
  'compile': '../scripts/brief-compile.js',
  'show':    '../scripts/brief-show.js',
};

// Two-word commands under "run" namespace
const RUN_COMMANDS = {
  'generate': '../scripts/run-generate.js',
  'show':     '../scripts/run-show.js',
  'list':     '../scripts/run-list.js',
};

// Two-word commands under "critique" namespace
const CRITIQUE_COMMANDS = {
  'show': '../scripts/critique-show.js',
};

// Two-word commands under "batch" namespace
const BATCH_COMMANDS = {
  'generate': '../scripts/batch-generate.js',
  'show':     '../scripts/batch-show.js',
  'sheet':    '../scripts/batch-sheet.js',
};

// Two-word commands under "selection" namespace
const SELECTION_COMMANDS = {
  'show': '../scripts/selection-show.js',
};

// Two-word commands under "canon" namespace
const CANON_COMMANDS = {
  'build':         '../scripts/canon-build.js',
  'freeze':        '../scripts/canon-freeze.js',
  'unfreeze':      '../scripts/canon-unfreeze.js',
  'freeze-status': '../scripts/canon-freeze-status.js',
  'drift':         '../scripts/canon-drift.js',
  'draft':         '../scripts/canon-draft.js',
};

// Two-word commands under "asset" namespace — the asset lane
// (docs/asset-lane-design.md): manifest-driven, gated ingest of
// provenance-carrying asset exports, beside the bare `sdlab ingest`.
const ASSET_COMMANDS = {
  'ingest': '../scripts/asset-ingest.js',
};

// ─── Per-command help ─────────────────────────────────────────────────
//
// Keyed by the user-facing command (including two-word forms joined by
// a space). Help text is plain — no color codes — to stay readable in
// dumb terminals and when piped to files.

const HELP_TEXT = {
  'init': `sdlab init <project-name> [--domain <domain>]

Scaffold a new project from a domain template.

Positional:
  project-name         Lowercase, hyphen-separated (e.g. "my-project")

Flags:
  --domain <id>        Domain template (default: generic)

Examples:
  sdlab init my-project
  sdlab init heist-crew --domain character-design

Run "sdlab init" with no arguments to see the available domains.`,

  'project doctor': `sdlab project doctor --project <name>

Validate project config and directory structure. Reports missing
required files, unmigrated record schemas, and orphaned outputs.

Flags:
  --project <name>     Project to audit (required in practice)
  --verbose            Show per-check detail
  --quiet              Only print PASS / FAIL summary`,

  'generate': `sdlab generate [<pack-path>] --project <name> [--dry-run] [--resume]

Generate candidates from a prompt pack (JSON file under
projects/<name>/inputs/prompts/).

Positional:
  pack-path            Path to the prompt pack (default: inputs/prompts/rpg-icons-lane1.json)

Flags:
  --project <name>     Project to operate on
  --dry-run            Preview work without contacting ComfyUI
  --resume             Skip subjects whose record + image are already on disk.
                       Seeds remain stable — skipped slots still advance the
                       seed counter so downstream outputs are bit-identical to
                       a fresh run.

Env:
  COMFY_URL            ComfyUI HTTP endpoint (default: http://127.0.0.1:8188)

Precedence: CLI flag > env COMFY_URL > project defaults > built-in default.`,

  'batch generate': `sdlab batch generate --mode <id> [--subject <id>] [--theme <label>] --project <name>
       sdlab batch generate --resume <batch_id> --project <name>

Execute a batch production mode (expression sheet, silhouette pack,
environment board, etc).

Flags:
  --mode <id>          Batch mode id (required unless --resume is given)
  --subject <id>       Subject for subject-driven modes
  --theme <label>      Theme label for environment modes
  --asset <id>         Training asset reference
  --resume <id>        Resume an existing batch — re-runs only the failed or
                       missing slots, keeps the same batch_id, and inherits
                       mode/subject/theme/asset from the prior manifest.
  --project <name>     Project to operate on
  --dry-run            Prepare batch without submitting to ComfyUI
  --json               Output manifest as JSON`,

  'brief compile': `sdlab brief compile --workflow <id> [--subject <id>] --project <name> [--dry-run] [--json]

Compile a generation brief from project canon (constitution, lanes,
workflow profile).

Flags:
  --workflow <id>      Workflow profile id to compile against (required)
  --subject <id>       Subject id (required for subject-driven workflows)
  --project <name>     Project to operate on
  --dry-run            Compile without saving brief files
  --json               Output compiled brief as JSON`,

  'run generate': `sdlab run generate --brief <id> --project <name> [--dry-run]

Execute a compiled brief through ComfyUI.

Flags:
  --brief <id>         Brief id to execute (required)
  --project <name>     Project to operate on
  --dry-run            Plan without submitting to ComfyUI`,

  'critique': `sdlab critique --run <id> --project <name>

Critique a completed run. Writes a critique record alongside the run.

Flags:
  --run <id>           Run id to critique (required)
  --project <name>     Project to operate on
  --json               Emit critique as JSON on stdout`,

  'refine': `sdlab refine --run <id> --pick <file> --project <name>

Generate a refined next-pass brief based on a specific pick from a
prior run.

Flags:
  --run <id>           Source run id (required)
  --pick <file>        Picked output filename inside the run (required)
  --project <name>     Project to operate on`,

  'batch sheet': `sdlab batch sheet <batch-id> --project <name>

Re-render a batch's contact sheet from its manifest.

Positional:
  batch-id             Batch id to re-render

Flags:
  --project <name>     Project to operate on`,

  'select': `sdlab select [--run <id>|--batch <id>] --approve <files> --project <name>

Select approved outputs from a run or batch.

Flags:
  --run <id>           Source run id
  --batch <id>         Source batch id
  --approve <files>    Comma-separated output filenames to approve
  --project <name>     Project to operate on`,

  'curate': `sdlab curate <asset_id> <approved|rejected|borderline> <explanation> [--scores k:v,...] [--failures f1,f2] --project <name>

Record a judgment on a candidate and move it to the matching outputs
subdirectory.

Positional:
  asset_id             Candidate asset id
  status               approved | rejected | borderline
  explanation          Short reason (quoted)

Flags:
  --scores k:v,...     Per-dimension scores (e.g. silhouette:0.9,palette:0.8)
  --failures f1,f2     Named failure tags (comma-separated)
  --notes "…"          Optional free-form note
  --list               Print uncurated candidates and exit
  --dry-run            Preview without moving files
  --project <name>     Project to operate on`,

  'canon-bind': `sdlab canon-bind --project <name> [--dry-run] [--stats]

Bind approved records to constitution rules.

Flags:
  --project <name>     Project to operate on
  --dry-run            Preview rule bindings without writing records
  --stats              Print rule binding statistics`,

  'snapshot': `sdlab snapshot <create|list|show|diff> [args] --project <name>

Manage frozen dataset snapshots.

Subcommands:
  create               Create a new snapshot from approved records
  list                 List all snapshots (default subcommand)
  show <id>            Show snapshot details
  diff <a> <b>         Compare two snapshots

Flags:
  --profile <name>     Selection profile (create only)
  --project <name>     Project to operate on
  --dry-run            Preview snapshot contents without writing`,

  'split': `sdlab split <build|list|show|audit> [args] --project <name>

Manage train/val/test splits from a snapshot.

Subcommands:
  build                Build a split from a snapshot
  list                 List all splits
  show <id>            Show split details
  audit <id>           Audit a split for leakage and balance

Flags:
  --project <name>     Project to operate on`,

  'canon freeze': `sdlab canon freeze <entity_id> --project <name> --reason "<text>" [--status frozen|soft-advisory] [--watch <fields>] [--build <sha>] [--by <name>] [--json]

Stamp a freeze block on a canon entry. Requires a canon-build output to
witness against (the "locked_at_build" field). Writes both the entry
frontmatter AND canon-build/freeze-events.jsonl.

--reason is REQUIRED — the audit record depends on it.

Statuses:
  frozen         Regen refused outright; unfreeze ceremony required.
  soft-advisory  Refused by default; bypassable with --i-know + --reason.`,

  'canon unfreeze': `sdlab canon unfreeze <entity_id> --project <name> --reason "<text>" [--by <name>] [--json]

Lift a freeze back to status=auto. Preserves the freeze.overrides[] history
on the entry (append-only) and writes an "unfreeze" event.

--reason is REQUIRED — shipping studios (Sabotage, Supergiant, Pentiment)
most often regretted not capturing why an unfreeze happened.`,

  'canon freeze-status': `sdlab canon freeze-status <entity_id> --project <name> [--json]

Read-only glance at an entry's freeze state. Shows status, locked_at_build,
frozen_by, frozen_reason, watch_fields, overrides count, and event count.`,

  'canon drift': `sdlab canon drift --project <name> [--since <build_hash>] [--json]

Drift report. For every frozen or on-canon-change entry, computes the
current watch-field hash and compares against the hash stamped in the
latest canon-build manifest. Reports drifted entries and overrides since
a given build (default: since the latest clean build).`,

  'canon build': `sdlab canon build --project <name> [--full] [--no-cache] [--dry-run] [--only <id[,id...]>] [--json]

Build the three canonical projections from a project's canon entity store:
  - dataset.jsonl       (for training adapters)
  - prompts/<id>.j2     (Jinja2 templates for ComfyUI workflow invocation)
  - context/<id>.md     (narrative blocks for Role OS dispatch)

Reads canon-build/config.json under the project directory. Produces
<project>/canon-build/<canon_sha>/ and a content-addressable cache under
<project>/canon-build/.cache/.

Flags:
  --project <name>   Project to operate on (required)
  --full             Ignore cache hits; rebuild every entity
  --no-cache         Neither read nor write the cache this run
  --dry-run          Walk + resolve + plan; write nothing
  --only <ids>       Limit to specific entity ids (comma-separated)
  --json             Emit the result summary as JSON on stdout
  --quiet            Suppress the human-readable summary

Exit codes: 1 = user / config error; 2 = runtime error (context length cap, etc.).`,

  'export': `sdlab export <build|list> [args] --project <name>

Build and list self-contained export packages.

Subcommands:
  build                Build a new export package
  list                 List all export packages

Flags:
  --project <name>     Project to operate on`,

  'verify': `sdlab verify --project <name> [--record <id>] [--snapshot <id>] [--json]

Verify the full offline provenance chain for CC-BY-4.0 release:
  record (G5 owner + CC-BY-4.0) -> canon (G6 canon_sha + entry_sha256)
  -> model licence (G4 SPDX id + licence_url + date_read) -> run manifest (workflow sha).

Flags:
  --project <name>     Project to verify
  --record <id>        Verify a single record id
  --snapshot <id>      Verify all records in a snapshot
  --json               Emit machine-readable JSON report`,

  'checkpoint-eval': `sdlab checkpoint-eval --training-dir <dir> --run A=<dir> [--run B=<dir>] --prompts <config.yaml|json> --out <dir> [options]

Score seed-matched early-checkpoint sample trajectories (CSD top-k, content-only CLIP-T,
DINOv2 nearest-neighbour, DreamSim distance, and LoRA weight-space stable rank) on CPU
or Intel OpenVINO.

Flags:
  --training-dir <dir>        Training images directory (embedded once and cached under --out)
  --run NAME=DIR              Run sample directory (e.g. --run A=<dir> [--run B=<dir>])
  --steps <s1,s2,...>         Comma-separated checkpoint steps (e.g. 0,250,500,...)
  --prompts <path>            Trainer config.yaml or JSON with sample prompts and seed
  --prompts-b <path>          Optional separate config for run B
  --out <dir>                 Output directory (must be outside git-tracked paths for private data)
  --device <cpu|openvino>     Compute device (default: cpu; CUDA_VISIBLE_DEVICES="" always enforced)
  --checkpoint <path>         Optional LoRA .safetensors checkpoint(s) for weight-space stable rank
  --corridors <path>          Optional explicit path to corridors.md (defaults to <out>/corridors.md)`,

  'project migrate': `sdlab project migrate --project <name> [--dry-run]
       sdlab migrate --project <name> [--dry-run]

Normalize legacy curator-divergent record schemas into the standard
judgment block and fix candidate/approved asset_path links.

Flags:
  --project <name>     Project to migrate
  --dry-run            Preview migration changes without writing files`,

  'generate:identity': `sdlab generate:identity <packet-path> --project <name> [--dry-run] [--resume]

Generate named-subject identity images from an identity packet.

Positional:
  packet-path          Path to the identity packet JSON under the project

Flags:
  --project <name>     Project to operate on
  --anchor <path>      Optional reference anchor image path
  --dry-run            Preview work without contacting ComfyUI or writing files
  --resume             Skip shots already present on disk`,

  'generate:controlnet': `sdlab generate:controlnet --subject <id> --guide <path> --prompt <text> --project <name> [--dry-run]

Run ControlNet-guided structural generation through ComfyUI.

Flags:
  --subject <id>       Subject identifier
  --guide <path>       Guide image path relative to project root
  --prompt <text>      Prompt text (or use --prompt-file <path>)
  --project <name>     Project to operate on
  --dry-run            Preview without contacting ComfyUI or writing files`,

  'generate:ipadapter': `sdlab generate:ipadapter --subject <id> --ref <path> --prompt <text> --project <name> [--dry-run]

Run IP-Adapter reference-guided generation through ComfyUI.

Flags:
  --subject <id>       Subject identifier
  --ref <path>         Reference image path relative to project root
  --prompt <text>      Prompt text
  --project <name>     Project to operate on
  --dry-run            Preview without contacting ComfyUI or writing files`,

  'ingest': `sdlab ingest <dir> --project <name> [--wave <path>] [--dry-run] [--json]

Ingest externally-generated images as uncurated candidate records.

Positional:
  dir                  Directory containing external images to ingest

Flags:
  --project <name>     Project to operate on
  --wave <path>        Optional wave metadata file
  --dry-run            Preview without copying images or writing records
  --json               Emit report as JSON`,

  'sheet': `sdlab sheet [<dir>] --project <name> [--out <path>]

Render an HTML contact sheet over a directory of candidate images.

Positional:
  dir                  Directory of images (default: outputs/candidates)

Flags:
  --project <name>     Project to operate on
  --out <path>         Output HTML file path`,

  'measure': `sdlab measure <target> --project <name> [--anchors <path>] [--json]

Measure deterministic pixel statistics (palette, texture) on candidate images.

Positional:
  target               Image file or directory relative to project root

Flags:
  --project <name>     Project to operate on
  --anchors <path>     Optional anchor image/directory path
  --json               Emit measurements as JSON`,

  'compare': `sdlab compare --project <name> [options]

Record a pairwise A-vs-B visual comparison between candidates.

Flags:
  --project <name>     Project to operate on`,

  'painterly': `sdlab painterly --project <name> [--source <dir>] [--dry-run]

Apply post-processing painterly style pass via ComfyUI.

Flags:
  --project <name>     Project to operate on
  --source <dir>       Source directory relative to project root
  --dry-run            Preview without contacting ComfyUI or writing files`,

  'painterly:test': `sdlab painterly:test --project <name> [options]

Calibrate painterly denoise level on sample images via ComfyUI.

Flags:
  --project <name>     Project to operate on`,

  'eligibility': `sdlab eligibility [audit] --project <name>

Audit record training eligibility against project selection rules.

Flags:
  --project <name>     Project to operate on`,

  'card': `sdlab card [generate] --project <name> [--snapshot <id>] [--split <id>]

Generate dataset card (Markdown + JSON) summarizing provenance and splits.

Flags:
  --project <name>     Project to operate on
  --snapshot <id>      Snapshot id (defaults to latest)
  --split <id>         Split id (defaults to latest)`,

  'eval-pack': `sdlab eval-pack <build|list|show> [args] --project <name>

Build and inspect canon-aware evaluation packs (strictly isolated from train split).

Subcommands:
  build                Build a new eval pack from val/test split records
  list                 List all eval packs (default)
  show <eval-id>       Show eval pack details

Flags:
  --project <name>     Project to operate on
  --split <id>         Split id to isolate val/test partitions from
  --partitions <list>  Comma-separated eval partitions (subset of val,test)`,

  'training-profile': `sdlab training-profile <list|show> [id] --project <name>

Inspect training profiles configured for a project.

Subcommands:
  list                 List all training profiles (default)
  show <profile-id>    Show training profile details

Flags:
  --project <name>     Project to operate on`,

  'training-manifest': `sdlab training-manifest <create|validate|show|list> [args] --project <name>

Create, validate, and inspect reproducible training manifests.

Subcommands:
  create               Create a training manifest from an export + profile
  validate <id>        Validate manifest hashes and export checksums
  show <id>            Show manifest details
  list                 List all training manifests

Flags:
  --project <name>     Project to operate on`,

  'training-package': `sdlab training-package <build|show|list> [args] --project <name>

Build and inspect trainer-ready dataset packages.

Subcommands:
  build                Build a training package from a training manifest
  show <package-id>    Show training package details
  list                 List all training packages

Flags:
  --project <name>     Project to operate on
  --copy               Copy images instead of symlinking (required on Windows)`,

  'eval-run': `sdlab eval-run <create|score|show|list> [args] --project <name>

Manage and score evaluation runs against eval packs.

Subcommands:
  create               Create an eval run linked to a manifest and eval pack
  score <id>           Score model outputs (--outputs <path>)
  show <id>            Show eval run details
  list                 List all eval runs

Flags:
  --project <name>     Project to operate on`,

  'implementation-pack': `sdlab implementation-pack <build|show|list> [args] --project <name>

Build and inspect implementation example packs.

Subcommands:
  build                Build an implementation pack
  show <pack-id>       Show pack details
  list                 List all packs

Flags:
  --project <name>     Project to operate on`,

  'reingest': `sdlab reingest <generated|selected|audit> [args] --project <name>

Re-ingest generated or selected outputs back into project records.

Subcommands:
  generated            Re-ingest generated outputs (--source <dir> --manifest <id>)
  selected             Re-ingest selected outputs (--selection <id>)
  audit                Audit re-ingested record status

Flags:
  --project <name>     Project to operate on
  --dry-run            Preview without writing records`,

  'workflow list': `sdlab workflow list --project <name> [--json]

List workflow profiles available in the project.

Flags:
  --project <name>     Project to operate on
  --json               Output as JSON`,

  'workflow show': `sdlab workflow show <workflow-id> --project <name> [--json]

Show details of a workflow profile.

Positional:
  workflow-id          Workflow profile identifier

Flags:
  --project <name>     Project to operate on
  --json               Output as JSON`,

  'brief show': `sdlab brief show <brief-id> --project <name> [--json] [--md]

Show a compiled generation brief.

Positional:
  brief-id             Compiled brief identifier

Flags:
  --project <name>     Project to operate on
  --json               Output raw JSON
  --md                 Output rendered Markdown`,

  'run show': `sdlab run show [<run-id>] --project <name> [--json]

Show details for a run (or list runs when run-id is omitted).

Positional:
  run-id               Optional run identifier

Flags:
  --project <name>     Project to operate on
  --json               Output raw JSON`,

  'run list': `sdlab run list --project <name> [--json]

List all runs recorded in the project.

Flags:
  --project <name>     Project to operate on
  --json               Output raw JSON`,

  'critique show': `sdlab critique show --run <id> --project <name> [--json] [--md]

Display a saved critique report for a run.

Flags:
  --run <id>           Run ID (required)
  --project <name>     Project to operate on
  --json               Output raw JSON
  --md                 Output full Markdown`,

  'batch show': `sdlab batch show [<batch-id>] --project <name> [--json]

List batches or show details for a specific batch.

Positional:
  batch-id             Optional batch identifier

Flags:
  --project <name>     Project to operate on
  --json               Output raw JSON`,

  'selection show': `sdlab selection show [<selection-id>] --project <name> [--json]

List selections or show details for a specific selection.

Positional:
  selection-id         Optional selection identifier

Flags:
  --project <name>     Project to operate on
  --json               Output raw JSON`,

  'canon draft': `sdlab canon draft --project <name> [options]

Draft a new canon entry through the loopback Lane 2 authoring endpoint
(always written as status="draft" awaiting Director ratification).

Flags:
  --project <name>     Project to operate on`,

  'asset ingest': `sdlab asset ingest <dir> --project <name> [--dry-run] [--json]

Register a provenance-carrying asset export into a project. The export
directory must contain an asset-source.json manifest; ingest validates it
end to end (schema, path containment, encoding proofs against actual file
bytes, categorical palette proofs, the acceptance verdict) and refuses
loudly on any violation — nothing registers on a bad manifest.

Admitted renders land as uncurated candidate records (judgment: null,
provenance.source: "asset") with per-render gate measurements attached.
An ingest-receipt.json under assets/<asset-id>/ lists every written path.

Positional:
  dir                  Asset export directory (may live outside the
                       workspace — read-only source)

Flags:
  --project <name>     Project to register into
  --dry-run            Validate + run gates + report; write nothing
  --json               Emit the result as JSON on stdout

Contract reference: docs/asset-lane-design.md`,
};

// Short aliases share canonical help text.
HELP_TEXT['bind'] = HELP_TEXT['canon-bind'];
HELP_TEXT['migrate'] = HELP_TEXT['project migrate'];

function printCommandHelp(key) {
  const text = HELP_TEXT[key];
  if (text) {
    console.log(text);
    return true;
  }
  // Safety fallback: --help/-h MUST NEVER fall through to executing a live script.
  console.log(`Usage: sdlab ${key} [options]\n\nRun "sdlab --help" for all commands and global flags.`);
  return true;
}

function printHelp() {
  console.log(`\x1b[1msdlab\x1b[0m — Style Dataset Lab CLI\n`);
  console.log('Usage: sdlab <command> [options]\n');
  console.log('Project:');
  console.log('  init <name>          Scaffold a new project from a domain template');
  console.log('  project doctor       Validate project config and structure');
  console.log('  project migrate      Migrate record schemas');
  console.log('  verify               Verify full provenance chain (record -> canon -> licence -> run)');
  console.log('');
  console.log('Pipeline:');
  console.log('  generate             Generate candidates from a prompt pack');
  console.log('  generate:identity    Generate named-subject identity images');
  console.log('  generate:controlnet  ControlNet-guided structural generation');
  console.log('  generate:ipadapter   IP-Adapter reference-guided generation');
  console.log('  ingest <dir>         Ingest externally-generated images as candidates');
  console.log('  curate               Move candidate to approved/rejected/borderline');
  console.log('  sheet [<dir>]        Render an HTML contact sheet for visual review');
  console.log('  measure <target>     Measure candidate pixels (palette, texture)');
  console.log('  compare              Record pairwise A-vs-B comparison');
  console.log('  canon-bind           Bind approved records to constitution rules');
  console.log('                       ("bind" is a short alias for canon-bind)');
  console.log('  painterly            Post-processing painterly style pass');
  console.log('  painterly:test       Calibrate painterly denoise level on sample images');
  console.log('');
  console.log('Asset lane:');
  console.log('  asset ingest <dir>   Register a provenance-carrying asset export (asset-source.json)');
  console.log('');
  console.log('Canon:');
  console.log('  canon build            Build dataset.jsonl + prompts/*.j2 + context/*.md from canon entries');
  console.log('  canon freeze <id>      Stamp a freeze block on an entry (--reason required)');
  console.log('  canon unfreeze <id>    Lift a freeze back to status=auto (--reason required)');
  console.log('  canon freeze-status <id> Glance at an entry\'s freeze state');
  console.log('  canon drift            Report drift on frozen entries + overrides since last build');
  console.log('');
  console.log('Dataset:');
  console.log('  snapshot create      Create a frozen dataset snapshot');
  console.log('  snapshot list        List all snapshots');
  console.log('  snapshot show <id>   Show snapshot details');
  console.log('  snapshot diff <a> <b> Compare two snapshots');
  console.log('  eligibility audit    Audit record training eligibility');
  console.log('  split build          Build train/val/test split from snapshot');
  console.log('  split list           List all splits');
  console.log('  split show <id>      Show split details');
  console.log('  split audit <id>     Audit split for leakage and balance');
  console.log('  card generate        Generate dataset card (markdown + JSON)');
  console.log('  export build         Build self-contained export package');
  console.log('  export list          List all export packages');
  console.log('  eval-pack build      Build canon-aware eval pack');
  console.log('  eval-pack list       List eval packs');
  console.log('  eval-pack show <id>  Show eval pack details');
  console.log('');
  console.log('Training:');
  console.log('  training-profile list              List training profiles');
  console.log('  training-profile show <id>         Show training profile');
  console.log('  training-manifest create            Create training manifest');
  console.log('  training-manifest validate <id>     Validate manifest integrity');
  console.log('  training-manifest show <id>         Show manifest details');
  console.log('  training-manifest list              List all manifests');
  console.log('  training-package build              Build trainer-ready package');
  console.log('  training-package show <id>          Show package details');
  console.log('  training-package list               List all packages');
  console.log('  eval-run create                    Create eval run');
  console.log('  eval-run score <id> --outputs <p>  Score against eval pack');
  console.log('  eval-run show <id>                 Show eval run details');
  console.log('  eval-run list                      List all eval runs');
  console.log('  checkpoint-eval                    Paired early-checkpoint metrics for style LoRAs');
  console.log('  implementation-pack build           Build implementation example pack');
  console.log('  implementation-pack show <id>       Show pack details');
  console.log('  implementation-pack list            List all packs');
  console.log('  reingest generated --source <dir> --manifest <id>  Re-ingest generated outputs');
  console.log('  reingest selected --selection <id> Re-ingest selected outputs as records');
  console.log('  reingest audit                     Audit re-ingested record status');
  console.log('');
  console.log('Production:');
  console.log('  workflow list                      List workflow profiles');
  console.log('  workflow show <id>                 Show workflow profile details');
  console.log('  brief compile                      Compile generation brief from project truth');
  console.log('  brief show <id>                    Show compiled brief');
  console.log('  run generate --brief <id>          Execute brief through ComfyUI');
  console.log('  run show <id>                      Show run details');
  console.log('  run list                           List all runs');
  console.log('  critique --run <id>                Critique a completed run');
  console.log('  critique show --run <id>           Show saved critique');
  console.log('  refine --run <id> --pick <file>    Generate refined next-pass brief');
  console.log('  batch generate --mode <id>         Execute a batch production mode');
  console.log('  batch show [batch-id]              List batches or show details');
  console.log('  batch sheet <batch-id>             Re-render batch sheet from manifest');
  console.log('  select --run <id> --approve <files> Select approved outputs from a run');
  console.log('  select --batch <id> --approve ...   Select approved outputs from a batch');
  console.log('  selection show [selection-id]       List selections or show details');
  console.log('  reingest selected --selection <id>  Re-ingest selected outputs as records');
  console.log('');
  console.log('Options:');
  console.log('  --project <name>     Project to operate on (no default — fallback to "star-freight" with warning)');
  console.log('  --game <name>        Deprecated alias for --project');
  console.log('  --debug              Show stack traces on error');
  console.log('  --verbose, -v        Verbose output');
  console.log('  --quiet, -q          Suppress non-essential output');
  console.log('  --log-level <level>  Set log level: quiet | normal | verbose | debug');
  console.log('  --dry-run            Preview changes without writing (where supported)');
  console.log('  --version, -V        Show CLI version');
  console.log('  --help, -h           Show this help (or per-command help with "sdlab <cmd> --help")');
  console.log('');
  console.log('Examples:');
  console.log('  sdlab init my-project --domain character-design');
  console.log('  sdlab generate --help');
  console.log('  sdlab snapshot create --project my-project');
  console.log('  sdlab split build --dry-run --project my-project');
  console.log('  sdlab training-package build --debug --project my-project');
}

// All top-level command tokens users can type (including two-word heads).
function allKnownCommands() {
  const oneWord = Object.keys(COMMANDS);
  // SDL-L8: 'canon' is a real two-word namespace (see CANON_COMMANDS / the
  // `namespaces` table in main()) but was missing from this list, so a typo
  // like "sdlab cannon build" had no candidate to suggest against — every
  // other namespace head got a "Did you mean ...?" hint, canon did not.
  const heads = ['project', 'workflow', 'brief', 'run', 'critique', 'refine', 'batch', 'select', 'selection', 'canon', 'asset'];
  return [...new Set([...oneWord, ...heads])];
}

function argvHasHelp(argv) {
  return argv.includes('--help') || argv.includes('-h');
}

const VALID_LOG_LEVELS = new Set(['quiet', 'normal', 'verbose', 'debug']);

function applyLogLevel(rawVal) {
  const val = String(rawVal || '').trim().toLowerCase();
  if (!VALID_LOG_LEVELS.has(val)) {
    throw inputError(
      'INPUT_INVALID_LOG_LEVEL',
      `Invalid --log-level value "${rawVal}".`,
      'Allowed values: quiet, normal, verbose, debug.'
    );
  }
  if (val === 'debug') {
    enableDebug();
    setLogLevel('verbose');
  } else {
    setLogLevel(val);
  }
}

/**
 * Extract and strip all documented global CLI flags from argv BEFORE command
 * routing and BEFORE passing remaining args to downstream scripts, so strict
 * parseArgs() parsers across all scripts never crash on global flags.
 */
function extractGlobalFlags(rawArgs) {
  const cleanArgs = [];
  let stopParsing = false;

  for (let i = 0; i < rawArgs.length; i++) {
    const arg = rawArgs[i];
    if (stopParsing) {
      cleanArgs.push(arg);
      continue;
    }
    if (arg === '--') {
      stopParsing = true;
      cleanArgs.push(arg);
      continue;
    }
    if (arg === '--debug') {
      enableDebug();
      continue;
    }
    if (arg === '--quiet' || arg === '-q') {
      setLogLevel('quiet');
      continue;
    }
    if (arg === '--verbose' || arg === '-v') {
      setLogLevel('verbose');
      continue;
    }
    if (arg.startsWith('--log-level=')) {
      applyLogLevel(arg.slice('--log-level='.length));
      continue;
    }
    if (arg === '--log-level') {
      const next = rawArgs[i + 1];
      if (next === undefined || next.startsWith('-')) {
        throw inputError(
          'INPUT_MISSING_VALUE',
          'Flag --log-level requires a value.',
          'Allowed values: quiet, normal, verbose, debug.'
        );
      }
      applyLogLevel(next);
      i++;
      continue;
    }
    cleanArgs.push(arg);
  }

  return cleanArgs;
}

// ─── Signal + fatal-error handlers ────────────────────────────────────

function installProcessHandlers() {
  const onSignal = (sig) => {
    const code = sig === 'SIGINT' ? 130 : 143;
    process.stderr.write(`\n\x1b[31m✗ Interrupted by ${sig}. Partial output may exist.\x1b[0m\n`);
    process.exit(code);
  };
  process.on('SIGINT', () => onSignal('SIGINT'));
  process.on('SIGTERM', () => onSignal('SIGTERM'));

  process.on('uncaughtException', (err) => {
    handleCliError(err);
    // handleCliError exits, but guard anyway.
    process.exit(2);
  });
  process.on('unhandledRejection', (reason) => {
    const err = reason instanceof Error ? reason : new Error(String(reason));
    handleCliError(err);
    process.exit(2);
  });
}

async function runScript(modulePath, commandLabel, commandArgs) {
  const wantsJson = commandArgs.includes('--json');
  const restoreQuiet = getLogLevel() === 'quiet' && !wantsJson
    ? installQuietConsoleFilter()
    : null;
  verbose('cli', `dispatching ${commandLabel}${commandArgs.length ? ' ' + commandArgs.join(' ') : ''}`);
  try {
    const mod = await import(modulePath);
    await mod.run(commandArgs);
  } finally {
    if (restoreQuiet) restoreQuiet();
  }
}

async function main() {
  installProcessHandlers();

  const args = extractGlobalFlags(process.argv.slice(2));

  if (args.length === 0 || args[0] === '--help' || args[0] === '-h') {
    printHelp();
    process.exit(0);
  }

  if (args[0] === '--version' || args[0] === '-V') {
    console.log(getPackageVersion());
    process.exit(0);
  }

  let command = args[0];
  let commandArgs = args.slice(1);

  // ── Two-word dispatch tables and --help interception ──
  // For every two-word namespace, we check "cmd sub --help" first,
  // then the single-word "cmd --help", then fall through to dispatch.

  const twoWord = (head, table) => ({ head, table });
  const namespaces = [
    twoWord('project', PROJECT_COMMANDS),
    twoWord('workflow', WORKFLOW_COMMANDS),
    twoWord('brief', BRIEF_COMMANDS),
    twoWord('run', RUN_COMMANDS),
    twoWord('batch', BATCH_COMMANDS),
    twoWord('selection', SELECTION_COMMANDS),
    twoWord('canon', CANON_COMMANDS),
    twoWord('asset', ASSET_COMMANDS),
  ];

  // "project", "workflow", "brief", "run", "batch", "selection" two-word forms
  for (const { head, table } of namespaces) {
    if (command === head && args[1] && table[args[1]]) {
      commandArgs = args.slice(2);
      const twoWordKey = `${head} ${args[1]}`;
      if (argvHasHelp(commandArgs) && printCommandHelp(twoWordKey)) return;
      await runScript(table[args[1]], twoWordKey, commandArgs);
      return;
    }
  }

  // SDL-L2: a bare or invalid namespace verb ("sdlab workflow", "sdlab batch
  // bogus"). These heads only exist as two-word commands — falling through to
  // the generic COMMANDS[command] lookup below used to hand `command` itself
  // to findClosest() against a corpus that includes that same head, so the
  // suggester matched itself at distance 0 and printed "Unknown command:
  // workflow" / 'Did you mean "workflow"?' — a hint that echoes the very
  // thing the user just typed. List the real subcommands instead.
  for (const { head, table } of namespaces) {
    if (command === head) {
      const subs = Object.keys(table);
      if (!args[1] || args[1] === '--help' || args[1] === '-h') {
        console.log(`sdlab ${head} <${subs.join('|')}>\n`);
        console.log('Subcommands:');
        for (const s of subs) console.log(`  ${s}`);
        console.log(`\nRun "sdlab ${head} <subcommand> --help" for details.`);
        return;
      }
      const suggestion = findClosest(args[1], subs);
      const hint = suggestion
        ? `Did you mean "sdlab ${head} ${suggestion}"?`
        : `Try: ${subs.map(s => `sdlab ${head} ${s}`).join(', ')}`;
      throw inputError('INPUT_UNKNOWN_SUBCOMMAND', `Unknown ${head} subcommand: ${args[1]}`, hint);
    }
  }

  // "critique" — bare or "critique show"
  if (command === 'critique') {
    if (args[1] && CRITIQUE_COMMANDS[args[1]]) {
      commandArgs = args.slice(2);
      if (argvHasHelp(commandArgs) && printCommandHelp(`critique ${args[1]}`)) return;
      await runScript(CRITIQUE_COMMANDS[args[1]], `critique ${args[1]}`, commandArgs);
      return;
    }
    if (argvHasHelp(commandArgs) && printCommandHelp('critique')) return;
    await runScript('../scripts/critique.js', 'critique', commandArgs);
    return;
  }

  // "refine" — single command
  if (command === 'refine') {
    if (argvHasHelp(commandArgs) && printCommandHelp('refine')) return;
    await runScript('../scripts/refine.js', 'refine', commandArgs);
    return;
  }

  // "select" — single command
  if (command === 'select') {
    if (argvHasHelp(commandArgs) && printCommandHelp('select')) return;
    await runScript('../scripts/select.js', 'select', commandArgs);
    return;
  }

  const modulePath = COMMANDS[command];
  if (!modulePath) {
    const suggestion = findClosest(command, allKnownCommands());
    const hint = suggestion
      ? `Did you mean "${suggestion}"? (Run "sdlab --help" for all commands.)`
      : 'Run "sdlab --help" for available commands.';
    throw inputError('INPUT_UNKNOWN_COMMAND', `Unknown command: ${command}`, hint);
  }

  // Per-command --help for one-word commands
  if (argvHasHelp(commandArgs) && printCommandHelp(command)) return;

  await runScript(modulePath, command, commandArgs);
}

main().catch(handleCliError);
