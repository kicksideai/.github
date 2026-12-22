// node --test check.test.mjs: the check of a repository against a Hub served here, with the module packs built here.
import assert from 'node:assert/strict'
import { execFile, execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { pack } from './test-pack.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const schema = definition => ({ format: 'application/schema+json', definition: JSON.stringify(definition) })
const method = (name, input = { type: 'object' }) => ({ name, input_schemas: [schema(input)], output_schemas: [] })
const contract = (...methods) => ({ kind: 'contract.definition', meta: {}, data: { methods } })
const binding = (...methods) => ({ kind: 'contract.binding', meta: {}, data: { contracts: [{ contract: 's:store', methods: Object.fromEntries(methods.map(name => [name, `s:${name}`])) }] } })
const NAMESPACE = { 's:definition': { kind: 'ns.definition', meta: {}, data: {} } }
const PUBLISHED = { ...NAMESPACE, 's:store': contract(method('get'), method('put')), 's:default': binding('get', 'put') }

// A repository with one module per pack. The fake wippy writes the pack that belongs to the module it is asked for.
function repository(t, modules) {
  const root = mkdtempSync(join(here, 'repository-')); t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, '.github')); const catalog = {}
  for (const [name, { entries, visibility = 'public', type = 'plugin' }] of Object.entries(modules)) {
    mkdirSync(join(root, name)); catalog[name] = { path: name, organization: 'acme', module: name, type, visibility }
    if (entries) writeFileSync(join(root, name, 'built.wapp'), pack(entries))
  }
  writeFileSync(join(root, '.github/modules.json'), JSON.stringify({ modules: catalog }))
  const wippy = join(root, 'wippy')
  writeFileSync(wippy, `#!/usr/bin/env node
const fs = require('node:fs'); const args = process.argv.slice(2); const value = name => args[args.indexOf(name) + 1]
const config = JSON.parse(fs.readFileSync(value('--config'))); const source = config.workspace.replacements[value('--module')]
fs.copyFileSync(source + '/built.wapp', args.at(-1))
`)
  chmodSync(wippy, 0o755)
  return { root, wippy }
}

async function hub(t, published, change = () => {}) {
  const requests = []
  const server = createServer((request, response) => {
    requests.push(request); const [, name, version] = /^\/api\/v1\/modules\/acme\/([^/]+)(?:\/versions\/(.*))?$/.exec(request.url) ?? []
    const send = (status, body) => { response.writeHead(status); response.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body)) }
    if (change(request, send)) return
    const bytes = published[name]
    if (!bytes) return send(404, { error: { code: 'not_found' } })
    if (version === undefined) return send(200, { latest_version: '1.2.3' })
    if (version === '1.2.3') return send(200, { version, digest: createHash('sha256').update(bytes).digest('hex') })
    return version === '1.2.3/download' ? send(200, bytes) : send(404, '')
  })
  await new Promise(done => server.listen(0, '127.0.0.1', done)); t.after(() => { server.closeAllConnections(); server.close() })
  return { url: `http://127.0.0.1:${server.address().port}`, requests }
}

const run = ({ root, wippy }, url) => new Promise(done => {
  execFile(process.execPath, [join(here, 'check.mjs')], { env: { PATH: process.env.PATH, COMPAT_ROOT: root, COMPAT_HUB: url, COMPAT_WIPPY: wippy } },
    (error, stdout, stderr) => done({ code: error?.code ?? 0, text: stdout + stderr }))
})

