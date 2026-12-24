// SPDX-License-Identifier: LicenseRef-KickSide-Community-1.0
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { aliasesOf, check, textColours, tintsUnderPrimary, TOKENS } from './text_inks.mjs'

const SOURCES = [':(glob)**/ui/src/**']

const found = (source, page = false) => textColours(source, aliasesOf(source, page), page).map(([, token]) => token)

test('a fill on text is named', () => {
  for (const source of ['.err { color: var(--p-danger-600, var(--p-danger-500)); }', '.a svg, .a strong { color: var(--p-warn-500) }',
    '<p class="x" style="color: var(--p-danger-500)">', '.ok:hover { color: var(--p-success-hover-color); }',
    '.ok { color: var(--p-success); }', '.err { color: var(--p-danger-700); }',
    '.ok { color: color-mix(in srgb, var(--p-success-500) 50%, var(--p-text-color)); }']) {
    assert.equal(found(source).length, 1, source)
  }
})

test('an ink, a graphic and a fill pass', () => {
  for (const source of ['.err { color: var(--kx-ink-danger); }', '.a > svg { color: var(--p-warn-500); }',
    '.km-ico.error { color: var(--p-danger-500); }',
    '.b { background-color: var(--p-danger-500); border-color: var(--p-danger-700); }',
    '.b { color: var(--p-danger-contrast-color); }', '/* color: var(--p-danger-500) */']) {
    assert.deepEqual(found(source), [], source)
  }
})

test('a fill behind a module alias is named', () => {
  assert.deepEqual(found(':host { --rd: var(--p-danger-500); --ok: var(--kx-ink-success); } .a { color: var(--rd); } .b { color: var(--ok); }'), ['--rd'])
})

test('a page without the kit takes the theme ink', () => {
  assert.deepEqual(found('.err { color: var(--p-danger-700); }', true), [])
  assert.deepEqual(found('.err { color: var(--p-danger-600); }', true), ['--p-danger-600'])
  assert.deepEqual(found('.err { color: var(--kx-ink-danger); }', true), ['--kx-ink-danger'])
})

test('the raw primary on text is named', () => {
  for (const source of [
    '.link { color: var(--p-primary-color); }',
    '.link:hover { color: var(--p-primary-hover-color, var(--p-primary-600)); }',
    ':host { --ac: var(--p-primary-color); } .on { color: var(--ac); }',
    '.on { color: color-mix(in srgb, var(--p-primary-color) 75%, var(--p-text-color)); }',
  ]) {
    assert.equal(found(source).length, 1, source)
  }
})

test('primary ink, graphics and solid fills pass', () => {
  for (const source of [
    '.link { color: var(--kx-ink-primary); }',
    '.on > svg { color: var(--p-primary-color); }',
    '.go { background: var(--p-primary-color); color: var(--p-primary-contrast-color); }',
    '.go { color: var(--p-button-primary-color); border-color: var(--p-primary-color); }',
  ]) {
    assert.deepEqual(found(source), [], source)
  }
})

test('the kit definition of an ink is not an alias', () => {
  assert.deepEqual(aliasesOf(':host { --kx-ink-primary: var(--p-primary-color); }'), new Set())
})

test('a page without the kit keeps the primary', () => {
  assert.deepEqual(found('.link { color: var(--p-primary-color); }', true), [])
})

test('a tint under primary text is light and stands on the tint ground', () => {
  const rule = (tint) => `.on { background: ${tint}; color: var(--kx-ink-primary); }`
  for (const tint of [
    'color-mix(in srgb, var(--p-primary-color) 13%, transparent)',
    'color-mix(in srgb, var(--p-primary-color) 14%, var(--kx-tint-ground))',
    'color-mix(in srgb, var(--p-primary-color), transparent 88%)',
  ]) {
    assert.deepEqual(tintsUnderPrimary(rule(tint)).map(([line]) => line), [1], tint)
  }
  for (const tint of [
    'color-mix(in srgb, var(--p-primary-color) 13%, var(--kx-tint-ground))',
    'var(--kx-wash-primary)',
    'var(--kx-surface-2)',
  ]) {
    assert.deepEqual(tintsUnderPrimary(rule(tint)), [], tint)
  }
})

function checked(files, aliases) {
  const directory = mkdtempSync(join(dirname(fileURLToPath(import.meta.url)), 'case-'))
  try {
    const root = realpathSync(directory)
    execFileSync('git', ['init', '-q'], { cwd: root })
    for (const [name, text] of Object.entries(files)) {
      mkdirSync(dirname(join(root, name)), { recursive: true })
      writeFileSync(join(root, name), text)
    }
    execFileSync('git', ['add', '-A'], { cwd: root })
    return check(root, SOURCES, [], aliases)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

const ENTRY = "import css from './styles.css?inline'\n"

test('the line and the ink to use are reported', () => {
  const { problems } = checked({ 'mail/ui/src/styles.css': '.a { }\n.err { color: var(--p-danger-500); }\n' })
  assert.deepEqual(problems, ['mail/ui/src/styles.css:2: text takes --p-danger-500; use --kx-ink-<severity>'])
})

test('the primary is reported with its own ink', () => {
  const { problems } = checked({
    'mail/ui/src/styles.css': '.a { color: var(--p-primary-color); }\n.b { color: var(--kx-ink-primary);\n background: color-mix(in srgb, var(--p-primary-color) 16%, transparent); }\n',
  })
  assert.deepEqual(problems, [
    'mail/ui/src/styles.css:1: text takes --p-primary-color; use --kx-ink-primary',
    'mail/ui/src/styles.css:3: a tint under primary text is at most 13% over var(--kx-tint-ground)',
  ])
})

test('an entry that uses an ink brings the tokens', () => {
  const ink = '.err { color: var(--kx-ink-danger); }'
  const { problems } = checked({ 'mail/ui/src/index.ts': ENTRY, 'mail/ui/src/styles.css': ink })
  assert.equal(problems.length, 1)
  assert.ok(problems[0].includes('mail/ui/src/index.ts: mail/ui/src/styles.css'), problems[0])
  assert.deepEqual(checked({ 'mail/ui/src/index.ts': ENTRY, 'mail/ui/src/styles.css': `@import "${TOKENS}";\n${ink}` }).problems, [])
})

test('imports are followed through partials and aliases', () => {
  const files = {
    'mail/ui/src/index.ts': ENTRY,
    'mail/ui/src/styles.css': '@import "@shared/app/field.css";\n@import "./base.css";\n',
    'mail/ui/src/base.css': '/* @import "@kickside/ui-kit/kx-tokens.css"; */',
    'shared/ui/src/app/field.css': '.err { color: var(--kx-ink-danger); }',
  }
  const aliases = { '@shared/': 'shared/ui/src/' }
  assert.equal(checked(files, aliases).problems.length, 1)
  files['mail/ui/src/base.css'] = `@import "${TOKENS}";`
  assert.deepEqual(checked(files, aliases).problems, [])
})

test('an alias belongs to its own module', () => {
  const files = { 'a/ui/src/styles.css': ':host { --tone: var(--p-danger-500); }', 'b/ui/src/styles.css': '.x { color: var(--tone); }' }
  assert.deepEqual(checked(files).problems, [])
  files['a/ui/src/app/list.css'] = '.x { color: var(--tone); }'
  assert.equal(checked(files).problems.length, 1)
})

test('sources that match nothing are counted as none', () => {
  assert.deepEqual(checked({ 'README.md': 'text' }), { groups: 0, problems: [] })
})
