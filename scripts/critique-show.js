#!/usr/bin/env node

/**
 * critique-show.js — Display a saved critique report.
 *
 * Usage:
 *   sdlab critique show --project star-freight --run run_2026-04-15_001
 *   sdlab critique show --project star-freight --run run_2026-04-15_001 --json
 *   sdlab critique show --project star-freight --run run_2026-04-15_001 --md
 */

import { parseArgs, getProjectName } from '../lib/args.js';
import { getProjectRoot } from '../lib/paths.js';
import { loadCritique } from '../lib/critique-engine.js';
import { renderCritiqueMarkdown, renderCritiqueText } from '../lib/critique-render.js';
import { inputError } from '../lib/errors.js';

export async function run(argv = process.argv.slice(2)) {
  const { flags } = parseArgs(argv, {
    flags: {
      project: { type: 'string' },
      run: { type: 'string' },
      json: { type: 'boolean' },
      md: { type: 'boolean' },
    },
    deprecated: { game: 'project' },
  });

  if (!flags.run) {
    throw inputError(
      'INPUT_MISSING_ARGS',
      'Missing required flag: --run <id>.',
      'Usage: sdlab critique show --run <id> [--project <name>] [--json] [--md]'
    );
  }

  const projectName = flags.project || getProjectName(argv);
  const projectRoot = getProjectRoot(projectName);

  const report = loadCritique(projectRoot, flags.run);

  if (flags.json) {
    console.log(JSON.stringify(report, null, 2));
  } else if (flags.md) {
    console.log(renderCritiqueMarkdown(report));
  } else {
    console.log(renderCritiqueText(report));
  }
}
