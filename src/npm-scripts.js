// Checks literal `npm run <script>` commands in Markdown against applicable package.json manifests.

import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, join, relative, sep } from 'node:path';
import { git } from './git.js';

// Matches the 1 MiB source-file limit and 64 MiB batch window in src/git.js.
const MAX_MANIFEST_BYTES = 1024 * 1024;
const MAX_BATCH_BYTES = 64 * 1024 * 1024;
// Keeps each git argument list well under Windows command-line limits.
const GIT_PATH_CHUNK = 200;

const MISSING = { status: 'missing' };
const UNSAFE = { status: 'unsafe' };

// npm synthesizes `env` even when package.json omits it from scripts.
const BUILTIN_NPM_SCRIPTS = new Set(['env']);

const SHELL_OR_PLAIN_FENCES = new Set([
  '', 'sh', 'bash', 'zsh', 'shell', 'console', 'terminal', 'shellsession',
  'powershell', 'pwsh', 'ps1', 'cmd', 'bat', 'dos', 'fish', 'ksh', 'dash', 'ash',
  'text', 'txt', 'plain',
]);

const DISQUALIFYING_NPM_FLAGS = new Set([
  '-w', '-ws', '--workspace', '--workspaces', '--include-workspace-root',
  '-C', '--prefix', '-g', '--global', '--if-present',
  '-h', '--help', '-v', '--version', '-?',
]);
const DISQUALIFYING_NPM_PREFIXES = [
  '-w=', '-C=', '--workspace=', '--workspaces=', '--prefix=', '--if-present=',
];
const BENIGN_BOOL_NPM_FLAGS = new Set([
  '-s', '--silent', '-q', '--quiet', '-d', '-dd', '-ddd',
  '--verbose', '--silly', '--color', '--no-color',
  '--foreground-scripts', '--no-foreground-scripts',
]);
const BENIGN_VALUE_NPM_FLAGS = new Set([
  '--loglevel', '--script-shell', '--userconfig',
]);
const BENIGN_INLINE_NPM_FLAG = /^--(?:loglevel|script-shell|userconfig|color)=/;

const COMMAND_PREFIX_WORDS = new Set(['env', 'cross-env', 'sudo', 'time', 'command', 'then', 'do', 'else', '!']);
const ENV_ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;

// Ordinary English words that follow `npm run` in prose describing the subcommand itself.
const PROSE_STOPWORDS = new Set([
  'a', 'about', 'accepts', 'across', 'adds', 'after', 'against', 'allows', 'already', 'also',
  'always', 'an', 'and', 'are', 'args', 'argument', 'arguments', 'as', 'at', 'automatically',
  'be', 'because', 'been', 'before', 'behavior', 'behaviour', 'being', 'between', 'but', 'by',
  'can', 'command', 'commands', 'could', 'did', 'directly', 'do', 'documentation', 'does',
  'during', 'either', 'error', 'errors', 'even', 'executes', 'exits', 'expects', 'failed',
  'failing', 'fails', 'flag', 'flags', 'for', 'from', 'had', 'has', 'have', 'here', 'hook',
  'hooks', 'if', 'in', 'inside', 'instead', 'internally', 'into', 'is', 'it', 'its', 'just',
  'lets', 'lifecycle', 'lists', 'may', 'might', 'must', 'needs', 'neither', 'never', 'nor',
  'not', 'now', 'of', 'on', 'only', 'onto', 'option', 'options', 'or', 'output', 'outside',
  'over', 'passes', 'prints', 'requires', 'returns', 'running', 'runs', 'script', 'scripts',
  'sets', 'should', 'since', 'so', 'still', 'subcommand', 'supports', 'syntax', 'takes', 'than',
  'that', 'the', 'then', 'there', 'these', 'this', 'those', 'to', 'too', 'under', 'usage',
  'uses', 'was', 'were', 'when', 'where', 'while', 'will', 'with', 'within', 'without',
  'working', 'works', 'would', 'yet',
]);

