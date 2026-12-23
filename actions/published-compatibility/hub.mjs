// The packs that the checks compare: a published version from the public Hub and the pack of a checked-out module.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const hub = (process.env.COMPAT_HUB || 'https://hub.wippy.ai').replace(/\/+$/, '')
const wippy = process.env.COMPAT_WIPPY || 'wippy'
const ANSWER_MS = 60000

// Returns null when the Hub says that it does not hold the resource.
async function read(path) {
  let response
  try { response = await fetch(`${hub}${path}`, { headers: { connection: 'close' }, signal: AbortSignal.timeout(ANSWER_MS) }) } catch (error) {
    throw new Error(`the Hub at ${hub} cannot be reached: ${error.cause?.message ?? error.message}`)
  }
  if (response.status === 404) return null
  if (!response.ok) throw new Error(`the Hub at ${hub} answered ${response.status} for ${path}`)
  return Buffer.from(await response.arrayBuffer())
}

function parseVersion(version) {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/.exec(String(version))
  if (!match) return null
  return { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]), pre: match[4] ?? '' }
}

function compareVersionDesc(a, b) {
  const x = parseVersion(a.version); const y = parseVersion(b.version)
  if (x && y) {
    if (x.major !== y.major) return y.major - x.major
    if (x.minor !== y.minor) return y.minor - x.minor
    if (x.patch !== y.patch) return y.patch - x.patch
    if (x.pre !== y.pre) return !x.pre ? -1 : !y.pre ? 1 : y.pre.localeCompare(x.pre)
  }
  return String(b.created_at ?? '').localeCompare(String(a.created_at ?? '')) || String(b.version).localeCompare(String(a.version))
}

// Up to `limit` most recent non-yanked published versions (newest first, keeping latest_version at index 0 when listed).
export async function publishedVersions(name, limit = 5) {
  const raw = await read(`/api/v1/modules/${name}?include=versions`)
  if (!raw) return []
  const data = JSON.parse(raw)
  const latest = data.latest_version
  if (!Array.isArray(data.versions)) return latest ? [latest] : []
  const active = data.versions.filter(item => item && item.version && !item.yanked).sort(compareVersionDesc).map(item => item.version)
  const unique = [...new Set(latest ? [latest, ...active] : active)]
  return unique.slice(0, Math.max(1, limit))
}

// The named version of a module, or its latest one. Returns null for a module without a published version.
export async function published(name, wanted) {
  let version = wanted
  if (!version) {
    const module = await read(`/api/v1/modules/${name}`)
    if (!module) return null
    version = JSON.parse(module).latest_version
    if (!version) return null
  }
  const path = `/api/v1/modules/${name}/versions/${version}`
  const record = await read(path); const bytes = await read(`${path}/download`)
  if (!record || !bytes) throw new Error(wanted ? `the Hub does not hold ${name} ${version}` : `the Hub names version ${version} and does not hold it`)
  if (createHash('sha256').update(bytes).digest('hex') !== JSON.parse(record).digest) throw new Error(`the pack of version ${version} does not have the digest that the Hub names`)
  return { version, bytes }
}

// The pack of the checked-out module. It needs neither the module's dependencies nor its built files.
export function build(root, name, path) {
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