test('a module that keeps and extends its contracts passes', async t => {
  const now = { ...PUBLISHED, 's:store': contract(method('get', { type: 'object', properties: { more: { type: 'string' } } }), method('put'), method('list')), 's:default': binding('get', 'put', 'list') }
  const { url, requests } = await hub(t, { sample: pack(PUBLISHED) })
  const { code, text } = await run(repository(t, { sample: { entries: now } }), url)
  assert.equal(code, 0, text); assert.match(text, /acme\/sample keeps the contracts and migrations of 1\.2\.3/)
  assert.ok(requests.every(request => !request.headers.authorization))
})
test('a removed method fails and is named, in the contract and in its binding', async t => {
  const { url } = await hub(t, { sample: pack(PUBLISHED) })
  const { code, text } = await run(repository(t, { sample: { entries: { ...PUBLISHED, 's:store': contract(method('get')), 's:default': binding('get') } } }), url)
  assert.equal(code, 1); assert.match(text, /s:store \/methods\/put: the contract has lost a method/); assert.match(text, /s:default .*\/methods\/put: the binding no longer offers a method/)
})
test('a narrower input, a new required field and a removed contract fail', async t => {
  const { url } = await hub(t, { narrow: pack(PUBLISHED), demand: pack(PUBLISHED), gone: pack(PUBLISHED) })
  const closed = { ...PUBLISHED, 's:store': contract(method('get', { type: 'object', additionalProperties: false }), method('put')) }
  const demanding = { ...PUBLISHED, 's:store': contract(method('get', { type: 'object', required: ['id'] }), method('put')) }
  const { code, text } = await run(repository(t, { narrow: { entries: closed }, demand: { entries: demanding }, gone: { entries: NAMESPACE } }), url)
  assert.equal(code, 1); assert.match(text, /acme\/narrow s:store .*narrower/); assert.match(text, /acme\/demand s:store .*required now/); assert.match(text, /acme\/gone s:store: the published entry is gone/)
})
test('a changed or removed migration fails, a new one passes', async t => {
  const step = (source, timestamp = '2026-10-01T00:00:00Z') => ({ kind: 'function.lua', meta: { type: 'migration', timestamp }, data: { source } })
  const old = { ...PUBLISHED, 's:01_init': step('create') }
  const { url } = await hub(t, { grown: pack(old), edited: pack(old), folded: pack(old) })
  const grown = await run(repository(t, { grown: { entries: { ...old, 's:02_next': step('alter', '2026-10-02T00:00:00Z') } } }), url)
  assert.equal(grown.code, 0, grown.text)
  const { code, text } = await run(repository(t, { edited: { entries: { ...PUBLISHED, 's:01_init': step('create wider') } }, folded: { entries: PUBLISHED } }), url)
  assert.equal(code, 1); assert.match(text, /acme\/edited s:01_init: a published migration was changed/); assert.match(text, /acme\/folded s:01_init: /)
})
test('changes outside contracts and migrations are left to the release', async t => {
  const page = { 's:page': { kind: 'registry.entry', meta: { type: 'view.page' }, data: {} } }
  const { url } = await hub(t, { sample: pack({ ...PUBLISHED, ...page }) })
  const { code, text } = await run(repository(t, { sample: { entries: PUBLISHED } }), url)
  assert.equal(code, 0, text)
})
test('a module without a published version passes and says so, an application is not a module', async t => {
  const { url } = await hub(t, {})
  const { code, text } = await run(repository(t, { fresh: { entries: PUBLISHED }, shell: { type: 'application' } }), url)
  assert.equal(code, 0, text); assert.match(text, /acme\/fresh has no public version yet/); assert.doesNotMatch(text, /acme\/shell/)
})
test('a Hub that cannot be reached fails with that reason', async t => {
  const { code, text } = await run(repository(t, { sample: { entries: PUBLISHED } }), 'http://127.0.0.1:1')
  assert.equal(code, 1); assert.match(text, /acme\/sample: the Hub at http:\/\/127\.0\.0\.1:1 cannot be reached/)
})
test('a Hub that answers with an error or with other bytes fails', async t => {
  const broken = await hub(t, {}, (request, send) => { send(503, 'down'); return true })
  const first = await run(repository(t, { sample: { entries: PUBLISHED } }), broken.url)
  assert.equal(first.code, 1); assert.match(first.text, /answered 503/)
  const other = await hub(t, { sample: pack(PUBLISHED) }, (request, send) => { if (!request.url.endsWith('/download')) return false; send(200, pack(NAMESPACE)); return true })
  const second = await run(repository(t, { sample: { entries: PUBLISHED } }), other.url)
  assert.equal(second.code, 1); assert.match(second.text, /digest/)
})
test('a module that cannot be packed fails, the others are still compared', async t => {
  const { url } = await hub(t, { broken: pack(PUBLISHED), sample: pack(PUBLISHED) })
  const { code, text } = await run(repository(t, { broken: {}, sample: { entries: PUBLISHED } }), url)
  assert.equal(code, 1); assert.match(text, /acme\/broken: .*pack/); assert.match(text, /acme\/sample keeps/)
})
test('a repository without modules fails', async t => {
  assert.equal((await run(repository(t, {}), 'http://127.0.0.1:1')).code, 1)
})
