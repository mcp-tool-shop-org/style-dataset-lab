# style-dataset-lab: how it works

Mapped at 2027-01-02 from commit c0c2369 by Atlas 1.28.0.

## What this is

13 parts, mostly JSON data (1793 files); code in JavaScript (256), Python (47), shell (8), Astro (5), CSS (2), HTML (2) and TypeScript (2). Work enters through 5 doors; CI and Publish each reach 4 parts, and CI is followed because a pull request goes through it. It publishes to npm. It deploys a site to GitHub Pages. People run sdlab.

## What changed since 2026-12-05 (4b53b12)

- CI's push trigger now also names `main`.
- CI now also runs tests/fuzz/ and tests/lib-dataset/holdout-and-eval-isolation.test.js.
- Deploy site to GitHub Pages now also starts on a pull request to main touching 2 paths.
- And 2 more changes to doors.
- bin/sdlab.js is now also read by tests/cli-scripts/cli-hardening.test.js, tests/cli-scripts/wave-g27-log-flags.test.js and tests/lib-pipeline/gg8-hardening.test.js.
- package.json is now also read by bin/sdlab.js.
- scripts/checkpoint-eval/ is now read by CONTRIBUTING.md.
- And 1 more new writer or reader of a place.
- In bin/sdlab.js, `main` gained a step, `inputError`, before `enableDebug`.
- In bin/sdlab.js, `main` gained a step, `enableDebug`, before `setLogLevel`.
- In bin/sdlab.js, `main` gained a step, `setLogLevel`, before `inputError`.
- And 7 more changes to the order of work.
- 13 files added and 109 changed content, across 7 parts.

## What comes in

1. **CI.** On a pull request; on a push to main touching 16 paths; or by hand. Runs bin/sdlab.js, scripts/colab/preflight_resolve.sh, tests/checkpoint_eval/ and 125 more.
2. **Publish.** When a release is published; or by hand. Runs bin/sdlab.js, tests/canon-star-freight/, tests/cli-scripts/ and 80 more.
3. **Deploy site to GitHub Pages.** On a pull request to main touching 2 paths; on a push to main touching 2 paths; or by hand. Runs site/astro.config.mjs and site/src/.
4. **OpenSSF Scorecard.** On a `branch_protection_rule` event; on a schedule (`23 1 * * 5`), Friday at 01:23 UTC; or by hand. Runs no file this map can see.
5. **sdlab** (a command people run). Runs bin/sdlab.js.

## What happens through CI

1. The workflow runs bin/sdlab.js in bin, scripts/colab/preflight_resolve.sh in scripts, and 126 files in tests.
   1. Inside bin/sdlab.js, `main` does, in order: `enableDebug` (lib), `setLogLevel`, `enableDebug` and `setLogLevel`.
   2. Or, when `!VALID_LOG_LEVELS.has(val)`, `main` does `inputError` (lib) instead.
   3. Or, when `next === undefined || next.startsWith('-')`, `main` does `inputError` (lib) instead.
   4. Or, for an entry of `namespaces` where `command === head && args[1] && table[args[1]]`, `main` does `log.js` (lib, 3 steps) instead.
   5. `main` returns early 2 more ways.
2. That reaches lib (81 files).
3. It uploads coverage to Codecov.

## Who reads the results

CI writes nothing this map can see.

## The other doors

**Publish** runs bin/sdlab.js, tests/canon-star-freight/, tests/cli-scripts/ and 80 more, reaches lib and scripts, and publishes to npm on a release event.

**Deploy site to GitHub Pages** runs site/astro.config.mjs and site/src/, and deploys the site on a push to main or by hand.

**OpenSSF Scorecard** runs no file this map can see and uploads a SARIF report to code scanning.

**sdlab** (a command people run) runs bin/sdlab.js and reaches lib and scripts.

## What breaks what

