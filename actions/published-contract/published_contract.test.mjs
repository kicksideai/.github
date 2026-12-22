// Runs the check with the real wippy command against a module that the Hub publishes.
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { NotChecked, changedModules, consumerCheckouts, entriesOf, newestVersion, usesOf, withoutUnusedPrivate } from './published_contract.mjs'

const wippy = process.env.CONTRACT_WIPPY ?? 'wippy'
const hub = 'https://hub.wippy.ai'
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

const checkOf = (root, env) => spawnSync(process.execPath, [fileURLToPath(new URL('./published_contract.mjs', import.meta.url))],
  { env: { ...process.env, CONTRACT_ROOT: root, CONTRACT_WIPPY: wippy, ...env }, encoding: 'utf8' })

function repository(t, files) {
  const root = mkdtempSync(join(tmpdir(), 'contract-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: root, encoding: 'utf8' }).trim()
  const commit = files => {
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(root, path)), { recursive: true })
      writeFileSync(join(root, path), text)
    }
    git('add', '-A')
    git('commit', '-qm', 'change')
    return git('rev-parse', 'HEAD')
  }
  git('init', '-q', '-b', 'main')
  return { root, commit, first: commit(files) }
}

test('a source directory is read as it is published', async t => {
  const root = workspace(t)
  const entries = await entriesOf({ wippy, module, version: '0.0.0', source: join(root, 'one'), embed: ['kickside.doc2md:files'], directory: join(root, 'read') })
  assert.equal(entries['kickside.doc2md:files'].kind, 'fs.embed')
  assert.equal(entries['kickside.doc2md:router'].data.default, 'app:api')
})

test('a published entry that the source no longer has fails the check until it is accepted', async t => {
  const root = workspace(t)
  const check = () => checkOf(root)
  const refused = check()
  assert.equal(refused.status, 1, refused.stderr)
  const removed = [...refused.stdout.matchAll(/^ {2}(\S+): (\w+) (.*)$/gm)].map(([, id, code, path]) => ({ id, code, path }))
  assert.ok(removed.length > 0 && removed.every(row => row.code === 'removed_id'), refused.stdout)

  const published = await newestVersion(module, hub)
  writeFileSync(join(root, '.github/accepted-contract-changes.json'), JSON.stringify(removed.map(row => ({ ...row, module, published, reason: 'The fixture replaces the module' }))))
  const accepted = check()
  assert.equal(accepted.status, 0, accepted.stdout + accepted.stderr)
})

test('a module that the Hub does not know has no contract yet, and a Hub that does not answer leaves it unchecked', async t => {
  assert.equal(await newestVersion('kickside/none', hub, async () => new Response('', { status: 404 })), null)
  for (const status of [500, 502, 503, 504]) await assert.rejects(newestVersion(module, hub, async () => new Response('', { status })), NotChecked)
  await assert.rejects(newestVersion(module, hub, async () => { throw new TypeError('fetch failed') }), NotChecked)
  const silent = checkOf(workspace(t), { CONTRACT_HUB: 'http://127.0.0.1:1' })
  assert.equal(silent.status, 2, silent.stdout + silent.stderr)
  assert.match(silent.stdout, /kickside\/doc2md: not checked, the Hub does not answer/)
  assert.doesNotMatch(silent.stdout, /findings/)
  assert.match(silent.stdout, /title=Not checked.*running the job again is enough/)
})

test('a published version that cannot be installed leaves the module unchecked', async t => {
  const root = workspace(t)
  await assert.rejects(entriesOf({ wippy, module, version: '0.0.0', directory: join(root, 'read') }), NotChecked)
})

test('a change selects the nearest module, and an edited acceptance the module that it names', async t => {
  const accepted = '.github/accepted.json'
  const { root, commit, first } = repository(t, { 'a/x': '1', 'a/sub/x': '1', 'ab/x': '1', 'README.md': '1', [accepted]: '[]' })
  const modules = ['a', 'a/sub', 'ab'].map(path => ({ path, module: `k/${path}` }))
  const selected = async (base, rows = []) => (await changedModules(root, base, modules, accepted, rows)).map(({ path }) => path)
  const second = commit({ 'a/sub/x': '2', 'README.md': '2' })
  assert.deepEqual(await selected(first), ['a/sub'])
  const third = commit({ [accepted]: '[1]' })
  assert.deepEqual(await selected(second, [{ module: 'k/ab' }]), ['ab'])
  commit({ 'README.md': '3' })
  assert.deepEqual(await selected(third), [])
  assert.deepEqual((await changedModules(root, third, [{ path: '.', module: 'k/all' }], accepted, [])).length, 1)
})

test('a private entry may go unless something outside its module names it', async t => {
  const { root } = repository(t, { 'one/src/a.lua': 'call("s:gone")', 'two/a.lua': 'call("s:used")\ncall("s:gone.more", "s:gone_too", "x.s:gone")', 'accepted.json': '"s:gone"', 'README.md': 's:gone' })
  const other = repository(t, { 'src/_index.yaml': 'tool: s:remote' })
  const published = Object.fromEntries(['s:gone', 's:used', 's:remote'].map(id => [id, { meta: { private: true } }]))
  published['s:public'] = {}
  const findings = Object.keys(published).map(id => ({ id, code: 'removed_id', path: '' }))
  const rest = await withoutUnusedPrivate(findings, published, { root, path: 'one', acceptedFile: 'accepted.json', consumers: async () => [{ name: 'other', checkout: other.root }] })
  assert.deepEqual(rest.map(({ id, uses }) => [id, uses]), [['s:used', ['two/a.lua:1']], ['s:remote', ['other/src/_index.yaml:1']], ['s:public', undefined]])
  assert.deepEqual(await usesOf('s:none', root), [])
})

test('another repository is read at a commit that the output names', async t => {
  const { root, commit, first } = repository(t, { 'a.lua': 'call("s:used")' })
  const second = commit({ 'a.lua': '' })
  execFileSync('git', ['config', 'uploadpack.allowAnySHA1InWant', 'true'], { cwd: root })
  const uses = async address => {
    const work = mkdtempSync(join(tmpdir(), 'contract-')), lines = []
    t.after(() => rmSync(work, { recursive: true, force: true }))
    const [{ checkout }] = await consumerCheckouts([address], work, line => lines.push(line))()
    return { found: await usesOf('s:used', checkout), named: lines.join().split(' ').at(-1) }
  }
  assert.deepEqual(await uses(root), { found: [], named: second })
  assert.deepEqual(await uses(`${root}#${first}`), { found: ['a.lua:1'], named: first })
  await assert.rejects(uses(join(root, 'none')), NotChecked)
})
