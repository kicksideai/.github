// What a module pack must hold before it is published. check() reads one pack on its own and against the published pack of the same module, together() reads all
// packs of an installation. Every finding is { rule, stop, text, id, path }: stop says that the release waits until the finding is fixed or accepted by name.
// Reading a pack needs zstd in Node (22.15 or later).
import { execFileSync } from 'node:child_process'
import { posix } from 'node:path'
import * as zlib from 'node:zlib'

const decompressZstd = zlib.zstdDecompressSync
  ? bytes => zlib.zstdDecompressSync(bytes)
  : bytes => execFileSync('zstd', ['-dc', '-q'], { input: bytes, maxBuffer: 1 << 28 })

export function unpackMessage(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength); let at = 0
  const take = (size, read) => { const value = read(at); at += size; return value }
  const text = size => take(size, from => bytes.toString('utf8', from, from + size))
  const list = size => Array.from({ length: size }, value)
  const map = size => { const out = {}; for (let index = 0; index < size; index += 1) { const key = String(value()); out[key] = value() } return out }
  const whole = number => Number(number)
  function value() {
    const tag = take(1, from => bytes[from])
    if (tag < 0x80) return tag
    if (tag < 0x90) return map(tag & 0x0f)
    if (tag < 0xa0) return list(tag & 0x0f)
    if (tag < 0xc0) return text(tag & 0x1f)
    if (tag >= 0xe0) return tag - 256
    switch (tag) {
      case 0xc0: return null
      case 0xc2: return false
      case 0xc3: return true
      case 0xc4: case 0xc5: case 0xc6: { const size = length(tag - 0xc4); return take(size, from => bytes.subarray(from, from + size)) }
      case 0xca: return take(4, from => view.getFloat32(from))
      case 0xcb: return take(8, from => view.getFloat64(from))
      case 0xcc: return take(1, from => view.getUint8(from))
      case 0xcd: return take(2, from => view.getUint16(from))
      case 0xce: return take(4, from => view.getUint32(from))
      case 0xcf: return whole(take(8, from => view.getBigUint64(from)))
      case 0xd0: return take(1, from => view.getInt8(from))
      case 0xd1: return take(2, from => view.getInt16(from))
      case 0xd2: return take(4, from => view.getInt32(from))
      case 0xd3: return whole(take(8, from => view.getBigInt64(from)))
      case 0xd9: case 0xda: case 0xdb: return text(length(tag - 0xd9))
      case 0xdc: case 0xdd: return list(length(tag - 0xdc + 1))
      case 0xde: case 0xdf: return map(length(tag - 0xde + 1))
      default: throw new Error(`unknown type 0x${tag.toString(16)} at byte ${at - 1} of a pack frame`)
    }
  }
  function length(power) { return power === 0 ? take(1, from => view.getUint8(from)) : power === 1 ? take(2, from => view.getUint16(from)) : take(4, from => view.getUint32(from)) }
  const out = value(); if (at !== bytes.length) throw new Error('a pack frame holds more than one value')
  return out
}

const identity = ({ ns, name }) => `${ns}:${name}`

// The registry entries of a pack by id, the files of its embedded directories by id, and its size.
export function readPack(bytes) {
  if (bytes.toString('latin1', 0, 9) !== 'WIPPYPACK') throw new Error('not a pack')
  const frame = (offset, size) => unpackMessage(decompressZstd(bytes.subarray(offset, offset + size)))
  const index = frame(Number(bytes.readBigUInt64LE(bytes.length - 16)), Number(bytes.readBigUInt64LE(bytes.length - 8)))
  const entries = new Map()
  for (const row of frame(index.Entries.Offset, index.Entries.Size) ?? []) {
    if (entries.has(identity(row.ID))) throw new Error(`${identity(row.ID)}: twice in one pack`)
    entries.set(identity(row.ID), { kind: row.Kind, meta: row.Meta ?? {}, data: row.Data ?? {} })
  }
  const trees = new Map((index.Resources ?? []).map(resource => [identity(resource.ID), Object.keys(frame(resource.Frame.Offset, resource.Frame.Size).Files ?? {})]))
  return { entries, trees, size: bytes.length }
}

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const same = (a, b) => a === b || (Array.isArray(a) ? Array.isArray(b) && a.length === b.length && a.every((item, index) => same(item, b[index]))
  : isObject(a) && isObject(b) && Object.keys(a).length === Object.keys(b).length && Object.keys(a).every(key => key in b && same(a[key], b[key])))
