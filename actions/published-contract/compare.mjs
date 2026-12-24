import { isDeepStrictEqual as same } from 'node:util'

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const list = value => (Array.isArray(value) ? value : [value])
const has = (value, key) => Object.hasOwn(value ?? {}, key)
const ANNOTATIONS = ['description', 'title', '$schema', 'default', 'examples', '$id']
const NAMED = ['properties', 'patternProperties', '$defs', 'definitions', 'dependentSchemas']
const LOWER = ['minimum', 'minLength', 'minItems', 'minProperties', 'exclusiveMinimum']
const UPPER = ['maximum', 'maxLength', 'maxItems', 'maxProperties', 'exclusiveMaximum']

// A schema without its defaults; property names and instance data such as `const` stay as they are.
function withoutDefaults(schema) {
  if (!isObject(schema)) return schema
  const { default: _, ...result } = schema
  for (const [key, value] of Object.entries(result)) {
    if (NAMED.includes(key) && isObject(value)) result[key] = Object.fromEntries(Object.entries(value).map(([name, item]) => [name, withoutDefaults(item)]))
    else if (['allOf', 'anyOf', 'oneOf', 'prefixItems'].includes(key) && Array.isArray(value)) result[key] = value.map(withoutDefaults)
    else if (['items', 'additionalItems', 'contains', 'additionalProperties', 'unevaluatedProperties', 'unevaluatedItems', 'propertyNames', 'not', 'if', 'then', 'else'].includes(key)) result[key] = withoutDefaults(value)
  }
  return result
}

// Whether every value that the published schema accepts meets the constraint. What cannot be shown counts as no.
function implied(old, constraint) {
  if (constraint === true || old === false) return true
  if (!isObject(old) || !isObject(constraint)) return same(old, constraint)
  if (has(constraint, 'oneOf') && !same(constraint.oneOf, old.oneOf)) return false
  const before = withoutDefaults(old), after = { ...before, ...withoutDefaults(constraint) }
  const inherited = value => (value === true || value === undefined ? {} : value)
  for (const key of ['properties', 'patternProperties', 'dependentSchemas']) {
    if (!has(constraint, key)) continue
    const open = key === 'properties' && !before.patternProperties ? before.additionalProperties : undefined
    if (!Object.entries(constraint[key]).every(([name, item]) => implied(inherited(has(before[key], name) ? before[key][name] : open), item))) return false
    after[key] = before[key] ?? {}
  }
  for (const key of ['items', 'additionalProperties']) {
    if (isObject(constraint[key]) && !implied(inherited(before[key]), constraint[key])) return false
  }
  return schemaChanges(before, after).length === 0
}

// What a caller or a stored value that met the old schema meets differently in the new one: [code, path] pairs.
export function schemaChanges(old, now, path = '') {
  if (!isObject(old) || !isObject(now)) return same(old, now) ? [] : [['schema_changed', path]]
  const found = [], properties = now.properties ?? {}
  const changed = at => found.push(['schema_changed', `${path}/${at}`])
  const descend = (a, b, at) => found.push(...schemaChanges(a, b, `${path}/${at}`))
  const requires = (names, at) => {
    for (const name of names) if (!has(properties[name], 'default')) found.push(['new_required', `${path}/${at}/${name}`])
  }
  requires((now.required ?? []).filter(name => !(old.required ?? []).includes(name)), 'required')
  for (const [name, schema] of Object.entries(old.properties ?? {})) {
    if (has(properties, name)) descend(schema, properties[name], `properties/${name}`)
    else found.push(['removed_property', `${path}/properties/${name}`])
  }
  for (const key of new Set([...Object.keys(old), ...Object.keys(now)])) {
    if (['properties', 'required', ...ANNOTATIONS].includes(key)) continue
    const a = old[key], b = now[key], removed = b === undefined
    if (same(a, b)) continue
    if (key === 'dependentRequired') {
      for (const [trigger, names] of Object.entries(b ?? {})) {
        const covered = [...(a?.[trigger] ?? []), ...(old.required ?? [])]
        requires(names.filter(name => !covered.includes(name)), `dependentRequired/${trigger}`)
      }
    } else if (key === 'items' && a !== undefined && !removed) descend(a, b, key)
    else if (['$defs', 'definitions'].includes(key) && a === undefined) continue
    else if (NAMED.includes(key) && isObject(a) && isObject(b)) {
      for (const name of Object.keys(a)) has(b, name) ? descend(a[name], b[name], `${key}/${name}`) : changed(`${key}/${name}`)
    } else if (key === 'anyOf' && a === undefined) {
      if (!b.some(branch => implied(old, branch))) changed(key)
    } else if (['oneOf', 'anyOf'].includes(key) && Array.isArray(a) && Array.isArray(b)) {
      for (const [index, branch] of a.entries()) if (!b.some(candidate => schemaChanges(branch, candidate).length === 0)) changed(`${key}/${index}`)
    } else if (LOWER.includes(key)) {
      if (!removed && !(a >= b)) changed(key)
    } else if (UPPER.includes(key)) {
      if (!removed && !(a <= b)) changed(key)
    } else if (key === 'enum') {
      if (!removed && !(a ?? [undefined]).every(value => b.some(item => same(item, value)))) changed(key)
    } else if (key === 'type') {
      if (!removed && !list(a).every(type => list(b).includes(type))) changed(key)
    } else if (key === 'additionalProperties') {
      if (isObject(b)) descend(isObject(a) ? a : {}, b, key)
      else if (b === false) changed(key)
    } else changed(key)
  }
  return found
}

