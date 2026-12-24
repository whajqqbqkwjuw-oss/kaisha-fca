'use strict';

/**
 * Runs every `test/*.test.js` file with Node's built-in test runner.
 *
 * The test set is derived from the filesystem instead of a hand-maintained list:
 * a test file that is added to `test/` runs in CI automatically, so a suite can
 * never look green while silently omitting files. The live integration test is
 * excluded unless `--integration` is passed, because it needs a real AppState.
 *
 * Usage:
 *   node scripts/run-tests.js                # offline suite
 *   node scripts/run-tests.js --integration  # include the live test (self-skips
 *                                            # when KAISHA_APPSTATE_JSON is unset)
 */

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const TEST_DIR = path.join(__dirname, '..', 'test');
const LIVE_TEST = 'integration.test.js';
const includeIntegration = process.argv.includes('--integration');

const files = fs
  .readdirSync(TEST_DIR)
  .filter((name) => name.endsWith('.test.js'))
  .filter((name) => includeIntegration || name !== LIVE_TEST)
  .map((name) => path.join('test', name))
  .sort();

if (files.length === 0) {
  process.stderr.write('No test files found in test/\n');
  process.exit(1);
}

process.stdout.write(`Running ${files.length} test file(s)${includeIntegration ? ' (including live integration)' : ''}.\n`);

const result = spawnSync(process.execPath, ['--test', ...files], {
  stdio: 'inherit',
  cwd: path.join(__dirname, '..'),
});

if (result.error) {
  process.stderr.write(`Failed to start the test runner: ${result.error.message}\n`);
  process.exit(1);
}

process.exit(result.status === null ? 1 : result.status);
