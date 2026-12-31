// The Node API. Everything else in `src/` is internal and can change in any version.

import { statSync } from 'node:fs';
import { resolve } from 'node:path';
import { filterRules, loadConfig, loadConfigIfInRepo, loadNamedConfig } from './config.js';
import { findRepoRoot, SlopCheckError } from './git.js';
import { checkLimits, parseFailOn, requireMaxCount, requireMaxScore } from './limits.js';
import { jsonFields } from './report.js';
import { emptyRangeMessage, runCheck } from './run.js';

const MODES = ['branch', 'staged', 'all', 'stdin'];
const LISTS = ['paths', 'ignore', 'rules', 'skipRules'];
const OPTIONS = ['cwd', 'mode', 'base', 'diffText', 'config', ...LISTS, 'maxScore', 'maxFindings', 'maxWarnings', 'failOn'];

function validate(options) {
  if (options === null || typeof options !== 'object') {
    throw new SlopCheckError('options must be an object');
  }
  const unknown = Object.keys(options).find((name) => !OPTIONS.includes(name));
  if (unknown !== undefined) {
    throw new SlopCheckError(`unknown option "${unknown}". Use ${OPTIONS.join(', ')}.`);
  }
  const { cwd, mode = 'branch', base, paths, diffText, config } = options;
  if (cwd !== undefined && typeof cwd !== 'string') {
    throw new SlopCheckError('cwd must be a string');
  }
  if (!MODES.includes(mode)) {
    throw new SlopCheckError(`unknown mode "${mode}". Use ${MODES.join(', ')}.`);
  }
  if (base !== undefined && mode !== 'branch') {
    throw new SlopCheckError('base only works with mode "branch"');
  }
  if (base !== undefined && typeof base !== 'string') {
    throw new SlopCheckError('base must be a string');
  }
  if (base === '') {
    throw new SlopCheckError('base is empty. Pass a branch, or leave it out.');
  }
  if (config !== undefined && typeof config !== 'string') {
    throw new SlopCheckError('config must be a string');
  }
  for (const name of LISTS) {
    const list = options[name];
    if (list !== undefined && !(Array.isArray(list) && list.every((item) => typeof item === 'string'))) {
      throw new SlopCheckError(`${name} must be a list of strings`);
    }
  }
  if (paths?.includes('')) {
    throw new SlopCheckError('each path needs a file or folder');
  }
  if (mode === 'stdin' ? typeof diffText !== 'string' : diffText !== undefined) {
    throw new SlopCheckError('mode "stdin" needs diffText, and no other mode takes it');
  }
}

function resolveCwd(input) {
  const label = input ?? '.';
  const cwd = resolve(label);
  let stat;
  try {
    stat = statSync(cwd);
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') {
      throw new SlopCheckError(`cwd "${label}" is not a folder`, { cause: error });
    }
    throw error;
  }
  if (!stat.isDirectory()) {
    throw new SlopCheckError(`cwd "${label}" is not a folder`);
  }
  return cwd;
}

function configFor(file, mode, cwd) {
  if (file !== undefined) {
    return loadNamedConfig(file, cwd, 'config');
  }
  return mode === 'stdin' ? loadConfigIfInRepo(cwd) : loadConfig(findRepoRoot(cwd));
}

// The limits of the config, with the ones given as an option on top.
function limitsFor(options, config) {
  return {
    maxScore: options.maxScore === undefined ? config.maxScore : requireMaxScore(options.maxScore, 'maxScore'),
    maxFindings: options.maxFindings === undefined ? config.maxFindings : requireMaxCount(options.maxFindings, 'maxFindings'),
    maxWarnings: options.maxWarnings === undefined ? config.maxWarnings : requireMaxCount(options.maxWarnings, 'maxWarnings'),
    failOn: options.failOn === undefined ? config.failOn : parseFailOn(options.failOn, 'failOn'),
  };
}

function runWith(options) {
  const { mode = 'branch', base, paths, diffText, ignore = [] } = options;
  const cwd = resolveCwd(options.cwd);
  const config = configFor(options.config, mode, cwd);
  if (config.errors.length > 0) {
    throw new SlopCheckError(config.errors.join('. '));
  }
  config.ignore = [...config.ignore, ...ignore];
  filterRules(config, ['rules', 'skipRules'], options.rules, options.skipRules);
  const limits = limitsFor(options, config);
  const result = runCheck({
    cwd, mode, ref: base, config, diffText, paths, extraIgnores: ignore.length > 0, untracked: true, notebooks: true,
  });
  const warnings = [...config.warnings, ...(result.notebookWarnings || [])];
  if (result.baseMissing) {
    warnings.push('no base branch found, so only uncommitted changes were checked');
  }
  if (result.emptyRange) {
    warnings.push(emptyRangeMessage(result.emptyRange));
  }
  if (paths?.length > 0 && result.files === 0) {
    warnings.push('paths selected no files to check');
  }
  const { passed } = checkLimits(result, limits);
  return { ...jsonFields(result, { ...limits, passed }), warnings };
}

// Runs a check and returns the fields of `--json`, plus `warnings` with what the command line prints
// on stderr. It prints nothing and sets no exit code.
export function check(options = {}) {
  validate(options);
  try {
    return runWith(options);
  } catch (error) {
    // A file or folder that cannot be read. Anything else is a bug and keeps its own error.
    if (error.syscall) {
      throw new SlopCheckError(error.message, { cause: error });
    }
    throw error;
  }
}

export { SlopCheckError };
