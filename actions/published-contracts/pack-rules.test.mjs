// node --test pack-rules.test.mjs (Node 22.15 or later): the comparison of published entries, a module's own rules and whole packs built here.
import assert from 'node:assert/strict'
import test from 'node:test'
import { check, compare, own, parseWippyExclusions, readPack, together, unpackMessage } from './pack-rules.mjs'
import { entry, message, pack } from './test-pack.mjs'

const schema = definition => ({ format: 'application/schema+json', definition: JSON.stringify(definition) })
const BASE = {
  'sample:api': entry('http.endpoint', { data: { method: 'GET', path: '/items' } }),
  'sample:scope': entry('ns.requirement', { data: { default: 'sample:user' } }),
  'sample:events': entry('registry.entry', { meta: { type: 'event.type' } }),
  'sample:trait': entry('registry.entry', { meta: { type: 'trait' } }),
  'sample:contract': entry('contract.definition', { data: { methods: [{ name: 'list', input_schemas: [schema({ type: 'object', properties: { query: { type: 'string' } }, required: ['query'] })], output_schemas: [] }] } }),
  'sample:nested': entry('function.lua', { meta: { type: 'tool', input_schema: { type: 'object', properties: { payload: { type: 'object', properties: { text: { type: 'string' } } } } } } }),
}
const changed = change => { const next = structuredClone(BASE); change(next); return next }
const rules = (old, now) => compare(new Map(Object.entries(old)), new Map(Object.entries(now))).map(item => item.rule)
const tool = input => ({ 's:tool': entry('function.lua', { meta: { type: 'tool', input_schema: input } }) })
const answers = output => ({ 's:tool': entry('function.lua', { meta: { type: 'tool', output_schema: output } }) })
const schemas = (old, now) => rules(tool(old), tool(now))