// Matches the fence grammar in src/check.js so block boundaries agree with ignore markers.
const MARKDOWN_FENCE = /^(?:[\s>]|[-*+]\s|\d{1,9}[.)]\s)*(`{3,}|~{3,})(.*)$/;
const INDENTED_CODE = /^(?: {4}|\t)/;
const LIST_OR_QUOTE_PREFIX = /^\s*(?:>|[-*+]\s|\d{1,9}[.)]\s)/;
const SHELL_PROMPT = /^\s*(?:PS(?:\s+[^>\r\n]+)?>|\$|>|%)\s+/;

// Lowercase `cd`/`pushd` avoids matching prose acronyms like `CI/CD`.
const FOLDER_CHANGE_CMD = /(?:^|[\s`'"(;>&|])(?:(?:cd|pushd)\s+(?:["'][^"']+["']|[^\s;|&)`'"]+)|[Ss]et-[Ll]ocation\s+(?:["'][^"']+["']|[^\s;|&)`'"]+))/;
const BARE_CD_LINE = /^\s*(?:\$\s+)?cd(?:\s+#.*)?\s*$/;
const WORKING_DIR_LINE = /^\s*(?:-\s+)?working-directory\s*:/i;

const LITERAL_SCRIPT_NAME = /^[A-Za-z0-9][A-Za-z0-9:._-]*$/;

export function isChangelogFile(file) {
  const name = file.path.split('/').pop().toLowerCase();
  return /^changelog(?:\.|$)/.test(name);
}

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function physicalPath(path) {
  try {
    return realpathSync.native(path);
  } catch {
    return null;
  }
}

function isWithinRoot(realRoot, targetPath) {
  if (!realRoot || !targetPath) return false;
  const rel = relative(realRoot, targetPath);
  return rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

// Repo-relative directories from the file's own folder up through repository root ('').
function ancestorDirs(filePath) {
  if (typeof filePath !== 'string' || filePath === '' || filePath.includes('\0')
      || filePath.startsWith('/') || /^[A-Za-z]:/.test(filePath)) {
    return null;
  }
  const parts = filePath.split('/');
  if (parts.some((part) => part === '' || part === '.' || part === '..')) {
    return null;
  }
  const dirs = [];
  for (let i = parts.length - 1; i >= 0; i -= 1) {
    dirs.push(parts.slice(0, i).join('/'));
  }
  return dirs;
}

function manifestPathFor(dir) {
  return dir ? `${dir}/package.json` : 'package.json';
}

function parseManifestBuffer(buffer) {
  if (buffer.length > MAX_MANIFEST_BYTES || buffer.subarray(0, 8000).includes(0)) {
    return UNSAFE;
  }
  let data;
  try {
    data = JSON.parse(buffer.toString('utf8').replace(/^\uFEFF/, ''));
  } catch {
    return UNSAFE;
  }
  if (!isPlainObject(data)) {
    return UNSAFE;
  }
  if (data.scripts === undefined) {
    return { status: 'ok', scripts: new Set() };
  }
  if (!isPlainObject(data.scripts)) {
    return UNSAFE;
  }
  for (const value of Object.values(data.scripts)) {
    if (typeof value !== 'string') {
      return UNSAFE;
    }
  }
  return { status: 'ok', scripts: new Set(Object.keys(data.scripts)) };
}

function loadRevisionManifests(root, revision, paths, cache, counter) {
  const pending = paths.filter((path) => !cache.has(path));
  if (pending.length === 0) return;

  const blobs = [];
  for (let start = 0; start < pending.length; start += GIT_PATH_CHUNK) {
    const chunk = pending.slice(start, start + GIT_PATH_CHUNK);
    const wantedSet = new Set(chunk);
    const seen = new Set();
    if (revision === ':0') {
      const output = git(['--literal-pathspecs', 'ls-files', '--stage', '-z', '--', ...chunk], root);
      for (const entry of output.split('\0')) {
        if (!entry) continue;
        const tab = entry.indexOf('\t');
        if (tab === -1) continue;
        const path = entry.slice(tab + 1);
        if (!wantedSet.has(path)) {
          // A nested index entry means a candidate manifest path is a directory, not a file.
          const dirManifest = chunk.find((candidate) => path.startsWith(`${candidate}/`));
          if (dirManifest) {
            cache.set(dirManifest, UNSAFE);
            seen.add(dirManifest);
          }
          continue;
        }
        const [mode, sha, stage] = entry.slice(0, tab).split(' ');
        // Multiple stages mean an unmerged conflict; non-100 modes include symlinks (120000).
        if (seen.has(path) || stage !== '0' || (mode !== '100644' && mode !== '100755')) {
          cache.set(path, UNSAFE);
        } else {
          blobs.push({ path, sha });
        }
        seen.add(path);
      }
    } else {
      const output = git(['--literal-pathspecs', 'ls-tree', '-z', revision, '--', ...chunk], root);
      for (const entry of output.split('\0')) {
        if (!entry) continue;
        const tab = entry.indexOf('\t');
        if (tab === -1) continue;
        const path = entry.slice(tab + 1);
        const [mode, type, sha] = entry.slice(0, tab).split(' ');
        seen.add(path);
        if (type !== 'blob' || (mode !== '100644' && mode !== '100755')) {
          cache.set(path, UNSAFE);
        } else {
          blobs.push({ path, sha });
        }
      }
    }
    for (const path of chunk) {
      if (!seen.has(path) && !cache.has(path)) {
        cache.set(path, MISSING);
      }
    }
  }

  const regular = blobs.filter(({ path }) => !cache.has(path));
  if (regular.length === 0) return;

  const sizeRows = git(
    ['cat-file', '--batch-check=%(objecttype) %(objectsize)'],
    root,
    `${regular.map(({ sha }) => sha).join('\n')}\n`,
  ).split('\n');
  const wanted = [];
  for (let i = 0; i < regular.length; i += 1) {
    const match = /^blob (\d+)$/.exec(sizeRows[i] || '');
    const size = match ? Number(match[1]) : null;
    if (size === null || size > MAX_MANIFEST_BYTES) {
      cache.set(regular[i].path, UNSAFE);
    } else {
      wanted.push({ ...regular[i], size });
    }
  }

  let start = 0;
  while (start < wanted.length) {
    let end = start;
    let bytes = 0;
    while (end < wanted.length && (end === start || bytes + wanted[end].size <= MAX_BATCH_BYTES)) {
      bytes += wanted[end].size;
      end += 1;
    }
    const batch = wanted.slice(start, end);
    const output = git(['cat-file', '--batch'], root, `${batch.map(({ sha }) => sha).join('\n')}\n`, 'buffer');
    let offset = 0;
    for (const { path, size } of batch) {
      const from = output.indexOf('\n', offset) + 1;
      counter.reads += 1;
      cache.set(path, parseManifestBuffer(output.subarray(from, from + size)));
      offset = from + size + 1;
    }
    start = end;
  }
}

// Reads each applicable package.json at most once per run, respecting the source snapshot,
// repository boundary, symlinks and the 1 MiB file size limit.
export function createNpmScriptReader({ root, revision = null, sparse = new Set() }) {
  const realRoot = revision ? null : physicalPath(root);
  const manifestCache = new Map();
  const dirCache = new Map([['', 'ok']]);
  const resolvedByDir = new Map();
  const counter = { reads: 0 };

  function dirStatusOnDisk(dir) {
    if (dirCache.has(dir)) return dirCache.get(dir);
    const slash = dir.lastIndexOf('/');
    const parent = slash === -1 ? '' : dir.slice(0, slash);
    const parentStatus = dirStatusOnDisk(parent);
    if (parentStatus !== 'ok') {
      dirCache.set(dir, parentStatus);
      return parentStatus;
    }
    const fullDir = join(root, dir);
    let stats;
    try {
      stats = lstatSync(fullDir);
    } catch (error) {
      const status = error.code === 'ENOENT' || error.code === 'ENOTDIR' ? 'missing' : 'unsafe';
      dirCache.set(dir, status);
      return status;
    }
    // Never walk through symlinked folders or out of the repository boundary.
    const status = !stats.isSymbolicLink() && stats.isDirectory() && isWithinRoot(realRoot, physicalPath(fullDir))
      ? 'ok'
      : 'unsafe';
    dirCache.set(dir, status);
    return status;
  }

  function readDiskManifest(manifestPath) {
    if (manifestCache.has(manifestPath)) return manifestCache.get(manifestPath);
    const fullPath = join(root, manifestPath);
    let stats;
    try {
      stats = lstatSync(fullPath);
    } catch (error) {
      const entry = error.code === 'ENOENT' || error.code === 'ENOTDIR' ? MISSING : UNSAFE;
      manifestCache.set(manifestPath, entry);
      return entry;
    }
    if (stats.isSymbolicLink() || !stats.isFile() || stats.size > MAX_MANIFEST_BYTES
        || !isWithinRoot(realRoot, physicalPath(fullPath))) {
      manifestCache.set(manifestPath, UNSAFE);
      return UNSAFE;
    }
    let fd;
    let entry = UNSAFE;
    try {
      fd = openSync(fullPath, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
      const fstats = fstatSync(fd);
      if (fstats.isFile() && fstats.size <= MAX_MANIFEST_BYTES) {
        counter.reads += 1;
        entry = parseManifestBuffer(readFileSync(fd));
      }
    } catch {
      entry = UNSAFE;
    } finally {
      if (fd !== undefined) {
        try {
          closeSync(fd);
        } catch {
          // Ignore close errors on a read-only descriptor.
        }
      }
    }
    manifestCache.set(manifestPath, entry);
    return entry;
  }

  function preload(filePaths) {
    const manifestPaths = new Set();
    for (const filePath of filePaths) {
      const dirs = ancestorDirs(filePath);
      if (!dirs) continue;
      for (const dir of dirs) {
        manifestPaths.add(manifestPathFor(dir));
      }
    }
    if (manifestPaths.size === 0) return;
    if (revision) {
      loadRevisionManifests(root, revision, [...manifestPaths], manifestCache, counter);
    } else if (sparse.size > 0) {
      const sparsePaths = [...manifestPaths].filter((path) => sparse.has(path));
      if (sparsePaths.length > 0) {
        loadRevisionManifests(root, ':0', sparsePaths, manifestCache, counter);
      }
    }
  }

  function readManifest(dir) {
    const manifestPath = manifestPathFor(dir);
    if (manifestCache.has(manifestPath)) {
      return manifestCache.get(manifestPath);
    }
    if (revision) {
      loadRevisionManifests(root, revision, [manifestPath], manifestCache, counter);
      return manifestCache.get(manifestPath) || MISSING;
    }
    if (sparse.has(manifestPath)) {
      loadRevisionManifests(root, ':0', [manifestPath], manifestCache, counter);
      return manifestCache.get(manifestPath) || MISSING;
    }
    const dirStatus = dirStatusOnDisk(dir);
    if (dirStatus === 'unsafe') return UNSAFE;
    if (dirStatus === 'missing') return MISSING;
    return readDiskManifest(manifestPath);
  }

  function scriptsFor(filePath) {
    const dirs = ancestorDirs(filePath);
    if (!dirs) return null;
    const key = dirs[0];
    if (resolvedByDir.has(key)) {
      return resolvedByDir.get(key);
    }
    if (!revision && dirStatusOnDisk(key) === 'unsafe') {
      resolvedByDir.set(key, null);
      return null;
    }
    const validSets = [];
    for (const dir of dirs) {
      const entry = readManifest(dir);
      if (entry.status === 'unsafe') {
        resolvedByDir.set(key, null);
        return null;
      }
      if (entry.status === 'ok') {
        validSets.push(entry.scripts);
      }
    }
    if (validSets.length === 0) {
      resolvedByDir.set(key, null);
      return null;
    }
    const combined = validSets.length === 1
      ? validSets[0]
      : new Set(validSets.flatMap((set) => [...set]));
    resolvedByDir.set(key, combined);
    return combined;
  }

  return {
    preload,
    scriptsFor,
    get readCount() {
      return counter.reads;
    },
  };
}

function countQuotes(text) {
  return /^[\s>]*/.exec(text)[0].split('>').length - 1;
}

function stripLeadingQuotes(text, count) {
  let out = text;
  for (let i = 0; i < count; i += 1) {
    out = out.replace(/^\s*>\s?/, '');
  }
  return out;
}

function fenceLanguage(info) {
  const trimmed = info.trim();
  if (!trimmed) return '';
  const body = trimmed.startsWith('{') ? trimmed.slice(1).trimStart() : trimmed;
  const token = body.split(/[\s},=]/, 1)[0] || '';
  return token.replace(/^\./, '').toLowerCase();
}

// Removes trailing shell comments starting with `#` outside quotes. Returns null on unclosed quotes.
function stripShellComment(text) {
  let quote = null;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quote === '\'') {
      if (ch === '\'') quote = null;
    } else if (quote === '"') {
      if (ch === '\\') i += 1;
      else if (ch === '"') quote = null;
    } else if (ch === '\\') {
      i += 1;
    } else if (ch === '\'' || ch === '"') {
      quote = ch;
    } else if (ch === '#' && (i === 0 || /\s/.test(text[i - 1]))) {
      return text.slice(0, i);
    }
  }
  return quote === null ? text : null;
}

