import assert from 'node:assert/strict'
import { test } from 'node:test'
import { compare, schemaChanges, withoutAccepted } from './compare.mjs'

const base = {
  's:api': { kind: 'http.endpoint', data: { method: 'GET', path: '/items' } },
  's:scope': { kind: 'ns.requirement', data: { default: 's:user' } },
  's:event': { kind: 'registry.entry', meta: { type: 'thread.event' }, data: { schema: { type: 'object', properties: { id: { type: 'string' } } } } },
  's:trait': { kind: 'registry.entry', meta: { type: 'agent.trait' } },
  's:contract': { kind: 'contract.definition', data: { methods: [{ name: 'list', input_schemas: [{ format: 'application/schema+json', definition: '{"type":"object","properties":{"query":{"type":"string"}}}' }] }] } },
  's:binding': { kind: 'contract.binding', meta: { events: { input: [{ type: 's:submit' }] } }, data: { contracts: [{ contract: 's:contract', methods: { list: 's:tool' } }] } },
  's:tool': { kind: 'function.lua', meta: { input_schema: { type: 'object', properties: { payload: { type: 'object', properties: { text: { type: 'string' } } } } } } },
}
const after = change => { const next = structuredClone(base); change(next); return compare(base, next).map(({ id, code, path }) => [id, code, path].join(' ').trim()) }

test('an unchanged module and additions that ask nothing are no findings', () => {
  assert.deepEqual(after(() => {}), [])
  assert.deepEqual(after(next => {
    next['s:tool'].meta.input_schema.properties.extra = { type: 'string' }
    next['s:optional'] = { kind: 'ns.requirement', data: { default: 's:user' } }
    next['s:other'] = { kind: 'http.endpoint', data: { method: 'GET', path: '/other' } }
  }), [])
})

test('every published entry stays, with its kind', () => {
  assert.deepEqual(compare(base, {}).map(row => `${row.id} ${row.code}`), Object.keys(base).sort().map(id => `${id} removed_id`))
  assert.deepEqual(after(next => { next['s:trait'].kind = 'function.lua' }), ['s:trait kind_changed'])
})

test('a published entry stays public', () => {
  assert.deepEqual(after(next => { next['s:tool'].meta.private = true }), ['s:tool made_private /meta/private'])
})

test('endpoints, settings, events and traits keep what others rely on', () => {
  assert.deepEqual(after(next => { next['s:api'].data = { method: 'POST', path: '/renamed' } }), ['s:api endpoint_changed /method', 's:api endpoint_changed /path'])
  assert.deepEqual(after(next => { next['s:scope'].data = {} }), ['s:scope requirement_default_removed /default'])
  assert.deepEqual(after(next => { next['s:new'] = { kind: 'ns.requirement', data: { default: null } } }), ['s:new new_requirement'])
  assert.deepEqual(after(next => { next['s:trait'].meta = {} }), ['s:trait public_type_changed /meta/type'])
  assert.deepEqual(after(next => { next['s:event'].data = {} }), ['s:event schema_removed /schema'])
  assert.deepEqual(after(next => { next['s:binding'].meta.events.input = [] }), ['s:binding removed_event /meta/events/input/s:submit'])
})

test('contracts keep their methods, schemas and bindings', () => {
  assert.deepEqual(after(next => { next['s:contract'].data.methods = [] }), ['s:contract removed_method /methods/list'])
  assert.deepEqual(after(next => { next['s:contract'].data.methods[0].input_schemas = [] }), ['s:contract schema_removed /methods/list/input_schemas'])
  assert.deepEqual(after(next => { next['s:contract'].data.methods[0].input_schemas[0].definition = '{"type":"object","properties":{"query":{"type":"string"}},"required":["query"]}' }),
    ['s:contract new_required /methods/list/input_schemas/0/required/query'])
  assert.deepEqual(after(next => { next['s:binding'].data.contracts[0].methods = {} }), ['s:binding removed_binding_method /contracts/s:contract/methods/list'])
  assert.deepEqual(after(next => { next['s:binding'].data.contracts = [] }), ['s:binding removed_binding_contract /contracts/s:contract'])
})

const text = { type: 'string' }
const object = (properties, rest) => ({ type: 'object', properties, ...rest })
const codes = (old, now) => schemaChanges(old, now).map(row => row.join(' '))

