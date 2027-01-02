// Turns `git diff` output into the lines each file added, with their new line numbers.

import { getDiffText, mergeHeads } from './git.js';

const HUNK_HEADER = /^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

const GIT_ESCAPES = {
  a: 0x07,
  b: 0x08,
  f: 0x0c,
  n: 0x0a,
  r: 0x0d,
  t: 0x09,
  v: 0x0b,
  '\\': 0x5c,
  '"': 0x22,
};

function unquoteGitPath(quoted) {
  const bytes = [];
  for (let i = 0; i < quoted.length; i += 1) {
    if (quoted[i] !== '\\' || i + 1 >= quoted.length) {
      // An emoji is two units in a string, and one half alone has no UTF-8 form.
      const char = String.fromCodePoint(quoted.codePointAt(i));
      bytes.push(...Buffer.from(char, 'utf8'));
      i += char.length - 1;
      continue;
    }
    const octal = /^[0-7]{3}/.exec(quoted.slice(i + 1));
    if (octal) {
      bytes.push(Number.parseInt(octal[0], 8));
      i += 3;
      continue;
    }
    i += 1;
    const code = GIT_ESCAPES[quoted[i]];
    if (code !== undefined) {
      bytes.push(code);
    } else {
      bytes.push(...Buffer.from(quoted[i], 'utf8'));
    }
  }
  return Buffer.from(bytes).toString('utf8');
}

// A path as the diff writes it, still in quotes when git quoted it. A tab ends the name, because
// git quotes a name that has one. `diff -u` writes a date after it.
function readToken(headerLine) {
  const tab = headerLine.indexOf('\t');
  return headerLine.slice(4, tab === -1 ? undefined : tab);
}

function unquote(token) {
  if (token.startsWith('"') && token.endsWith('"')) {
    return unquoteGitPath(token.slice(1, -1));
  }
  return token;
}

function withoutFirstFolder(path) {
  return path.slice(path.indexOf('/') + 1);
}

// Both sides of an edit name the same file. Equal sides have no prefix, and sides that differ
// only in their first folder have one: a/ and b/, or i/ and w/ with diff.mnemonicPrefix.
function repoPath(newToken, oldToken, header) {
  const newPath = unquote(newToken);
  let oldSide = oldToken;
  if (oldSide === '/dev/null') {
    // An added file has no old side, but the `diff --git` line still names it twice.
    oldSide = header.endsWith(` ${newToken}`) ? header.slice('diff --git '.length, -newToken.length - 1) : null;
  }
  if (header && oldSide) {
    const oldPath = unquote(oldSide);
    if (oldPath === newPath) {
      return newPath;
    }
    if (withoutFirstFolder(oldPath) === withoutFirstFolder(newPath)) {
      return withoutFirstFolder(newPath);
    }
  }
  return newPath.startsWith('b/') ? newPath.slice(2) : newPath;
}

// A deleted file has `+++ /dev/null`. The `diff --git` line still names it, and a
// plain `diff -u` only has the old side.
function deletedRepoPath(oldToken, header) {
  const tokens = parseHeaderTokens(header);
  if (tokens) {
    return repoPath(tokens[1], tokens[0], header);
  }
  if (!oldToken || oldToken === '/dev/null') {
    return null;
  }
  const oldPath = unquote(oldToken);
  return oldPath.startsWith('a/') ? oldPath.slice(2) : oldPath;
}

function splitPair(body, separator, header = '') {
  // Match both sides when a file name itself contains the separator.
  let index = body.indexOf(separator);
  while (index !== -1) {
    const oldToken = body.slice(0, index);
    const newToken = body.slice(index + separator.length);
    if (header && header === `diff --git ${oldToken} ${newToken}`) {
      return [oldToken, newToken];
    }
    if (unquote(oldToken) === unquote(newToken)
      || withoutFirstFolder(unquote(oldToken)) === withoutFirstFolder(unquote(newToken))) {
      return [oldToken, newToken];
    }
    index = body.indexOf(separator, index + 1);
  }
  const fallback = body.indexOf(separator);
  return fallback === -1 ? null : [body.slice(0, fallback), body.slice(fallback + separator.length)];
}

function parseBinaryTokens(body, header) {
  if (body.startsWith('/dev/null and ')) {
    return ['/dev/null', body.slice('/dev/null and '.length)];
  }
  if (body.endsWith(' and /dev/null')) {
    return [body.slice(0, -' and /dev/null'.length), '/dev/null'];
  }
  return splitPair(body, ' and ', header);
}

function parseHeaderTokens(header) {
  if (!header.startsWith('diff --git ')) return null;
  return splitPair(header.slice('diff --git '.length), ' ');
}