const sorted = values => [...new Set(values)].sort()
const parsed = value => typeof value === 'string' ? JSON.parse(value) : value
const NAMED = ['properties', 'patternProperties', '$defs', 'definitions', 'dependentSchemas']; const LISTED = ['allOf', 'anyOf', 'oneOf', 'prefixItems']
const NESTED = ['items', 'additionalItems', 'contains', 'additionalProperties', 'unevaluatedProperties', 'unevaluatedItems', 'propertyNames', 'not', 'if', 'then', 'else']
const LOWEST = ['minimum', 'minLength', 'minItems', 'minProperties', 'exclusiveMinimum']; const HIGHEST = ['maximum', 'maxLength', 'maxItems', 'maxProperties', 'exclusiveMaximum']
const NOTES = new Set(['properties', 'required', 'description', 'title', '$schema', 'default', 'examples', '$id', '$comment', 'deprecated'])

// A schema without its defaults; names of properties and instance data stay as they are.
function withoutDefaults(schema) {
  if (!isObject(schema)) return schema
  const out = { ...schema }; delete out.default
  for (const key of NAMED) if (isObject(out[key])) out[key] = Object.fromEntries(Object.entries(out[key]).map(([name, item]) => [name, withoutDefaults(item)]))
  for (const key of LISTED) if (Array.isArray(out[key])) out[key] = out[key].map(withoutDefaults)
  for (const key of NESTED) if (isObject(out[key])) out[key] = withoutDefaults(out[key])
  return out
}

// Whether every value the published schema accepts also meets the constraint. What it cannot prove is not implied.
function implied(old, constraint) {
  if (constraint === true || old === false) return true
  if (!isObject(old) || !isObject(constraint)) return same(old, constraint)
  const before = withoutDefaults(old); const after = { ...before, ...withoutDefaults(constraint) }
  if ('oneOf' in constraint && !same(constraint.oneOf, old.oneOf)) return false
  for (const key of ['properties', 'patternProperties', 'dependentSchemas']) {
    for (const [name, item] of Object.entries(constraint[key] ?? {})) {
      const rest = key === 'properties' && !Object.keys(before.patternProperties ?? {}).length ? before.additionalProperties ?? {} : {}
      const inherited = before[key]?.[name] ?? rest
      if (!implied(inherited === true ? {} : inherited, item)) return false
    }
    if (key in constraint) after[key] = before[key] ?? {}
  }
  for (const key of ['items', 'additionalProperties']) {
    const inherited = before[key] ?? {}
    if (isObject(constraint[key]) && !implied(inherited === true ? {} : inherited, constraint[key])) return false
  }
  return schemaChanges(before, after).length === 0
}

// The changes of a schema that refuse a value which the published one accepts, or that no longer promise what it promised.
export function schemaChanges(old, now, path = '') {
  const out = []; const add = (rule, where) => out.push([rule, where])
  if (!isObject(old) || !isObject(now)) return same(old, now) ? [] : [['schema_changed', path]]
  const properties = now.properties ?? {}; const optional = name => 'default' in (isObject(properties[name]) ? properties[name] : {})
  for (const name of sorted(now.required ?? [])) if (!(old.required ?? []).includes(name) && !optional(name)) add('new_required', `${path}/required/${name}`)
  for (const name of sorted(Object.keys(old.properties ?? {}))) {
    if (!(name in properties)) add('removed_property', `${path}/properties/${name}`)
    else out.push(...schemaChanges(old.properties[name], properties[name], `${path}/properties/${name}`))
  }
  for (const key of sorted([...Object.keys(old), ...Object.keys(now)]).filter(name => !NOTES.has(name))) {
    const a = old[key]; const b = now[key]; const changed = () => add('schema_changed', `${path}/${key}`)
    if (same(a, b)) continue
    if (key === 'dependentRequired') {
      for (const [trigger, required] of Object.entries(b ?? {})) {
        const covered = [...(a?.[trigger] ?? []), ...(old.required ?? [])]
        for (const name of sorted(required)) if (!covered.includes(name) && !optional(name)) add('new_required', `${path}/dependentRequired/${trigger}/${name}`)
      }
    } else if (key === 'items' && a !== undefined && b !== undefined) out.push(...schemaChanges(a, b, `${path}/items`))
    else if (['$defs', 'definitions'].includes(key) && a === undefined && isObject(b)) continue
    else if (['$defs', 'definitions', 'patternProperties', 'dependentSchemas'].includes(key) && isObject(a) && isObject(b)) {
      for (const name of sorted(Object.keys(a))) { if (name in b) out.push(...schemaChanges(a[name], b[name], `${path}/${key}/${name}`)); else add('schema_changed', `${path}/${key}/${name}`) }
    } else if (key === 'anyOf' && a === undefined && Array.isArray(b)) { if (!b.some(branch => implied(old, branch))) changed() } else if (['oneOf', 'anyOf'].includes(key) && Array.isArray(a) && Array.isArray(b)) {
      a.forEach((branch, index) => { if (!b.some(candidate => schemaChanges(branch, candidate).length === 0)) add('schema_changed', `${path}/${key}/${index}`) })
    } else if (LOWEST.includes(key)) { if (b !== undefined && (a === undefined || b > a)) changed() } else if (HIGHEST.includes(key)) { if (b !== undefined && (a === undefined || b < a)) changed() } else if (key === 'enum') {
      if (b !== undefined && (a === undefined || a.some(value => !b.some(other => same(value, other))))) changed()
    } else if (key === 'type') { if (b !== undefined && (a === undefined || [a].flat().some(value => ![b].flat().includes(value)))) changed() } else if (key === 'additionalProperties') {
      if (isObject(b)) out.push(...schemaChanges(isObject(a) ? a : {}, b, `${path}/additionalProperties`)); else if (b === false) changed()
    } else changed()
  }
  return out
}