function hasFolderChangeInCode(text) {
  const uncommented = stripShellComment(text);
  if (uncommented === null) return false;
  return FOLDER_CHANGE_CMD.test(uncommented) || BARE_CD_LINE.test(uncommented) || WORKING_DIR_LINE.test(uncommented);
}

// Splits a non-fenced Markdown line into inline code spans and outside prose while skipping
// HTML comments (`<!-- ... -->`) outside code spans. Tracks multi-line HTML comments via `state`.
function scanMarkdownLine(text, state) {
  const parts = [];
  let proseStart = 0;
  let i = 0;

  const flushProse = (end) => {
    if (end > proseStart) {
      parts.push({ kind: 'prose', text: text.slice(proseStart, end) });
    }
  };

  while (i < text.length) {
    if (state.inHtmlComment) {
      const close = text.indexOf('-->', i);
      if (close === -1) {
        return parts;
      }
      state.inHtmlComment = false;
      i = close + 3;
      proseStart = i;
      continue;
    }
    if (text[i] === '\\' && text[i + 1] === '`') {
      i += 2;
      continue;
    }
    if (text[i] === '`') {
      let ticks = 1;
      while (text[i + ticks] === '`') ticks += 1;
      let j = i + ticks;
      let close = -1;
      while (j < text.length) {
        if (text[j] === '`') {
          let run = 1;
          while (text[j + run] === '`') run += 1;
          if (run === ticks) {
            close = j;
            break;
          }
          j += run;
          continue;
        }
        j += 1;
      }
      if (close !== -1) {
        flushProse(i);
        parts.push({ kind: 'code', text: text.slice(i + ticks, close) });
        i = close + ticks;
        proseStart = i;
        continue;
      }
      i += ticks;
      continue;
    }
    if (text.startsWith('<!--', i)) {
      flushProse(i);
      const close = text.indexOf('-->', i + 4);
      if (close === -1) {
        state.inHtmlComment = true;
        return parts;
      }
      i = close + 3;
      proseStart = i;
      continue;
    }
    i += 1;
  }
  if (!state.inHtmlComment) {
    flushProse(text.length);
  }
  return parts;
}

