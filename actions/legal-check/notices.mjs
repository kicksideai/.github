#!/usr/bin/env node
// SPDX-License-Identifier: LicenseRef-KickSide-Community-1.0
// Generate dependency notices from npm SBOMs and Cargo metadata without changing locks.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync,
} from 'node:fs'
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { gunzipSync } from 'node:zlib'

const MARKER = '<!-- BEGIN GENERATED DEPENDENCY NOTICES -->'
const LEGAL_FILE = /^(licen[cs]e|copying|copyright|notice)([.\-_ ].*)?$/i
const SOURCE_SUFFIXES = new Set(['.lua', '.py', '.mjs', '.cjs', '.js', '.jsx', '.ts', '.tsx', '.yaml',
  '.yml', '.sh', '.ps1', '.css', '.scss', '.vue', '.html', '.md', '.toml', '.rs', '.c', '.h'])
const IGNORED_SOURCE_PARTS = new Set(['static', 'ui_fs', 'vendor', 'node_modules'])
// The line breaks and trailing space that the generated text is written without.
const LINE_BREAK = /\r\n|[\n\v\f\r\x1c-\x1e\x85\u2028\u2029]/
const TRAILING_SPACE = /(?<![\t\n\v\f\r\x1c-\x1f \x85\xa0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000])[\t\n\v\f\r\x1c-\x1f \x85\xa0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+$/

const UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
const readText = (path) => UTF8.decode(readFileSync(path)).replace(/\r\n?/g, '\n')
const readJson = (path) => JSON.parse(readText(path))
const sha256 = (data) => createHash('sha256').update(data).digest('hex')
const trimEnd = (text) => text.replace(TRAILING_SPACE, '')
const stat = (path) => statSync(path, { throwIfNoEntry: false })
const isFile = (path) => stat(path)?.isFile() ?? false
const within = (path, root) => {
  const step = relative(root, path)
  return step !== '..' && !step.startsWith('..' + sep) && !isAbsolute(step)
}
// The real location of a path whose last parts may not exist.
const realLocation = (path) => existsSync(path) ? realpathSync(path) : join(realLocation(dirname(path)), basename(path))
const output = (command, args, cwd) => execFileSync(command, args, { cwd, encoding: 'utf8', maxBuffer: 1 << 30 })
const commandJson = (args, cwd) => JSON.parse(output(args[0], args.slice(1), cwd))
const tracked = (root) => output('git', ['ls-files', '-z'], root).split('\0').slice(0, -1)

// Regular files of a tar archive, with ustar, pax and GNU long names.
function* tarFiles(data) {
  const text = (block, start, length) => {
    const field = block.subarray(start, start + length)
    const end = field.indexOf(0)
    return field.subarray(0, end < 0 ? field.length : end).toString('utf8')
  }
  let longName = null
  for (let offset = 0; offset + 512 <= data.length;) {
    const header = data.subarray(offset, offset + 512)
    if (header.every((byte) => byte === 0)) return
    const size = parseInt(text(header, 124, 12).trim() || '0', 8)
    if (!Number.isInteger(size) || offset + 512 + size > data.length) throw new Error('truncated tar archive')
    const body = data.subarray(offset + 512, offset + 512 + size)
    const type = String.fromCharCode(header[156])
    offset += 512 + Math.ceil(size / 512) * 512
    if (type === 'x') {
      longName = body.toString('utf8').match(/(?:^|\n)\d+ path=([^\n]*)\n/)?.[1] ?? longName
    } else if (type === 'L') {
      longName = text(body, 0, body.length)
    } else if (type !== 'g') {
      const prefix = text(header, 257, 6) === 'ustar' ? text(header, 345, 155) : ''
      const name = longName ?? (prefix ? `${prefix}/` : '') + text(header, 0, 100)
      longName = null
      if (type === '0' || type === '\0' || type === '7') yield { name, body }
    }
  }
}

export async function npmTexts(component, cache, download = fetch) {
  const urls = (component.externalReferences ?? []).filter((item) => item.type === 'distribution').map((item) => item.url)
  if (urls.length !== 1) throw new Error('npm dependency has no unique locked archive: ' + component.name)
  const [url] = urls
  const hashes = component.hashes ?? []
  const path = join(cache, sha256(url) + '.tgz')
  if (!existsSync(path)) {
    const response = await download(url, { signal: AbortSignal.timeout(60000) })
    if (!response.ok) throw new Error(`npm archive download failed with ${response.status}: ${component.name}`)
    writeFileSync(path, Buffer.from(await response.arrayBuffer()))
  }
  const data = readFileSync(path)
  for (const digest of hashes) {
    const algorithm = digest.alg.toLowerCase().replaceAll('-', '')
    if (createHash(algorithm).update(data).digest('hex') !== digest.content) {
      throw new Error('npm archive integrity mismatch: ' + component.name)
    }
  }
  if (!hashes.length) throw new Error('npm archive has no integrity: ' + component.name)
  const texts = {}
  let license
  for (const { name, body } of tarFiles(gunzipSync(data))) {
    const parts = name.split('/').filter((part) => part && part !== '.')
    if (name === 'package/package.json') license = JSON.parse(UTF8.decode(body)).license
    if (parts.length === 2 && LEGAL_FILE.test(parts[1])) texts[parts[1]] = UTF8.decode(body)
  }
  return [license, texts]
}

// Read a locked materialized Wippy artifact; an npm archive is never invented.
export function wippyWorkspaceTexts(component, lockPath, root) {
  const { name } = component
  if (!/^@[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._-]*$/.test(name)) return null
  const expected = '.wippy/npm/' + name
  const locations = (component.properties ?? []).filter((item) => item.name === 'cdx:npm:package:path').map((item) => item.value)
  if (locations.length !== 1 || locations[0] !== expected) return null
  const packages = readJson(lockPath).packages ?? {}
  const locked = packages[expected] ?? {}
  const link = packages['node_modules/' + name] ?? {}
  if (locked.version !== component.version || link.link !== true || link.resolved !== expected) {
    throw new Error('Wippy workspace does not match its lock: ' + name)
  }
  const license = locked.license
  if (typeof license !== 'string' || !license.trim()) throw new Error('Wippy workspace has no locked license: ' + name)
  const declared = (component.licenses ?? []).map((item) => item.expression || item.license?.id || item.license?.name)
  if (declared.length !== 1 || declared[0] !== license) throw new Error('Wippy workspace license differs from its lock: ' + name)
  const directory = join(dirname(lockPath), expected)
  const realRoot = realpathSync(root)
  if (lstatSync(directory, { throwIfNoEntry: false }) && !within(realLocation(directory), realRoot)) {
    throw new Error('Wippy workspace resolves outside the repository: ' + name)
  }
  if (!existsSync(directory)) throw new Error('Materialize Wippy build inputs before checking notices: ' + name)
  const metadata = readJson(join(directory, 'package.json'))
  if (metadata.name !== name || metadata.version !== component.version || metadata.license !== license) {
    throw new Error('Materialized Wippy package differs from its lock: ' + name)
  }
  const texts = {}
  for (const file of readdirSync(directory).sort()) {
    const path = join(directory, file)
    if (isFile(path) && LEGAL_FILE.test(file)) {
      if (!within(realpathSync(path), realRoot)) {
        throw new Error('Wippy workspace legal file resolves outside the repository: ' + name)
      }
      texts[file] = readText(path)
    }
  }
  return [license, texts]
}

function cargoTexts(item) {
  let directory = dirname(item.manifest_path)
  if (item.license_file) {
    const path = join(directory, item.license_file)
    return { [basename(path)]: readText(path) }
  }
  // Workspace crates commonly inherit the repository's licence text.
  for (;;) {
    const files = readdirSync(directory).filter((file) => isFile(join(directory, file)) && LEGAL_FILE.test(file)).sort()
    if (files.length) return Object.fromEntries(files.map((file) => [file, readText(join(directory, file))]))
    if (existsSync(join(directory, '.git')) || !isFile(join(dirname(directory), 'Cargo.toml'))) return {}
    directory = dirname(directory)
  }
}

export async function collect(root, cache, { list = tracked, json = commandJson, download = fetch } = {}) {
  const records = new Map()
  const components = new Map()
  const paths = list(root)
  const owned = new Set(paths.filter((path) => basename(path) === 'package.json').map((path) => readJson(join(root, path)).name))
  const record = (ecosystem, name, version, create) => {
    const key = [ecosystem, name, version].join('\0')
    if (!records.has(key)) records.set(key, { ecosystem, name, version, sources: new Set(), ...create })
    return [key, records.get(key)]
  }
  for (const name of paths) {
    const path = join(root, name)
    if (basename(path) === 'package-lock.json') {
      const bom = json(['npm', 'sbom', '--package-lock-only', '--omit=dev', '--sbom-format=cyclonedx'], dirname(path))
      for (const item of bom.components ?? []) {
        const archived = (item.externalReferences ?? []).some((reference) => reference.type === 'distribution')
        if (!archived && owned.has(item.name)) continue
        const licenses = (item.licenses ?? []).map((value) => value.expression || value.license.id || value.license.name)
        const expression = licenses.join(' AND ') || 'Not declared in package metadata; see package license text below.'
        const [key, row] = record('npm', item.name, item.version, { license: expression, texts: {} })
        if (row.license !== expression) throw new Error('Inconsistent locked license: ' + item.name)
        row.sources.add(name)
        const workspace = archived ? null : wippyWorkspaceTexts(item, path, root)
        if (workspace === null) components.set(key, item)
        else Object.assign(row.texts, workspace[1])
      }
    } else if (basename(path) === 'Cargo.lock') {
      const metadata = json(['cargo', 'metadata', '--locked', '--format-version', '1'], dirname(path))
      for (const item of metadata.packages) {
        if (metadata.workspace_members.includes(item.id)) continue
        const texts = cargoTexts(item)
        if (!item.license && !Object.keys(texts).length) {
          throw new Error('Cargo dependency has neither license metadata nor text: ' + item.name)
        }
        const [, row] = record('cargo', item.name, item.version, { license: item.license || 'See package license text below.', texts })
        row.sources.add(name)
      }
    }
  }
  const pending = [...components.keys()].sort()
  const worker = async () => {
    for (let key = pending.shift(); key !== undefined; key = pending.shift()) {
      const [license, texts] = await npmTexts(components.get(key), cache, download)
      const row = records.get(key)
      if (row.license.startsWith('Not declared') && typeof license === 'string' && license.trim()) row.license = license
      if (!Object.keys(texts).length && row.license.startsWith('Not declared')) {
        throw new Error('npm dependency has neither license metadata nor text: ' + row.name)
      }
      row.texts = texts
    }
  }
  await Promise.all(Array.from({ length: 4 }, worker))
  return records
}

const ordered = (a, b) => (a < b ? -1 : a > b ? 1 : 0)

function splitLines(text) {
  const lines = text.split(new RegExp(LINE_BREAK, 'g'))
  if (lines.at(-1) === '') lines.pop()
  return lines
}

export function render(existing, records) {
  const lines = [trimEnd(existing.split(MARKER)[0]) + '\n\n' + MARKER, '', '## Locked npm and Cargo dependencies', '',
    'Generated from production npm lock entries with `npm sbom` and from',
    'Cargo lock entries with `cargo metadata --locked`. Build-only Cargo',
    'dependencies are included. Wippy module licenses remain in their published',
    'packages. Curated notices above cover dependencies outside these ecosystems.',
    'Package-provided license and attribution texts below retain their original wording.', '']
  const licenseTexts = new Map()
  for (const [, row] of [...records].sort(([a], [b]) => ordered(a, b))) {
    lines.push(`### ${row.ecosystem}: ${row.name}@${row.version}`, '', 'License: ' + row.license, '',
      'Lockfiles: ' + [...row.sources].sort().map((path) => '`' + path + '`').join(', '), '')
    for (const [file, text] of Object.entries(row.texts).sort(([a], [b]) => ordered(a, b))) {
      const identity = sha256(text)
      licenseTexts.set(identity, text)
      lines.push(`${file}: [License text](#license-text-${identity})`, '')
    }
  }
  for (const [identity, text] of [...licenseTexts].sort(([a], [b]) => ordered(a, b))) {
    const longest = Math.max(0, ...(text.match(/`+/g) ?? []).map((run) => run.length))
    const fence = '`'.repeat(Math.max(3, longest + 1))
    lines.push('## License text ' + identity, '', fence + 'text', splitLines(text).map(trimEnd).join('\n'), fence, '')
  }
  return trimEnd(lines.join('\n')) + '\n'
}

function sourceSymlinkError(root, path) {
  let target
  try {
    target = realpathSync(path)
  } catch (error) {
    return error.code === 'ENOENT' ? 'source symlink is dangling' : 'source symlink cannot be resolved'
  }
  if (!within(target, root)) return 'source symlink escapes repository root'
  if (!isFile(target)) return 'source symlink target is not a regular file'
  if (!SOURCE_SUFFIXES.has(extname(target))) return 'source symlink target is not a source file'
  if (relative(root, target).split(sep).some((part) => IGNORED_SOURCE_PARTS.has(part))) {
    return 'source symlink targets ignored source area'
  }
  return null
}

export function headerFindings(root, changes, previous = {}) {
  const findings = []
  for (const [status, name] of changes) {
    const path = join(root, name)
    if (!SOURCE_SUFFIXES.has(extname(name))) continue
    if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) {
      const error = sourceSymlinkError(root, path)
      if (error) findings.push(`${name}: ${error}`)
      continue
    }
    if (!isFile(path)) continue
    if (name.split('/').some((part) => IGNORED_SOURCE_PARTS.has(part))) continue
    const required = status === 'A' || (previous[name] ?? '').slice(0, 2048).includes('SPDX-License-Identifier:')
    if (required && !/SPDX-License-Identifier:\s*\S+/.test(readText(path).slice(0, 2048))) {
      findings.push(name + ': missing SPDX-License-Identifier')
    }
  }
  return findings
}

async function main() {
  const { values } = parseArgs({ options: {
    root: { type: 'string' },
    cache: { type: 'string' },
    check: { type: 'boolean', default: false },
    // Check SPDX headers on source additions since this Git revision.
    base: { type: 'string' },
  } })
  if (!values.root || !values.cache) throw new Error('--root and --cache are required')
  const root = realpathSync(resolve(values.root))
  mkdirSync(values.cache, { recursive: true })
  if (values.base) {
    const data = output('git', ['diff', '--no-renames', '--name-status', '-z', '--diff-filter=AM', values.base], root)
      .split('\0').slice(0, -1)
    const changes = []
    for (let index = 0; index < data.length; index += 2) changes.push([data[index], data[index + 1]])
    const previous = Object.fromEntries(changes
      .filter(([status, name]) => status === 'M' && SOURCE_SUFFIXES.has(extname(name)))
      .map(([, name]) => [name, output('git', ['show', `${values.base}:${name}`], root)]))
    const findings = headerFindings(root, changes, previous)
    if (findings.length) throw new Error(findings.join('\n'))
  }
  const target = join(root, 'THIRD_PARTY_NOTICES.md')
  const license = existsSync(join(root, 'LICENSE.md')) ? 'LicenseRef-KickSide-Community-1.0' : 'MIT'
  const present = existsSync(target)
  const existing = present ? readText(target) : `<!-- SPDX-License-Identifier: ${license} -->\n# Third-Party Notices\n`
  const expected = render(existing, await collect(root, values.cache))
  if (values.check) {
    if (!present || existing !== expected) throw new Error('THIRD_PARTY_NOTICES.md differs; run legal-notices to regenerate it.')
    console.log(basename(root) + ': third-party notices match locked dependencies')
  } else {
    writeFileSync(target, expected)
    console.log(basename(root) + ': third-party notices generated')
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error.message)
    process.exitCode = 1
  })
}
