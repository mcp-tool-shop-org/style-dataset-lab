<p align="center">
  <a href="README.md">English</a> | <a href="README.ja.md">日本語</a> | <a href="README.zh.md">中文</a> | <a href="README.es.md">Español</a> | <a href="README.fr.md">Français</a> | <a href="README.hi.md">हिन्दी</a> | <a href="README.it.md">Italiano</a> | <a href="README.pt-BR.md">Português (BR)</a>
</p>

<p align="center">
  <img src="https://raw.githubusercontent.com/mcp-tool-shop-org/brand/main/logos/style-dataset-lab/readme.png" width="400">
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/@mcptoolshop/style-dataset-lab"><img src="https://img.shields.io/npm/v/@mcptoolshop/style-dataset-lab" alt="npm"></a>
  <a href="https://github.com/mcp-tool-shop-org/style-dataset-lab/actions/workflows/ci.yml"><img src="https://github.com/mcp-tool-shop-org/style-dataset-lab/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="https://codecov.io/gh/mcp-tool-shop-org/style-dataset-lab"><img src="https://codecov.io/gh/mcp-tool-shop-org/style-dataset-lab/branch/main/graph/badge.svg" alt="codecov"></a>
  <a href="https://scorecard.dev/viewer/?uri=github.com/mcp-tool-shop-org/style-dataset-lab"><img src="https://api.scorecard.dev/projects/github.com/mcp-tool-shop-org/style-dataset-lab/badge" alt="OpenSSF Scorecard"></a>
  <a href="https://www.bestpractices.dev/en/projects/17831"><img src="https://www.bestpractices.dev/projects/17831/badge" alt="OpenSSF Best Practices"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue" alt="MIT License"></a>
</p>

Write your visual rules. Generate art. Judge every image against those rules. Ship the results as versioned, auditable training data — then put trained models to work in real production workflows and feed the best outputs back into your corpus.

Style Dataset Lab connects the thing you wrote down about your art style to the dataset you actually train from, and then closes the loop all the way through production. You define a constitution — silhouette rules, palette constraints, material language, whatever matters for your project. The pipeline generates candidates, scores them against those rules, and packages the approved work into reproducible datasets where every record explains why it was included.

Then the production workbench takes over: compile generation briefs from project truth, run them through ComfyUI, critique the outputs, batch-produce expression sheets and environment boards, select the best results, and re-ingest them as new candidates. The loop closes: produce, select, review, strengthen.

## The pipeline

```bash
# Write your canon. Scaffold the project.
sdlab init my-project --domain character-design

# Generate candidates via ComfyUI, then review them
sdlab generate inputs/prompts/wave1.json --project my-project
sdlab sheet outputs/candidates --project my-project   # HTML contact sheet to triage
sdlab curate <id> approved "Strong silhouette, correct faction palette"

# Already have images? Bring them in without generating anything
sdlab ingest ~/renders/wave1 --project my-project

# Measure what the pixels actually are — palette and texture, as numbers
sdlab measure outputs/candidates --project my-project

# Bind approved work to constitution rules
# (`sdlab bind` is a shorter alias for `canon-bind`)
sdlab canon-bind --project my-project

# Freeze a versioned dataset
sdlab snapshot create --project my-project
sdlab split build
sdlab export build

# Build a training package
sdlab training-manifest create --profile character-style-lora
sdlab training-package build

# Compile a production brief and run it
sdlab brief compile --workflow character-portrait-set --subject kael_maren
sdlab run generate --brief brief_2026-04-16_001

# Critique, refine, batch-produce
sdlab critique --run run_2026-04-16_001
sdlab refine --run run_2026-04-16_001 --pick 001.png
sdlab batch generate --mode expression-sheet --subject kael_maren

# Select the best outputs and bring them back
sdlab select --run run_2026-04-16_001 --approve 001.png,003.png
sdlab reingest selected --selection selection_2026-04-16_001
```

That last command is the point. Selected outputs come back through the same review process as everything else. The corpus grows and the rules hold.

## The asset lane — 3D exports as training data

`sdlab ingest` takes bare images on trust. `sdlab asset ingest` takes a **contract**.

