// SPDX-License-Identifier: MIT
// Compare tracked built interface outputs against the working tree after a fresh build.
// Fails on any modified, deleted, or newly added uncommitted built file.
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const HASH = /-[A-Za-z0-9_-]{8}(?=\.[a-z]+(\.map)?$)/

function isBuiltOutput(path, includeWasm) {
  if (/(^|\/)test\//.test(path)) return false
  if (/(^|\/)static\//.test(path)) return true
  if (includeWasm && /(^|\/)assets\/[^/]+\.wasm$/.test(path)) return true
  return false
}

function inPaths(path, prefixes) {
  if (!prefixes.length) return true
  return prefixes.some((prefix) => {
    const clean = prefix.replace(/^\.\//, '').replace(/\/+$/, '')
    return clean === '.' || clean === '' || path === clean || path.startsWith(`${clean}/`)
  })
}

const unhashed = (path) => path.replace(HASH, '-#')
const moduleOf = (path) => path.split(/\/(?:static|assets)\//)[0].replace(/^static$/, '.')
const normalizeNames = (text) => text
  .replace(/-[A-Za-z0-9_-]{8}(?=\.(js|css))/g, '-#')
  .replace(/data-v-[0-9a-f]{8}/g, 'data-v-#')
const sortedChunks = (text) => text.split(/[;{},\n]/).sort().join('\n')
const maskShort = (text) => sortedChunks(text.replace(/\b[A-Za-z_$][\w$]?\b/g, '_'))

function classify(before, after) {
  if (before.equals(after)) return 'same bytes, new name'
  if (before.includes(0) || after.includes(0)) return 'binary content'
  const a = normalizeNames(before.toString())
  const b = normalizeNames(after.toString())
  if (a === b) return 'hashes only'
  if (sortedChunks(a) === sortedChunks(b)) return 'order only'
  if (maskShort(a) === maskShort(b)) return 'minified names or order only'
  return 'content'
}

export function checkFreshness({ root, paths = [], includeWasm = true }) {
  const cwd = resolve(root)
  const git = (args) => execFileSync('git', args, { cwd, maxBuffer: 1 << 29 })
  const list = (args) => git(args).toString().split('\0').filter(Boolean)
  const keep = (path) => isBuiltOutput(path, includeWasm) && inPaths(path, paths)

  const deleted = new Set(list(['ls-files', '-z', '--deleted']).filter(keep))
  const modified = list(['ls-files', '-z', '--modified']).filter((path) => keep(path) && !deleted.has(path))
  const added = list(['ls-files', '-z', '--others', '--exclude-standard']).filter(keep)

  const modules = new Map()
  const entry = (path) => {
    const key = moduleOf(path)
    if (!modules.has(key)) modules.set(key, { module: key, modified: [], added: [], deleted: [], kinds: {}, only: [] })
    return modules.get(key)
  }
  for (const path of modified) entry(path).modified.push(path)
  for (const path of added) entry(path).added.push(path)
  for (const path of deleted) entry(path).deleted.push(path)

  const findings = []
  for (const [, change] of [...modules].sort(([a], [b]) => a.localeCompare(b))) {
    const pairs = change.modified.map((path) => [path, path])
    const remainingAdded = [...change.added].sort()
    for (const path of [...change.deleted].sort()) {
      const idx = remainingAdded.findIndex((other) => unhashed(other) === unhashed(path))
      if (idx < 0) change.only.push(`only committed: ${path}`)
      else pairs.push([path, remainingAdded.splice(idx, 1)[0]])
    }
    for (const path of remainingAdded) change.only.push(`only in fresh build: ${path}`)

    for (const [before, after] of pairs) {
      const label = classify(git(['show', `HEAD:${before}`]), readFileSync(join(cwd, after)))
      const key = before.endsWith('.map') ? `source map: ${label}` : label
      change.kinds[key] = (change.kinds[key] ?? 0) + 1
    }
    findings.push(change)
  }

  return findings
}

export function formatFindings(findings) {
  const lines = []
  for (const change of findings) {
    const kindSummary = Object.entries(change.kinds).map(([k, v]) => `${k} ${v}`).join(', ')
    const suffix = kindSummary ? `; ${kindSummary}` : ''
    lines.push(`DIFF ${change.module}: modified ${change.modified.length}, added ${change.added.length}, deleted ${change.deleted.length}${suffix}`)
    for (const item of change.only.slice(0, 12)) lines.push(`  ${item}`)
    if (change.only.length > 12) lines.push(`  and ${change.only.length - 12} more unpaired files`)
  }
  lines.push(`TOTAL: ${findings.length} modules differ`)
  return lines.join('\n')
}

export function parseArgs(argv) {
  const options = { root: '.', paths: [], includeWasm: true }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--root') options.root = argv[++i] ?? ''
    else if (arg === '--path') options.paths.push(argv[++i] ?? '')
    else if (arg === '--no-wasm') options.includeWasm = false
    else throw new Error(`Unknown argument: ${arg}`)
  }
  if (!options.root) throw new Error('--root requires a path')
  return options
}

function main() {
  const options = parseArgs(process.argv.slice(2))
  const findings = checkFreshness(options)
  console.log(formatFindings(findings))
  if (findings.length > 0) process.exitCode = 1
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main()
}