// An entry that others name by its id: installed applications, stored roles, saved components and other modules. Removing a private entry, function or library is only noted.
const named = ({ kind, meta }) => meta.private !== true && !(kind === 'library.lua' || (kind.startsWith('function.') || kind.startsWith('process.')) && !['tool', 'migration'].includes(meta.type))
const hasDefault = entry => entry.data.default !== undefined && entry.data.default !== null

// Every change of the published entries that an installation can notice.
export function compare(old, now) {
  const out = []; const add = (id, rule, path = '', stop = true) => out.push({ rule, stop, id, path })
  for (const id of sorted(old.keys())) {
    const a = old.get(id); const b = now.get(id)
    if (!b) { add(id, 'removed_entry', '', named(a)); continue }
    if (a.kind !== b.kind) { add(id, 'changed_kind'); continue }
    // A field that an answer always holds from now on is a promise, not a demand.
    const schemas = (before, after, path, answer = false) => {
      if (!before) return
      if (!after) add(id, 'removed_schema', path); else for (const [rule, where] of schemaChanges(parsed(before), parsed(after), path)) if (!(answer && rule === 'new_required')) add(id, rule, where)
    }
    if (String(a.meta.type ?? '').split('.').some(part => ['event', 'trait'].includes(part)) && a.meta.type !== b.meta.type) add(id, 'changed_public_type', '/meta/type')
    for (const side of ['input', 'output']) {
      const events = entry => sorted((entry.meta.events?.[side] ?? []).map(item => item.type))
      for (const event of events(a)) if (!events(b).includes(event)) add(id, 'removed_event', `/meta/events/${side}/${event}`)
    }
    if (a.kind === 'http.endpoint') for (const key of ['path', 'method']) if (a.data[key] !== b.data[key]) add(id, 'changed_endpoint', `/${key}`)
    if (a.kind === 'ns.requirement' && hasDefault(a) && !hasDefault(b)) add(id, 'removed_default', '/default')
    if (a.meta?.type === 'migration' && (b.meta?.type !== 'migration' || !same(a.data, b.data) || a.meta.timestamp !== b.meta.timestamp || !same(a.meta.depends_on, b.meta.depends_on))) add(id, 'changed_migration')
    if (a.kind === 'ns.dependency' && b.kind === 'ns.dependency' && String(a.data.version ?? '*') !== String(b.data.version ?? '*')) add(id, 'changed_dependency_floor', `${a.data.version ?? '*'} -> ${b.data.version ?? '*'}`, false)
    schemas(a.data.schema, b.data.schema, '/schema')
    for (const side of ['input_schema', 'output_schema']) schemas(a.meta[side], b.meta[side], `/meta/${side}`, side === 'output_schema')
    if (a.kind === 'contract.binding') for (const binding of a.data.contracts ?? []) {
      const path = `/contracts/${binding.contract}`; const kept = (b.data.contracts ?? []).find(item => item.contract === binding.contract)
      if (!kept) add(id, 'removed_binding_contract', path); else for (const method of sorted(Object.keys(binding.methods ?? {}))) if (!(method in (kept.methods ?? {}))) add(id, 'removed_binding_method', `${path}/methods/${method}`)
    }
    if (a.kind === 'contract.definition') for (const method of a.data.methods ?? []) {
      const path = `/methods/${method.name}`; const kept = (b.data.methods ?? []).find(item => item.name === method.name)
      if (!kept) { add(id, 'removed_method', path); continue }
      for (const side of ['input_schemas', 'output_schemas']) {
        const before = method[side] ?? []; const after = kept[side] ?? []
        if (before.length !== after.length) add(id, after.length < before.length ? 'removed_schema' : 'added_schema', `${path}/${side}`)
        before.slice(0, after.length).forEach((item, index) => {
          const where = `${path}/${side}/${index}`
          if (item.format !== after[index].format) add(id, 'schema_changed', `${where}/format`)
          else if (item.format === 'application/schema+json') schemas(item.definition, after[index].definition, where, side === 'output_schemas')
          else if (!same(item, after[index])) add(id, 'schema_changed', where)
        })
      }
    }
  }
  for (const id of sorted(now.keys())) {
    if (old.has(id)) continue
    const added = now.get(id)
    if (added.kind === 'ns.requirement' && !hasDefault(added)) add(id, 'new_requirement')
    else if (added.meta?.type === 'migration') add(id, 'new_migration', '', false)
    else add(id, 'new_entry', '', false)
  }
  return out
}