// Walks the whole Markdown file once to record fence languages, HTML comments and block-level
// folder changes (such as an earlier `cd bench` in the same code block).
export function buildMarkdownNpmContext(lines) {
  const result = new Map();
  let open = null;
  let quotes = 0;
  let isIndented = false;
  let skipFence = false;
  let fenceFolderChange = false;
  let indentedFolderChange = false;
  let continuationFolderChange = false;
  const htmlState = { inHtmlComment: false };

  for (const line of lines) {
    const match = MARKDOWN_FENCE.exec(line.text);
    const isClosing = open !== null && match !== null && match[1][0] === open[0]
      && match[1].length >= open.length && match[2].trim() === '';
    if (open !== null && (countQuotes(line.text) < quotes || (isIndented && !isClosing && /^\S/.test(line.text)))) {
      open = null;
      skipFence = false;
      fenceFolderChange = false;
    }
    if (open !== null) {
      if (isClosing) {
        open = null;
        skipFence = false;
        fenceFolderChange = false;
        result.set(line.number, { skip: true });
        continue;
      }
      if (skipFence || fenceFolderChange) {
        result.set(line.number, { skip: true });
        continue;
      }
      const codeText = stripLeadingQuotes(line.text, quotes);
      if (hasFolderChangeInCode(codeText)) {
        fenceFolderChange = true;
        result.set(line.number, { skip: true });
        continue;
      }
      result.set(line.number, { skip: false, inCodeBlock: true, codeText });
      continue;
    }

    if (!htmlState.inHtmlComment && match && !(match[1][0] === '`' && match[2].includes('`'))) {
      open = match[1];
      quotes = countQuotes(line.text);
      isIndented = INDENTED_CODE.test(line.text);
      skipFence = !SHELL_OR_PLAIN_FENCES.has(fenceLanguage(match[2]));
      fenceFolderChange = false;
      indentedFolderChange = false;
      continuationFolderChange = false;
      result.set(line.number, { skip: true });
      continue;
    }

    const parts = scanMarkdownLine(line.text, htmlState);
    if (parts.length === 0) {
      result.set(line.number, { skip: true });
      continue;
    }

    const visible = parts.map((part) => part.text).join(' ');
    const trimmed = visible.trim();
    const continues = /\\\s*$/.test(visible);

    if (continuationFolderChange) {
      continuationFolderChange = continues;
      result.set(line.number, { skip: true });
      continue;
    }

    if (trimmed === '') {
      result.set(line.number, { skip: true });
      continue;
    }

    const isRawIndented = INDENTED_CODE.test(line.text)
      && !LIST_OR_QUOTE_PREFIX.test(line.text)
      && parts.every((part) => part.kind === 'prose');
    if (isRawIndented) {
      if (indentedFolderChange) {
        result.set(line.number, { skip: true });
        continue;
      }
      if (hasFolderChangeInCode(visible)) {
        indentedFolderChange = true;
        continuationFolderChange = continues;
        result.set(line.number, { skip: true });
        continue;
      }
      result.set(line.number, { skip: false, inCodeBlock: true, codeText: visible });
      continue;
    }

    indentedFolderChange = false;
    if (FOLDER_CHANGE_CMD.test(visible)) {
      continuationFolderChange = continues;
      result.set(line.number, { skip: true });
      continue;
    }
    result.set(line.number, { skip: false, inCodeBlock: false, parts });
  }
  return result;
}

