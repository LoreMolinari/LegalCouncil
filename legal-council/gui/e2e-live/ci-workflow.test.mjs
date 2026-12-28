import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { load } from 'js-yaml';

const directory = dirname(fileURLToPath(import.meta.url));
const workflow = load(
  readFileSync(resolve(directory, '../../../.github/workflows/legal-council.yml'), 'utf8'),
);

test('live CI explicitly builds the core before running smoke and browser checks', () => {
  const steps = workflow.jobs['live-e2e'].steps;
  const commandIndex = (command) => steps.findIndex((step) => step.run === command);
  const install = commandIndex('npm ci');
  const build = commandIndex('npm run build');
  const smoke = commandIndex('npm run smoke:first-run');
  const browser = steps.findIndex((step) => step.run?.startsWith('npm run test:e2e:live --'));

  assert.ok(install >= 0, 'core dependencies must be installed');
  assert.ok(build > install, 'core build must explicitly follow installation');
  assert.ok(smoke > build, 'smoke must use the explicitly built CLI');
  assert.ok(browser > build, 'browser journey must use the explicitly built CLI');
});

test('the workflow token can only read repository contents', () => {
  assert.deepEqual(workflow.permissions, { contents: 'read' });
});

test('every action is pinned to a full commit SHA', () => {
  const uses = Object.values(workflow.jobs).flatMap((job) =>
    job.steps.filter((step) => step.uses).map((step) => step.uses),
  );
  assert.ok(uses.length > 0, 'the workflow uses actions');
  for (const ref of uses) assert.match(ref, /^[^@\s]+@[0-9a-f]{40}$/, `${ref} is not SHA-pinned`);
});

// No job pushes, so no checkout leaves the job token where install scripts and tests can read it.
test('every checkout drops the job token', () => {
  const checkouts = Object.values(workflow.jobs).flatMap((job) =>
    job.steps.filter((step) => step.uses?.startsWith('actions/checkout@')),
  );
  assert.ok(checkouts.length > 0, 'the workflow checks out the repository');
  for (const step of checkouts) assert.equal(step.with?.['persist-credentials'], false);
});

// npm before 11.16.0 ignores strict-allow-scripts and runs unreviewed install scripts. The
// version is exact so every CI run installs the same, reviewed npm.
function installsSafeNpm(step) {
  const match = /npm install -g npm@(\d+)\.(\d+)\.(\d+)\s*$/.exec(step.run ?? '');
  if (!match) return false;
  const [major, minor] = [Number(match[1]), Number(match[2])];
  return major > 11 || (major === 11 && minor >= 16);
}

test('every npm install step pins an exact npm version', () => {
  const installs = Object.values(workflow.jobs).flatMap((job) =>
    job.steps.filter((step) => /npm install -g npm@/.test(step.run ?? '')),
  );
  assert.ok(installs.length > 0, 'the workflow installs npm');
  for (const step of installs) {
    assert.match(step.run, /npm install -g npm@\d+\.\d+\.\d+\s*$/, `${step.run} is not exact`);
  }
});

test('every npm ci runs after an exact npm 11.16 or later is installed', () => {
  let checked = 0;
  for (const [name, job] of Object.entries(workflow.jobs)) {
    job.steps.forEach((step, index) => {
      if (!/\bnpm ci\b/.test(step.run ?? '')) return;
      checked += 1;
      assert.ok(
        job.steps.slice(0, index).some(installsSafeNpm),
        `${name}: "${step.run}" runs before npm >= 11.16 is installed`,
      );
    });
  }
  assert.ok(checked > 0, 'the workflow runs npm ci');
});
