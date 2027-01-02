import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseDiff, parseDiffWithBinary } from '../src/diff.js';

function fileDiff(path, hunks) {
  return [
    `diff --git a/${path} b/${path}`,
    'index 1111111..2222222 100644',
    `--- a/${path}`,
    `+++ b/${path}`,
    ...hunks,
  ].join('\n');
}

test('parses added lines with new line numbers', () => {
  const text = fileDiff('src/a.js', ['@@ -1,0 +5,2 @@', '+a', '+b']);
  assert.deepEqual(parseDiff(text), [
    { path: 'src/a.js', lines: [{ number: 5, text: 'a' }, { number: 6, text: 'b' }] },
  ]);
});

test('ignores removed and context lines', () => {
  const text = fileDiff('a.js', ['@@ -1,3 +1,3 @@', ' keep', '-old', '+new', ' keep']);
  assert.deepEqual(parseDiff(text), [{ path: 'a.js', lines: [{ number: 2, text: 'new' }] }]);
});

test('handles several hunks and files', () => {
  const text = [
    fileDiff('a.js', ['@@ -1,0 +1 @@', '+one', '@@ -10,0 +20,1 @@', '+twenty']),
    fileDiff('b.py', ['@@ -0,0 +1,1 @@', '+x = 1']),
  ].join('\n');
  assert.deepEqual(parseDiff(text), [
    { path: 'a.js', lines: [{ number: 1, text: 'one' }, { number: 20, text: 'twenty' }] },
    { path: 'b.py', lines: [{ number: 1, text: 'x = 1' }] },
  ]);
});

test('keeps paths with spaces and non-ASCII', () => {
  const text = [
    fileDiff('my file.js', ['@@ -0,0 +1 @@', '+a']),
    fileDiff('café.js', ['@@ -0,0 +1 @@', '+b']),
  ].join('\n');
  assert.deepEqual(parseDiff(text).map((f) => f.path), ['my file.js', 'café.js']);
});

test('skips deleted files', () => {
  const text = [
    'diff --git a/gone.js b/gone.js',
    'deleted file mode 100644',
    '--- a/gone.js',
    '+++ /dev/null',
    '@@ -1,2 +0,0 @@',
    '-a',
    '-b',
  ].join('\n');
  assert.deepEqual(parseDiff(text), []);
});

test('skips binary files', () => {
  const text = [
    'diff --git a/x.png b/x.png',
    'index 1111111..2222222 100644',
    'Binary files a/x.png and b/x.png differ',
  ].join('\n');
  assert.deepEqual(parseDiff(text), []);
});

test('strips carriage returns', () => {
  const text = fileDiff('a.js', ['@@ -0,0 +1 @@', '+a\r']);
  assert.equal(parseDiff(text)[0].lines[0].text, 'a');
});

test('does not treat a "+++" content line inside a hunk as a header', () => {
  const text = fileDiff('a.js', ['@@ -0,0 +1,2 @@', '+++counter;', '+done']);
  assert.deepEqual(parseDiff(text), [
    { path: 'a.js', lines: [{ number: 1, text: '++counter;' }, { number: 2, text: 'done' }] },
  ]);
});

test('skips symlink entries', () => {
  const text = [
    'diff --git a/new-link.js b/new-link.js',
    'new file mode 120000',
    'index 0000000..1111111',
    '--- /dev/null',
    '+++ b/new-link.js',
    '@@ -0,0 +1 @@',
    '+real.js',
    '\\ No newline at end of file',
    'diff --git a/moved-link.js b/moved-link.js',
    'index 1111111..2222222 120000',
    '--- a/moved-link.js',
    '+++ b/moved-link.js',
    '@@ -1 +1 @@',
    '-old.js',
    '+real.js',
    '\\ No newline at end of file',
    fileDiff('real.js', ['@@ -0,0 +1 @@', '+const a = 1;']),
  ].join('\n');
  assert.deepEqual(parseDiff(text), [
    { path: 'real.js', lines: [{ number: 1, text: 'const a = 1;' }] },
  ]);
});

