#!/usr/bin/env node
// SPDX-License-Identifier: LicenseRef-KickSide-Community-1.0
// Severity and primary text take an ink, never a fill or raw primary.
//
// A severity's own steps (--p-danger-500 and its neighbours) are fills, and the primary a person picks under
// Appearance can be any tone: as text they fall under 4.5:1 in one colour scheme or the other. The ui-kit
// derives readable inks from the app's own colours: --kx-ink-<severity> and --kx-ink-primary, declared in
// @kickside/ui-kit/kx-tokens.css. A tint of the primary under primary text is at most 13% over
// var(--kx-tint-ground). A stylesheet that uses an ink without those tokens draws the text in the inherited
// colour, so every entry must bring them. A graphic needs 3:1 and may take a fill: a rule whose selectors
// all end in an svg or a class ending in "-ico" or "-icon".
import { execFileSync } from 'node:child_process'
import { readFileSync, realpathSync, statSync } from 'node:fs'
import { dirname, extname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const STYLED = new Set(['.css', '.vue', '.html', '.jet'])
const SCRIPTS = new Set(['.ts', '.js', '.mjs', '.vue'])
const KIT = '@kickside/ui-kit/'
export const TOKENS = KIT + 'kx-tokens.css'
const COMMENT = /\/\*.*?\*\/|<!--.*?-->/gs
const SEVERITY = '--p-(?:danger|success|warn|info|help)'
const PRIMARY = '--p-primary-(?:color|hover-color|active-color|[456]00)'
const STRONGEST_TINT = 13
const FILL = SEVERITY + '(?:-(?:400|500|600|color|hover-color|active-color))?'
const THEME_INK = SEVERITY + '-700'
const KIT_INK = '--kx-ink-[a-z]+'
const COLOR = /(?<![\w-])color\s*:\s*var\(\s*(--[\w-]+)\s*[,)]/g
const MIX = new RegExp('(?<![\\w-])color\\s*:\\s*color-mix\\([^;{}]*?((?:' + SEVERITY + '|--p-primary)[\\w-]*)\\)[^;{}]*?var\\(--p-text-color\\)', 'g')
const ALIAS = /(?<![\w-])(--(?!p-|kx-ink-)[\w-]+)\s*:\s*var\(\s*(--p-[\w-]+)\s*[,)]/g
const BLOCK = /\{([^{}]*)\}/g
const PRIMARY_TINT = new RegExp('(?<![\\w-])background(?:-color)?\\s*:\\s*color-mix\\([^,;]+,\\s*var\\(\\s*' + PRIMARY + '\\s*\\)([^;]*)', 'g')
const ON_GROUND = /^\s*(\d+)%\s*,\s*var\(--kx-tint-ground\)\s*\)/
const GRAPHIC = /(?:^|[\s>+~])svg$|\.[\w-]*-(?:ico|icon)(?:\.[\w-]+)*$/
const CSS_IMPORT = /^\s*@import\s+(?:url\(\s*)?["']([^"']+)["']/gm
const SCRIPT_IMPORT = /\bimport\s+(?:[\w$]+\s+from\s+)?["']([^"']+\.css)(?:\?[\w&=]+)?["']/g

const read = (path) => readFileSync(path, 'utf8').replace(/\r\n?/g, '\n')
const isFile = (path) => statSync(path, { throwIfNoEntry: false })?.isFile() ?? false
const captures = (pattern, source) => [...source.matchAll(pattern)].map((match) => match[1])

// The tokens text may not take: the fills, and the ink of the other side. A page without the ui-kit has no
// --kx-ink-*; a module does not depend on the theme's 700 step, nor on the raw primary a person picked.
const refused = (page) => new RegExp(page ? `^(?:${FILL}|${KIT_INK})$` : `^(?:${FILL}|${THEME_INK}|${PRIMARY})$`)

// The selectors of the rule around a declaration, or an empty list for an inline style.
function selectorsOf(source, at) {
  const before = source.slice(0, at)
  const opened = before.lastIndexOf('{')
  if (before.lastIndexOf('style="') > opened) return []
  const head = source.slice(0, opened)
  const start = Math.max(...[...'{};'].map((mark) => head.lastIndexOf(mark)))
  return source.slice(start + 1, opened).split('>\n').at(-1).split(',').map((part) => part.trim())
}

// A module's own names for a refused token; text that reads one takes that colour.
export function aliasesOf(source, page = false) {
  const pattern = refused(page)
  return new Set([...source.replace(COMMENT, '').matchAll(ALIAS)]
    .filter(([, , token]) => pattern.test(token)).map(([, name]) => name))
}

// Line and token of every text colour that is not an ink.
export function textColours(source, aliases = new Set(), page = false) {
  const code = source.replace(COMMENT, (comment) => comment.replace(/[^\n]/g, ' ')).replaceAll('<style', '}style')
  const pattern = refused(page)
  const found = []
  for (const match of [...code.matchAll(COLOR), ...code.matchAll(MIX)].sort((a, b) => a.index - b.index)) {
    if (!aliases.has(match[1]) && !pattern.test(match[1])) continue
    const selectors = selectorsOf(code, match.index)
    if (selectors.length && selectors.every((selector) => GRAPHIC.test(selector))) continue
    found.push([code.slice(0, match.index).split('\n').length, match[1]])
  }
  return found
}

// Line and tint of every rule that puts primary text on a tint too strong for it or on whatever lies beneath.
export function tintsUnderPrimary(source) {
  const code = source.replace(COMMENT, (comment) => comment.replace(/[^\n]/g, ' '))
  const found = []
  for (const block of code.matchAll(BLOCK)) {
    const body = block[1]
    if (!body.includes('var(--kx-ink-primary)')) continue
    const bodyStart = block.index + 1
    for (const tint of body.matchAll(PRIMARY_TINT)) {
      const strength = ON_GROUND.exec(tint[1])
      if (!strength || Number(strength[1]) > STRONGEST_TINT) {
        found.push([code.slice(0, bodyStart + tint.index).split('\n').length, tint[0].trim()])
      }
    }
  }
  return found
}

function listed(root, pathspecs) {
  if (!pathspecs.length) return []
  const found = execFileSync('git', ['ls-files', '-z', '--', ...pathspecs], { cwd: root, encoding: 'utf8', maxBuffer: 1 << 28 })
  return found.split('\0').filter((name) => name && isFile(join(root, name)))
}

// The files that share one set of aliases: everything beside or under the same src directory.
function moduleOf(name) {
  const parts = name.split('/')
  return (parts.slice(0, -1).includes('src') ? parts.slice(0, parts.lastIndexOf('src') + 1) : parts.slice(0, -1)).join('/')
}

function locate(root, aliases, importer, target) {
  for (const [prefix, directory] of Object.entries(aliases)) {
    if (target.startsWith(prefix)) return join(root, directory, target.slice(prefix.length))
  }
  if (target.startsWith('@/')) {
    const parts = importer.split(sep)
    return parts.includes('src') ? join(parts.slice(0, parts.lastIndexOf('src') + 1).join(sep), target.slice(2)) : null
  }
  return target.startsWith('.') ? join(dirname(importer), target) : null
}

// Files reached from the imports, and whether the ui-kit's tokens are among them.
function closure(root, aliases, importer, targets, seen = new Map()) {
  let tokens = false
  for (const target of targets) {
    tokens ||= target === TOKENS
    const path = locate(root, aliases, importer, target)
    if (path === null || seen.has(path) || !isFile(path)) continue
    seen.set(path, read(path).replace(COMMENT, ''))
    tokens = closure(root, aliases, path, captures(CSS_IMPORT, seen.get(path)), seen).tokens || tokens
  }
  return { files: seen, tokens }
}

// Scripts whose stylesheets use an ink while none of them imports the ui-kit's tokens.
function entriesWithoutTokens(root, names, aliases) {
  const found = []
  for (const name of names) {
    const path = join(root, name)
    if (!SCRIPTS.has(extname(name)) || /\.(?:spec|test)\.\w+$/.test(name)) continue
    const { files, tokens } = closure(root, aliases, path, captures(SCRIPT_IMPORT, read(path)))
    const using = [...files].filter(([, source]) => source.includes('var(--kx-ink-'))
      .map(([file]) => relative(root, file)).sort()
    if (using.length && !tokens) found.push([name, using])
  }
  return found
}

export function check(root, sources, pageSources = [], aliases = {}) {
  const problems = []
  const modules = listed(root, sources)
  const pages = new Set(listed(root, pageSources))
  const groups = new Map()
  for (const name of [...new Set([...modules, ...pages])].sort()) {
    if (!STYLED.has(extname(name))) continue
    const page = pages.has(name)
    const key = `${page}\0${moduleOf(name)}`
    if (!groups.has(key)) groups.set(key, { page, files: [] })
    groups.get(key).files.push([name, read(join(root, name))])
  }
  for (const { page, files } of groups.values()) {
    const known = new Set(files.flatMap(([, source]) => [...aliasesOf(source, page)]))
    const ink = page ? '--p-<severity>-700' : '--kx-ink-<severity>'
    for (const [name, source] of files) {
      for (const [line, token] of textColours(source, known, page)) {
        const replacement = token.startsWith('--p-primary') ? '--kx-ink-primary' : ink
        problems.push(`${name}:${line}: text takes ${token}; use ${replacement}`)
      }
      if (!page) {
        for (const [line] of tintsUnderPrimary(source)) {
          problems.push(`${name}:${line}: a tint under primary text is at most ${STRONGEST_TINT}% over var(--kx-tint-ground)`)
        }
      }
    }
  }
  for (const [name, using] of entriesWithoutTokens(root, modules.filter((name) => !pages.has(name)), aliases)) {
    problems.push(`${name}: ${using.join(', ')} use an ink; import "${TOKENS}" in the entry's stylesheet`)
  }
  return { groups: groups.size, problems }
}

const lines = (name) => (process.env[name] ?? '').split('\n').map((line) => line.trim()).filter(Boolean)

function main() {
  const aliases = Object.fromEntries(lines('INKS_ALIASES').map((line) => {
    const at = line.indexOf('=')
    if (at < 0) throw new Error(`an alias is prefix=directory: ${line}`)
    return [line.slice(0, at), line.slice(at + 1)]
  }))
  const root = realpathSync(resolve(process.env.INKS_ROOT ?? '.'))
  const { groups, problems } = check(root, lines('INKS_SOURCES'), lines('INKS_PAGE_SOURCES'), aliases)
  if (!groups) problems.push('no stylesheet matches the sources; correct the pathspecs')
  for (const problem of problems) console.error(problem)
  console.log(`text colours: ${groups} modules, ${problems.length} problems`)
  return problems.length ? 1 : 0
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = main()