When a 3D asset passes its acceptance gate, re-rendering it from N angles gives you a
turnaround that is view-consistent *by construction* — the property per-view diffusion
can't guarantee. The asset lane admits those exports as provenance-carrying training data:

```bash
# Validate an export's manifest end to end, run the gates, write nothing
sdlab asset ingest ~/exports/dragon_dense --project my-project --dry-run

# Register it: records, candidates, masks, channels, receipt
sdlab asset ingest ~/exports/dragon_dense --project my-project
```

The export directory carries an `asset-source.json` manifest (schema **1.3.0**) declaring
its channels, palette bands, gate thresholds, acceptance verdict, style register, how the
renders came to exist, and their generation provenance. sdlab proves every declaration
against the actual bytes and refuses the whole ingest on any violation — nothing registers
on a bad manifest.

**The seam:** sdlab supplies mechanism, the asset supplies semantics. sdlab never raycasts,
never renders, and never learns that a channel called "provenance" is special. It proves,
measures, registers and packages. What the numbers *mean* stays with the asset.

What the contract enforces:

| stage | what is proven |
|---|---|
| **schema** | shape, ids, well-formed palette bands, and an acceptance verdict that is literally `"accepted"` |
| **containment** | every referenced path resolves *inside* the export directory (it is untrusted input) and exists |
| **encoding** | a PNG's IHDR matches its declared encoding; an NPY header matches its declared dtype and shape. A manifest that "looks right" but disagrees with its bytes is the failure class this lane exists to stop |
| **categorical** | indexed PNGs prove PLTE ⊆ declared palette; `nearest`-filtered channels get an *exhaustive* pixel decode; categorical NPYs get an exhaustive value scan |
| **gates** | the palette gate runs per render, from the manifest's own bands and thresholds — a failing render is rejected loudly and reported, never quietly admitted |

Records land **uncurated** (`judgment: null`) with `provenance.source: "asset"`, carrying
the acceptance block verbatim, per-file hashes, camera and derived facing, the gate
measurements, the declared style register, and per-image generation frame + seed. They then
go through the same curation every other record does.

The ingest also reports what a manifest *didn't* declare — an unknown style register, a
missing `identity.subject_name`, absent generation provenance — as **notices** rather than
failures. They ride in the receipt and print at the CLI. A gap nobody is told about is a gap
nobody can close; and because a manifest can *declare* that its renders are deterministic
derivations with no seed of their own, the lane never reports a gap on an export that is
correct.

Full contract, the validation ladder, and the reasoning behind every field:
[docs/asset-lane-design.md](docs/asset-lane-design.md).

## Canon authoring

Before the dataset pipeline runs, the `sdlab canon *` namespace turns your project's canon entity store into the three projections training and production actually consume — and locks the entries that must not drift.

```bash
# Build three projections from the canon entity store:
#   dataset.jsonl  → training adapters
#   prompts/*.j2   → ComfyUI workflow invocation
#   context/*.md   → Role OS narrative dispatch
sdlab canon build --project my-project

# Freeze an entry so regeneration can't silently change it
sdlab canon freeze kael_maren --project my-project --reason "prologue portrait locked"

# Report drift on frozen entries since the last clean build
sdlab canon drift --project my-project
```

A local model can draft canon too, but it never decides it. `sdlab canon draft <class_id> --endpoint <url> --brief "<text>" --out <path>` asks a loopback-only, OpenAI-compatible server for a canon entry and prompts, and writes them with `status: "draft"`, `judgment: null` and the drafting model stamped on every output. A draft cannot be frozen until a person ratifies it: the freeze gate refuses any model-drafted entry without a human approval, a reason, and the hash of the exact draft that was approved.

`canon build` is content-addressable — its output is keyed by a `canon_sha` and cached, so an unchanged canon rebuilds instantly. `canon freeze` witnesses each freeze against a specific build and appends to a `freeze-events.jsonl` audit trail: `frozen` entries refuse regeneration outright, `soft-advisory` entries refuse by default (bypass with `--i-know`). `canon drift` recomputes every watched entry's hash and flags anything that moved since the last clean build.