function isDisqualifyingFlag(token) {
  return DISQUALIFYING_NPM_FLAGS.has(token)
    || DISQUALIFYING_NPM_PREFIXES.some((prefix) => token.startsWith(prefix));
}

function isLiteralScriptName(name) {
  if (!name || name.length > 200) return false;
  if (!LITERAL_SCRIPT_NAME.test(name)) return false;
  return !name.includes('..') && !name.endsWith('.') && !name.endsWith(':');
}

function splitShellCommands(text) {
  const segments = [];
  let start = 0;
  let quote = null;
  let subDepth = 0;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quote === '\'') {
      if (ch === '\'') quote = null;
      continue;
    }
    if (quote === '"') {
      if (ch === '\\') i += 1;
      else if (ch === '"') quote = null;
      continue;
    }
    if (ch === '\\') {
      i += 1;
      continue;
    }
    if (ch === '\'' || ch === '"') {
      quote = ch;
      continue;
    }
    // Keep `$(...)` command substitutions inside one token instead of splitting on `(`.
    if (ch === '$' && text[i + 1] === '(') {
      subDepth += 1;
      i += 1;
      continue;
    }
    if (subDepth > 0) {
      if (ch === '(') subDepth += 1;
      else if (ch === ')') subDepth -= 1;
      continue;
    }
    if (ch === ';' || ch === '|' || ch === '&' || ch === '(' || ch === ')') {
      const part = text.slice(start, i).trim();
      if (part) segments.push(part);
      if ((ch === '&' || ch === '|') && text[i + 1] === ch) {
        i += 1;
      }
      start = i + 1;
    }
  }
  if (quote !== null || subDepth !== 0) {
    return null;
  }
  const tail = text.slice(start).trim();
  if (tail) segments.push(tail);
  return segments;
}