- **lib** is imported by 3 parts (bin, projects, scripts), and by 1 more only from tests; it sits on the path of 3 doors.
- **scripts** is imported by 1 part (bin), and by 1 more only from tests; it sits on the path of 3 doors.
- **bin** is imported by no other part and sits on the path of 3 doors.
- **tests** is imported by no other part and sits on the path of 2 doors.
- **projects/salt-road/records/** is written by projects and read by projects; a hand edit reaches every reader.
- **projects/salt-road/inputs/prompts/wave-v2.json** is written by projects and read by projects; a hand edit reaches every reader.

## What tends to change together

- **lib/asset-ingest.js** and **lib/asset-source.js** changed together in 4 of 6 commits, inside the lib part.
- **lib/export.js** and **lib/training-packages.js** changed together in 4 of 6 commits, inside the lib part.
- **scripts/colab/lane3_rung.py** and **tests/colab/test_lane3_gpu_rung.py** changed together in 8 of 16 commits, and the tests part imports the scripts part.
- **tests/colab/test_launch_guards.py** and **tests/colab/test_launch_lane1_stub.py** changed together in 7 of 14 commits.
- **tests/colab/test_gpu_rate_gate.py** and **tests/colab/test_host_ram_guard.py** changed together in 4 of 8 commits.

1 file changed together with its own test, as expected.

Confidence is low: fewer than 25 source files reach 10 revisions in the window.

Window: 180 days; a pair counts from 3 shared commits, since 5 source files reach 10 revisions; the floor rises to 10 when 25 do.

## What no test touches

Every code part is touched by at least one test.

bin is touched by tests only through a spawn: a test runs its files as a child process.

2 test files run in no workflow: projects/ai-eye-test/compositor/test_compositor.py and projects/ai-eye-test/compositor/test_phase2.py.

## Written but never read

- **projects/ai-eye-test/outputs/synthetic/phase2/apple_n*_s*.json** is written by projects/ai-eye-test/compositor/phase2_build.py and read by nothing else in this repository.
- **projects/ai-eye-test/outputs/synthetic/phase2/manifest.json** is written by projects/ai-eye-test/compositor/phase2_build.py and read by nothing else in this repository.
- **projects/ai-eye-test/outputs/synthetic/phase2_noshadow/apple_n*_s*.json** is written by projects/ai-eye-test/compositor/phase2_noshadow_build.py and read by nothing else in this repository.
- **projects/ai-eye-test/outputs/synthetic/phase2_noshadow/manifest.json** is written by projects/ai-eye-test/compositor/phase2_noshadow_build.py and read by nothing else in this repository.
- **projects/ai-eye-test/outputs/synthetic/phase2b/apple_n*_s*.json** is written by projects/ai-eye-test/compositor/phase2b_build.py and read by nothing else in this repository.
- **projects/ai-eye-test/outputs/synthetic/phase2b/manifest.json** is written by projects/ai-eye-test/compositor/phase2b_build.py and read by nothing else in this repository.
- **projects/salt-road/inbox/generated/set-v2-2026-07-30/receipts.jsonl** is written by projects/salt-road/inputs/prompts/wave-runner.py and read by nothing else in this repository.
- **projects/salt-road/inputs/control-guides/** is written by projects/salt-road/inputs/control-guides/blockouts.py and read by nothing else this map can name: projects/ai-eye-test/compositor/phase2.py reads `*.png` under a directory chosen at run time, which may include it.

And 2 more places.

## Helpers that look duplicated

No two parts export a helper that looks alike.

## Generated, never hand-edited

- **projects/ai-eye-test/outputs/synthetic/phase1/** is written by projects/ai-eye-test/compositor/compositor.py.
- **projects/ai-eye-test/outputs/synthetic/phase2/apple_n*_s*.json** is written by projects/ai-eye-test/compositor/phase2_build.py.
- **projects/ai-eye-test/outputs/synthetic/phase2/manifest.json** is written by projects/ai-eye-test/compositor/phase2_build.py.
- **projects/ai-eye-test/outputs/synthetic/phase2_noshadow/apple_n*_s*.json** is written by projects/ai-eye-test/compositor/phase2_noshadow_build.py.
- **projects/ai-eye-test/outputs/synthetic/phase2_noshadow/manifest.json** is written by projects/ai-eye-test/compositor/phase2_noshadow_build.py.
- **projects/ai-eye-test/outputs/synthetic/phase2b/apple_n*_s*.json** is written by projects/ai-eye-test/compositor/phase2b_build.py.
- **projects/ai-eye-test/outputs/synthetic/phase2b/manifest.json** is written by projects/ai-eye-test/compositor/phase2b_build.py.
- **projects/salt-road/inbox/generated/set-v2-2026-07-30/receipts.jsonl** is written by projects/salt-road/inputs/prompts/wave-runner.py.
- **projects/salt-road/inputs/control-guides/** is written by projects/salt-road/inputs/control-guides/blockouts.py.
- **projects/salt-road/inputs/prompts/curate-plan.json** is written by projects/salt-road/inputs/prompts/ingest-styleset-records.mjs.
- **projects/salt-road/inputs/prompts/wave-v2.json** is written by projects/salt-road/inputs/prompts/prompt-foundry.mjs.
- **projects/salt-road/outputs/style-set-v2-review.html** is written by projects/salt-road/inputs/prompts/build-review-page.mjs.
- **projects/salt-road/records/** is written by projects/salt-road/inputs/prompts/ingest-styleset-records.mjs, projects/salt-road/inputs/prompts/ingest-wave.mjs and projects/salt-road/inputs/prompts/populate-canon-subjects.mjs.

## Hand-authored

People write .github/, docs/, the repository root, site/ and workflows/. The data in runtime/, schemas/ and templates/ is written by no code this map names; 45 writes with paths built at run time may land here.

## Where to start

.github/workflows/ci.yml → bin/sdlab.js → lib/errors.js

Read those in order to follow one pull request end to end.

## What this map cannot see

- 4 imports could not be resolved: `lib/training-adapters.js` imports a path built at run time; `projects/salt-road/inputs/prompts/wave-runner.py` imports a path built at run time; `tests/cli-scripts/project-root-traversal.test.js` imports a path built at run time; and 1 more.
- 45 writes and 71 reads use paths built at run time and are not named here.
- 3 writes go to places this repository does not track, so they are not listed as generated.
- 148 writes and 323 reads go to a path their caller passes, not to this repository.
- 12 writes and 3 reads go to the directory the command is run in or a path their caller passes, not to this repository.
- 7 reads go to the directory the command is run in, not to this repository.
- 1 write and 2 reads go to a temporary directory, not to this repository.
- 12 commands are built at run time and not followed, 9 of them in tests.
- Statistics confidence is low: fewer than 25 source files reach 10 revisions in the window.

Regenerate with `npx --yes @dogfood-lab/atlas map`.
