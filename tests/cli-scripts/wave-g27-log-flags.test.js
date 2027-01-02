import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import {
  setLogLevel,
  getLogLevel,
  installQuietConsoleFilter,
  log,
  info,
  result,
  success,
} from '../../lib/log.js';

const BIN = join(import.meta.dirname, '..', '..', 'bin', 'sdlab.js');

test('installQuietConsoleFilter suppresses raw console.log chatter under quiet while preserving essential logger helpers', () => {
  const origLog = console.log;
  const captured = [];
  console.log = (...a) => captured.push(a.join(' '));
  const restore = installQuietConsoleFilter();
  try {
    setLogLevel('quiet');
    assert.equal(getLogLevel(), 'quiet');
    console.log('raw banner chatter');
    info('info chatter');
    log('essential log');
    result('artifact.png');
    success('all good');

    assert.deepEqual(captured, ['essential log', 'artifact.png', 'all good']);

    setLogLevel('normal');
    console.log('normal chatter');
    assert.equal(captured.at(-1), 'normal chatter');
  } finally {
    restore();
    setLogLevel('normal');
    console.log = origLog;
  }
});

test('sdlab --quiet suppresses script banner chatter while preserving doctor summary and --verbose emits dispatch details', () => {
  const quietDoctor = spawnSync(
    process.execPath,
    [BIN, '--quiet', 'project', 'doctor', '--project', 'star-freight'],
    { encoding: 'utf8', timeout: 15000 },
  );
  assert.equal(quietDoctor.status, 0, quietDoctor.stderr);
  const quietLines = quietDoctor.stdout.split(/\r?\n/).filter((l) => l.trim().length > 0);
  assert.equal(quietLines.length, 1, `Expected only summary line under --quiet, got:\n${quietDoctor.stdout}`);
  assert.match(quietLines[0], /HEALTHY/);

  const quietEligibility = spawnSync(
    process.execPath,
    [BIN, '--quiet', 'eligibility', 'audit', '--project', 'star-freight'],
    { encoding: 'utf8', timeout: 15000 },
  );
  assert.equal(quietEligibility.status, 0, quietEligibility.stderr);
  assert.equal(quietEligibility.stdout.trim(), '');

  const verboseDoctor = spawnSync(
    process.execPath,
    [BIN, '--verbose', 'project', 'doctor', '--project', 'star-freight'],
    { encoding: 'utf8', timeout: 15000 },
  );
  assert.equal(verboseDoctor.status, 0, verboseDoctor.stderr);
  assert.match(verboseDoctor.stdout, /\[cli\] dispatching project doctor/);
});