function tokenizeShell(segment) {
  const tokens = [];
  let i = 0;
  while (i < segment.length) {
    while (i < segment.length && /\s/.test(segment[i])) i += 1;
    if (i >= segment.length) break;
    const rawStart = i;
    let text = '';
    let quoted = false;
    let hasExpansion = false;
    let quote = null;

    while (i < segment.length) {
      const ch = segment[i];
      if (quote === '\'') {
        if (ch === '\'') {
          quote = null;
        } else {
          text += ch;
        }
        i += 1;
        continue;
      }
      if (quote === '"') {
        if (ch === '"') {
          quote = null;
          i += 1;
          continue;
        }
        if (ch === '\\' && i + 1 < segment.length) {
          text += segment[i + 1];
          i += 2;
          continue;
        }
        if (ch === '$' || ch === '`') hasExpansion = true;
        text += ch;
        i += 1;
        continue;
      }
      if (/\s/.test(ch)) break;
      if (ch === '\'' || ch === '"') {
        quote = ch;
        quoted = true;
        i += 1;
        continue;
      }
      if (ch === '\\') {
        if (i + 1 >= segment.length) {
          // Trailing line-continuation backslash ends the token cleanly.
          i += 1;
          break;
        }
        text += segment[i + 1];
        i += 2;
        continue;
      }
      if (ch === '$' || ch === '`') hasExpansion = true;
      text += ch;
      i += 1;
    }
    if (quote !== null) {
      return null;
    }
    tokens.push({ raw: segment.slice(rawStart, i), text, quoted, hasExpansion });
  }
  return tokens;
}

