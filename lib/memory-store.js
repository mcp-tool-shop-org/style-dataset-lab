/**
 * sdlab-native persistent memory store to offrig's schema (DESIGN-v3 §7, §12.1–§12.6).
 *
 * Two stores only:
 *   - Global:  <rootDir>/memory/global/entries.jsonl
 *   - Project: <rootDir>/projects/<project>/memory/entries.jsonl
 *
 * Precedence & safety rules:
 *   1. Lookup order: global active entries, then project active entries.
 *   2. Explicit override only: a project entry overriding or contradicting a
 *      global entry must set `overrides: <global_id>`, `reason`, and
 *      `approver: "human:director"`. Silent contradiction is refused.
 *   3. No cross-talk: loading a project's memory reads only global + that
 *      project's store. Any cross-project store request is refused.
 *   4. Promotion rule: promoting a project rule to global writes a reviewed
 *      `promotion` entry (`approver: "human:director"`, `reason`) and keeps
 *      the project entry intact.
 *   5. Proposed vs active: model-authored proposals (`author: "model:..."`)
 *      must start as `status: "proposed"` with `approver: null`; only an
 *      explicit human Director approval transitions them to `status: "active"`.
 *   6. Sealed holdout guard: refuses any memory proposal citing a sealed
 *      holdout record id.
 */

import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
  appendFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { canonicalize } from './freeze-stamp.js';
import { assertNoSelfVerification } from './canon-review-gate.js';
import { codedInputError as inputError } from './errors.js';
import { normalizeSha256, sha256Prefixed as sha256String } from './records.js';

export const MEMORY_SCOPES = Object.freeze(['global', 'project']);

export const MEMORY_KINDS = Object.freeze([
  'rule',
  'failure_example',
  'banned_token',
  'checklist',
  'promotion',
]);

export const MEMORY_STATUSES = Object.freeze([
  'proposed',
  'active',
  'superseded',
  'rejected',
]);

export const ALLOWED_VERDICTS = Object.freeze(['pass', 'fail', 'cannot_tell']);

export const ALLOWED_FAILURE_MODES = Object.freeze([
  'silhouette_drift',
  'palette_violation',
  'material_mismatch',
  'era_anachronism',
  'rigging_tangle',
  'perspective_violation',
  'lighting_glare',
  'anatomy_distortion',
  'text_watermark',
  'framing_crop',
]);

function validateProjectSlug(project) {
  if (
    !project ||
    typeof project !== 'string' ||
    project.includes('..') ||
    project.includes('/') ||
    project.includes('\\')
  ) {
    throw inputError(
      'MEMORY_CROSS_TALK_FORBIDDEN',
      `Invalid or unsafe project slug "${project}".`
    );
  }
  return project;
}

/**
 * Resolve the JSONL path for either the global memory store or a single project store.
 *
 * @param {string} rootDir
 * @param {'global'|'project'} scope
 * @param {string|null} [project]
 * @returns {string}
 */
export function getMemoryStorePath(rootDir, scope, project = null) {
  if (scope === 'global') {
    return join(rootDir, 'memory', 'global', 'entries.jsonl');
  }
  if (scope === 'project') {
    validateProjectSlug(project);
    return join(rootDir, 'projects', project, 'memory', 'entries.jsonl');
  }
  throw inputError('MEMORY_SCOPE_INVALID', `Unknown memory scope "${scope}".`);
}

const MAX_FILE_CACHE_ENTRIES = 256;
const storeEntriesCache = new Map();
const splitHoldoutFileCache = new Map();

function readStoreEntriesCached(storePath) {
  let st;
  try {
    st = statSync(storePath);
  } catch {
    storeEntriesCache.delete(storePath);
    return [];
  }
  const cached = storeEntriesCache.get(storePath);
  if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
    return cached.entries;
  }
  const entries = readFileSync(storePath, 'utf-8')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  if (storeEntriesCache.size >= MAX_FILE_CACHE_ENTRIES && !storeEntriesCache.has(storePath)) {
    storeEntriesCache.clear();
  }
  storeEntriesCache.set(storePath, { mtimeMs: st.mtimeMs, size: st.size, entries });
  return entries;
}