const parsed = schema => (typeof schema === 'string' ? JSON.parse(schema) : schema)

function entryChanges(old, now) {
  if (old.kind !== now.kind) return [['kind_changed', '']]
  const found = [], was = old.data ?? {}, is = now.data ?? {}, meta = old.meta ?? {}, metaNow = now.meta ?? {}
  const compareSchema = (a, b, path) => {
    if (!a) return
    found.push(...(b ? schemaChanges(parsed(a), parsed(b), path) : [['schema_removed', path]]))
  }
  if (/(^|\.)(event|trait)(\.|$)/.test(meta.type ?? '') && meta.type !== metaNow.type) found.push(['public_type_changed', '/meta/type'])
  for (const side of ['input', 'output']) {
    const types = (metaNow.events?.[side] ?? []).map(event => event.type)
    for (const { type } of meta.events?.[side] ?? []) if (!types.includes(type)) found.push(['removed_event', `/meta/events/${side}/${type}`])
    compareSchema(meta[`${side}_schema`], metaNow[`${side}_schema`], `/meta/${side}_schema`)
  }
  compareSchema(was.schema, is.schema, '/schema')
  if (old.kind === 'http.endpoint') for (const key of ['path', 'method']) if (was[key] !== is[key]) found.push(['endpoint_changed', `/${key}`])
  if (old.kind === 'ns.requirement' && (was.default ?? null) !== null && (is.default ?? null) === null) found.push(['requirement_default_removed', '/default'])
  if (old.kind === 'contract.binding') {
    for (const { contract, methods } of was.contracts ?? []) {
      const bound = (is.contracts ?? []).find(item => item.contract === contract)
      if (!bound) found.push(['removed_binding_contract', `/contracts/${contract}`])
      else for (const method of Object.keys(methods ?? {})) if (!has(bound.methods, method)) found.push(['removed_binding_method', `/contracts/${contract}/methods/${method}`])
    }
  }
  if (old.kind === 'contract.definition') {
    for (const method of was.methods ?? []) {
      const kept = (is.methods ?? []).find(item => item.name === method.name)
      if (!kept) { found.push(['removed_method', `/methods/${method.name}`]); continue }
      for (const side of ['input_schemas', 'output_schemas']) {
        const before = method[side] ?? [], after = kept[side] ?? [], path = `/methods/${method.name}/${side}`
        if (before.length !== after.length) found.push([after.length < before.length ? 'schema_removed' : 'schema_added', path])
        for (const [index, item] of before.slice(0, after.length).entries()) {
          if (item.format !== after[index].format) found.push(['schema_changed', `${path}/${index}/format`])
          else if (item.format === 'application/schema+json') compareSchema(item.definition, after[index].definition, `${path}/${index}`)
          else if (!same(item, after[index])) found.push(['schema_changed', `${path}/${index}`])
        }
      }
    }
  }
  return found
}

export const isPrivate = entry => entry?.meta?.private === true

// Entries are { id: { kind, meta, data } }. A finding is a change that an installation or a consumer of the published version notices.
export function compare(published, source) {
  const findings = []
  for (const [id, entry] of Object.entries(published)) {
    const changes = has(source, id) ? entryChanges(entry, source[id]) : [['removed_id', '']]
    if (has(source, id) && !isPrivate(entry) && isPrivate(source[id])) changes.push(['made_private', '/meta/private'])
    for (const [code, path] of changes) findings.push({ id, code, path })
  }
  for (const [id, entry] of Object.entries(source)) {
    if (!has(published, id) && entry.kind === 'ns.requirement' && (entry.data?.default ?? null) === null) findings.push({ id, code: 'new_requirement', path: '' })
  }
  const key = ({ id, code, path }) => `${id} ${code} ${path}`
  return findings.sort((a, b) => (key(a) < key(b) ? -1 : 1))
}

// Takes the findings that the repository accepts for this published version out. An acceptance that meets no finding is an error;
// one of an older published version is over.
export function withoutAccepted(module, version, findings, accepted) {
  const rest = [...findings], stale = []
  for (const row of accepted.filter(item => item.module === module && item.published === version)) {
    if (!row.reason?.trim()) throw new Error(`${module}: the accepted change of ${row.id} gives no reason`)
    const at = rest.findIndex(item => item.id === row.id && item.code === row.code && item.path === (row.path ?? ''))
    if (at < 0) stale.push(row)
    else rest.splice(at, 1)
  }
  return { rest, stale }
}