function parseNpmRunTokens(tokens, start, isProse) {
  let i = start;
  let foundRun = false;
  while (i < tokens.length) {
    const { raw, text, hasExpansion } = tokens[i];
    if (text === 'run' && raw === 'run') {
      foundRun = true;
      i += 1;
      break;
    }
    if (hasExpansion) return null;
    const flag = isProse ? text.replace(/[.,;:!?)}\]]+$/, '') : text;
    if (isDisqualifyingFlag(flag)) return null;
    if (BENIGN_BOOL_NPM_FLAGS.has(flag) || BENIGN_INLINE_NPM_FLAG.test(flag)) {
      i += 1;
      continue;
    }
    if (BENIGN_VALUE_NPM_FLAGS.has(flag)) {
      i += 2;
      continue;
    }
    return null;
  }
  if (!foundRun) {
    return null;
  }

  let scriptToken = null;
  while (i < tokens.length) {
    const token = tokens[i];
    const { text, hasExpansion } = token;
    const flag = isProse ? text.replace(/[.,;:!?)}\]]+$/, '') : text;
    if (flag === '--') {
      return null;
    }
    if (isDisqualifyingFlag(flag)) {
      return null;
    }
    if (BENIGN_BOOL_NPM_FLAGS.has(flag) || BENIGN_INLINE_NPM_FLAG.test(flag)) {
      i += 1;
      continue;
    }
    if (BENIGN_VALUE_NPM_FLAGS.has(flag)) {
      i += 2;
      continue;
    }
    if (text.startsWith('-')) {
      return null;
    }
    if (hasExpansion) {
      return null;
    }
    scriptToken = token;
    i += 1;
    break;
  }
  if (!scriptToken) {
    return null;
  }

  const endedProse = isProse && !scriptToken.quoted && /[.,;:!?)}\]]$/.test(scriptToken.text);
  while (!endedProse && i < tokens.length) {
    const { text } = tokens[i];
    const flag = isProse ? text.replace(/[.,;:!?)}\]]+$/, '') : text;
    if (flag === '--') {
      break;
    }
    if (isDisqualifyingFlag(flag)) {
      return null;
    }
    if (isProse && !text.startsWith('-')) {
      break;
    }
    if (BENIGN_VALUE_NPM_FLAGS.has(flag)) {
      i += 2;
      continue;
    }
    i += 1;
  }

  const name = isProse && !scriptToken.quoted
    ? scriptToken.text.replace(/[.,;:!?)}\]]+$/, '')
    : scriptToken.text;
  if (!isLiteralScriptName(name)) {
    return null;
  }
  if (isProse && !scriptToken.quoted && PROSE_STOPWORDS.has(name.toLowerCase())) {
    return null;
  }
  return name;
}

