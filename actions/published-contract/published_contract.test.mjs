// Runs the check with the real wippy command against a module that the Hub publishes.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { entriesOf, newestVersion } from './published_contract.mjs'

const wippy = process.env.CONTRACT_WIPPY ?? 'wippy'
const module = 'kickside/doc2md'

function workspace(t) {
  const root = mkdtempSync(join(tmpdir(), 'contract-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(join(root, '.github'))
  mkdirSync(join(root, 'one/src/static'), { recursive: true })
  writeFileSync(join(root, '.github/modules.json'), JSON.stringify({ modules: { one: { organization: 'kickside', module: 'doc2md', embed: ['kickside.doc2md:files'] } } }))
  writeFileSync(join(root, 'one/wippy.yaml'), 'organization: kickside\nmodule: doc2md\nversion: 0.0.0\n')
  writeFileSync(join(root, 'one/src/_index.yaml'), `version: "1.0"
namespace: kickside.doc2md
entries:
  - name: files
    kind: fs.directory
    directory: ./static
  - name: router
    kind: ns.requirement
    default: app:api
`)
  return root
}

test('a source directory is read as it is published', async t => {
  const root = workspace(t)
  const entries = await entriesOf({ wippy, module, version: '0.0.0', source: join(root, 'one'), embed: ['kickside.doc2md:files'], directory: join(root, 'read') })
  assert.equal(entries['kickside.doc2md:files'].kind, 'fs.embed')
  assert.equal(entries['kickside.doc2md:router'].data.default, 'app:api')
})

test('a published entry that the source no longer has fails the check until it is accepted', async t => {
  const root = workspace(t)
  const check = () => spawnSync(process.execPath, [fileURLToPath(new URL('./published_contract.mjs', import.meta.url))],
    { env: { ...process.env, CONTRACT_ROOT: root, CONTRACT_WIPPY: wippy }, encoding: 'utf8' })
  const refused = check()
  assert.equal(refused.status, 1, refused.stderr)
  const removed = [...refused.stdout.matchAll(/^ {2}(\S+): (\w+) (.*)$/gm)].map(([, id, code, path]) => ({ id, code, path }))
  assert.ok(removed.length > 0 && removed.every(row => row.code === 'removed_id'), refused.stdout)

  const published = await newestVersion(module)
  writeFileSync(join(root, '.github/accepted-contract-changes.json'), JSON.stringify(removed.map(row => ({ ...row, module, published, reason: 'The fixture replaces the module' }))))
  const accepted = check()
  assert.equal(accepted.status, 0, accepted.stdout + accepted.stderr)
})

test('a module that the Hub does not know has no contract yet, and an unavailable Hub is an error', async () => {
  assert.equal(await newestVersion('kickside/none', async () => new Response('', { status: 404 })), null)
  await assert.rejects(newestVersion(module, async () => new Response('', { status: 503 })), /answers 503/)
})