/**
 * Clear internal file caches (intended for tests or external reset).
 */
export function clearMemoryStoreCaches() {
  storeEntriesCache.clear();
  splitHoldoutFileCache.clear();
}

/**
 * Read all raw rows from a memory store file.
 *
 * @param {string} storePath
 * @returns {Array<Object>}
 */
export function readStoreEntries(storePath) {
  return readStoreEntriesCached(storePath).map((entry) => ({ ...entry }));
}

function writeStoreEntries(storePath, entries) {
  mkdirSync(dirname(storePath), { recursive: true });
  const body = entries.map((e) => JSON.stringify(e)).join('\n') + (entries.length ? '\n' : '');
  writeFileSync(storePath, body, 'utf-8');
  storeEntriesCache.delete(storePath);
}

function collectEntryStrings(value, prefix = '', out = []) {
  if (typeof value === 'string') {
    if (value.length > 0) out.push({ field: prefix || 'value', text: value });
    return out;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      collectEntryStrings(value[i], `${prefix}[${i}]`, out);
    }
    return out;
  }
  if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      collectEntryStrings(v, prefix ? `${prefix}.${k}` : k, out);
    }
  }
  return out;
}

function loadSealedHoldoutIdsFromConfig(configPath) {
  if (!existsSync(configPath)) {
    throw inputError(
      'MEMORY_HOLDOUT_CONFIG_MISSING',
      `Sealed holdout config file not found at "${configPath}".`
    );
  }
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(configPath, 'utf-8'));
  } catch (err) {
    throw inputError(
      'MEMORY_HOLDOUT_CONFIG_INVALID',
      `Sealed holdout config "${configPath}" is not valid JSON: ${err.message}`
    );
  }
  const ids = Array.isArray(parsed)
    ? parsed
    : (Array.isArray(parsed?.sealed_holdout_ids)
        ? parsed.sealed_holdout_ids
        : (Array.isArray(parsed?.holdout_ids) ? parsed.holdout_ids : null));
  if (!Array.isArray(ids)) {
    throw inputError(
      'MEMORY_HOLDOUT_CONFIG_INVALID',
      `Sealed holdout config "${configPath}" must be a JSON array or object containing "sealed_holdout_ids" / "holdout_ids".`
    );
  }
  return ids;
}

/**
 * Auto-discover holdout/evaluation record IDs from on-disk split partitions
 * (`projects/<project>/splits/<split_id>/val.jsonl` and `test.jsonl`) so project memory
 * writes cannot silently leak split holdout records even without a manually
 * authored `sealed-holdouts.json` file.
 *
 * @param {string} projectDir
 * @returns {string[]}
 */
export function discoverSplitHoldoutIds(projectDir) {
  const splitsDir = join(projectDir, 'splits');
  if (!existsSync(splitsDir)) return [];
  const ids = new Set();
  let dirs;
  try {
    dirs = readdirSync(splitsDir, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name)
      .sort();
  } catch {
    return [];
  }
  for (const splitName of dirs) {
    for (const part of ['val.jsonl', 'test.jsonl']) {
      const partPath = join(splitsDir, splitName, part);
      let st;
      try {
        st = statSync(partPath);
      } catch {
        splitHoldoutFileCache.delete(partPath);
        continue;
      }
      const cached = splitHoldoutFileCache.get(partPath);
      if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
        for (const id of cached.ids) ids.add(id);
        continue;
      }
      let raw;
      try {
        raw = readFileSync(partPath, 'utf-8');
      } catch (err) {
        throw inputError(
          'MEMORY_HOLDOUT_CONFIG_INVALID',
          `Split holdout partition "${partPath}" could not be read: ${err.message}`
        );
      }
      const partIds = [];
      for (const line of raw.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        let row;
        try {
          row = JSON.parse(trimmed);
        } catch (err) {
          throw inputError(
            'MEMORY_HOLDOUT_CONFIG_INVALID',
            `Split holdout partition "${partPath}" contains invalid JSON: ${err.message}`
          );
        }
        const recId = row?.record_id ?? row?.id;
        if (typeof recId === 'string' && recId.trim().length > 0) {
          const clean = recId.trim();
          partIds.push(clean);
          ids.add(clean);
        }
      }
      if (splitHoldoutFileCache.size >= MAX_FILE_CACHE_ENTRIES && !splitHoldoutFileCache.has(partPath)) {
        splitHoldoutFileCache.clear();
      }
      splitHoldoutFileCache.set(partPath, { mtimeMs: st.mtimeMs, size: st.size, ids: partIds });
    }
  }
  return [...ids];
}

