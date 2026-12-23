// Updates a database from a published version of each module to the checked-out source, on SQLite and PostgreSQL.
//
// A recipe is one Lua file in the module's test tree, <module>/test/migrations/*.lua. Its header names the version an
// installation updates from, the added migrations it covers and, when needed, further modules of the installation with the
// versions it starts with:
//   -- from: 1.2.3
//   -- covers: acme.store.migrations:02_add_price
//   -- with: acme/core@0.4.0
// It returns { seed = fn(db), check = fn(db), upgraded = fn(db), before = { [migration id] = fn(db) } }. seed writes rows into
// the published schema, check holds before and after the update, upgraded holds after it.
//
// A migration that the latest published version does not have and that changes its tables, or changes no schema at all
// and so works on rows, needs a recipe.
import { execFileSync, spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build, published, publishedVersions } from './hub.mjs'
import { readPack } from './pack-rules.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(process.env.COMPAT_ROOT || '.')
const wippy = process.env.COMPAT_WIPPY || 'wippy'
const engines = (process.env.COMPAT_ENGINES || 'sqlite,postgres').split(',').filter(Boolean)
const selected = (process.env.COMPAT_MODULES || '').split(/[\s,]+/).filter(Boolean)
const windowSize = Math.max(1, Number.parseInt(process.env.COMPAT_UPGRADE_VERSIONS || '5', 10) || 5)
// The harness declares these itself.
const HARNESS = new Set(['wippy/bootloader', 'wippy/migration', 'wippy/test'])
const KINDS = new Set(['function.lua', 'library.lua', 'registry.entry', 'security.policy', 'store.memory'])
const DATABASE_PATHS = new Set(['meta.db_id', 'meta.target_db'])

const catalog = Object.values(JSON.parse(readFileSync(join(root, '.github/modules.json'), 'utf8')).modules)
const local = new Map(catalog.filter(module => module.type !== 'application').map(module => [`${module.organization}/${module.module}`, module.path]))

const isMigration = entry => entry.meta?.type === 'migration'
const cache = new Map()
const once = (key, make) => { if (!cache.has(key)) cache.set(key, make()); return cache.get(key) }

const release = (name, version) => once(`${name}@${version ?? ''}`, async () => {
  const found = await published(name, version)
  if (!found) return null
  const entry = { version: found.version, entries: readPack(found.bytes).entries }
  if (!version) cache.set(`${name}@${found.version}`, Promise.resolve(entry))
  return entry
})
const source = name => once(`${name}@source`, async () => ({ entries: readPack(build(root, name, local.get(name))).entries }))

// The entries of the named modules and of every module they depend on. pick answers the pack of one module.
async function installation(names, pick) {
  const modules = new Map(); const pending = [...names]
  while (pending.length) {
    const next = pending.shift()
    if (modules.has(next) || HARNESS.has(next)) continue
    const pack = await pick(next)
    modules.set(next, pack)
    if (!pack) continue
    for (const entry of pack.entries.values()) if (entry.kind === 'ns.dependency') pending.push(entry.data.component)
  }
  const entries = new Map(); const owners = new Map()
  for (const [module, pack] of modules) for (const [id, entry] of pack?.entries ?? []) { entries.set(id, structuredClone(entry)); owners.set(id, module) }
  bind(entries)
  return { entries, owners }
}

// Gives each requirement the value an application gives it: the harness database and process host, else the declared default.
function bind(entries) {
  for (const requirement of [...entries.values()].filter(entry => entry.kind === 'ns.requirement')) {
    for (const target of requirement.data.targets ?? []) {
      const entry = entries.get(target.entry)
      if (!entry) continue
      const append = target.path.trim().endsWith('+=')
      const keys = target.path.replace(/\+=$/, '').trim().replace(/^\./, '').split('.')
      const value = DATABASE_PATHS.has(keys.join('.')) ? 'app:db' : requirement.meta.value_kind === 'process.host' ? 'app:processes' : requirement.data.default
      if (value === undefined || value === null) continue
      let at = keys[0] === 'meta' ? entry : entry.data
      for (const key of keys.slice(0, -1)) at = at[key] ??= {}
      const last = keys.at(-1)
      if (append) at[last] = [...new Set([...[at[last] ?? []].flat(), value])]
      else at[last] = value
    }
  }
}

const migrations = ({ entries, owners }) => [...entries].filter(([id, entry]) => isMigration(entry) && !owners.get(id).startsWith('wippy/'))
  .sort(([a, x], [b, y]) => String(x.meta.timestamp ?? '').localeCompare(String(y.meta.timestamp ?? '')) || a.localeCompare(b))
  .map(([id]) => id)