Full workflow in the handbook: [Canon build](handbook/canon-build/), [Canon freeze](handbook/canon-freeze/), and [Two-LoRA stacking](handbook/two-lora-stacking/).

## What it produces

Seven dataset artifacts and a full production workbench. Each artifact links to its predecessors so you can trace any training record back to the rule that approved it.

| Artifact | What it is |
|----------|-----------|
| **Snapshot** | Frozen record selection with config fingerprint. Every inclusion has an explicit reason. |
| **Split** | Train/val/test partition where subject families never cross boundaries. |
| **Export package** | Self-contained dataset: manifest, metadata, images, splits, dataset card, checksums. |
| **Eval pack** | Canon-aware test tasks: lane coverage, forbidden drift, anchor/gold, subject continuity. |
| **Training package** | Trainer-ready layout via adapters (`diffusers-lora`, `generic-image-caption`). Same truth, different format. |
| **Eval scorecard** | Per-task pass/fail from scoring generated outputs against eval packs. |
| **Implementation pack** | Prompt examples, known failures, continuity tests, and re-ingest guidance. |

The production workbench adds:

| Surface | What it does |
|---------|-------------|
| **Compiled brief** | Deterministic generation instruction from workflow profile + project truth. |
| **Run** | Frozen execution artifact: brief + seeds + ComfyUI outputs + manifest. |
| **Critique** | Structured multi-dimension evaluation of run outputs against canon. |
| **Batch** | Coordinated multi-slot production (expression sheets, environment boards, silhouette packs). |
| **Selection** | Creative decision artifact: which outputs were chosen, why, and where they came from. |
| **Re-ingest** | Selected outputs return as candidate records with full generation provenance. |

## Why this exists

Training data is the highest-leverage artifact in any visual AI pipeline. But most training data is a folder of images with no history, no judgment trail, and no connection to the style rules it was supposed to follow.

Style Dataset Lab makes the connection explicit. Your constitution defines the rules. Your rubric defines the scoring dimensions. Your curation records the judgment. Your canon binding proves the connection. And your dataset carries all of that forward as structured, queryable, reproducible truth.

The practical result: when your LoRA drifts, you can ask *why*. When your next training round needs better data, you know exactly which records are near-misses and what single rule they failed. When a new team member asks what the project's visual language is, the answer isn't a Figma board — it's a searchable constitution with 1,182 graded examples.

## Proven in production

This isn't a demo pipeline. Two real style-LoRAs have shipped end-to-end through it — the same canon → curate → train → ship loop, at opposite ends of the curation spectrum.

- **[Tallow Fen](handbook/case-study-tallow-fen/)** (creature-design) — a from-scratch bestiary canon, **~34% approval** across 293 curated records (169 rejected — the gate rejects hard). Shipped `tallow_fen_style_v3.safetensors` @ 1.5 on `qwen-image`.
- **[Rustline](handbook/case-study-rustline/)** (concept-design) — dense, pre-formed canon, **~96% approval** across 180 records. Shipped `rustline_v3ckpt_1500.safetensors` @ 1.0 on `qwen-image`, reused downstream by a second project.

Same pipeline, two production profiles: the curation gate is real (it rejects hard on open subjects), and disciplined canon yields high acceptance.

## Five domains, real rules

Not placeholder templates. Each domain ships with production-grade constitution rules, lane definitions, scoring rubrics, and group vocabulary.

| Domain | Lanes | What gets judged |
|--------|-------|-----------------|
| **game-art** | character, environment, prop, UI, ship, interior, equipment | Silhouette at gameplay scale, faction read, wear and aging |
| **character-design** | portrait, full_body, turnaround, expression_sheet, action_pose | Proportions, costume logic, personality, gesture clarity |
| **creature-design** | concept, orthographic, detail_study, action, scale_reference, habitat | Anatomy, evolutionary logic, silhouette distinction |
| **architecture** | exterior, interior, streetscape, structural_detail, ruin, landscape | Structure, material consistency, perspective, era coherence |
| **vehicle-mech** | exterior, cockpit, component, schematic, silhouette_sheet, damage_variant | Mechanical logic, design language, access points, damage narrative |

## Project structure

Each project is self-contained. Five JSON config files define the rules; everything else is data.