/**
 * Enforce sealed holdout isolation across ALL string fields of a memory entry
 * (case-insensitive) and fail closed on missing/invalid holdout configuration (§12.6).
 *
 * @param {Object} entry
 * @param {Array<string>|undefined} sealedHoldoutIds
 * @param {{ requireSealedHoldouts?: boolean, holdoutConfigPath?: string|null }} [opts]
 */
export function checkSealedHoldoutCitations(entry, sealedHoldoutIds, opts = {}) {
  const { requireSealedHoldouts = false, holdoutConfigPath = null } = opts;

  let resolvedIds = sealedHoldoutIds;
  if (holdoutConfigPath) {
    const fileIds = loadSealedHoldoutIdsFromConfig(holdoutConfigPath);
    if (resolvedIds === undefined) {
      resolvedIds = fileIds;
    } else if (Array.isArray(resolvedIds)) {
      resolvedIds = [...resolvedIds, ...fileIds];
    }
  }

  if (resolvedIds !== undefined) {
    if (!Array.isArray(resolvedIds)) {
      throw inputError(
        'MEMORY_HOLDOUT_CONFIG_INVALID',
        'sealedHoldoutIds must be an array of non-empty holdout record IDs.'
      );
    }
    for (const item of resolvedIds) {
      if (typeof item !== 'string' || item.trim().length === 0) {
        throw inputError(
          'MEMORY_HOLDOUT_CONFIG_INVALID',
          'sealedHoldoutIds must contain only non-empty string holdout record IDs.'
        );
      }
    }
  }

  if (requireSealedHoldouts) {
    if (!Array.isArray(resolvedIds) || resolvedIds.length === 0) {
      throw inputError(
        'MEMORY_HOLDOUT_CONFIG_REQUIRED',
        'Sealed holdout configuration is required (non-empty sealedHoldoutIds or holdoutConfigPath) before writing memory entries.'
      );
    }
  }

  if (!Array.isArray(resolvedIds) || resolvedIds.length === 0) return;

  const lowerFields = collectEntryStrings(entry).map(({ field, text }) => ({
    field,
    lower: text.toLowerCase(),
  }));
  for (const rawHoldoutId of resolvedIds) {
    const holdoutLower = rawHoldoutId.trim().toLowerCase();
    for (const { field, lower } of lowerFields) {
      if (lower.includes(holdoutLower)) {
        throw inputError(
          'MEMORY_HOLDOUT_CITATION_FORBIDDEN',
          `Memory entry "${entry?.id || '<unknown>'}" cites sealed holdout record "${rawHoldoutId}" in field "${field}" (§12.6).`
        );
      }
    }
  }
}

/**
 * Append a validated memory entry to the global or project store (§12.2–§12.6).
 *
 * @param {Object} opts
 * @param {string} opts.rootDir
 * @param {Object} opts.entry
 * @param {Array<string>} [opts.sealedHoldoutIds]
 * @param {boolean} [opts.requireSealedHoldouts]
 * @param {string} [opts.holdoutConfigPath]
 * @returns {Object}
 */