const stripComment = line => {
  let quote = ''
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]
    if (quote) {
      if (ch === '\\' && quote === '"') i += 1
      else if (ch === quote) quote = ''
    } else if (ch === '"' || ch === "'") quote = ch
    else if (ch === '#') return line.slice(0, i)
  }
  return line
}
const unquote = raw => {
  const text = raw.trim()
  if (text.length >= 2 && text.startsWith("'") && text.endsWith("'")) return text.slice(1, -1).replace(/''/g, "'")
  if (text.length >= 2 && text.startsWith('"') && text.endsWith('"')) return JSON.parse(text)
  return text
}
const splitInlineList = raw => {
  const body = raw.trim().slice(1, -1).trim()
  if (!body) return []
  const items = []; let start = 0; let quote = ''
  for (let i = 0; i <= body.length; i += 1) {
    const ch = body[i]
    if (quote) {
      if (ch === '\\' && quote === '"') i += 1
      else if (ch === quote) quote = ''
    } else if (ch === '"' || ch === "'") quote = ch
    else if (ch === ',' || i === body.length) { const item = unquote(body.slice(start, i)); if (item) items.push(item); start = i + 1 }
  }
  return items
}

// Parse exclude and exclude_meta from a module's wippy.yaml.
export function parseWippyExclusions(yamlText) {
  const exclude = []; const excludeMeta = {}
  let section = ''; let metaKey = ''; let metaIndent = -1
  for (const rawLine of String(yamlText ?? '').replace(/\r/g, '').split('\n')) {
    const line = stripComment(rawLine).trimEnd()
    if (!line.trim()) continue
    const indent = line.length - line.trimStart().length
    const trimmed = line.trim()
    if (indent === 0) {
      metaKey = ''; metaIndent = -1
      const match = /^(exclude|exclude_meta):(.*)$/.exec(trimmed)
      if (!match) { section = ''; continue }
      section = match[1]
      const rest = match[2].trim()
      if (section === 'exclude' && rest.startsWith('[') && rest.endsWith(']')) exclude.push(...splitInlineList(rest))
      continue
    }
    if (section === 'exclude') {
      const item = /^-\s+(.*)$/.exec(trimmed)
      if (item) exclude.push(unquote(item[1]))
    } else if (section === 'exclude_meta') {
      const item = /^-\s+(.*)$/.exec(trimmed)
      if (item && metaKey) { excludeMeta[metaKey].push(unquote(item[1])); continue }
      const entry = /^([A-Za-z0-9_.-]+):(.*)$/.exec(trimmed)
      if (entry && (metaIndent < 0 || indent <= metaIndent)) {
        metaKey = entry[1]; metaIndent = indent; excludeMeta[metaKey] = []
        const rest = entry[2].trim()
        if (rest.startsWith('[') && rest.endsWith(']')) excludeMeta[metaKey].push(...splitInlineList(rest))
      }
    }
  }
  return { exclude, excludeMeta }
}