test('skips submodule entries whose path looks like a source file', () => {
  const text = [
    'diff --git a/lib/highlight.js b/lib/highlight.js',
    'new file mode 160000',
    'index 0000000..1111111',
    '--- /dev/null',
    '+++ b/lib/highlight.js',
    '@@ -0,0 +1 @@',
    '+Subproject commit 1111111111111111111111111111111111111111',
    'diff --git a/lib/highlight.js b/lib/highlight.js',
    'index 1111111..2222222 160000',
    '--- a/lib/highlight.js',
    '+++ b/lib/highlight.js',
    '@@ -1 +1 @@',
    '-Subproject commit 1111111111111111111111111111111111111111',
    '+Subproject commit 2222222222222222222222222222222222222222',
    'diff --git a/vendor/editor.js b/vendor/editor.js',
    'old mode 100644',
    'new mode 160000',
    'index 3333333..4444444',
    '--- a/vendor/editor.js',
    '+++ b/vendor/editor.js',
    '@@ -1 +1 @@',
    '-const a = 1;',
    '+Subproject commit 4444444444444444444444444444444444444444',
    fileDiff('real.js', ['@@ -0,0 +1 @@', '+const a = 1;']),
  ].join('\n');
  assert.deepEqual(parseDiff(text), [
    { path: 'real.js', lines: [{ number: 1, text: 'const a = 1;' }] },
  ]);
});

test('keeps a source file that replaces a submodule', () => {
  const text = [
    'diff --git a/lib/highlight.js b/lib/highlight.js',
    'deleted file mode 160000',
    'index 1111111..0000000',
    '--- a/lib/highlight.js',
    '+++ /dev/null',
    '@@ -1 +0,0 @@',
    '-Subproject commit 1111111111111111111111111111111111111111',
    'diff --git a/lib/highlight.js b/lib/highlight.js',
    'new file mode 100644',
    'index 0000000..2222222',
    '--- /dev/null',
    '+++ b/lib/highlight.js',
    '@@ -0,0 +1 @@',
    '+debugger;',
  ].join('\n');
  assert.deepEqual(parseDiff(text), [
    { path: 'lib/highlight.js', lines: [{ number: 1, text: 'debugger;' }] },
  ]);

  const modeChange = [
    'diff --git a/lib/highlight.js b/lib/highlight.js',
    'old mode 160000',
    'new mode 100644',
    'index 1111111..2222222',
    '--- a/lib/highlight.js',
    '+++ b/lib/highlight.js',
    '@@ -1 +1 @@',
    '-Subproject commit 1111111111111111111111111111111111111111',
    '+debugger;',
  ].join('\n');
  assert.deepEqual(parseDiff(modeChange), [
    { path: 'lib/highlight.js', lines: [{ number: 1, text: 'debugger;' }] },
  ]);
});

test('decodes UTF-8 octal escapes in quoted diff paths for added and edited files', () => {
  const added = [
    'diff --git "a/caf\\303\\251.js" "b/caf\\303\\251.js"',
    'new file mode 100644',
    'index 0000000..1111111',
    '--- /dev/null',
    '+++ "b/caf\\303\\251.js"',
    '@@ -0,0 +1 @@',
    '+debugger;',
  ].join('\n');
  const edited = [
    'diff --git "a/na\\303\\257ve.js" "b/na\\303\\257ve.js"',
    'index 1111111..2222222 100644',
    '--- "a/na\\303\\257ve.js"',
    '+++ "b/na\\303\\257ve.js"',
    '@@ -1,1 +1,2 @@',
    ' const ok = 1;',
    '+debugger;',
  ].join('\n');
  assert.deepEqual(parseDiff(`${added}\n${edited}`), [
    { path: 'café.js', lines: [{ number: 1, text: 'debugger;' }] },
    { path: 'naïve.js', lines: [{ number: 2, text: 'debugger;' }] },
  ]);
});

test('decodes quote, backslash, tab and newline escapes in quoted diff paths', () => {
  const text = [
    'diff --git "a/q\\"b\\\\t\\tn\\n.js" "b/q\\"b\\\\t\\tn\\n.js"',
    'index 1111111..2222222 100644',
    '--- "a/q\\"b\\\\t\\tn\\n.js"',
    '+++ "b/q\\"b\\\\t\\tn\\n.js"',
    '@@ -0,0 +1 @@',
    '+const x = 1;',
  ].join('\n');
  assert.deepEqual(parseDiff(text), [
    { path: 'q"b\\t\tn\n.js', lines: [{ number: 1, text: 'const x = 1;' }] },
  ]);
});

