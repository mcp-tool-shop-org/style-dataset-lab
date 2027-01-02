# AGENTS.md — Local Verification Parity for style-dataset-lab

This file documents the exact commands to run locally so your branch matches `.github/workflows/ci.yml` before pushing.

## Requirements

- **Node.js `>= 20`** (CI tests Node `20`, `22`, and `24`; coverage and Atlas run on Node `22`).
- **Python `3.12+`** (CI tests Python `3.12`, `3.13`, and `3.14` with `pytest`, `pytest-cov`, `pillow`, `numpy`, `scipy`).
- **CPU-only tests:** Never require an NVIDIA GPU for tests. Always set `CUDA_VISIBLE_DEVICES=""` when running Python evaluation tests.

## Core Parity Commands

```bash
# 1. Clean dependency install (matches CI)
npm ci --ignore-scripts

# 2. Dependency vulnerability audits
npm audit --audit-level=high
npm audit --audit-level=high --prefix site

# 3. Smoke checks
npm run verify
node bin/sdlab.js snapshot create --dry-run --project star-freight
node bin/sdlab.js eligibility audit --project star-freight
node bin/sdlab.js training-profile list --project star-freight

# 4. JavaScript test suite + >= 90% lib/ line coverage gate
npm run coverage

# 5. Python test suite + >= 90% coverage gate (CPU-only)
CUDA_VISIBLE_DEVICES="" pytest tests/colab tests/checkpoint_eval \
  --cov=scripts/colab \
  --cov=scripts/checkpoint-eval \
  --cov-report=term-missing \
  --cov-fail-under=90

# 6. Atlas structural integrity check (Node 22+)
npm_config_ignore_scripts=true npx --yes @dogfood-lab/atlas@1.28.0 check

# 7. Docs site build check (optional when touching site/)
npm --prefix site ci --ignore-scripts
npm --prefix site run build
```

## Guardrails

- **Colab lockfiles (`scripts/colab/locks/*.lock`):** Never hand-edit `.lock` files. CI runs `scripts/colab/preflight_resolve.sh` with pinned `uv==0.13.5` and verifies byte-for-byte determinism against `scripts/colab/vm_job.sh` SHA pins.
- **No GPU / external network in tests:** All unit tests run offline against loopback mocks or synthetic fixtures.
- **Clean artifacts before commit:** Never commit `coverage/`, `junit.xml`, `.coverage`, `site/dist/`, or `node_modules/`.