// The migrations and everything they import.
function closure(entries, ids) {
  const out = new Map(); const pending = [...ids]
  while (pending.length) {
    const id = pending.pop()
    if (out.has(id) || /^(wippy\.migration|wippy\.test):/.test(id)) continue
    const entry = entries.get(id)
    if (!entry) throw new Error(`${id}: a migration needs this entry and no installed module holds it`)
    if (!KINDS.has(entry.kind)) throw new Error(`${id}: a migration cannot import a ${entry.kind}`)
    out.set(id, entry)
    pending.push(...(entry.meta.depends_on ?? []).filter(item => item.includes(':') && !item.startsWith('ns:')))
    pending.push(...Object.values(entry.data.imports ?? {}), ...(entry.data.security?.policies ?? []))
    // Include same-namespace function.lua entries named by literal in modules that call funcs dynamically.
    if (entry.data?.source && (entry.data.modules ?? []).includes('funcs')) {
      const prefix = `${id.split(':')[0]}:`
      for (const [, target] of entry.data.source.matchAll(/["']([a-z][a-z0-9._-]*:[a-z][a-z0-9._-]*)["']/g)) {
        if (!target.startsWith(prefix)) continue
        const found = entries.get(target)
        if (found && found.kind === 'function.lua' && KINDS.has(found.kind)) pending.push(target)
      }
    }
  }
  for (const [id, entry] of entries) if (entry.kind === 'env.variable' || entry.kind === 'registry.entry') out.set(id, entry)
  return out
}

function writeEntries(folder, entries) {
  for (const file of readdirSync(folder).filter(name => name.startsWith('entries-'))) rmSync(join(folder, file))
  const namespaces = new Map()
  for (const [id, entry] of [...entries].sort(([a], [b]) => a.localeCompare(b))) {
    const [namespace, name] = id.split(':')
    const meta = { ...entry.meta }; const data = { ...entry.data }
    // Without its type a migration runs when the suite calls it, not at boot.
    if (meta.type === 'migration') { delete meta.type; delete meta.depends_on }
    if (entry.kind === 'env.variable') data.storage = 'app:env_storage'
    if (data.source) {
      const file = `${id.replace(/[:/]/g, '__')}.lua`
      writeFileSync(join(folder, file), data.source)
      data.source = `file://${file}`
    }
    if (!namespaces.has(namespace)) namespaces.set(namespace, [])
    namespaces.get(namespace).push({ name, kind: entry.kind, meta, ...data })
  }
  let number = 0
  for (const [namespace, rows] of namespaces) writeFileSync(join(folder, `entries-${number++}.yaml`), JSON.stringify({ version: '1.0', namespace, entries: rows }))
}

function command(program, args, cwd, env) {
  const result = spawnSync(program, args, { cwd, env, encoding: 'utf8', maxBuffer: 1 << 28, timeout: 900000 })
  const output = `${result.stdout ?? ''}${result.stderr ?? ''}`
  if (result.status !== 0) throw Object.assign(new Error(`${program} ${args[0]} fails`), { output: output || String(result.error) })
  return output
}

const pg = () => ({ host: process.env.PGHOST || '127.0.0.1', port: Number(process.env.PGPORT || 5432), username: process.env.PGUSER || 'postgres', password: process.env.PGPASSWORD || '' })

// Runs one update on one engine and answers the step reports of the update.
function update(work, engine, start, end, recipe) {
  const folder = join(work, 'src')
  const env = { ENCRYPTION_KEY: '12'.repeat(32), ...process.env }
  const config = { version: '1.0', directories: { src: 'src', modules: '.wippy' }, registry: { history: { enabled: false } } }
  const database = `upgrade_${randomBytes(12).toString('hex')}`
  const server = pg()
  const libpq = { ...env, PGHOST: server.host, PGPORT: String(server.port), PGUSER: server.username, PGPASSWORD: server.password }
  const reportPath = join(work, 'report.json')
  const common = { 'app:report_fs:directory': work }
  if (engine === 'sqlite') config.override = { ...common, 'app:db:file': join(work, 'database.sqlite') }
  else {
    config.override = { ...common, 'app:db:kind': 'db.sql.postgres', 'app:db:host': server.host, 'app:db:port': server.port, 'app:db:database': database, 'app:db:username': server.username, 'app:db:password': server.password, 'app:db:options.sslmode': 'disable' }
    command('createdb', [database], work, libpq)
  }
  writeFileSync(join(work, '.wippy.yaml'), JSON.stringify(config))
  writeFileSync(join(folder, 'recipe.lua'), recipe?.text ?? 'return {}\n')
  try {
    let tables = []; let steps = []
    for (const [phase, side] of [['baseline', start], ['update', end]]) {
      rmSync(reportPath, { force: true })
      writeEntries(folder, side.entries)
      const plan = JSON.stringify({ phase, baseline: start.ids, added: end.ids, tables })
      writeFileSync(join(folder, 'plan.lua'), `local json = require("json")\nreturn json.decode([=[${plan}]=])\n`)
      let output
      try { output = command(wippy, ['test'], work, env) } catch (error) { error.message = `${engine}, ${phase}: the migrations or the recipe fail`; throw error }
      if (/FAILED|No tests found/.test(output) || !output.includes('PASSED')) throw Object.assign(new Error(`${engine}, ${phase}: the migrations or the recipe fail`), { output })
      if (!existsSync(reportPath)) throw Object.assign(new Error(`${engine}, ${phase}: the suite did not write report.json`), { output })
      const data = JSON.parse(readFileSync(reportPath, 'utf8'))
      if (phase === 'baseline') tables = data.tables ?? []
      else steps = data.steps ?? []
    }
    if (steps.length !== end.ids.length) throw new Error(`${engine}: the update reports ${steps.length} of ${end.ids.length} migrations`)
    return steps
  } finally {
    rmSync(reportPath, { force: true })
    if (engine !== 'sqlite') command('dropdb', ['--force', database], work, libpq)
    for (const file of readdirSync(work).filter(name => name.startsWith('database.sqlite'))) rmSync(join(work, file))
  }
}

// Updates one module from the versions of start to the checked-out source and answers the steps of every engine.
async function rehearse(name, from, recipe, companions = Object.keys(recipe.with)) {
  const names = [name, ...companions]
  const versions = { ...recipe?.with, [name]: from }
  const before = await installation(names, module => release(module, versions[module]))
  const after = await installation(names, module => local.has(module) ? source(module) : release(module))
  const baseline = migrations(before)
  const added = migrations(after).filter(id => !baseline.includes(id))
  if (recipe) {
    const idle = recipe.covers.filter(id => !added.includes(id))
    if (idle.length) throw new Error(`the recipe covers ${idle.join(', ')}, which the update from ${from} does not run`)
  }
  const start = { ids: baseline, entries: closure(before.entries, baseline) }
  const end = { ids: added, entries: closure(after.entries, added) }
  const work = mkdtempSync(join(process.env.RUNNER_TEMP || tmpdir(), 'published-upgrade-'))
  try {
    mkdirSync(join(work, 'src'))
    for (const file of ['_index.yaml', 'suite.lua']) copyFileSync(join(here, 'harness', file), join(work, 'src', file))
    writeFileSync(join(work, 'src/plan.lua'), 'return {}\n'); writeFileSync(join(work, 'src/recipe.lua'), 'return {}\n')
    writeFileSync(join(work, 'wippy.yaml'), JSON.stringify({ organization: 'local', module: 'upgrade-harness', type: 'application', directories: { src: 'src', modules: '.wippy' } }))
    writeFileSync(join(work, '.wippy.yaml'), JSON.stringify({ version: '1.0', directories: { src: 'src', modules: '.wippy' } }))
    for (const step of [['init', '--src-dir', 'src', '--modules-dir', '.wippy'], ['update'], ['install']]) command(wippy, step, work, process.env)
    return { added, owners: after.owners, engines: engines.map(engine => ({ engine, steps: added.length ? update(work, engine, start, end, recipe) : [] })) }
  } finally { rmSync(work, { recursive: true, force: true }) }
}

function recipesOf(path) {
  const folder = join(root, path, 'test/migrations')
  if (!existsSync(folder)) return []
  return readdirSync(folder).filter(file => file.endsWith('.lua')).sort().map(file => {
    const text = readFileSync(join(folder, file), 'utf8')
    const values = key => [...text.matchAll(new RegExp(`^--[ \\t]*${key}:[ \\t]*(.+?)[ \\t]*$`, 'gm'))].map(match => match[1])
    return { file: join(path, 'test/migrations', file), text, from: values('from')[0], covers: values('covers').flatMap(line => line.split(/[\s,]+/)), with: Object.fromEntries(values('with').flatMap(line => line.split(/\s+/)).map(item => item.split('@'))) }
  })
}

const problem = (name, text) => console.log(`::error title=Published upgrade::${name}: ${text.replace(/\s*\n\s*/g, ' ')}`)
const detail = error => { if (error.output) console.log(error.output.split('\n').slice(-120).join('\n')) }

// The problems of one module; an empty list means that its update holds.
async function check(name, path) {
  const found = []
  const recipes = recipesOf(path)
  const latest = await release(name)
  if (!latest) { console.log(`${name} has no public version yet`); return found }
  const own = await source(name)
  const ownIds = new Set([...own.entries].filter(([, entry]) => isMigration(entry)).map(([id]) => id))
  const fresh = [...ownIds].filter(id => !latest.entries.has(id))
  const companions = [...new Set(recipes.flatMap(recipe => Object.keys(recipe.with)))]
  const coveredByRecipe = new Set()
  for (const recipe of recipes) {
    if (!recipe.from || !recipe.covers.length) { found.push(`${recipe.file}: the header needs "-- from:" and "-- covers:"`); continue }
    try {
      const { added } = await rehearse(name, recipe.from, recipe)
      coveredByRecipe.add(recipe.from)
      console.log(`${name} updates from ${recipe.from} with ${recipe.file}: ${added.length} migration(s) on ${engines.join(' and ')}`)
    } catch (error) { detail(error); found.push(`${recipe.file}: ${error.message}`) }
  }
  const window = await publishedVersions(name, windowSize)
  const older = window.filter(version => version !== latest.version)
  const groups = new Map()
  for (const version of older) {
    try {
      const rel = await release(name, version)
      if (!rel) continue
      const key = [...rel.entries].filter(([, entry]) => isMigration(entry)).map(([id]) => id).sort().join('\n')
      const group = groups.get(key) ?? { representative: version, versions: [], rel }
      group.versions.push(version)
      groups.set(key, group)
    } catch (error) { detail(error); found.push(`from ${version}: ${error.message}`) }
  }
  if (window.length > 1) console.log(`${name}: window ${window.length}/${windowSize} (${window.join(', ')}) — ${groups.size} distinct older baseline(s)`)
  for (const { representative, versions, rel } of groups.values()) {
    if (versions.some(version => coveredByRecipe.has(version))) {
      console.log(`${name} updates from ${versions.join(', ')}: covered by recipe`)
      continue
    }
    const addedCount = [...ownIds].filter(id => !rel.entries.has(id)).length
    if (!addedCount) {
      console.log(`${name} updates from ${versions.join(', ')}: 0 new migration(s)`)
      continue
    }
    try {
      const { added } = await rehearse(name, representative, undefined, companions)
      console.log(`${name} updates from ${versions.join(', ')} (${representative} baseline): ${added.length} migration(s) on ${engines.join(' and ')}`)
    } catch (error) { detail(error); found.push(`from ${representative} (covering ${versions.join(', ')}): ${error.message}`) }
  }
  if (!fresh.length) return found
  try {
    const run = await rehearse(name, latest.version, undefined, companions)
    const covered = new Set(recipes.flatMap(recipe => recipe.covers))
    for (const id of fresh.filter(id => !covered.has(id))) {
      const steps = run.engines.map(({ steps }) => steps.find(step => step.id === id))
      const changed = [...new Set(steps.flatMap(step => step?.changed ? step.changed.split(',') : []))]
      if (changed.length) found.push(`${id} changes ${changed.join(', ')} of ${latest.version} and no recipe in ${join(path, 'test/migrations')} covers it`)
      else if (steps.every(step => !step?.schema)) found.push(`${id} changes no schema, so it works on rows, and no recipe in ${join(path, 'test/migrations')} covers it`)
    }
    console.log(`${name} updates from ${latest.version}: ${fresh.length} new migration(s) on ${engines.join(' and ')}`)
  } catch (error) { detail(error); found.push(`from ${latest.version}: ${error.message}`) }
  return found
}

const unknown = selected.filter(name => !local.has(name))
let failed = unknown.length > 0 || local.size === 0
if (unknown.length) console.log(`.github/modules.json does not name ${unknown.join(', ')}`)
if (!local.size) console.log('.github/modules.json names no module')
for (const [name, path] of local) {
  if (selected.length && !selected.includes(name)) continue
  let found
  try { found = await check(name, path) } catch (error) { detail(error); found = [error.message] }
  for (const text of found) problem(name, text)
  if (found.length) failed = true
}
process.exitCode = failed ? 1 : 0