export function appendMemoryEntry({
  rootDir,
  entry,
  sealedHoldoutIds = undefined,
  requireSealedHoldouts = false,
  holdoutConfigPath = null,
}) {
  if (!entry || typeof entry !== 'object') {
    throw inputError('MEMORY_ENTRY_INVALID', 'Memory entry must be an object.');
  }
  const {
    id,
    scope,
    project = null,
    kind,
    rule_key = null,
    status = 'proposed',
    statement,
    evidence_refs = [],
    author,
    author_model = null,
    drafted_by_model = null,
    approver = null,
    overrides = null,
    superseded_by = null,
    reason = null,
    promoted_from = null,
    created_at = new Date().toISOString(),
    approved_at = null,
  } = entry;

  if (!id || typeof id !== 'string') {
    throw inputError('MEMORY_ENTRY_INVALID', 'Memory entry requires a non-empty string "id".');
  }
  if (!MEMORY_SCOPES.includes(scope)) {
    throw inputError('MEMORY_SCOPE_INVALID', `Memory entry "${id}" has invalid scope "${scope}".`);
  }
  if (scope === 'global' && project !== null) {
    throw inputError('MEMORY_SCOPE_INVALID', `Global memory entry "${id}" must have project: null.`);
  }
  if (scope === 'project') {
    validateProjectSlug(project);
  }
  if (!MEMORY_KINDS.includes(kind)) {
    throw inputError('MEMORY_KIND_INVALID', `Memory entry "${id}" has invalid kind "${kind}".`);
  }
  if (!MEMORY_STATUSES.includes(status)) {
    throw inputError('MEMORY_STATUS_INVALID', `Memory entry "${id}" has invalid status "${status}".`);
  }
  if (!statement || typeof statement !== 'string' || !statement.trim()) {
    throw inputError('MEMORY_ENTRY_INVALID', `Memory entry "${id}" requires a non-empty statement.`);
  }
  if (!author || typeof author !== 'string') {
    throw inputError('MEMORY_ENTRY_INVALID', `Memory entry "${id}" requires an author.`);
  }

  // Sealed holdout citation guard (§12.6): check ALL fields case-insensitively,
  // auto-discovering both `sealed-holdouts.json` and on-disk split val/test
  // partitions (`projects/<project>/splits/*/{val,test}.jsonl`), and fail closed
  // if any holdout config is invalid or required.
  let effectiveHoldoutConfigPath = holdoutConfigPath;
  let effectiveHoldoutIds = sealedHoldoutIds;
  if (scope === 'project' && project && rootDir) {
    const projectDir = join(rootDir, 'projects', project);
    if (!effectiveHoldoutConfigPath) {
      const defaultHoldoutFile = join(projectDir, 'sealed-holdouts.json');
      if (existsSync(defaultHoldoutFile)) {
        effectiveHoldoutConfigPath = defaultHoldoutFile;
      }
    }
    const splitHoldoutIds = discoverSplitHoldoutIds(projectDir);
    if (splitHoldoutIds.length > 0) {
      if (effectiveHoldoutIds === undefined) {
        effectiveHoldoutIds = splitHoldoutIds;
      } else if (Array.isArray(effectiveHoldoutIds)) {
        effectiveHoldoutIds = [...new Set([...effectiveHoldoutIds, ...splitHoldoutIds])];
      }
    }
  }
  checkSealedHoldoutCitations(entry, effectiveHoldoutIds, {
    requireSealedHoldouts,
    holdoutConfigPath: effectiveHoldoutConfigPath,
  });

  const isModelAuthor =
    author.startsWith('model:') || Boolean(author_model) || Boolean(drafted_by_model);
  if (isModelAuthor && status !== 'proposed' && kind !== 'promotion') {
    throw inputError(
      'MEMORY_MODEL_ACTIVE_FORBIDDEN',
      `Model-authored memory entry "${id}" (${author}) must start as status "proposed", not "${status}" (§12.4).`
    );
  }

  if (status === 'active') {
    if (!approver || !String(approver).startsWith('human:')) {
      throw inputError(
        'MEMORY_APPROVER_REQUIRED',
        `Active memory entry "${id}" requires a human Director approver ("human:director").`
      );
    }
  }

  // Global vs project precedence and explicit-override checks (§12.3).
  // Only inspect the global store when a project entry actually declares an
  // override or a rule_key that could contradict an active global rule.
  if (scope === 'project' && (overrides || rule_key)) {
    const globalPath = getMemoryStorePath(rootDir, 'global', null);
    const globalEntries = readStoreEntriesCached(globalPath);
    const activeGlobalEntries = globalEntries.filter((e) => e.status === 'active');

    if (overrides) {
      const targetGlobal = activeGlobalEntries.find((g) => g.id === overrides);
      if (!targetGlobal) {
        throw inputError(
          'MEMORY_OVERRIDE_INVALID',
          `Project memory entry "${id}" overrides "${overrides}", which is not an active global entry.`
        );
      }
      if (!reason || typeof reason !== 'string' || !reason.trim()) {
        throw inputError(
          'MEMORY_OVERRIDE_INVALID',
          `Project memory entry "${id}" overriding global "${overrides}" requires a non-empty "reason".`
        );
      }
      if (!approver || !String(approver).startsWith('human:')) {
        throw inputError(
          'MEMORY_OVERRIDE_INVALID',
          `Project memory entry "${id}" overriding global "${overrides}" requires approver "human:director".`
        );
      }
    } else if (rule_key) {
      const conflictingGlobal = activeGlobalEntries.find(
        (g) => g.rule_key && g.rule_key === rule_key && g.statement !== statement
      );
      if (conflictingGlobal) {
        throw inputError(
          'MEMORY_SILENT_CONTRADICTION',
          `Project memory entry "${id}" contradicts active global rule "${conflictingGlobal.id}" on rule_key "${rule_key}" without setting overrides: "${conflictingGlobal.id}" (§12.3).`
        );
      }
    }
  }

  const resolvedDraftedByModel =
    drafted_by_model ||
    (typeof author_model === 'object' ? author_model?.name : author_model) ||
    (isModelAuthor ? author : null);

  const normalizedEntry = {
    id,
    scope,
    project: scope === 'global' ? null : project,
    kind,
    ...(rule_key ? { rule_key } : {}),
    status,
    statement: statement.trim(),
    evidence_refs: Array.isArray(evidence_refs) ? evidence_refs : [],
    author,
    ...(resolvedDraftedByModel ? { drafted_by_model: resolvedDraftedByModel } : {}),
    ...(author_model ? { author_model } : {}),
    approver: status === 'proposed' ? null : approver,
    overrides: overrides || null,
    superseded_by: superseded_by || null,
    ...(reason ? { reason } : {}),
    ...(promoted_from ? { promoted_from } : {}),
    created_at,
    approved_at: status === 'active' ? approved_at || created_at : null,
  };

  const storePath = getMemoryStorePath(rootDir, scope, project);
  mkdirSync(dirname(storePath), { recursive: true });
  appendFileSync(storePath, JSON.stringify(normalizedEntry) + '\n', 'utf-8');
  storeEntriesCache.delete(storePath);
  return normalizedEntry;
}

