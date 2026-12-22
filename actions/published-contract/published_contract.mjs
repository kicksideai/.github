import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { compare, withoutAccepted } from './compare.mjs'

const HUB = 'https://hub.wippy.ai/api/v1/modules/'
const run = promisify(execFile)

async function each(items, width, work) {
  const queue = [...items.entries()], results = []
  await Promise.all(Array.from({ length: width }, async () => {
    for (let next; (next = queue.shift());) results[next[0]] = await work(next[1])
  }))
  return results
}

// The registry entries of one module as { id: { kind, meta, data } }: a published version, or a source directory. A publication
// turns the directories that the repository lists in `embed` into embedded ones; they are read here as published.
export async function entriesOf({ wippy, module, version, source, embed = [], directory }) {
  mkdirSync(directory, { recursive: true })
  writeFileSync(join(directory, 'wippy.lock'), `directories:\n    modules: .wippy\n    src: .\nmodules:\n    - name: ${module}\n      version: ${version}\n`)
  if (source) writeFileSync(join(directory, '.wippy.yaml'), JSON.stringify({ version: '1.0', workspace: { replacements: { [module]: source } } }))
  const call = async (...args) => (await run(wippy, args, { cwd: directory, maxBuffer: 1 << 28 })).stdout
  if (!source) await call('install')
  const entries = JSON.parse(await call('registry', 'list', '--json'))
  // the data of a program is its source text and its imports, no part of the contract
  const full = await each(entries, 8, async entry => (entry.kind.endsWith('.lua') ? entry : JSON.parse(await call('registry', 'show', entry.id, '--json'))))
  return Object.fromEntries(full.map(({ id, kind, meta, data }) => [id, { kind: embed.includes(id) && kind === 'fs.directory' ? 'fs.embed' : kind, meta, data }]))
}

export async function newestVersion(module, fetchImpl = fetch) {
  const answer = await fetchImpl(HUB + module)
  if (answer.status === 404) return null
  if (!answer.ok) throw new Error(`${module}: the Hub answers ${answer.status}`)
  return (await answer.json()).latest_version || null
}

async function main({ root, wippy, accepted: acceptedFile, only }) {
  const declared = Object.entries(JSON.parse(readFileSync(join(root, '.github/modules.json'), 'utf8')).modules)
  const modules = declared.map(([path, { organization, module, embed }]) => ({ source: resolve(root, path), module: `${organization}/${module}`, embed }))
    .filter(({ module }) => !only.length || only.includes(module))
  if (!modules.length) throw new Error('No module of .github/modules.json is selected')
  const accepted = existsSync(join(root, acceptedFile)) ? JSON.parse(readFileSync(join(root, acceptedFile), 'utf8')) : []
  const work = mkdtempSync(join(tmpdir(), 'published-contract-'))
  let failed = 0
  try {
    for (const [index, { module, source, embed }] of modules.entries()) {
      const version = await newestVersion(module)
      if (!version) { console.log(`${module}: not published yet`); continue }
      const [published, current] = await Promise.all([
        entriesOf({ wippy, module, version, directory: join(work, `${index}-published`) }),
        entriesOf({ wippy, module, version, source, embed, directory: join(work, `${index}-source`) }),
      ])
      const { rest, stale } = withoutAccepted(module, version, compare(published, current), accepted)
      console.log(`${module} ${version}: ${Object.keys(published).length} published entries, ${rest.length + stale.length} findings`)
      for (const { id, code, path } of rest) console.log(`  ${id}: ${code} ${path}`)
      for (const { id, code, path = '' } of stale) console.log(`  ${id}: accepted ${code} ${path} does not occur`)
      failed += rest.length + stale.length
    }
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
  process.exitCode = failed ? 1 : 0
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { CONTRACT_ROOT: root = '.', CONTRACT_WIPPY: wippy = 'wippy', CONTRACT_ACCEPTED: accepted = '.github/accepted-contract-changes.json', CONTRACT_MODULES: only = '' } = process.env
  await main({ root, wippy, accepted, only: only.split(/\s+/).filter(Boolean) })
}
