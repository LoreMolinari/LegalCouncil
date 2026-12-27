#!/usr/bin/env node
/**
 * CI suite summary for the core and GUI validation jobs.
 *
 * Renders a markdown section with the numbers of a vitest run - test files,
 * tests, passed/failed/skipped, the wall time measured by the workflow step and
 * the size-budget check result - and appends it to $GITHUB_STEP_SUMMARY. Outside
 * CI (or with that variable unset) the section is printed to stdout instead, so
 * the script is safe to run locally.
 *
 * Usage:
 *   node scripts/ci-summary.mjs --label <name> [options]
 *
 * Options:
 *   --label <text>            Name in the heading. Defaults to "suite".
 *   --report <file>           vitest JSON report (--reporter=json --outputFile).
 *   --duration <seconds>      Wall time of the test step, measured in the workflow.
 *   --duration-file <file>    File holding the wall time in seconds; takes
 *                             precedence over --duration. The workflow writes it
 *                             even when the test step fails.
 *   --test-status <status>    Result of the test step (success/failure/cancelled/skipped).
 *   --budget-file <file>      Captured output of check-budgets.mjs.
 *   --budget-status <status>  Result of the budget-check step.
 *   --budget-note <text>      Shown when no budget file is given (for example in
 *                             the gui job, where the budget check does not run).
 *   --out <file>              Also write the section to this file (CI uploads it
 *                             as an artifact).
 *
 * The script always exits 0: a broken reporter must not turn a green run red or
 * mask the exit code of the step that actually ran the suite.
 *
 * Report shape: both the core package and the gui run vitest 5 and
 * emit the same jest-style report consumed here (top-level counters plus
 * testResults[].assertionResults[]). Counts are derived from the per-assertion
 * statuses when they are present - that is the source of truth, and the core
 * report's `numTotalTestSuites` is a suite count, not a file count - and fall
 * back to the top-level counters otherwise. "Skipped" folds in pending, todo and
 * disabled tests: everything that did not run.
 */

import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';

function parseArgs(argv) {
  const options = {};
  const names = new Set([
    'label',
    'report',
    'duration',
    'duration-file',
    'test-status',
    'budget-file',
    'budget-status',
    'budget-note',
    'out',
  ]);
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (!arg.startsWith('--')) continue;
    let name = arg.slice(2);
    let value;
    const equals = name.indexOf('=');
    if (equals !== -1) {
      value = name.slice(equals + 1);
      name = name.slice(0, equals);
    } else {
      value = argv[index + 1];
      index += 1;
    }
    if (names.has(name)) options[name] = value;
    else console.error(`ci-summary: ignoring unknown option --${name}`);
  }
  return options;
}

function readText(file) {
  try {
    return readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}

/** Test counts for a vitest JSON report, or null when the file cannot be read. */
function readReport(file) {
  const text = file === undefined ? null : readText(file);
  if (text === null) return null;
  let report;
  try {
    report = JSON.parse(text);
  } catch {
    return { files: null, tests: null, passed: null, failed: null, skipped: null };
  }
  const results = Array.isArray(report.testResults) ? report.testResults : [];
  if (results.length === 0) {
    // No per-file detail (or a suite that collected nothing): use the counters.
    const passed = report.numPassedTests;
    const failed = report.numFailedTests;
    const skipped =
      (report.numPendingTests ?? 0) + (report.numTodoTests ?? 0) + (report.numDisabledTests ?? 0);
    return {
      files: results.length,
      tests: report.numTotalTests ?? null,
      passed: passed ?? null,
      failed: failed ?? null,
      skipped: Number.isFinite(skipped) && skipped > 0 ? skipped : 0,
    };
  }
  const counts = { passed: 0, failed: 0, skipped: 0 };
  for (const result of results) {
    for (const assertion of Array.isArray(result.assertionResults) ? result.assertionResults : []) {
      if (assertion.status === 'passed') counts.passed += 1;
      else if (assertion.status === 'failed') counts.failed += 1;
      else counts.skipped += 1;
    }
  }
  const tests = counts.passed + counts.failed + counts.skipped;
  return { files: results.length, tests, ...counts };
}

function readDuration(options) {
  const fromFile = options['duration-file'] ? readText(options['duration-file']) : null;
  const raw = fromFile !== null && fromFile.trim() !== '' ? fromFile : options.duration;
  if (typeof raw !== 'string' || raw.trim() === '') return null;
  const seconds = Number(raw);
  if (!Number.isFinite(seconds) || seconds < 0) return null;
  return seconds;
}

function formatDuration(seconds) {
  if (seconds === null) return 'n/a';
  const total = Math.round(seconds);
  if (total < 60) return `${total}s`;
  return `${Math.floor(total / 60)}m ${total % 60}s`;
}

function formatCount(value) {
  return value === null || value === undefined ? 'n/a' : String(value);
}

function renderSummary(options) {
  const label = options.label || 'suite';
  const report = readReport(options.report);
  const duration = readDuration(options);
  const lines = [];
  lines.push(`## Suite summary - ${label}`);
  lines.push('');
  lines.push('| Metric | Value |');
  lines.push('| --- | ---: |');
  lines.push(`| Test files | ${formatCount(report?.files)} |`);
  lines.push(`| Tests | ${formatCount(report?.tests)} |`);
  lines.push(`| Passed | ${formatCount(report?.passed)} |`);
  lines.push(`| Failed | ${formatCount(report?.failed)} |`);
  lines.push(`| Skipped | ${formatCount(report?.skipped)} |`);
  lines.push(`| Wall time | ${formatDuration(duration)} |`);
  lines.push(`| Test step | ${options['test-status'] || 'unknown'} |`);
  if (options.report && report === null) {
    lines.push('');
    lines.push(`_No JSON report found at \`${options.report}\`._`);
  }
  lines.push('');
  lines.push('### Budget check');
  lines.push('');
  const budget = options['budget-file'] ? readText(options['budget-file']) : null;
  const budgetStatus = options['budget-status'];
  if (budget !== null && budget.trim() !== '') {
    lines.push('```');
    lines.push(budget.trimEnd());
    lines.push('```');
    lines.push('');
  } else if (options['budget-note']) {
    lines.push(options['budget-note']);
    lines.push('');
  }
  if (budgetStatus) lines.push(`Budget step: **${budgetStatus}**`);
  else if (budget === null && !options['budget-note'])
    lines.push('Budget step: not reported in this job.');
  return `${lines.join('\n')}\n`;
}

function main(argv) {
  const options = parseArgs(argv);
  const markdown = renderSummary(options);
  if (options.out) {
    try {
      writeFileSync(options.out, markdown);
    } catch (error) {
      console.error(`ci-summary: could not write ${options.out}: ${error.message}`);
    }
  }
  const summaryFile = process.env.GITHUB_STEP_SUMMARY;
  if (summaryFile) {
    appendFileSync(summaryFile, markdown);
  } else {
    process.stdout.write(markdown);
  }
}

try {
  main(process.argv.slice(2));
} catch (error) {
  // Reporting must never fail the job: say what happened and move on.
  console.error(`ci-summary: ${error instanceof Error ? error.message : String(error)}`);
}