/**
 * Transition a `proposed` memory entry to `active` upon explicit Director review (§12.4).
 *
 * @param {Object} opts
 * @param {string} opts.rootDir
 * @param {'global'|'project'} opts.scope
 * @param {string|null} [opts.project]
 * @param {string} opts.id
 * @param {string} opts.approver
 * @param {string} [opts.reason]
 * @param {string} [opts.approvedAt]
 * @returns {Object}
 */
export function approveProposedMemoryEntry({
  rootDir,
  scope,
  project = null,
  id,
  approver,
  reason = null,
  approvedAt = new Date().toISOString(),
}) {
  if (!approver || !String(approver).startsWith('human:')) {
    throw inputError(
      'MEMORY_APPROVER_REQUIRED',
      `Only a human Director ("human:director") may approve proposed memory entry "${id}".`
    );
  }
  const storePath = getMemoryStorePath(rootDir, scope, project);
  const entries = readStoreEntries(storePath);
  const idx = entries.findIndex((e) => e.id === id);
  if (idx === -1) {
    throw inputError('MEMORY_ENTRY_NOT_FOUND', `Memory entry "${id}" not found in ${scope} store.`);
  }

  const updated = {
    ...entries[idx],
    status: 'active',
    approver,
    ...(reason ? { reason } : {}),
    approved_at: approvedAt,
  };
  entries[idx] = updated;
  writeStoreEntries(storePath, entries);
  return updated;
}

