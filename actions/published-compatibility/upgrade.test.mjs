// node --test upgrade.test.mjs: planted faults in updates of a module built here, served by a local Hub. Needs a Wippy CLI, the public Hub for the
// harness dependencies, and PostgreSQL reached through PGHOST, PGPORT, PGUSER and PGPASSWORD.
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { build } from './hub.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const migration = statements => `return require("migration").define(function()
    migration("step", function()
        for _, engine in ipairs({ "postgres", "sqlite" }) do
            database(engine, function()
                up(function(db)
                    for _, statement in ipairs({ ${statements.map(statement => JSON.stringify(statement)).join(', ')} }) do
                        local _, err = db:execute(statement)
                        if err then error(tostring(err)) end
                    end
                end)
            end)
        end
    end)
end)
`
const CREATE = ['CREATE TABLE shop_items (id TEXT PRIMARY KEY, title TEXT NOT NULL)']

function write(path, text) { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text) }

// A repository with the module acme/shop holding the named migrations, one step each.
function repository(steps, recipes = {}) {
  const root = mkdtempSync(join(tmpdir(), 'upgrade-test-'))
  write(join(root, '.github/modules.json'), JSON.stringify({ modules: { shop: { path: 'shop', organization: 'acme', module: 'shop', type: 'library' } } }))
  write(join(root, 'shop/wippy.yaml'), 'organization: acme\nmodule: shop\ntype: library\n')
  const entries = Object.keys(steps).map((name, index) => ({ name, kind: 'function.lua', meta: { type: 'migration', timestamp: `2026-10-0${index + 1}T00:00:00Z` }, source: `file://${name}.lua`, imports: { migration: 'wippy.migration:migration' }, method: 'migrate' }))
  write(join(root, 'shop/src/_index.yaml'), JSON.stringify({ version: '1.0', namespace: 'acme.shop', entries: [{ name: 'definition', kind: 'ns.definition' }, ...entries] }))
  for (const [name, statements] of Object.entries(steps)) write(join(root, `shop/src/${name}.lua`), migration(statements))
  for (const [name, text] of Object.entries(recipes)) write(join(root, `shop/test/migrations/${name}.lua`), text)
  return root
}

const recipe = (covers, { from = '1.0.0', count = 2 } = {}) => `-- from: ${from}
-- covers: acme.shop:${covers}
local test = require("test")

local function items(db)
    local rows, err = db:query("SELECT id, title FROM shop_items ORDER BY id")
    test.is_nil(err)
    test.eq(#rows, ${count})
    test.eq(rows[1].title, "first")
end

return {
    seed = function(db)
        local _, err = db:execute("INSERT INTO shop_items (id, title) VALUES ('a', 'first'), ('b', 'second')")
        test.is_nil(err)
    end,
    check = items,
}
`

async function hub(t) {
  const release = repository({ '01_items': CREATE }); t.after(() => rmSync(release, { recursive: true, force: true }))
  const bytes = build(release, 'acme/shop', 'shop')
  const server = createServer((request, response) => {
    const [, version] = /^\/api\/v1\/modules\/acme\/shop(?:\/versions\/(.*))?$/.exec(request.url) ?? [null, null]
    const send = body => { response.writeHead(200); response.end(Buffer.isBuffer(body) ? body : JSON.stringify(body)) }
    if (!request.url.startsWith('/api/v1/modules/acme/shop')) { response.writeHead(404); return response.end() }
    if (version === undefined) return send({ latest_version: '1.0.0' })
    if (version === '1.0.0') return send({ version, digest: createHash('sha256').update(bytes).digest('hex') })
    if (version === '1.0.0/download') return send(bytes)
    response.writeHead(404); response.end()
  })
  await new Promise(done => server.listen(0, '127.0.0.1', done)); t.after(() => { server.closeAllConnections(); server.close() })
  return `http://127.0.0.1:${server.address().port}`
}

async function run(t, steps, recipes) {
  const url = await hub(t); const root = repository(steps, recipes); t.after(() => rmSync(root, { recursive: true, force: true }))
  return new Promise(done => execFile(process.execPath, [join(here, 'upgrade.mjs')], { env: { ...process.env, COMPAT_ROOT: root, COMPAT_HUB: url }, maxBuffer: 1 << 28 },
    (error, stdout, stderr) => done({ code: error?.code ?? 0, text: stdout + stderr })))
}

const ADD = ['ALTER TABLE shop_items ADD COLUMN price INTEGER']

