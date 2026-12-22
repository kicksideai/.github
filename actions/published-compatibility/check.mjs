// Compares the contracts and migrations of every module in the repository with those of its latest version on the public Hub.
// Installed modules call a published method until they are updated themselves, so a method, its input and its answer stay as published.
// A database runs a migration once, so a changed text never reaches the databases that ran the published one.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { compare, describe, readPack } from './pack-rules.mjs'

const root = resolve(process.env.COMPAT_ROOT || '.')
const hub = (process.env.COMPAT_HUB || 'https://hub.wippy.ai').replace(/\/+$/, '')
const wippy = process.env.COMPAT_WIPPY || 'wippy'
const ANSWER_MS = 60000

// Returns null when the Hub says that it does not hold the resource.
async function read(path) {
  let response
  try { response = await fetch(`${hub}${path}`, { signal: AbortSignal.timeout(ANSWER_MS) }) } catch (error) {
    throw new Error(`the Hub at ${hub} cannot be reached: ${error.cause?.message ?? error.message}`)
  }
  if (response.status === 404) return null
  if (!response.ok) throw new Error(`the Hub at ${hub} answered ${response.status} for ${path}`)
  return Buffer.from(await response.arrayBuffer())
}

async function latest(name) {
  const module = await read(`/api/v1/modules/${name}`)
  if (!module) return null
  const version = JSON.parse(module).latest_version
  if (!version) return null
  const path = `/api/v1/modules/${name}/versions/${version}`
  const record = await read(path); const bytes = await read(`${path}/download`)
  if (!record || !bytes) throw new Error(`the Hub names version ${version} and does not hold it`)
  if (createHash('sha256').update(bytes).digest('hex') !== JSON.parse(record).digest) throw new Error(`the pack of version ${version} does not have the digest that the Hub names`)
  return { version, bytes }
}

// The pack of the checked-out module. It needs neither the module's dependencies nor its built files.
function build(name, path) {
  const work = mkdtempSync(join(process.env.RUNNER_TEMP || tmpdir(), 'published-compatibility-'))
  try {
    const [lock, config, output] = ['wippy.lock', '.wippy.yaml', 'module.wapp'].map(file => join(work, file))
    writeFileSync(lock, JSON.stringify({ directories: { src: 'empty', modules: '.wippy' }, modules: [{ name, version: '0.0.0' }] }))
    writeFileSync(config, JSON.stringify({ version: '1.0', workspace: { replacements: { [name]: resolve(root, path) } } }))
    try { execFileSync(wippy, ['pack', '--lock-file', lock, '--config', config, '--module', name, output], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }) } catch (error) {
      throw new Error(`the module cannot be packed: ${String(error.stderr || error.stdout || error.message).trim()}`)
    }
    return readFileSync(output)
  } finally { rmSync(work, { recursive: true, force: true }) }
}

const isContract = entry => entry.kind === 'contract.definition' || entry.kind === 'contract.binding'
const isMigration = entry => entry.meta?.type === 'migration'

const modules = Object.values(JSON.parse(readFileSync(join(root, '.github/modules.json'), 'utf8')).modules).filter(module => module.type !== 'application')
let failed = modules.length === 0
if (failed) console.log('.github/modules.json names no module')
for (const { organization, module, path } of modules) {
  const name = `${organization}/${module}`
  try {
    const published = await latest(name)
    if (!published) { console.log(`${name} has no public version yet`); continue }
    const kept = new Map([...readPack(published.bytes).entries].filter(([, entry]) => isContract(entry) || isMigration(entry)))
    const lost = kept.size ? compare(kept, readPack(build(name, path)).entries).filter(item => item.stop && kept.has(item.id)) : []
    for (const item of lost) console.log(`::error title=Published compatibility::${name} ${describe(item)}, compared with ${published.version}`)
    if (lost.length) failed = true
    else console.log(`${name} keeps the contracts and migrations of ${published.version}`)
  } catch (error) { failed = true; console.log(`::error title=Published compatibility::${name}: ${error.message.replace(/\s*\n\s*/g, ' ')}`) }
}
if (failed) console.log('Installed modules call these contracts and installed databases ran these migrations. Keep what is published and add a new method or migration beside it.')
process.exitCode = failed ? 1 : 0