test('the same entries and optional additions are no finding', () => {
  assert.deepEqual(rules(BASE, BASE), [])
  assert.deepEqual(compare(new Map(Object.entries(BASE)), new Map(Object.entries(changed(next => { next['sample:nested'].meta.input_schema.properties.extra = { type: 'string' }; next['sample:more'] = entry('ns.requirement', { data: { default: 'sample:user' } }) })))).filter(item => item.stop), [])
})
test('every removed public entry stops, a removed private one is noted', () => {
  const found = compare(new Map(Object.entries(BASE)), new Map())
  assert.deepEqual(found.map(item => item.id), Object.keys(BASE).sort()); assert.ok(found.every(item => item.rule === 'removed_entry' && item.stop))
  const quiet = { 's:lib': entry('library.lua'), 's:run': entry('function.lua'), 's:policy': entry('security.policy', { meta: { private: true } }) }
  assert.deepEqual(compare(new Map(Object.entries(quiet)), new Map()).map(item => item.stop), [false, false, false])
  assert.equal(compare(new Map([['s:step', entry('function.lua', { meta: { type: 'migration' } })]]), new Map())[0].stop, true)
})
test('a changed path, method or kind is found', () => {
  assert.deepEqual(rules(BASE, changed(next => { next['sample:api'].data.path = '/renamed'; next['sample:trait'].kind = 'function.lua' })).sort(), ['changed_endpoint', 'changed_kind'])
  assert.deepEqual(rules(BASE, changed(next => { next['sample:api'].data.method = 'POST' })), ['changed_endpoint'])
})
test('a contract keeps its methods and their schemas', () => {
  assert.deepEqual(rules(BASE, changed(next => { next['sample:contract'].data.methods = [] })), ['removed_method'])
  assert.deepEqual(rules(BASE, changed(next => { next['sample:contract'].data.methods[0].input_schemas = [] })), ['removed_schema'])
  assert.deepEqual(rules(BASE, changed(next => { next['sample:contract'].data.methods[0].output_schemas = [schema({})] })), ['added_schema'])
})
test('a binding keeps its contracts and methods', () => {
  const old = { 's:binding': entry('contract.binding', { data: { contracts: [{ contract: 's:service', methods: { read: 's:reader' } }] } }) }
  assert.deepEqual(rules(old, { 's:binding': entry('contract.binding', { data: { contracts: [{ contract: 's:service', methods: {} }] } }) }), ['removed_binding_method'])
  assert.deepEqual(rules(old, { 's:binding': entry('contract.binding', { data: { contracts: [] } }) }), ['removed_binding_contract'])
})
test('a requirement keeps its default and a new one has one', () => {
  const found = compare(new Map(Object.entries(BASE)), new Map(Object.entries(changed(next => { next['sample:new'] = entry('ns.requirement'); delete next['sample:scope'].data.default }))))
  assert.deepEqual(found.filter(item => item.stop).map(item => item.rule).sort(), ['new_requirement', 'removed_default'])
  assert.deepEqual(rules(BASE, changed(next => { next['sample:new'] = entry('ns.requirement', { data: { default: null } }) })), ['new_requirement'])
})
test('events and traits keep their type and declared events', () => {
  for (const id of ['sample:events', 'sample:trait']) assert.deepEqual(rules(BASE, changed(next => { delete next[id].meta.type })), ['changed_public_type'])
  const faces = input => ({ 's:kind': entry('contract.binding', { meta: { events: { input, output: [{ type: 's:done' }] } } }) })
  assert.deepEqual(rules(faces([{ type: 's:submit' }]), faces([])), ['removed_event'])
})
test('an input demands nothing new', () => {
  const payload = { type: 'object', properties: { payload: { type: 'object', properties: { text: { type: 'string' } } } } }; const next = structuredClone(payload); next.properties.payload.required = ['text']
  assert.deepEqual(schemas(payload, next), ['new_required']); next.properties.payload.properties.text.default = ''; assert.deepEqual(schemas(payload, next), [])
  assert.deepEqual(schemas({ type: 'object', properties: { a: {} } }, { type: 'object', properties: {} }), ['removed_property'])
  assert.deepEqual(schemas({ type: 'object', required: ['a', 'b'], properties: { a: {}, b: {} } }, { type: 'object', required: ['a'], dependentRequired: { a: ['b'] }, properties: { a: {}, b: {} } }), [])
  assert.deepEqual(schemas({ type: 'object', required: ['a'], properties: { a: {}, b: {} } }, { type: 'object', required: ['a'], dependentRequired: { a: ['b'] }, properties: { a: {}, b: {} } }), ['new_required'])
})
test('an answer may promise more and may not drop a field', () => {
  const old = { type: 'object', properties: { id: { type: 'string' }, status: { type: 'string' } } }
  assert.deepEqual(rules(answers(old), answers({ ...old, required: ['status'] })), [])
  assert.deepEqual(rules(answers(old), answers({ type: 'object', properties: { id: { type: 'string' } } })), ['removed_property'])
})
test('a narrower type, enum, limit or pattern is found, a wider one is not', () => {
  const pairs = [[{ type: ['string', 'null'] }, { type: 'string' }], [{ enum: ['a', 'b'] }, { enum: ['a'] }], [{ maxLength: 5 }, { maxLength: 4 }], [{ minLength: 1 }, { minLength: 2 }], [{}, { pattern: '^a' }]]
  for (const [wide, narrow] of pairs) assert.deepEqual(schemas(wide, narrow), ['schema_changed'], JSON.stringify(narrow))
  for (const [wide, narrow] of pairs.slice(0, 4)) assert.deepEqual(schemas(narrow, wide), [], JSON.stringify(wide))
  assert.deepEqual(schemas({ type: 'object' }, { type: 'object', additionalProperties: false }), ['schema_changed'])
  assert.deepEqual(schemas({ additionalProperties: { type: 'string' } }, { additionalProperties: { type: 'string', maxLength: 5 } }), ['schema_changed'])
})
test('annotations, new branches and new unused definitions are no change', () => {
  const old = { $defs: { choice: { oneOf: [{ const: 'a', description: 'before' }] } } }
  assert.deepEqual(schemas(old, { $defs: { choice: { oneOf: [{ const: 'a', description: 'after' }, { const: 'b' }] } } }), [])
  assert.deepEqual(schemas(old, { $defs: { choice: { oneOf: [{ const: 'b' }] } } }), ['schema_changed'])
  assert.deepEqual(schemas({ type: 'object' }, { type: 'object', $defs: { more: { type: 'string' } } }), [])
  assert.deepEqual(schemas({ type: 'object' }, { type: 'object', deprecated: true, $comment: 'use another' }), [])
})
test('added alternatives pass only when the published schema already implies one', () => {
  const both = { first: { type: 'string' }, second: { type: 'string' } }; const old = { type: 'object', properties: { first: { type: 'string' } }, required: ['first'] }
  assert.deepEqual(schemas(old, { type: 'object', properties: both, anyOf: [{ required: ['first'] }, { required: ['second'] }] }), [])
  for (const branch of [{ required: ['second'] }, { properties: { first: { type: 'string', minLength: 5 } } }, { properties: { first: { type: 'number' } } }, { maxProperties: 1 }]) assert.notDeepEqual(schemas(old, { ...old, anyOf: [branch] }), [], JSON.stringify(branch))
  for (const extra of [{ maxProperties: 1 }, { unknownConstraint: true }]) assert.notDeepEqual(schemas(old, { ...old, anyOf: [{ required: ['first'] }, { required: ['second'] }], ...extra }), [])
  const free = { type: 'object', properties: { first: { type: 'string', default: 'example' } } }; assert.notDeepEqual(schemas(free, { ...free, anyOf: [{ required: ['first'] }] }), [])
  for (const branch of [{ properties: { extra: { type: 'number' } } }, { additionalProperties: { properties: { extra: { type: 'number' } } } }, { patternProperties: { '^extra': { type: 'number' } } }]) assert.notDeepEqual(schemas({ type: 'object' }, { type: 'object', anyOf: [branch] }), [], JSON.stringify(branch))
  assert.notDeepEqual(schemas({ const: { default: 'published' } }, { const: { default: 'published' }, anyOf: [{ const: { default: 'changed' } }] }), [])
  assert.notDeepEqual(schemas({ oneOf: [{ type: 'number' }] }, { oneOf: [{ type: 'number' }], anyOf: [{ oneOf: [{ type: 'number' }, { type: 'integer' }] }] }), [])
  const pattern = { type: 'object', additionalProperties: false, patternProperties: { '^extra': { type: 'string' } } }; assert.notDeepEqual(schemas(pattern, { ...pattern, anyOf: [{ properties: { extra: { type: 'number' } } }] }), [])
})

