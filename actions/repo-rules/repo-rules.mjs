// Packaging rules that hold for every module of a repository. Each finding names the file and, where one line is at
// fault, that line.
import { posix } from 'node:path'
import { pathToFileURL } from 'node:url'
import { LineCounter, isMap, isSeq, parseDocument } from 'yaml'
import { committed } from '../public-source/public_source.mjs'

const TYPES = ['application', 'agent', 'library', 'plugin']
const VISIBILITIES = ['public', 'private']
const EXACT_VERSION = /^\s*=?\s*v?\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?\s*$/
const UNPUBLISHED = new Set(['test', 'tests', 'test-support', 'fixtures', 'node_modules', 'static'])

const published = path => !path.split('/').some(segment => UNPUBLISHED.has(segment))
const list = values => [...values].sort().join(', ') || 'none'
const same = (left, right) => left.size === right.size && [...left].every(value => right.has(value))

// A parsed file: its value and the line of a node in it.
function load(tree, path) {
  const lines = new LineCounter()
  const document = parseDocument(tree[path] ?? '', { lineCounter: lines, version: '1.1' })
  if (document.errors.length) throw new Error(`${path}: ${document.errors[0].message}`)
  return { document, value: document.toJS({ maxAliasCount: -1 }) ?? {}, line: node => lines.linePos(node.range[0]).line }
}

// The registry entries that a module publishes, with the id and the place of each.
function entries(tree, directory) {
  const found = []
  for (const path of Object.keys(tree).sort()) {
    if (!path.startsWith(directory) || !/\.ya?ml$/.test(path) || !published(path.slice(directory.length))) continue
    const { document, value, line } = load(tree, path)
    const nodes = isMap(document.contents) ? document.contents.get('entries', true) : undefined
    if (!value.namespace || !isSeq(nodes)) continue
    for (const [index, node] of nodes.items.entries()) {
      const entry = value.entries[index]
      if (entry?.name) found.push({ entry, id: `${value.namespace}:${entry.name}`, at: `${path}:${line(node)}` })
    }
  }
  return found
}

function checkModule(tree, directory, listed) {
  const at = file => posix.join(directory, file)
  const manifestPath = at('wippy.yaml')
  if (!(manifestPath in tree)) return [`.github/modules.json: ${directory} has no wippy.yaml`]
  const { value: manifest } = load(tree, manifestPath)
  const findings = []
  const report = message => findings.push(`${manifestPath}: ${message}`)

  if (manifest.type !== 'application' && at('wippy.lock') in tree) {
    findings.push(`${at('wippy.lock')}: a module carries no lock in its root; the application that installs it resolves its dependencies`)
  }
  for (const key of ['replace', 'replacement', 'replacements']) {
    if (key in manifest) report(`a published manifest declares no ${key}`)
  }
  if (!TYPES.includes(manifest.type)) report(`type is ${manifest.type ?? 'not declared'}, expected one of ${TYPES.join(', ')}`)
  if (manifest.visibility !== undefined && !VISIBILITIES.includes(manifest.visibility)) report(`visibility is ${manifest.visibility}, expected public or private`)

  if (!VISIBILITIES.includes(listed.visibility)) findings.push(`.github/modules.json: ${directory} declares no visibility of public or private`)
  for (const key of ['organization', 'module', 'type', 'visibility']) {
    if (manifest[key] !== undefined && manifest[key] !== listed[key]) report(`${key} is ${manifest[key]}, .github/modules.json says ${listed[key]}`)
    else if (manifest[key] === undefined && key !== 'visibility' && key !== 'type') report(`${key} is not declared`)
  }
  const embed = new Set(manifest.embed ?? [])
  const listedEmbed = new Set(listed.embed ?? [])
  if (!same(embed, listedEmbed)) report(`embed is ${list(embed)}, .github/modules.json says ${list(listedEmbed)}`)

  const source = posix.join(directory, manifest.directories?.src ?? 'src') + '/'
  const places = new Map()
  const filesystems = new Set()
  const definitions = []
  for (const { entry, id, at: place } of entries(tree, source)) {
    if (places.has(id)) findings.push(`${place}: entry ${id} is also declared at ${places.get(id)}`)
    else places.set(id, place)
    if (entry.kind === 'ns.definition') definitions.push(`${id} (${place})`)
    if (entry.kind === 'fs.directory') {
      filesystems.add(id)
      if (!entry.auto_init && !embed.has(id)) findings.push(`${place}: ${id} is a directory that embed does not list`)
    }
    if (entry.kind === 'ns.dependency' && (typeof entry.version !== 'string' || !entry.version.trim() || EXACT_VERSION.test(entry.version))) {
      findings.push(`${place}: ${id} asks for version ${entry.version ?? '(none)'}, expected a range or '*'`)
    }
  }
  if (definitions.length !== 1) {
    report(`expected exactly one ns.definition, found ${definitions.length} (${definitions.join(', ') || 'none'})`)
  }
  for (const id of embed) {
    if (!filesystems.has(id)) report(`embed names ${id}, which is no fs.directory of the module`)
  }
  return findings
}

export function check(tree) {
  const modules = Object.values(JSON.parse(tree['.github/modules.json'] ?? '{}').modules ?? {})
  if (!modules.length) return ['.github/modules.json: names no module']
  const findings = []
  const directories = new Set(modules.map(module => posix.normalize(module.path)))
  for (const path of Object.keys(tree)) {
    const directory = posix.dirname(path)
    if (posix.basename(path) !== 'wippy.yaml' || !published(directory) || directories.has(directory)) continue
    if ([...directories].some(listed => listed === '.' || directory.startsWith(listed + '/'))) continue
    findings.push(`${path}: the module is missing in .github/modules.json`)
  }
  for (const module of modules) findings.push(...checkModule(tree, posix.normalize(module.path), module))
  return findings
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const tree = committed(process.env.RULES_ROOT || '.')
  const findings = check(tree)
  for (const finding of findings) console.log(finding)
  console.log(`${findings.length} findings`)
  process.exitCode = findings.length ? 1 : 0
}