/**
 * Promote an active project memory entry to the global store with an explicit
 * `promotion` audit record, keeping the project entry intact (§12.3).
 *
 * @param {Object} opts
 * @param {string} opts.rootDir
 * @param {string} opts.sourceProject
 * @param {string} opts.sourceEntryId
 * @param {string} opts.newGlobalId
 * @param {string} opts.approver
 * @param {string} opts.reason
 * @param {string} [opts.createdAt]
 * @returns {Object}
 */
export function promoteProjectMemoryToGlobal({
  rootDir,
  sourceProject,
  sourceEntryId,
  newGlobalId,
  approver,
  reason,
  createdAt = new Date().toISOString(),
}) {
  if (!approver || !String(approver).startsWith('human:')) {
    throw inputError(
      'MEMORY_APPROVER_REQUIRED',
      'Promoting a project memory entry to global requires approver "human:director".'
    );
  }
  if (!reason || typeof reason !== 'string' || !reason.trim()) {
    throw inputError(
      'MEMORY_PROMOTION_REASON_REQUIRED',
      'Promoting a project memory entry to global requires a non-empty reason.'
    );
  }
  const projectPath = getMemoryStorePath(rootDir, 'project', sourceProject);
  const projectEntries = readStoreEntries(projectPath);
  const sourceEntry = projectEntries.find((e) => e.id === sourceEntryId && e.status === 'active');
  if (!sourceEntry) {
    throw inputError(
      'MEMORY_ENTRY_NOT_FOUND',
      `Active project memory entry "${sourceEntryId}" not found in project "${sourceProject}".`
    );
  }

  return appendMemoryEntry({
    rootDir,
    entry: {
      id: newGlobalId,
      scope: 'global',
      project: null,
      kind: 'promotion',
      rule_key: sourceEntry.rule_key || null,
      status: 'active',
      statement: sourceEntry.statement,
      evidence_refs: sourceEntry.evidence_refs,
      author: sourceEntry.author,
      ...(sourceEntry.drafted_by_model ? { drafted_by_model: sourceEntry.drafted_by_model } : {}),
      ...(sourceEntry.author_model ? { author_model: sourceEntry.author_model } : {}),
      approver,
      overrides: null,
      superseded_by: null,
      reason: reason.trim(),
      promoted_from: {
        project: sourceProject,
        entry_id: sourceEntryId,
      },
      created_at: createdAt,
      approved_at: createdAt,
    },
  });
}

/**
 * Compute canonical `sha256:<64hex>` over a list of active memory entries.
 *
 * @param {Array<Object>} activeEntries
 * @returns {string}
 */
export function computeStoreSha256(activeEntries) {
  const sorted = [...activeEntries].sort((a, b) => String(a.id).localeCompare(String(b.id)));
  return sha256String(canonicalize(sorted));
}