const globRegex = (pattern, sep) => {
  const escapedSep = sep === ':' ? ':' : '\\/'
  let out = '^'
  for (let i = 0; i < pattern.length; i += 1) {
    if (pattern[i] === '*' && pattern[i + 1] === '*') { out += '.*'; i += 1 }
    else if (pattern[i] === '*') out += `[^${escapedSep}]*`
    else if (pattern[i] === '?') out += `[^${escapedSep}]`
    else out += pattern[i].replace(/[.+^${}()|[\]\\]/g, '\\$&')
  }
  return new RegExp(out + '$')
}
const matchesExclusions = (id, kind, meta, data, exclusions) => {
  if (String(data.component ?? '') === 'wippy/test' || meta.test_only) return true
  for (const [key, values] of Object.entries(exclusions.excludeMeta ?? {})) if (values.includes(meta[key])) return true
  const isDir = ['fs.directory', 'fs.embed'].includes(kind) && data.directory
  const dir = isDir ? String(data.directory).replace(/^\.\//, '').replace(/\/+$/, '') : ''
  for (const pattern of exclusions.exclude ?? []) {
    if (pattern.includes(':')) { if (globRegex(pattern, ':').test(id)) return true }
    else if (isDir) { const re = globRegex(pattern, '/'); if (re.test(dir) || re.test(`${dir}/`)) return true }
  }
  return false
}

const TEST_NAME = /(?:^|[.:_-])(?:tests|fixture|fixtures|test_support|test_helper)(?:$|[.:_-])/; const TEST_TYPES = ['test', 'test_helper', 'test_support']; const TEST_DIRECTORIES = ['test', 'tests', 'fixtures', 'test-support']
const MEMBERS = 'kickside.security.groups:members'

// What is wrong with the pack of a module by itself. An application may hold entries of the app namespaces, a module may not.
export function own({ entries, trees }, { application = false, exclusions } = {}) {
  const out = []; const add = (id, rule, path = '', stop = true) => out.push({ rule, stop, id, path })
  if (![...entries.values()].some(entry => entry.kind === 'ns.definition')) add('', 'no_definition')
  const mounts = [...entries.entries()].filter(([, entry]) => entry.kind === 'http.static').map(([id, entry]) => ({ id, ...entry.data }))
  const usedMounts = new Set()
  for (const [id, { kind, meta, data }] of entries) {
    const namespace = id.split(':')[0]; const component = String(data.component ?? '')
    const files = ['fs.directory', 'fs.embed'].includes(kind) && String(data.directory ?? '').split('/').some(part => TEST_DIRECTORIES.includes(part))
    if (!application && (namespace === 'app' || namespace.startsWith('app.'))) add(id, 'application_entry')
    else if (exclusions) { if (matchesExclusions(id, kind, meta, data, exclusions)) add(id, 'test_entry') }
    else if (component === 'wippy/test' || component.includes('test-support') || files || TEST_NAME.test(id) || /(?:^|[.])test(?:$|[._])/.test(namespace) || /_test$|:test$/.test(id) || namespace.endsWith('_test') || TEST_TYPES.includes(meta.type) || meta.test_only) add(id, 'test_entry')
    if (kind === 'ns.dependency' && !/^(\*|[<>~^].*)$/.test(String(data.version ?? '*').trim())) add(id, 'exact_dependency', `/version/${data.version}`)
    if (kind === 'ns.requirement' && id.endsWith(':user_security_scope') && (meta.value_kind !== 'security.scope' || data.default !== MEMBERS)) add(id, 'member_scope_default', '/default')
    if (['view.page', 'view.component'].includes(meta.type) && meta.entry_point) {
      const url = '/' + posix.join(meta.url ?? '', meta.base_path ?? '', meta.entry_point).replace(/^\/+/, '')
      const mount = mounts.filter(item => url.startsWith(`${String(item.path ?? '').replace(/\/+$/, '')}/`)).sort((a, b) => String(b.path ?? '').length - String(a.path ?? '').length)[0]
      if (mount) {
        usedMounts.add(mount.id)
        if (!(trees.get(mount.fs) ?? []).includes(url.slice(String(mount.path ?? '').replace(/\/+$/, '').length).replace(/^\/+/, ''))) add(id, 'missing_entry_point', url)
      }
    }
  }
  for (const mount of mounts) {
    if (usedMounts.has(mount.id)) continue
    const indexFile = String(mount.options?.index ?? 'index.html').replace(/^\/+/, '')
    if (!(trees.get(mount.fs) ?? []).includes(indexFile)) add(mount.id, 'missing_entry_point', mount.path || mount.fs)
  }
  return out
}

const TEXT = {
  removed_entry: 'the published entry is gone', changed_kind: 'the entry has another kind than the published one', changed_public_type: 'the event or trait has another type', removed_event: 'a declared event is gone',
  changed_endpoint: 'the endpoint has another path or method', removed_default: 'the requirement has lost its default', new_requirement: 'a new requirement has no default, so an update cannot bind it', removed_schema: 'a published schema is gone',
  added_schema: 'a method has one more schema than published', schema_changed: 'the schema is narrower than the published one', new_required: 'a field is required now and has no default', removed_property: 'a published field is gone',
  removed_binding_contract: 'the binding no longer offers a contract', removed_binding_method: 'the binding no longer offers a method', removed_method: 'the contract has lost a method', no_definition: 'the pack holds no ns.definition',
  application_entry: 'a module pack holds an entry of the application', test_entry: 'the pack holds a test or a fixture', exact_dependency: 'the dependency names one exact version', member_scope_default: `the scope requirement does not default to ${MEMBERS}`,
  missing_entry_point: 'the page or component starts from a file that is not in the pack', small_pack: 'the pack has less than half the size of the published one', missing_files: 'an embedded directory of the published pack is gone or empty', same_endpoint: 'two endpoints answer the same method and path',
  changed_migration: 'a published migration was changed', new_entry: 'new entry', new_migration: 'new migration', changed_dependency_floor: 'dependency floor changed',
}

export const describe = ({ id, path, rule }) => `${id}${path ? ` ${path}` : ''}: ${TEXT[rule]}`

// All findings of one pack. published is the pack of the last published version, null for a first release. accepted holds the changes somebody has agreed to by name:
// { module, from, rule, id, path, reason, by }; allow lists entry ids whose removal is permitted for this release; one that matches no finding is itself a finding.
export function check(bytes, { module, published = null, from = '', application = false, accepted = [], exclusions, allow = [] }) {
  const pack = readPack(bytes); const found = own(pack, { application, exclusions })
  if (published) {
    const old = readPack(published); found.push(...compare(old.entries, pack.entries))
    if (pack.size * 2 < old.size) found.push({ rule: 'small_pack', stop: true, id: '', path: `${pack.size} of ${old.size} bytes` })
    for (const [id, files] of old.trees) if (files.length && !pack.trees.get(id)?.length) found.push({ rule: 'missing_files', stop: true, id, path: '' })
  }
  const allowed = allow.map(id => ({ module, from, rule: 'removed_entry', id, path: '', reason: '--allow', by: 'cli' }))
  const agreed = [...accepted, ...allowed].filter(item => item.module === module && item.from === from); const used = new Set()
  const out = found.map(item => {
    const match = agreed.find(entry => entry.rule === item.rule && entry.id === item.id && (entry.path ?? '') === item.path && entry.reason && entry.by); if (match) used.add(match)
    return { ...item, stop: item.stop && !match, text: `${module} ${describe(item)}${match ? ` (accepted by ${match.by}: ${match.reason})` : ''}` }
  })
  for (const entry of agreed) if (!used.has(entry)) out.push({ rule: 'unused_acceptance', stop: true, id: entry.id, path: entry.path ?? '', text: `${module} ${entry.id}: the accepted change ${entry.rule} is not in this pack` })
  return out
}

// Findings over the packs of one installation: two endpoints of one router that answer the same request. An endpoint without a router of its own gets it from the
// requirement that targets it, and two requirements can be bound to different routers.
export function together(packs) {
  const seen = new Map(); const out = []; const read = packs.map(([module, bytes]) => [module, readPack(bytes).entries]); const routers = new Map()
  for (const [, entries] of read) for (const [id, { kind, data }] of entries) if (kind === 'ns.requirement') for (const target of data.targets ?? []) if (/^\.?meta\.router$/.test(target.path)) routers.set(target.entry, data.default ?? id)
  for (const [module, entries] of read) for (const [id, { kind, meta, data }] of entries) {
    if (kind !== 'http.endpoint') continue
    const key = `${meta.router ?? routers.get(id) ?? ''} ${String(data.method ?? 'GET').toUpperCase()} ${String(data.path ?? '').replace(/\{[^}]*\}/g, '{}')}`
    if (seen.has(key)) out.push({ rule: 'same_endpoint', stop: true, id, path: key, text: `${module} ${id}: ${TEXT.same_endpoint}, ${key}, also ${seen.get(key)}` }); else seen.set(key, id)
  }
  return out
}
