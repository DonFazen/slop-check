import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { formatSarif } from '../src/report.js';
import { RULES } from '../src/rules.js';
import { makeDirtyBranch, makeRepo } from './helpers.js';

const BIN = fileURLToPath(new URL('../bin/slop-check.js', import.meta.url));

test('formatSarif builds valid SARIF 2.1.0 with severity mapping and skips commit findings', () => {
  const sarif = JSON.parse(
    formatSarif(
      {
        findings: [
          { file: 'src/a.js', line: 12, rule: 'empty-catch', weight: 5, message: 'Empty catch block' },
          { file: 'src/a.js', line: 20, rule: 'debug-leftover', weight: 3, message: 'Debug log' },
          { file: 'src/b.js', line: 4, rule: 'buzzword', weight: 1, message: 'Buzzword' },
          { commit: 'abc1234', rule: 'ai-attribution', weight: 5, message: 'AI credit in commit' },
        ],
      },
      { version: '1.4.0' },
    ),
  );

  assert.equal(sarif.version, '2.1.0');
  assert.equal(sarif.$schema, 'https://json.schemastore.org/sarif-2.1.0.json');
  assert.equal(sarif.runs.length, 1);
  assert.equal(sarif.runs[0].tool.driver.name, 'slop-check');
  assert.equal(sarif.runs[0].tool.driver.version, '1.4.0');
  assert.equal(sarif.runs[0].tool.driver.rules.length, 3);
  assert.equal(sarif.runs[0].results.length, 3);

  assert.deepEqual(
    sarif.runs[0].results.map((r) => [r.ruleId, r.level, r.locations[0].physicalLocation.artifactLocation.uri, r.locations[0].physicalLocation.region.startLine]),
    [
      ['empty-catch', 'error', 'src/a.js', 12],
      ['debug-leftover', 'warning', 'src/a.js', 20],
      ['buzzword', 'note', 'src/b.js', 4],
    ],
  );
});

test('CLI --format sarif prints valid SARIF 2.1.0', (t) => {
  const dir = makeDirtyBranch(t);
  const res = spawnSync(process.execPath, [BIN, '--all', '--format', 'sarif'], { cwd: dir, encoding: 'utf8' });
  assert.equal(res.status, 0);
  const parsed = JSON.parse(res.stdout);
  assert.equal(parsed.version, '2.1.0');
  assert.equal(parsed.runs[0].tool.driver.name, 'slop-check');
  assert.ok(parsed.runs[0].results.length > 0);
});

test('formatSarif encodes the file path in the uri', () => {
  const sarif = JSON.parse(formatSarif({
    findings: [{ file: 'src/my file#2.js', line: 3, rule: 'empty-catch', weight: 5, message: 'Empty catch block' }],
  }));
  assert.equal(sarif.runs[0].results[0].locations[0].physicalLocation.artifactLocation.uri, 'src/my%20file%232.js');
});

test('formatSarif uses canonical rule metadata and version-tagged helpUri (#250)', () => {
  const sarif = JSON.parse(formatSarif(
    {
      findings: [
        { file: 'README.md', line: 2, rule: 'placeholder-value', weight: 2, message: 'Example value left in docs.' },
      ],
    },
    { version: '1.6.0' },
  ));
  const rule = sarif.runs[0].tool.driver.rules[0];
  assert.equal(rule.id, 'placeholder-value');
  assert.notEqual(rule.shortDescription.text, 'Example value left in docs.');
  assert.equal(rule.helpUri, 'https://github.com/tisankanj/slop-check/blob/v1.6.0/docs/rules.md#placeholder-value');
});