test('strips mnemonic prefixes and keeps a real b/ folder without prefixes', () => {
  const mnemonic = [
    'diff --git i/pkg/a.js w/pkg/a.js',
    '--- i/pkg/a.js',
    '+++ w/pkg/a.js',
    '@@ -1 +1 @@',
    '-old',
    '+new',
  ].join('\n');
  assert.deepEqual(parseDiff(mnemonic).map((file) => file.path), ['pkg/a.js']);

  const noPrefix = [
    'diff --git b/c.js b/c.js',
    '--- b/c.js',
    '+++ b/c.js',
    '@@ -1 +1 @@',
    '-old',
    '+new',
  ].join('\n');
  assert.deepEqual(parseDiff(noPrefix).map((file) => file.path), ['b/c.js']);

  const addedNoPrefix = [
    'diff --git b/new.js b/new.js',
    '--- /dev/null',
    '+++ b/new.js',
    '@@ -0,0 +1 @@',
    '+new',
  ].join('\n');
  assert.deepEqual(parseDiff(addedNoPrefix).map((file) => file.path), ['b/new.js']);
});

test('reads the path of added and renamed files with every prefix style', () => {
  const added = (header, path) => [`diff --git ${header}`, 'new file mode 100644', '--- /dev/null', `+++ ${path}`];
  const renamed = (from, to, oldSide, newSide) => [
    `diff --git ${oldSide} ${newSide}`, `rename from ${from}`, `rename to ${to}`, `--- ${oldSide}`, `+++ ${newSide}`,
  ];
  const cases = [
    ['new.js', added('a/new.js b/new.js', 'b/new.js')],
    ['new.js', added('i/new.js w/new.js', 'w/new.js')],
    ['src/new.js', added('src/new.js src/new.js', 'src/new.js')],
    ['a b.js', added('a/a b.js b/a b.js', 'b/a b.js\t')],
    ['a\tb.js', added('"a/a\\tb.js" "b/a\\tb.js"', '"b/a\\tb.js"')],
    ['new.js', ['--- /dev/null', '+++ b/new.js']],
    ['x.js', ['--- a/x.js\t2026-12-22 10:04:26', '+++ b/x.js\t2026-12-22 10:04:26']],
    ['lib/x.js', renamed('src/x.js', 'lib/x.js', 'a/src/x.js', 'b/lib/x.js')],
    ['src/x.js', renamed('a/x.js', 'src/x.js', 'a/x.js', 'src/x.js')],
    ['b/x.js', renamed('a/x.js', 'b/x.js', 'a/x.js', 'b/x.js')],
  ];
  for (const [path, header] of cases) {
    const diff = [...header, '@@ -0,0 +1 @@', '+x'].join('\n');
    assert.deepEqual(parseDiff(diff).map((file) => file.path), [path], header.join(' | '));
  }
});

test('keeps an emoji in a quoted path when git does not escape it', () => {
  const diff = [
    'diff --git "a/q\\"\u{1F600}.js" "b/q\\"\u{1F600}.js"',
    '--- /dev/null',
    '+++ "b/q\\"\u{1F600}.js"',
    '@@ -0,0 +1 @@',
    '+x',
  ].join('\n');
  assert.deepEqual(parseDiff(diff).map((file) => file.path), ['q"\u{1F600}.js']);
});

test('parseDiffWithBinary records binary paths without duplicating or mistaking hunks', () => {
  const diff = [
    'diff --git a/a and b.js b/a and b.js',
    'Binary files a/a and b.js and b/a and b.js differ',
    'diff --git a/my file.js b/my file.js',
    'new file mode 100644',
    'Binary files /dev/null and b/my file.js differ',
    'diff --git "a/caf\\303\\251.js" "b/caf\\303\\251.js"',
    'Binary files "a/caf\\303\\251.js" and "b/caf\\303\\251.js" differ',
    'diff --git a/old.js b/new.js',
    'rename from old.js',
    'rename to new.js',
    'Binary files a/old.js and b/new.js differ',
    'diff --git a/gone.js b/gone.js',
    'Binary files a/gone.js and /dev/null differ',
    'diff --git a/link.js b/link.js',
    'new file mode 120000',
    'Binary files /dev/null and b/link.js differ',
    'diff --git a/text.js b/text.js',
    '--- a/text.js',
    '+++ b/text.js',
    '@@ -0,0 +1 @@',
    '+// Binary files a/not-binary.js and b/not-binary.js differ',
    'diff --git a/my file.js b/my file.js',
    'Binary files a/my file.js and b/my file.js differ',
  ].join('\n');
  const parsed = parseDiffWithBinary(diff);
  assert.deepEqual(parsed.files.map((file) => file.path), ['text.js']);
  assert.deepEqual(parsed.binaryPaths, ['a and b.js', 'my file.js', 'café.js', 'new.js']);
});

