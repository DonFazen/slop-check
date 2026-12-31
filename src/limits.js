// Compares a result with `maxScore`, `maxFindings`, `maxWarnings` and `failOn`, for the command line and the Node API.

import { SlopCheckError } from './git.js';
import { severityOf } from './report.js';

const SEVERITY_RANK = { low: 1, medium: 2, high: 3 };

// `name` is what the caller typed, `--max-score` or `maxScore`, so the message points at it.
export function requireMaxScore(value, name) {
  if (!Number.isInteger(value) || value < 0 || value > 100) {
    throw new SlopCheckError(`${name} must be a whole number from 0 to 100`);
  }
  return value;
}

// For `maxFindings` and `maxWarnings`.
export function requireMaxCount(value, name) {
  if (!Number.isInteger(value) || value < 0) {
    throw new SlopCheckError(`${name} must be a whole number, 0 or more`);
  }
  return value;
}

export function parseFailOn(value, name) {
  const level = typeof value === 'string' ? value.trim().toLowerCase() : '';
  // `in` also finds inherited keys, so `--fail-on constructor` used a function as the
  // threshold and the run always passed (codex P2 on #200).
  if (!Object.hasOwn(SEVERITY_RANK, level)) {
    throw new SlopCheckError(`${name} must be high, medium or low`);
  }
  return level;
}

// The worst finding in the run, or null when nothing was flagged.
function worstSeverity(findings) {
  let worst = null;
  for (const finding of findings) {
    if (finding.level === 'warn') continue;
    const level = severityOf(finding);
    if (worst === null || SEVERITY_RANK[level] > SEVERITY_RANK[worst]) {
      worst = level;
    }
  }
  return worst;
}

export function checkLimits(result, { maxScore, maxFindings = null, maxWarnings = null, failOn, failOnUnusedIgnores = false }) {
  const worst = worstSeverity(result.findings);
  const failOnHit = failOn !== null && worst !== null && SEVERITY_RANK[worst] >= SEVERITY_RANK[failOn];
  const scoreLimitHit = maxScore !== null && result.score > maxScore;
  // The baseline and `slop-check-ignore` markers already took their findings out of the result.
  const counted = result.findings.filter((finding) => finding.level !== 'warn').length;
  const warningCount = result.findings.length - counted;
  const findingsLimitHit = maxFindings !== null && counted > maxFindings;
  const warningsLimitHit = maxWarnings !== null && warningCount > maxWarnings;
  const unusedIgnoresHit = failOnUnusedIgnores && (result.unusedIgnores?.length ?? 0) > 0;
  return {
    worst,
    failOnHit,
    scoreLimitHit,
    counted,
    warningCount,
    findingsLimitHit,
    warningsLimitHit,
    unusedIgnoresHit,
    passed: !scoreLimitHit && !findingsLimitHit && !warningsLimitHit && !failOnHit && !unusedIgnoresHit,
  };
}