/**
 * Load effective active memory for a project (§12.3):
 *   1. Reads ONLY `memory/global/entries.jsonl` and `projects/<project>/memory/entries.jsonl` (no cross-talk).
 *   2. Filters to `status === "active"` (`proposed`, `superseded`, `rejected` never enter prompts).
 *   3. Applies explicit project `overrides` against global entries.
 *   4. Returns global active entries first, followed by project active entries.
 *
 * @param {Object} opts
 * @param {string} opts.rootDir
 * @param {string} opts.project
 * @param {Array<string>} [opts.extraProjectStores] — forbidden cross-project stores (throws if non-empty)
 * @returns {Object}
 */
export function loadEffectiveMemory({ rootDir, project, extraProjectStores = [] }) {
  validateProjectSlug(project);
  if (Array.isArray(extraProjectStores) && extraProjectStores.length > 0) {
    const illegal = extraProjectStores.filter((p) => p !== project);
    if (illegal.length > 0) {
      throw inputError(
        'MEMORY_CROSS_TALK_FORBIDDEN',
        `Cross-project memory load forbidden: project "${project}" attempted to read [${illegal.join(', ')}] (§12.3).`
      );
    }
  }

  const globalPath = getMemoryStorePath(rootDir, 'global', null);
  const projectPath = getMemoryStorePath(rootDir, 'project', project);

  const globalRaw = readStoreEntries(globalPath);
  const projectRaw = readStoreEntries(projectPath);

  const globalActiveAll = globalRaw.filter((e) => e.status === 'active' && !e.superseded_by);
  const projectActive = projectRaw.filter((e) => e.status === 'active' && !e.superseded_by);

  const overriddenGlobalIds = new Set(
    projectActive.map((e) => e.overrides).filter((id) => typeof id === 'string' && id.length > 0)
  );

  const effectiveGlobalActive = globalActiveAll.filter((g) => !overriddenGlobalIds.has(g.id));
  const activeEntries = [...effectiveGlobalActive, ...projectActive];

  return {
    project,
    memory_sha_global: computeStoreSha256(globalActiveAll),
    memory_sha_project: computeStoreSha256(projectActive),
    globalActive: globalActiveAll,
    projectActive,
    activeEntries,
  };
}

/**
 * Write `memory-snapshot.json` for a Lane 2 window (§7, §12.5).
 *
 * @param {Object} opts
 * @param {string} opts.rootDir
 * @param {string} opts.project
 * @param {string} opts.windowId
 * @param {string} opts.outPath
 * @param {string} [opts.createdAt]
 * @returns {Object}
 */
export function writeMemorySnapshot({
  rootDir,
  project,
  windowId,
  outPath,
  createdAt = new Date().toISOString(),
}) {
  const loaded = loadEffectiveMemory({ rootDir, project });
  const snapshot = {
    window_id: windowId,
    project,
    memory_sha_global: loaded.memory_sha_global,
    memory_sha_project: loaded.memory_sha_project,
    global_active_ids: loaded.globalActive.map((e) => e.id),
    project_active_ids: loaded.projectActive.map((e) => e.id),
    active_entries: loaded.activeEntries,
    created_at: createdAt,
  };
  if (outPath) {
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, JSON.stringify(snapshot, null, 2) + '\n', 'utf-8');
  }
  return snapshot;
}

/**
 * Diff two memory snapshots (`snapA` vs `snapB`) by active entry IDs and SHAs (§12.5).
 *
 * @param {Object} snapA
 * @param {Object} snapB
 * @returns {Object}
 */
export function diffMemorySnapshots(snapA, snapB) {
  const mapA = new Map((snapA.active_entries || []).map((e) => [e.id, e]));
  const mapB = new Map((snapB.active_entries || []).map((e) => [e.id, e]));

  const added = [];
  const removed = [];
  const changed = [];

  for (const [id, entryB] of mapB.entries()) {
    if (!mapA.has(id)) {
      added.push(id);
    } else if (canonicalize(mapA.get(id)) !== canonicalize(entryB)) {
      changed.push(id);
    }
  }
  for (const id of mapA.keys()) {
    if (!mapB.has(id)) {
      removed.push(id);
    }
  }

  return {
    globalChanged: snapA.memory_sha_global !== snapB.memory_sha_global,
    projectChanged: snapA.memory_sha_project !== snapB.memory_sha_project,
    added: added.sort(),
    removed: removed.sort(),
    changed: changed.sort(),
  };
}