test('SARIF includes the explanation and examples for each built-in rule (#662)', () => {
  const findings = RULES.map(({ id }) => ({ file: 'app.js', line: 1, rule: id, message: 'Specific finding' }));
  const { rules } = JSON.parse(formatSarif({ findings })).runs[0].tool.driver;
  assert.equal(rules.length, RULES.length);
  for (const rule of rules) {
    assert.match(rule.fullDescription.text, /Why(?: it is off)?:/, rule.id);
    assert.match(rule.help.text, /\bBad\b/, rule.id);
    assert.match(rule.help.text, /\bGood\b/, rule.id);
    assert.ok(rule.help.markdown.startsWith(`## ${rule.id}\n`), rule.id);
  }
  const chat = rules.find((rule) => rule.id === 'chat-reply-markdown');
  const explain = spawnSync(process.execPath, [BIN, '--explain', chat.id], { encoding: 'utf8' });
  assert.equal(explain.status, 0, explain.stderr);
  assert.equal(chat.help.markdown, explain.stdout.trimEnd());
  assert.match(chat.help.markdown, /## Installation/);
  assert.doesNotMatch(chat.help.markdown, /## sandbox-path/);
});

test('SARIF uses the configured message for custom rules without a docs section', () => {
  const message = 'Use the project logger.';
  const findings = [{ file: 'app.js', line: 1, rule: 'local-logger', custom: true, weight: 3, message }];
  const [rule] = JSON.parse(formatSarif({ findings })).runs[0].tool.driver.rules;
  assert.equal(rule.fullDescription.text, message);
  assert.equal(rule.help.text, message);
  assert.equal(rule.helpUri, undefined);
});

test('SARIF and --list-rules --json show the help and url of a custom rule (#951)', (t) => {
  const dir = makeRepo(t);
  const help = 'Open an issue and link it instead.';
  const url = 'https://example.com/fixme';
  const rule = { id: 'no-fixme', pattern: 'FIXME', message: 'Fix it.' };
  writeFileSync(join(dir, '.slopcheckrc.json'), JSON.stringify({
    customRules: [{ ...rule, help, url }, { id: 'no-todo', pattern: 'TODO', message: 'Do it.' }],
  }));
  writeFileSync(join(dir, 'a.txt'), 'FIXME\nTODO\n');
  const runCli = (...args) => {
    const result = spawnSync(process.execPath, [BIN, ...args], { cwd: dir, encoding: 'utf8' });
    assert.equal(result.stderr, '');
    return result.stdout;
  };

  const { rules } = JSON.parse(runCli('--format', 'sarif')).runs[0].tool.driver;
  const [withHelp, without] = ['no-fixme', 'no-todo'].map((id) => rules.find((item) => item.id === id));
  assert.deepEqual(withHelp.help, { text: help });
  assert.equal(withHelp.helpUri, url);
  assert.equal(withHelp.shortDescription.text, rule.message);
  assert.deepEqual(without.help, { text: 'Do it.', markdown: 'Do it.' });
  assert.equal('helpUri' in without, false);

  const listed = JSON.parse(runCli('--list-rules', '--json')).filter((item) => item.custom);
  const shared = { weight: 3, severity: 'medium', enabled: true, custom: true };
  assert.deepEqual(listed, [
    { id: 'no-fixme', ...shared, message: 'Fix it.', docs: url, help },
    { id: 'no-todo', ...shared, message: 'Do it.' },
  ]);
  assert.equal('customRules' in JSON.parse(runCli('--json')), false);
});

test('SARIF percent-encodes the url of a custom rule (#951)', () => {
  const finding = { file: 'a.txt', line: 1, rule: 'no-fixme', weight: 3, message: 'Fix it.' };
  const customRules = [{ id: 'no-fixme', url: 'https://example.com/r\u00e9gles?q=a|b' }];
  const [rule] = JSON.parse(formatSarif({ findings: [finding], customRules })).runs[0].tool.driver.rules;
  assert.equal(rule.helpUri, 'https://example.com/r%C3%A9gles?q=a|b');
});

test('SARIF rule entries do not depend on the order of the findings (#250, #662)', () => {
  const docs = { file: 'README.md', line: 2, rule: 'placeholder-value', weight: 2, message: 'Template blank left in the docs.' };
  const code = { file: 'app.js', line: 1, rule: 'placeholder-value', weight: 2, message: 'Placeholder value left in real code.' };
  const read = (findings) => JSON.parse(formatSarif({ findings }, { version: '1.6.0' })).runs[0];
  const other = { file: 'app.js', line: 3, rule: 'empty-catch', weight: 5, message: 'Empty catch block' };
  assert.deepEqual(read([docs, code, other]).tool.driver.rules, read([other, code, docs]).tool.driver.rules);
  assert.deepEqual(read([docs, code]).results.map((result) => result.message.text), [docs.message, code.message]);
});