test('a schema may widen and may not narrow', () => {
  const allowed = [
    [object({ a: text }), object({ a: text, b: text })],
    [object({ a: text }), object({ a: { ...text, default: '' } }, { required: ['a'] })],
    [object({ a: { ...text, maxLength: 5, enum: ['x'] } }), object({ a: { type: ['string', 'null'], maxLength: 9, enum: ['x', 'y'] } })],
    [object({ a: { ...text, minLength: 5 } }), object({ a: { ...text, description: 'Any text' } })],
    [{ type: 'object' }, { type: 'object', $defs: { a: text } }],
    [object({ a: {}, b: {} }, { required: ['a', 'b'] }), object({ a: {}, b: {} }, { required: ['a'], dependentRequired: { a: ['b'] } })],
    [{ oneOf: [{ const: 'a', description: 'before' }] }, { oneOf: [{ const: 'a' }, { const: 'b' }] }],
  ]
  for (const [old, now] of allowed) assert.deepEqual(codes(old, now), [])
  const refused = [
    [object({ a: text }), object({}), 'removed_property /properties/a'],
    [object({ a: object({ b: text }) }), object({ a: object({ b: text }, { required: ['b'] }) }), 'new_required /properties/a/required/b'],
    [object({ a: {}, b: {} }, { required: ['a'] }), object({ a: {}, b: {} }, { required: ['a'], dependentRequired: { a: ['b'] } }), 'new_required /dependentRequired/a/b'],
    [{ type: ['string', 'null'] }, text, 'schema_changed /type'],
    [{}, text, 'schema_changed /type'],
    [{ enum: ['x', 'y'] }, { enum: ['x'] }, 'schema_changed /enum'],
    [text, { ...text, minLength: 1 }, 'schema_changed /minLength'],
    [{ maxItems: 5 }, { maxItems: 4 }, 'schema_changed /maxItems'],
    [{ items: text }, { items: { ...text, pattern: '^a' } }, 'schema_changed /items/pattern'],
    [{ type: 'object' }, { type: 'object', additionalProperties: false }, 'schema_changed /additionalProperties'],
    [{ additionalProperties: text }, { additionalProperties: { ...text, maxLength: 5 } }, 'schema_changed /additionalProperties/maxLength'],
    [{ oneOf: [{ const: 'a' }] }, { oneOf: [{ const: 'b' }] }, 'schema_changed /oneOf/0'],
    [{ $defs: { a: text } }, { $defs: {} }, 'schema_changed /$defs/a'],
  ]
  for (const [old, now, finding] of refused) assert.deepEqual(codes(old, now), [finding])
})

test('added alternatives are allowed when the published schema already meets one', () => {
  const old = object({ first: text }, { required: ['first'] })
  assert.deepEqual(codes(old, object({ first: text, second: text }, { anyOf: [{ required: ['first'] }, { required: ['second'] }] })), [])
  const branches = [{ required: ['second'] }, { properties: { first: { type: 'string', minLength: 5 } } }, { properties: { first: { type: 'number' } } },
    { maxProperties: 1 }, { properties: { extra: { type: 'number' } } }, { patternProperties: { '^extra': { type: 'number' } } }]
  for (const branch of branches) assert.deepEqual(codes(old, { ...old, anyOf: [branch] }), ['schema_changed /anyOf'], JSON.stringify(branch))
  const optional = object({ first: { ...text, default: 'example' } })
  assert.deepEqual(codes(optional, { ...optional, anyOf: [{ required: ['first'] }] }), ['schema_changed /anyOf'])
  const constant = { const: { default: 'published' } }
  assert.deepEqual(codes(constant, { ...constant, anyOf: [{ const: { default: 'changed' } }] }), ['schema_changed /anyOf'])
  const exclusive = { oneOf: [{ type: 'number' }] }
  assert.deepEqual(codes(exclusive, { ...exclusive, anyOf: [{ oneOf: [{ type: 'number' }, { type: 'integer' }] }] }), ['schema_changed /anyOf'])
  const patterned = { type: 'object', additionalProperties: false, patternProperties: { '^extra': text } }
  assert.deepEqual(codes(patterned, { ...patterned, anyOf: [{ properties: { extra: { type: 'number' } } }] }), ['schema_changed /anyOf'])
})

test('an accepted change covers one finding of one published version and says why', () => {
  const row = { module: 'a/b', published: '1.0.0', id: 's:trait', code: 'kind_changed', path: '', reason: 'Every caller moved' }
  const findings = [{ id: 's:api', code: 'kind_changed', path: '' }, { id: 's:trait', code: 'kind_changed', path: '' }]
  assert.deepEqual(withoutAccepted('a/b', '1.0.0', findings, [row]), { rest: [findings[0]], stale: [] })
  assert.deepEqual(withoutAccepted('a/b', '1.0.0', [], [row]).stale, [row])
  assert.deepEqual(withoutAccepted('a/b', '1.0.1', [], [row]), { rest: [], stale: [] })
  assert.throws(() => withoutAccepted('a/b', '1.0.0', [], [{ ...row, reason: ' ' }]), /gives no reason/)
})