test('a covered change of a published table passes on both databases', async t => {
  const { code, text } = await run(t, { '01_items': CREATE, '02_price': ADD }, { price: recipe('02_price') })
  assert.equal(code, 0, text); assert.match(text, /updates from 1\.0\.0 .*1 migration\(s\) on sqlite and postgres/)
})
test('a migration that only adds a table needs no recipe', async t => {
  const { code, text } = await run(t, { '01_items': CREATE, '02_tags': ['CREATE TABLE shop_tags (id TEXT PRIMARY KEY)'] })
  assert.equal(code, 0, text)
})
test('a failing migration is red', async t => {
  const { code, text } = await run(t, { '01_items': CREATE, '02_price': ['ALTER TABLE shop_missing ADD COLUMN price INTEGER'] }, { price: recipe('02_price') })
  assert.equal(code, 1, text); assert.match(text, /::error .*acme\/shop: .*price\.lua: sqlite, update: the migrations or the recipe fail/)
})
test('a lost row is red', async t => {
  const { code, text } = await run(t, { '01_items': CREATE, '02_prune': ["DELETE FROM shop_items WHERE id = 'b'", ...ADD] }, { prune: recipe('02_prune') })
  assert.equal(code, 1, text); assert.match(text, /prune\.lua: sqlite, update: the migrations or the recipe fail/)
})
test('a changed published table without a recipe is red', async t => {
  const { code, text } = await run(t, { '01_items': CREATE, '02_price': ADD })
  assert.equal(code, 1, text); assert.match(text, /acme\.shop:02_price changes shop_items of 1\.0\.0 and no recipe/)
})
test('a migration that only works on rows needs a recipe', async t => {
  const { code, text } = await run(t, { '01_items': CREATE, '02_prune': ["DELETE FROM shop_items WHERE id = 'b'"] })
  assert.equal(code, 1, text); assert.match(text, /acme\.shop:02_prune changes no schema, so it works on rows/)
})
test('a recipe that covers a migration the update does not run is red', async t => {
  const { code, text } = await run(t, { '01_items': CREATE }, { old: recipe('01_items') })
  assert.equal(code, 1, text); assert.match(text, /which the update from 1\.0\.0 does not run/)
})

async function multiHub(t, releases, latest) {
  const packs = new Map()
  for (const [version, steps] of Object.entries(releases)) {
    const dir = repository(steps); t.after(() => rmSync(dir, { recursive: true, force: true }))
    packs.set(version, build(dir, 'acme/shop', 'shop'))
  }
  const server = createServer((request, response) => {
    const url = new URL(request.url, 'http://127.0.0.1')
    const send = body => { response.writeHead(200); response.end(Buffer.isBuffer(body) ? body : JSON.stringify(body)) }
    if (url.pathname === '/api/v1/modules/acme/shop') {
      const includeVersions = url.searchParams.get('include') === 'versions'
      return send(includeVersions ? { latest_version: latest, versions: Object.keys(releases).map(version => ({ version, yanked: false })) } : { latest_version: latest })
    }
    const match = /^\/api\/v1\/modules\/acme\/shop\/versions\/([^/]+)(\/download)?$/.exec(url.pathname)
    if (match && packs.has(match[1])) {
      const bytes = packs.get(match[1])
      return send(match[2] ? bytes : { version: match[1], digest: createHash('sha256').update(bytes).digest('hex') })
    }
    response.writeHead(404); response.end()
  })
  await new Promise(done => server.listen(0, '127.0.0.1', done)); t.after(() => { server.closeAllConnections(); server.close() })
  return `http://127.0.0.1:${server.address().port}`
}

test('rolling window checks the latest 5 versions and deduplicates identical baselines', async t => {
  const v1 = { '01_items': CREATE }
  const v2 = { '01_items': CREATE, '02_tags': ['CREATE TABLE shop_tags (id TEXT PRIMARY KEY)'] }
  const v4 = { ...v2, '03_price': ADD }
  const url = await multiHub(t, { '1.0.0': v1, '1.0.1': v1, '1.0.2': v2, '1.0.3': v2, '1.0.4': v4, '1.0.5': v4 }, '1.0.5')
  const root = repository({ ...v4, '04_notes': ['CREATE TABLE shop_notes (id TEXT PRIMARY KEY)'] })
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const { code, text } = await new Promise(done => execFile(process.execPath, [join(here, 'upgrade.mjs')],
    { env: { ...process.env, COMPAT_ROOT: root, COMPAT_HUB: url, COMPAT_UPGRADE_VERSIONS: '5' }, maxBuffer: 1 << 28 },
    (error, stdout, stderr) => done({ code: error?.code ?? 0, text: stdout + stderr })))
  assert.equal(code, 0, text)
  assert.match(text, /window 5\/5 \(1\.0\.5, 1\.0\.4, 1\.0\.3, 1\.0\.2, 1\.0\.1\) — 3 distinct older baseline\(s\)/)
  assert.match(text, /updates from 1\.0\.3, 1\.0\.2 \(1\.0\.3 baseline\): 2 migration\(s\) on sqlite and postgres/)
  assert.doesNotMatch(text, /1\.0\.0/)
})

test('a broken migration for an older version inside the rolling window is red even when latest passes', async t => {
  const v1 = { '01_items': CREATE }
  const v2 = { '01_items': CREATE, '02_tags': ['CREATE TABLE shop_tags (id TEXT PRIMARY KEY)'] }
  const url = await multiHub(t, { '1.0.1': v1, '1.0.2': v2, '1.0.3': v2, '1.0.4': v2, '1.0.5': v2 }, '1.0.5')
  // Latest (1.0.5) already has 02_tags, so 1.0.5 -> HEAD only runs 03_notes and passes; 1.0.1 runs broken 02_tags and fails.
  const root = repository({ '01_items': CREATE, '02_tags': ['ALTER TABLE shop_missing ADD COLUMN x TEXT'], '03_notes': ['CREATE TABLE shop_notes (id TEXT PRIMARY KEY)'] })
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const { code, text } = await new Promise(done => execFile(process.execPath, [join(here, 'upgrade.mjs')],
    { env: { ...process.env, COMPAT_ROOT: root, COMPAT_HUB: url, COMPAT_UPGRADE_VERSIONS: '5' }, maxBuffer: 1 << 28 },
    (error, stdout, stderr) => done({ code: error?.code ?? 0, text: stdout + stderr })))
  assert.equal(code, 1, text)
  assert.match(text, /::error .*acme\/shop: from 1\.0\.1 \(covering 1\.0\.1\):/)
})