function scanDiff(text) {
  const files = [];
  const binaryPaths = new Set();
  let current = null;
  let skipFile = false;
  let deletedFile = false;
  let inBinaryPatch = false;
  let header = '';
  let oldToken = null;
  let renamedTo = null;
  let newLine = 0;
  let oldLeft = 0;
  let newLeft = 0;

  for (const rawLine of text.split('\n')) {
    const line = rawLine.replace(/\r$/, '');

    // Inside a hunk the header counts tell us how many lines belong to it,
    // so a content line such as "+++x" is never mistaken for a file header.
    if (oldLeft > 0 || newLeft > 0) {
      const marker = line[0];
      if (marker === '+') {
        if (current) {
          current.lines.push({ number: newLine, text: line.slice(1) });
        }
        newLine += 1;
        newLeft -= 1;
      } else if (marker === '-') {
        if (current) {
          current.removedLines.push(line.slice(1));
        }
        oldLeft -= 1;
      } else if (marker === ' ' || line === '') {
        newLine += 1;
        newLeft -= 1;
        oldLeft -= 1;
      }
      continue;
    }

    if (inBinaryPatch && line.startsWith('--- ')) {
      // A plain `diff -u` can follow a Git diff on stdin. Binary data has no spaces.
      skipFile = false;
      deletedFile = false;
      inBinaryPatch = false;
      header = '';
      renamedTo = null;
    }
    if (line.startsWith('diff --git ')) {
      current = null;
      skipFile = false;
      deletedFile = false;
      inBinaryPatch = false;
      header = line;
      oldToken = null;
      renamedTo = null;
    } else if (inBinaryPatch) {
      continue;
    } else if (/^(?:new file mode|new mode) (?:120000|160000)$/.test(line) || /^index \S+ (?:120000|160000)$/.test(line)) {
      // A symlink target and a submodule pointer are not source lines, even when the path ends in .js.
      skipFile = true;
    } else if (line.startsWith('deleted file mode ')) {
      deletedFile = true;
    } else if (line.startsWith('--- ')) {
      oldToken = readToken(line);
    } else if (/^(?:rename|copy) to /.test(line)) {
      // Git never puts a prefix on this line.
      renamedTo = unquote(line.replace(/^\w+ to /, ''));
    } else if (line.startsWith('+++ ')) {
      const newToken = readToken(line);
      const deleted = newToken === '/dev/null';
      const path = skipFile ? null
        : deleted ? deletedRepoPath(oldToken, header)
          : renamedTo ?? repoPath(newToken, oldToken, header);
      current = path ? { path, lines: [], removedLines: [], deleted } : null;
      if (current) {
        files.push(current);
      }
    } else if (!skipFile && line.startsWith('Binary files ') && line.endsWith(' differ')) {
      const tokens = parseBinaryTokens(line.slice('Binary files '.length, -' differ'.length), header);
      if (tokens && tokens[1] !== '/dev/null') {
        binaryPaths.add(renamedTo ?? repoPath(tokens[1], tokens[0], header));
      }
    } else if (line === 'GIT binary patch') {
      inBinaryPatch = true;
      if (!skipFile && !deletedFile) {
        const tokens = parseHeaderTokens(header);
        const path = renamedTo ?? (tokens ? repoPath(tokens[1], tokens[0], header) : null);
        if (path) {
          binaryPaths.add(path);
        }
      }
    } else {
      const hunk = HUNK_HEADER.exec(line);
      if (hunk) {
        oldLeft = hunk[1] === undefined ? 1 : Number(hunk[1]);
        newLine = Number(hunk[2]);
        newLeft = hunk[3] === undefined ? 1 : Number(hunk[3]);
      }
    }
  }

  return {
    files: files.filter((file) => file.lines.length > 0).map(({ path, lines }) => ({ path, lines })),
    binaryPaths: [...binaryPaths],
    fileChanges: files.filter((file) => file.deleted || file.lines.length > 0 || file.removedLines.length > 0),
  };
}

export function parseDiff(text) {
  return scanDiff(text).files;
}

export function parseDiffWithBinary(text) {
  return scanDiff(text);
}

export function parseStagedDiff(root, ignoreWhitespace) {
  const parents = mergeHeads(root);
  let { files, binaryPaths, fileChanges } = scanDiff(getDiffText(root, { mode: 'staged', ignoreWhitespace }));
  // All diffs end at the same index. A resolution line is new only if every
  // parent diff adds it at that path and line number, even when text repeats.
  for (const base of parents) {
    const changes = scanDiff(getDiffText(root, { mode: 'staged', ignoreWhitespace, base }));
    binaryPaths = binaryPaths.filter((path) => changes.binaryPaths.includes(path));
    const added = new Map(changes.files.map(({ path, lines }) => [path, new Set(lines.map((line) => line.number))]));
    files = files.map(({ path, lines }) => ({
      path, lines: lines.filter((line) => added.get(path)?.has(line.number)),
    })).filter((file) => file.lines.length > 0);
  }
  return { files, binaryPaths, merging: parents.length > 0, fileChanges };
}