/**
 * Append a structured vision verdict row to `verdicts.jsonl` carrying both
 * `memory_sha_global` and `memory_sha_project`, `canon_sha`, `verifier_model`,
 * `sampling`, `verdict`, and closed-list `failure_modes` (§7, §11.4, §12.5).
 *
 * @param {Object} opts
 * @returns {Object}
 */
export function recordVisionVerdict({
  verdictsPath,
  windowId,
  imageSha256,
  canonSha,
  memorySnapshot,
  verifierModel,
  authorModel = null,
  sampling = { temperature: 0, top_p: 1.0, seed: 0 },
  verdict,
  failureModes = [],
  allowedFailureModes = ALLOWED_FAILURE_MODES,
  notes = '',
  createdAt = new Date().toISOString(),
}) {
  const authorRaw = typeof authorModel === 'object' ? authorModel?.name : authorModel;
  if (typeof authorRaw !== 'string' || !authorRaw.trim()) {
    throw inputError(
      'VERDICT_AUTHOR_MODEL_REQUIRED',
      'recordVisionVerdict requires a non-empty authorModel so self-verification can be checked.'
    );
  }
  assertNoSelfVerification({
    authorModel,
    verifierModel,
    context: `verdict for ${imageSha256}`,
  });

  const normImageSha = normalizeSha256(imageSha256);
  const normCanonSha = normalizeSha256(canonSha);
  if (!normImageSha || !normCanonSha) {
    throw inputError('VERDICT_SHA_INVALID', 'recordVisionVerdict requires valid 64-hex imageSha256 and canonSha.');
  }
  if (!memorySnapshot?.memory_sha_global || !memorySnapshot?.memory_sha_project) {
    throw inputError(
      'VERDICT_MEMORY_SHA_MISSING',
      'recordVisionVerdict requires memorySnapshot with memory_sha_global and memory_sha_project.'
    );
  }
  if (!ALLOWED_VERDICTS.includes(verdict)) {
    throw inputError(
      'VERDICT_INVALID',
      `Verdict must be one of [${ALLOWED_VERDICTS.join(', ')}], got "${verdict}".`
    );
  }

  const allowedSet = new Set(allowedFailureModes);
  for (const mode of failureModes) {
    if (!allowedSet.has(mode)) {
      throw inputError(
        'VERDICT_FAILURE_MODE_INVALID',
        `Failure mode "${mode}" is not in the closed failure-mode list [${[...allowedSet].join(', ')}].`
      );
    }
  }

  if (!verifierModel?.name || !normalizeSha256(verifierModel?.digest) || verifierModel?.licence_id !== 'Apache-2.0') {
    throw inputError(
      'VERDICT_MODEL_PIN_INVALID',
      'verifierModel must include name, 64-hex digest, and licence_id: "Apache-2.0".'
    );
  }

  const row = {
    window_id: windowId,
    image_sha256: normImageSha,
    canon_sha: normCanonSha,
    memory_sha_global: memorySnapshot.memory_sha_global,
    memory_sha_project: memorySnapshot.memory_sha_project,
    verifier_model: {
      name: verifierModel.name,
      digest: normalizeSha256(verifierModel.digest),
      licence_id: verifierModel.licence_id,
    },
    sampling: {
      temperature: sampling.temperature ?? 0,
      top_p: sampling.top_p ?? 1.0,
      seed: sampling.seed ?? 0,
    },
    verdict,
    failure_modes: [...failureModes],
    notes: String(notes || ''),
    created_at: createdAt,
  };

  if (verdictsPath) {
    mkdirSync(dirname(verdictsPath), { recursive: true });
    appendFileSync(verdictsPath, JSON.stringify(row) + '\n', 'utf-8');
  }
  return row;
}