function extractScriptsFromCode(codeText) {
  if (!codeText.includes('npm')) return [];
  const trimmed = codeText.trim();
  if (trimmed.startsWith('{') && trimmed.includes('":')) return [];
  const uncommented = stripShellComment(trimmed.replace(SHELL_PROMPT, ''));
  if (uncommented === null) return [];
  if (FOLDER_CHANGE_CMD.test(uncommented) || BARE_CD_LINE.test(uncommented)) return [];
  const segments = splitShellCommands(uncommented);
  if (segments === null) return [];

  const scripts = [];
  for (const segment of segments) {
    const tokens = tokenizeShell(segment.replace(SHELL_PROMPT, ''));
    if (!tokens || tokens.length < 3) continue;
    let index = 0;
    while (index < tokens.length) {
      const { text, quoted } = tokens[index];
      if (!quoted && (COMMAND_PREFIX_WORDS.has(text) || ENV_ASSIGNMENT.test(text))) {
        index += 1;
        continue;
      }
      break;
    }
    if (index >= tokens.length || tokens[index].raw !== 'npm') continue;
    const script = parseNpmRunTokens(tokens, index + 1, false);
    if (script) scripts.push(script);
  }
  return scripts;
}

function extractScriptsFromProse(proseText) {
  if (!proseText.includes('npm')) return [];
  const scripts = [];
  let plain = '';
  let i = 0;

  // Inspect quoted command snippets separately so quotes do not hide `npm run` from tokenization.
  while (i < proseText.length) {
    const ch = proseText[i];
    if ((ch === '"' || ch === '\'') && (i === 0 || !/[A-Za-z0-9]/.test(proseText[i - 1]))) {
      const close = proseText.indexOf(ch, i + 1);
      if (close !== -1) {
        const before = proseText.slice(0, i);
        const inner = proseText.slice(i + 1, close);
        if (inner.includes('npm')) {
          // Skip JSON-style `"key": "npm run ..."` values even outside a JSON fence.
          if (!/:\s*$/.test(before)) {
            scripts.push(...extractScriptsFromCode(inner));
          }
          // Replace with a command separator so surrounding prose does not glue across it.
          plain += ';';
          i = close + 1;
          continue;
        }
      }
    }
    plain += ch;
    i += 1;
  }

  const normalized = plain.replace(/^(?:\s*(?:>|[-*+]|\d{1,9}[.)])\s+)+/, '');
  for (const chunk of normalized.split(/(?:&&|\|\||[;|])/)) {
    if (!chunk.includes('npm')) continue;
    for (const match of chunk.matchAll(/(?<![\w./-])npm(?=\s)/g)) {
      const slice = chunk.slice(match.index);
      const rawWords = slice.trim().split(/\s+/);
      const tokens = rawWords.map((word) => {
        const singleQuoted = word.length >= 2 && word.startsWith('\'') && word.endsWith('\'');
        const doubleQuoted = word.length >= 2 && word.startsWith('"') && word.endsWith('"');
        const text = singleQuoted || doubleQuoted ? word.slice(1, -1) : word;
        return {
          raw: word,
          text,
          quoted: singleQuoted || doubleQuoted,
          hasExpansion: !singleQuoted && (text.includes('$') || text.includes('`')),
        };
      });
      const script = parseNpmRunTokens(tokens, 1, true);
      if (script) scripts.push(script);
    }
  }
  return scripts;
}

export function hasMissingNpmScript(ctx) {
  if (!ctx.npmScripts || !ctx.npmLine || ctx.npmLine.skip || ctx.fenceKnown === false) {
    return false;
  }
  if (!ctx.text.includes('npm')) {
    return false;
  }
  const scripts = [];
  if (ctx.npmLine.inCodeBlock) {
    scripts.push(...extractScriptsFromCode(ctx.npmLine.codeText));
  } else {
    for (const part of ctx.npmLine.parts) {
      if (part.kind === 'code') {
        scripts.push(...extractScriptsFromCode(part.text));
      } else {
        scripts.push(...extractScriptsFromProse(part.text));
      }
    }
  }
  return scripts.some((name) => !BUILTIN_NPM_SCRIPTS.has(name) && !ctx.npmScripts.has(name));
}