```
projects/my-project/
  project.json           Identity + generation defaults
  constitution.json      Rules with rationale templates
  lanes.json             Subject lanes with detection patterns
  rubric.json            Scoring dimensions + thresholds
  terminology.json       Group vocabulary + detection order
  records/               Per-asset JSON (provenance + judgment + canon)
  snapshots/             Frozen dataset snapshots
  splits/                Train/val/test partitions
  exports/               Versioned export packages
  training/              Profiles, manifests, packages, eval runs, implementations
  workflows/             Workflow profiles + batch mode definitions
  briefs/                Compiled generation briefs
  runs/                  Execution artifacts (brief + outputs + manifest)
  batches/               Coordinated multi-slot productions
  selections/            Chosen outputs with reasons and provenance
  inbox/generated/       Re-ingested images awaiting review
```

## Trust properties

These are not aspirational. They are enforced.

- **Snapshots are immutable.** Config fingerprint (SHA-256) proves nothing changed. IDs are claimed atomically, so two concurrent runs cannot interleave into one directory.
- **Splits prevent leakage — and the check that says so is independent.** Subject families (by identity, lineage, or normalized ID stem) never cross partition boundaries, and a second check re-derives subject identity from scratch rather than re-reading the map the split itself used. A dataset card only claims "leakage: none (verified)" when both checks ran and passed; a split predating the second check says exactly that instead.
- **Manifests are frozen contracts.** Export hash + config fingerprint, and `validate` re-hashes every file `checksums.txt` lists — so replacing an image inside a finished export is caught, including for manifests created before that check existed.
- **Runs pin their exact graph.** Every generation records `comfy_workflow_sha` + model/LoRA content hashes + seed policy, so a wave is byte-for-byte replayable. The JS and Python runners are held to a byte-identical hash by a test that spawns both. Model hashing is opt-in (`--hash-models`) and never fabricated — an unresolvable file records `sha256: null` with a note.
- **No model verifies its own output.** Judgments record `judged_by_model` and `generator_model`; a warning fires if they are ever the same model.
- **A judgment says who made it.** `eligibility audit` distinguishes judgments a person wrote from judgments a bulk script minted, so a rationale that describes a category rather than an image cannot pass as curation.
- **Measurement is not verdict.** `sdlab measure` attaches numbers to a record. It never sets a judgment, a fit, or an approval — and where a measure is undefined for an image it records `null` rather than a plausible number.
- **A release can prove where every image came from.** `sdlab verify --project <name>` walks the chain offline for each record: the owner and licence on the record, the canon entry it was bound to (by hash), the licence of every model and LoRA that made it (SPDX id, licence URL, the date it was read, and the file hash), and the workflow hash in the run manifest. A missing link fails the check rather than passing it.
- **Adapters cannot mutate truth.** Different layout, same records. No additions, no removals, no reclassification.
- **Generated outputs re-enter through review.** No bypass. Curate and bind like everything else. Externally-generated images enter the same way via `sdlab ingest`, uncurated.
- **Failures are visible.** A missing record, an unplaceable image, or a caption that cannot be built stops an export or training package rather than quietly shrinking it.

## Star Freight

The repo includes a complete working example: 1,182 records, 5 factions, 7 lanes, 24 constitution rules, 892 approved assets, 2 training profiles. A gritty sci-fi RPG visual canon, fully curated.

```bash
git clone https://github.com/mcp-tool-shop-org/style-dataset-lab
cd style-dataset-lab
sdlab project doctor --project star-freight
sdlab snapshot create --project star-freight   # 839 eligible records
sdlab split build --project star-freight       # zero subject leakage
```

## Downstream formats

