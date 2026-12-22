import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { check, committed } from './public_source.mjs'

const license = 'MIT'
const index = 'one/src/internal/_index.yaml', adapter = 'one/src/internal/adapter.lua'
const valid = {
  '.github/modules.json': '{"modules":{"one":{}}}',
  'one/wippy.yaml': 'organization: example\nmodule: one\nlicense: MIT\n',
  [index]: 'namespace: example.one.internal\nentries:\n  - name: adapter\n    kind: library.lua\n    meta: { private: true }\n    source: file://adapter.lua\n',
  [adapter]: 'return {}\n',
}
const findings = (changes = {}) => check({ ...valid, ...changes }, license)

test('a module with declared private entries is public source', () => {
  assert.deepEqual(findings(), [])
  assert.deepEqual(findings({ [index]: valid[index].replace('{ private: true }', '\n      comment: One adapter\n      private: true') }), [])
  assert.deepEqual(findings({ 'test/test_sources.py': 'assert True\n', 'AGENTS.md': 'Notes\n', 'shops/list.lua': 'return {}\n' }), [])
})

test('a module names its own source directory', () => {
  const moved = Object.fromEntries(Object.entries(valid).map(([path, text]) => [path.replace('/src/', '/registry/'), text]))
  assert.equal(check(moved, license).length, 2)
  moved['one/wippy.yaml'] += 'directories:\n  src: registry\n'
  assert.deepEqual(check(moved, license), [])
})

test('private working material is refused wherever it lies', () => {
  for (const path of ['ops/run.py', 'one/scratchpad/a.lua', 'docs/runbooks/b.md', 'handbook/link', 'REPORT.md', 'one/MEMORY.md', 'a.pyc']) {
    assert.deepEqual(findings({ [path]: null }), [`${path}: private working material`])
  }
})

test('a file under internal/ needs a private entry of its module', () => {
  for (const path of ['internal/adapter.lua', 'docs/internal/notes.md', 'one/src/internal/unreferenced.txt', 'one/src/internal/deep/run.lua']) {
    assert.deepEqual(findings({ [path]: 'text\n' }), [`${path}: file under internal/ without a private entry`])
  }
  const refused = {
    'a public entry': valid[index].replace('private: true', 'private: false'),
    'a second entry that is public': valid[index] + '  - name: data\n    kind: registry.entry\n',
    'a source outside': valid[index].replace('file://adapter.lua', 'file://../outside.lua'),
    'an absent source': valid[index].replace('file://adapter.lua', 'file://absent.lua'),
    'a remote source': valid[index].replace('file://adapter.lua', 'https://example.invalid/adapter.lua'),
    'a public namespace': valid[index].replace('.internal', ''),
    'no entries': 'namespace: example.one.internal\nentries: []\n',
  }
  for (const [name, text] of Object.entries(refused)) assert.equal(findings({ [index]: text }).length, 2, name)
})

test('an address of a private network is refused with its line', () => {
  assert.deepEqual(findings({ 'one/README.md': 'Open\nhttp://100.64.1.2:8080\n' }), ['one/README.md:2: address of a private network'])
  assert.deepEqual(findings({ 'one/README.md': '100.20.1.2 and 1100.64.1.2\n' }), [])
})

test('every module names the licence of its repository ', () => {
  const other = valid['one/wippy.yaml'].replace('MIT', 'Other-1.0')
  assert.deepEqual(findings({ 'one/wippy.yaml': other }), ['one/wippy.yaml: licence Other-1.0, expected MIT'])
  assert.deepEqual(findings({ 'one/wippy.yaml': 'organization: example\nmodule: one\n' }), ['one/wippy.yaml: licence is missing, expected MIT'])
})

test('the committed tree is what is checked', t => {
  const root = mkdtempSync(join(tmpdir(), 'source-'))
  t.after(() => rmSync(root, { recursive: true }))
  const git = (...args) => execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', ...args], { cwd: root })
  for (const [path, text] of Object.entries(valid)) {
    mkdirSync(join(root, dirname(path)), { recursive: true })
    writeFileSync(join(root, path), text)
  }
  writeFileSync(join(root, 'picture'), Buffer.from([1, 0, 2]))
  symlinkSync('../../outside', join(root, 'one/src/internal/link'))
  git('init', '-q')
  git('add', '.')
  git('commit', '-qm', 'test: fixture')
  writeFileSync(join(root, 'REPORT.md'), 'not committed\n')
  assert.deepEqual(committed(root), { ...valid, picture: null, 'one/src/internal/link': null })
  const tool = fileURLToPath(new URL('./public_source.mjs', import.meta.url))
  assert.throws(() => execFileSync('node', [tool], { env: { ...process.env, SOURCE_ROOT: root, SOURCE_LICENSE: license } }),
    error => error.status === 1 && /^one\/src\/internal\/link: file under internal/.test(error.stdout.toString()))
})
