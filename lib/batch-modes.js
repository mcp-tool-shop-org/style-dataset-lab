/**
 * Batch modes — load, validate, list batch production mode definitions.
 *
 * A batch mode is a production recipe above the single-brief level.
 * It defines what deliverable is being made, how many coordinated briefs
 * are needed, and how results should be assembled.
 */

import { join } from 'node:path';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { inputError } from './errors.js';

/**
 * Return the batch modes directory for a project.
 */
export function getBatchModesDir(projectRoot) {
  return join(projectRoot, 'workflows', 'batch-modes');
}

/**
 * List all batch modes for a project.
 *
 * B06: listWorkflowProfiles() (its structurally identical sibling in
 * workflow-profiles.js) already skips a malformed file per-entry via
 * try/catch. This function had no such guard, so one bad batch-mode file
 * threw an uncaught SyntaxError out of Array.prototype.map and hid EVERY
 * batch mode, not just the broken one.
 */
export function listBatchModes(projectRoot) {
  const dir = getBatchModesDir(projectRoot);
  if (!existsSync(dir)) return [];

  const modes = [];
  for (const f of readdirSync(dir).filter(f => f.endsWith('.json'))) {
    try {
      const data = JSON.parse(readFileSync(join(dir, f), 'utf-8'));
      modes.push({
        mode_id: data.mode_id,
        label: data.label,
        batch_type: data.batch_type,
        base_workflow_id: data.base_workflow_id,
        subject_mode: data.subject_mode || 'optional',
        slot_count: data.variant_plan?.length || 0,
      });
    } catch {
      // Skip malformed — matches listWorkflowProfiles' existing resilience.
    }
  }

  return modes.sort((a, b) => a.mode_id.localeCompare(b.mode_id));
}

/**
 * Load a batch mode by ID.
 */
export function getBatchMode(projectRoot, modeId) {
  const dir = getBatchModesDir(projectRoot);
  const filePath = join(dir, `${modeId}.json`);

  if (!existsSync(filePath)) {
    throw inputError(
      'BATCH_MODE_NOT_FOUND',
      `Batch mode "${modeId}" not found`,
      `Check workflows/batch-modes/ or run: sdlab batch list`
    );
  }

  // B06: JSON.parse used to run unguarded here, so a malformed mode file
  // threw a raw, uncaught SyntaxError naming nothing. Wrapped in the same
  // structured-error pattern lib/config.js's loadJsonFile already uses.
  try {
    return JSON.parse(readFileSync(filePath, 'utf-8'));
  } catch (err) {
    throw inputError(
      'INPUT_INVALID_JSON',
      `Failed to parse ${filePath}: ${err.message}`,
      'Check the file for JSON syntax errors (trailing commas, unquoted keys, etc).'
    );
  }
}