`sdlab` owns the dataset. Format conversion is handled by [`repo-dataset`](https://github.com/mcp-tool-shop-org/repo-dataset): TRL, LLaVA, Qwen2-VL, JSONL, Parquet, and more. `repo-dataset` renders; it never decides inclusion.

## Install

```bash
npm install -g @mcptoolshop/style-dataset-lab
```

Requires Node.js 20+ and [ComfyUI](https://github.com/comfyanonymous/ComfyUI) on localhost:8188 for generation.

### Try it without ComfyUI

You can explore the full non-generation surface — inspection, curation, snapshot, split, export — using the bundled Star Freight project without installing ComfyUI or downloading any SDXL weights.

```bash
# Scaffold a fresh project (no ComfyUI needed)
sdlab init test --domain game-art

# Run the canonical health check (no ComfyUI needed)
sdlab project doctor --project test

# Dry-run a snapshot against the bundled Star Freight corpus
sdlab snapshot create --dry-run --project star-freight
```

`sdlab project doctor` validates every project config (constitution, lanes, rubric, terminology) and reports eligibility without touching the GPU. Any command that mutates generated state accepts `--dry-run` to preview the effect first.

If you forget `--project`, the CLI falls back to the first project it finds under `projects/` and prints a warning — pass `--project` explicitly to silence it.

### Resuming an interrupted run

Long generation runs can be resumed without redoing completed work:

```bash
# Skip subjects whose record + image are already on disk.
# Seeds are preserved — resumed runs are bit-identical to fresh ones.
sdlab generate inputs/prompts/wave1.json --project my-project --resume

# Re-run only failed/missing slots in an existing batch.
# Inherits mode/subject/theme from the prior manifest.
sdlab batch generate --resume batch_2026-04-22_001 --project my-project
```

Both commands work because every slot writes its manifest entry atomically as it finishes — a crash mid-run never corrupts the partial state.

## Troubleshooting

Common failure modes and fixes:

**`ECONNREFUSED 127.0.0.1:8188` on any `sdlab generate` / `sdlab run generate` / `sdlab batch generate`**
ComfyUI isn't running. Start ComfyUI (`python main.py --listen 127.0.0.1 --port 8188`) and confirm with `curl http://127.0.0.1:8188/system_stats`. To point at a different host/port, set `COMFY_URL=http://host:port`.

**`missing checkpoint` / `LoRA weight not found`**
Your workflow profile names a model file that isn't in ComfyUI's `models/checkpoints/` or `models/loras/` folder. Open `projects/<project>/workflows/profiles/<profile>.json`, locate the `checkpoint` or `lora` field, and either download the referenced weight or swap it for one you already have. Re-run `sdlab project doctor --project <project>` to confirm the fix.

**`sdlab project doctor` errors**
Doctor prints `✗` lines (each with a `Hint:` giving the next action) and exits with a structured error code. Common codes:
- `INPUT_UNKNOWN_PROJECT` — the project directory doesn't exist under `projects/`. Check spelling or run `sdlab init <name>`.
- `INPUT_UNSAFE_PROJECT_NAME` — the project name contains path traversal segments (`..`, `/`, or `\`).
- `PROJECT_UNHEALTHY` — one or more config, schema, or record checks failed; inspect the `✗` lines above it.

**`No --project specified, falling back to <name>`**
A soft warning. Pass `--project <name>` explicitly to select the right project and silence the warning.

**Painterly / VRAM out-of-memory issues**
Lower the denoise strength, reduce batch size, or switch to a smaller checkpoint in your workflow profile.

**Reporting bugs**
File an issue at https://github.com/mcp-tool-shop-org/style-dataset-lab/issues with your `@mcptoolshop/style-dataset-lab` version (`npm ls -g @mcptoolshop/style-dataset-lab` or `package.json`), Node version (`node -v`), the full command, and the structured error output. A bug-report template prefills the fields.

## Security

Local by default. No telemetry, no analytics, and no external requests from the `sdlab` CLI: images stay on your GPU and filesystem, and `canon draft` refuses any endpoint that isn't loopback.

The one exception is opt-in. `scripts/colab/` holds launch kits for running a render or a LoRA training step on your own Google Colab account. They upload only the files you point them at, run under a spending cap read from your live Colab balance, and stop their own session on exit. These kits are **experimental**. They have completed real render and LoRA training windows on a Colab GPU, but their flags and records can still change. See [Colab lanes](https://mcp-tool-shop-org.github.io/style-dataset-lab/handbook/colab-lanes/) in the handbook.

## License

MIT

---

Built by <a href="https://mcp-tool-shop.github.io/">MCP Tool Shop</a>