// packs
const found = (bytes, options = {}) => check(bytes, { module: 'kickside/sample', ...options }).map(item => item.rule)

test('a pack is read back with its entries, files and size', () => {
  const bytes = pack(BASE, { 'sample:files': ['index.js', 'a/b.css'] }); const read = readPack(bytes)
  assert.deepEqual([...read.entries.keys()].sort(), ['sample:definition', ...Object.keys(BASE)].sort()); assert.deepEqual(read.entries.get('sample:nested'), BASE['sample:nested']); assert.deepEqual(read.trees.get('sample:files'), ['index.js', 'a/b.css']); assert.equal(read.size, bytes.length)
  for (const value of [null, true, 7, 1.5, 'ä'.repeat(40), Array(20).fill('x'), { a: { b: [] } }]) assert.deepEqual(unpackMessage(message(value)), value)
  assert.throws(() => readPack(Buffer.alloc(40)), /not a pack/); assert.throws(() => unpackMessage(Buffer.from([1, 2])), /more than one value/)
})
test('a pack without tests, application entries and exact dependencies is fine', () => {
  assert.deepEqual(found(pack({ ...BASE, 'sample:dep': entry('ns.dependency', { data: { component: 'kickside/core', version: '>=0.3.1' } }) })), [])
  const wrong = { 'app:extra': entry('function.lua'), 'sample.tests:one': entry('function.lua'), 'sample:thing_test': entry('function.lua'), 'sample:helper': entry('library.lua', { meta: { type: 'test_helper' } }), 'sample:kit': entry('ns.dependency', { data: { component: 'wippy/test', version: '*' } }), 'sample:data': entry('fs.directory', { data: { directory: './test/files' } }), 'sample:dep': entry('ns.dependency', { data: { component: 'kickside/core', version: '0.3.1' } }) }
  assert.deepEqual(found(pack(wrong)).sort(), ['application_entry', 'exact_dependency', ...Array(5).fill('test_entry')])
  assert.deepEqual(found(pack({ 'app:extra': entry('function.lua') }), { application: true }), [])
  assert.deepEqual(own({ entries: new Map(), trees: new Map() }).map(item => item.rule), ['no_definition'])
})
test('a member scope defaults to the group of all members', () => {
  const scope = (data, meta = { value_kind: 'security.scope' }) => pack({ 'sample:user_security_scope': entry('ns.requirement', { meta, data }) })
  assert.deepEqual(found(scope({ default: 'kickside.security.groups:members' })), []); assert.deepEqual(found(scope({ default: 'app:user' })), ['member_scope_default']); assert.deepEqual(found(scope({ default: 'kickside.security.groups:members' }, {})), ['member_scope_default'])
})
test('the file a component starts from is in the pack', () => {
  const parts = { 'sample:view': entry('registry.entry', { meta: { type: 'view.component', url: '/api/sample', entry_point: 'index.js' } }), 'sample:static': entry('http.static', { data: { path: '/api/sample/', fs: 'sample:files' } }) }
  assert.deepEqual(found(pack(parts, { 'sample:files': ['index.js'] })), []); assert.deepEqual(found(pack(parts, { 'sample:files': ['other.js'] })), ['missing_entry_point']); assert.deepEqual(found(pack(parts)), ['missing_entry_point'])
})
test('a pack that lost its files or half its size stops', () => {
  const before = pack(BASE, { 'sample:files': ['index.js'] }, 4000)
  assert.deepEqual(found(pack(BASE, { 'sample:files': ['index.js'] }, 4000), { published: before }), []); assert.deepEqual(found(pack(BASE), { published: before }).sort(), ['missing_files', 'small_pack'])
})
test('a change that somebody accepted by name no longer stops, and only that one', () => {
  const next = structuredClone(BASE); delete next['sample:trait']; delete next['sample:api']
  const accepted = [{ module: 'kickside/sample', from: '0.1.1', rule: 'removed_entry', id: 'sample:trait', path: '', reason: 'moved to the skills module', by: 'owner' }]; const options = { module: 'kickside/sample', published: pack(BASE), from: '0.1.1', accepted }
  assert.deepEqual(check(pack(next), options).map(item => [item.id, item.stop]), [['sample:api', true], ['sample:trait', false]])
  assert.deepEqual(check(pack(BASE), options).map(item => [item.rule, item.stop]), [['unused_acceptance', true]]); assert.deepEqual(check(pack(BASE), { ...options, from: '0.1.2' }), [])
  assert.equal(check(pack(next), { ...options, accepted: [{ ...accepted[0], by: '' }] }).filter(item => item.stop).length, 3)
})
test('a published migration cannot be changed or removed', () => {
  const mig = (source, meta = {}) => ({ 's:01_init': entry('function.lua', { meta: { type: 'migration', timestamp: '2026-10-01T00:00:00Z', depends_on: ['ns:wippy.migration'], ...meta }, data: { method: 'migrate', imports: { migration: 'wippy.migration:migration' }, source } }) })
  const base = mig('return 1')
  assert.deepEqual(compare(new Map(Object.entries(base)), new Map(Object.entries(mig('return 1')))), [])
  for (const next of [mig('return 2'), mig('return 1', { timestamp: '2026-10-02T00:00:00Z' }), mig('return 1', { depends_on: [] }), mig('return 1', { type: 'helper' })]) {
    const found = compare(new Map(Object.entries(base)), new Map(Object.entries(next)))
    assert.deepEqual(found.map(item => [item.rule, item.stop]), [['changed_migration', true]])
  }
  const removed = compare(new Map(Object.entries(base)), new Map())
  assert.deepEqual(removed.map(item => [item.rule, item.stop]), [['removed_entry', true]])
})
test('new entries, new migrations and changed dependency floors are noted', () => {
  const old = { 's:dep': entry('ns.dependency', { data: { component: 'kickside/core', version: '>=0.2.13' } }) }
  const now = {
    's:dep': entry('ns.dependency', { data: { component: 'kickside/core', version: '>=0.2.14' } }),
    's:fresh': entry('registry.entry', { meta: { type: 'view.component' } }),
    's:02_next': entry('function.lua', { meta: { type: 'migration', timestamp: '2026-10-02T00:00:00Z' }, data: { source: 'return 2' } }),
  }
  const found = compare(new Map(Object.entries(old)), new Map(Object.entries(now)))
  assert.deepEqual(found.map(item => [item.id, item.rule, item.stop]), [
    ['s:dep', 'changed_dependency_floor', false],
    ['s:02_next', 'new_migration', false],
    ['s:fresh', 'new_entry', false],
  ])
  assert.deepEqual(compare(new Map(Object.entries(old)), new Map(Object.entries(old))), [])
})
test('a static mount without a view entry needs its index file', () => {
  const spa = (files, options = {}) => pack({ 'sample:static': entry('http.static', { data: { path: '/app', fs: 'sample:files', options } }) }, files ? { 'sample:files': files } : {})
  assert.deepEqual(found(spa(['index.html'])), [])
  assert.deepEqual(found(spa(['other.js'])), ['missing_entry_point'])
  assert.deepEqual(found(spa(null)), ['missing_entry_point'])
  assert.deepEqual(found(spa(['app.html'], { index: 'app.html' })), [])
  assert.deepEqual(found(spa(['index.html'], { index: 'app.html' })), ['missing_entry_point'])
  const component = { 'sample:view': entry('registry.entry', { meta: { type: 'view.component', base_path: 'sample', entry_point: 'index.js' } }), 'sample:static': entry('http.static', { data: { path: '/sample', fs: 'sample:files' } }) }
  assert.deepEqual(found(pack(component, { 'sample:files': ['index.js'] })), [])
  assert.deepEqual(found(pack(component, { 'sample:files': ['other.js'] })), ['missing_entry_point'])
})
test('wippy.yaml exclusions distinguish test entries from product names containing test', () => {
  const yaml = `
# module manifest
exclude_meta:
  type: [test, test_helper, test_support]
  stage:
    - "experimental"
exclude:
  - "test/**"
  - "test:**"
  - 'test-bot-accounts:**'
  - "keeper.hub:**"
  - "app:**"
  - "app.**:**"
`
  const exclusions = parseWippyExclusions(yaml)
  assert.deepEqual(exclusions.excludeMeta, { type: ['test', 'test_helper', 'test_support'], stage: ['experimental'] })
  assert.deepEqual(exclusions.exclude, ['test/**', 'test:**', 'test-bot-accounts:**', 'keeper.hub:**', 'app:**', 'app.**:**'])
  const product = {
    'sample:test_connection': entry('registry.entry'),
    'sample:test_profile.endpoint': entry('http.endpoint', { data: { method: 'POST', path: '/test' } }),
    'sample:my_tests': entry('function.lua'),
  }
  assert.deepEqual(found(pack(product), { exclusions }), [])
  const leaked = {
    'test:helper': entry('function.lua'),
    'test-bot-accounts:fake': entry('registry.entry'),
    'keeper.hub:internal': entry('function.lua'),
    'sample:marked': entry('function.lua', { meta: { type: 'test' } }),
    'sample:exp': entry('function.lua', { meta: { stage: 'experimental' } }),
    'sample:data': entry('fs.directory', { data: { directory: './test/files' } }),
    'sample:kit': entry('ns.dependency', { data: { component: 'wippy/test', version: '*' } }),
  }
  assert.deepEqual(found(pack(leaked), { exclusions }), Array(7).fill('test_entry'))
})
test('allow silences only a named removed entry and unused allow stops', () => {
  const next = structuredClone(BASE); delete next['sample:trait']; delete next['sample:api']
  const opts = { module: 'kickside/sample', published: pack(BASE), from: '0.1.1', allow: ['sample:trait'] }
  assert.deepEqual(check(pack(next), opts).map(item => [item.id, item.stop]), [['sample:api', true], ['sample:trait', false]])
  const endpointChanged = structuredClone(BASE); endpointChanged['sample:api'].data.path = '/moved'
  assert.deepEqual(check(pack(endpointChanged), { module: 'kickside/sample', published: pack(BASE), from: '0.1.1', allow: ['sample:api'] }).filter(item => item.stop).map(item => item.rule), ['changed_endpoint', 'unused_acceptance'])
  assert.deepEqual(check(pack(BASE), opts).map(item => [item.rule, item.stop]), [['unused_acceptance', true]])
})
test('two endpoints of one router do not answer the same request', () => {
  const endpoint = (path, meta = { router: 'app:api' }) => entry('http.endpoint', { meta, data: { method: 'GET', path } })
  const named = (id, item) => pack({ [id]: item })
  assert.deepEqual(together([['m/a', named('a:one', endpoint('/things/{id}'))], ['m/b', named('b:one', endpoint('/things/{thing}'))]]).map(item => item.rule), ['same_endpoint'])
  assert.deepEqual(together([['m/a', named('a:one', endpoint('/things/{id}'))], ['m/b', named('b:one', endpoint('/things/new'))]]), [])
  const bound = { 'a:public': entry('ns.requirement', { data: { targets: [{ entry: 'a:one', path: '.meta.router' }] } }), 'a:admin': entry('ns.requirement', { data: { targets: [{ entry: 'a:two', path: '.meta.router' }] } }), 'a:one': endpoint('/x', {}), 'a:two': endpoint('/x', {}) }
  assert.deepEqual(together([['m/a', pack(bound)]]), [])
})