test('parseDiffWithBinary records GIT binary patch paths without deleted, symlink, or hunk false positives', () => {
  const diff = [
    'diff --git a/utf16.js b/utf16.js',
    'new file mode 100644',
    'index 0000000..1111111',
    'GIT binary patch',
    'literal 6',
    'NcmZQzWMy@R0003100000',
    '',
    'diff --git a/my file.ts b/my file.ts',
    'index 1111111..2222222 100644',
    'GIT binary patch',
    'literal 4',
    'LcmZQz0000000000',
    '',
    'diff --git "a/caf\\303\\251.py" "b/caf\\303\\251.py"',
    'index 1111111..2222222 100644',
    'GIT binary patch',
    'literal 4',
    'LcmZQz0000000000',
    '',
    'diff --git a/old.js b/renamed.js',
    'rename from old.js',
    'rename to renamed.js',
    'index 1111111..2222222 100644',
    'GIT binary patch',
    'literal 4',
    'LcmZQz0000000000',
    '',
    'diff --git a/deleted.js b/deleted.js',
    'deleted file mode 100644',
    'index 1111111..0000000',
    'GIT binary patch',
    'literal 0',
    'HcmV?d00001',
    '',
    'diff --git a/link.js b/link.js',
    'new file mode 120000',
    'index 0000000..1111111',
    'GIT binary patch',
    'literal 4',
    'LcmZQz0000000000',
    '',
    'diff --git a/text.js b/text.js',
    '--- a/text.js',
    '+++ b/text.js',
    '@@ -0,0 +1 @@',
    '+// GIT binary patch',
    'diff --git a/utf16.js b/utf16.js',
    'index 1111111..2222222 100644',
    'GIT binary patch',
    'literal 6',
    'NcmZQzWMy@R0003100000',
  ].join('\n');
  const parsed = parseDiffWithBinary(diff);
  assert.deepEqual(parsed.files.map((file) => file.path), ['text.js']);
  assert.deepEqual(parsed.binaryPaths, ['utf16.js', 'my file.ts', 'café.py', 'renamed.js']);
});

test('a header line with many tabs stays fast', () => {
  const diff = ['--- a/a.js', `+++ b/a.js${'\t'.repeat(80000)}\u2028x`, '@@ -0,0 +1 @@', '+x'].join('\n');
  const start = performance.now();
  assert.deepEqual(parseDiff(diff).map((file) => file.path), ['a.js']);
  const time = performance.now() - start;
  assert.ok(time < 500, `took ${time} ms`);
});

test('a plain diff after a binary patch is read (#449)', () => {
  const text = [
    'diff --git a/a.cs b/a.cs', 'new file mode 100644', 'index 0000000..1111111', 'GIT binary patch', 'literal 4', 'LcmZQzWMT#Y01f~L', '', 'literal 0', 'HcmV?d00001', '',
    '--- a/z.js', '+++ b/z.js', '@@ -0,0 +1 @@', '+run();', '',
  ].join('\n');
  const { files, binaryPaths } = parseDiffWithBinary(text);
  assert.deepEqual(files, [{ path: 'z.js', lines: [{ number: 1, text: 'run();' }] }]);
  assert.deepEqual(binaryPaths, ['a.cs']);
});

test('parseDiff still skips a deleted file, and fileChanges keeps its removed lines (#926)', () => {
  const text = [
    'diff --git a/cart.test.js b/cart.test.js',
    'index 1111111..2222222 100644',
    '--- a/cart.test.js',
    '+++ b/cart.test.js',
    '@@ -2 +1,0 @@',
    "-test('removes', () => { assert.equal(remove(2), 1); });",
    'diff --git a/gone.test.js b/gone.test.js',
    'deleted file mode 100644',
    '--- a/gone.test.js',
    '+++ /dev/null',
    '@@ -1 +0,0 @@',
    "-test('gone', () => {});",
  ].join('\n');
  assert.deepEqual(parseDiff(text), []);
  const { fileChanges } = parseDiffWithBinary(text);
  assert.deepEqual(fileChanges, [
    {
      path: 'cart.test.js',
      lines: [],
      removedLines: ["test('removes', () => { assert.equal(remove(2), 1); });"],
      deleted: false,
    },
    {
      path: 'gone.test.js',
      lines: [],
      removedLines: ["test('gone', () => {});"],
      deleted: true,
    },
  ]);
});
