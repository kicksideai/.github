// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { checkFreshness, formatFindings } from './interface_freshness.mjs'

function makeRepo(files) {
  const dir = mkdtempSync(join(tmpdir(), 'iface-fresh-'))
  for (const [rel, content] of Object.entries(files)) {
    const full = join(dir, rel)
    mkdirSync(dirname(full), { recursive: true })
    writeFileSync(full, content)
  }
  execFileSync('git', ['init', '-q'], { cwd: dir })
  execFileSync('git', ['add', '-A'], { cwd: dir })
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'base'], { cwd: dir })
  return dir
}

test('clean built tree reports zero diffs', () => {
  const dir = makeRepo({ 'mod/static/app-AAAAAAAA.js': 'export const a = 1\n' })
  try {
    const findings = checkFreshness({ root: dir })
    assert.deepEqual(findings, [])
    assert.equal(formatFindings(findings), 'TOTAL: 0 modules differ')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('detects modified content, hash-only churn, deleted files, and new uncommitted files', () => {
  const dir = makeRepo({
    '.gitattributes': '*.js.map export-ignore\n',
    'a/static/index-AAAAAAAA.js': 'export const x = "./c-AAAAAAAA.js";\n',
    'a/static/orphan-BBBBBBBB.js.map': '{"version":3}\n',
    'b/static/app.js': 'export const v = 1;\n',
    'c/test/static/fixture.js': 'ignored\n',
    'd/assets/mod.wasm': Buffer.from([0, 97, 115, 109, 1]),
  })
  try {
    unlinkSync(join(dir, 'a/static/index-AAAAAAAA.js'))
    writeFileSync(join(dir, 'a/static/index-CCCCCCCC.js'), 'export const x = "./c-CCCCCCCC.js";\n')
    unlinkSync(join(dir, 'a/static/orphan-BBBBBBBB.js.map'))
    writeFileSync(join(dir, 'a/static/new-untracked.js'), 'export const n = 1;\n')
    writeFileSync(join(dir, 'b/static/app.js'), 'export const v = 2;\n')
    writeFileSync(join(dir, 'c/test/static/fixture.js'), 'changed\n')
    writeFileSync(join(dir, 'd/assets/mod.wasm'), Buffer.from([0, 97, 115, 109, 2]))

    const findings = checkFreshness({ root: dir })
    assert.equal(findings.length, 3)
    assert.equal(findings[0].module, 'a')
    assert.equal(findings[0].kinds['hashes only'], 1)
    assert.deepEqual(findings[0].only, [
      'only committed: a/static/orphan-BBBBBBBB.js.map',
      'only in fresh build: a/static/new-untracked.js',
    ])
    assert.equal(findings[1].module, 'b')
    assert.equal(findings[1].kinds.content, 1)
    assert.equal(findings[2].module, 'd')
    assert.equal(findings[2].kinds['binary content'], 1)

    const filtered = checkFreshness({ root: dir, paths: ['b'], includeWasm: false })
    assert.deepEqual(filtered.map((item) => item.module), ['b'])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('does not hide new export-ignore built files from the diff', () => {
  const dir = makeRepo({
    '.gitattributes': '*.js.map export-ignore\n',
    'm/static/app.js': 'export const a = 1;\n',
  })
  try {
    writeFileSync(join(dir, 'm/static/app.js.map'), '{"version":3}\n')
    const findings = checkFreshness({ root: dir })
    assert.equal(findings.length, 1)
    assert.deepEqual(findings[0].only, ['only in fresh build: m/static/app.js.map'])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
