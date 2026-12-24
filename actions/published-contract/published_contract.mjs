import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, posix, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { compare, isPrivate, withoutAccepted } from './compare.mjs'

const run = promisify(execFile)
const git = async (cwd, ...args) => (await run('git', args, { cwd, maxBuffer: 1 << 28 })).stdout

// The published side cannot be read: the result is neither a pass nor a finding.
export class NotChecked extends Error {}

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
  if (!source) await call('install').catch(error => { throw new NotChecked(`${module} ${version} cannot be installed: ${error.stderr.trim().split('\n').at(-1)}`) })
  const entries = JSON.parse(await call('registry', 'list', '--json'))
  // the data of a program is its source text and its imports, no part of the contract
  const full = await each(entries, 8, async entry => (entry.kind.endsWith('.lua') ? entry : JSON.parse(await call('registry', 'show', entry.id, '--json'))))
  return Object.fromEntries(full.map(({ id, kind, meta, data }) => [id, { kind: embed.includes(id) && kind === 'fs.directory' ? 'fs.embed' : kind, meta, data }]))
}

export async function newestVersion(module, hub, fetchImpl = fetch) {
  let answer
  try {
    answer = await fetchImpl(`${hub}/api/v1/modules/${module}`)
  } catch (error) {
    throw new NotChecked(`the Hub does not answer: ${error.cause?.message ?? error.message}`)
  }
  if (answer.status === 404) return null
  if (!answer.ok) throw new NotChecked(`the Hub answers ${answer.status}`)
  return (await answer.json()).latest_version || null
}

const inside = (file, directory) => directory === '.' || file === directory || file.startsWith(directory + '/')

// The modules that the commits since `base` change, and those whose accepted changes they edit.
export async function changedModules(root, base, modules, acceptedFile, accepted) {
  const files = (await git(root, 'diff', '--name-only', '--no-renames', '-z', `${base}...HEAD`)).split('\0').filter(Boolean)
  const nearest = file => modules.filter(({ path }) => inside(file, path)).sort((a, b) => b.path.length - a.path.length)[0]
  const changed = new Set(files.map(file => nearest(file)?.module))
  if (files.includes(acceptedFile)) for (const row of accepted) changed.add(row.module)
  return modules.filter(({ module }) => changed.has(module))
}

// Where the committed files of a checkout name an entry, outside one directory of it. Prose is no use of an entry.
export async function usesOf(id, checkout, except = []) {
  const found = await git(checkout, 'grep', '-nIF', '-e', id, 'HEAD', '--', '.', ':!*.md', ...except.map(path => `:(top,exclude,literal)${path}`))
    .catch(error => { if (error.code === 1) return ''; throw error })
  const name = new RegExp(`(?<![\\w.:-])${id.replace(/[.\\]/g, '\\$&')}(?![\\w:-]|\\.\\w)`)
  return found.split('\n').map(line => /^HEAD:(.*?:\d+):(.*)$/.exec(line)).filter(match => match && name.test(match[2])).map(match => match[1])
}

// The main branch of other repositories, or the commit given as `address#commit`, fetched when the first private entry has to be
// looked up in them. The output names each commit, which makes a later answer comparable with this one.
export function consumerCheckouts(addresses, directory, log = console.log) {
  let checkouts
  const checkOut = async (address, index) => {
    const [url, commit = 'refs/heads/main'] = address.split('#'), checkout = join(directory, `consumer-${index}`), name = posix.basename(url, '.git')
    try {
      await run('git', ['init', '-q', checkout])
      await git(checkout, 'fetch', '-q', '--depth', '1', url, commit)
      await git(checkout, 'update-ref', 'HEAD', 'FETCH_HEAD')
    } catch (error) {
      throw new NotChecked(`${url} cannot be read: ${error.stderr.trim()}`)
    }
    log(`Private entries are looked up in ${name} at ${(await git(checkout, 'rev-parse', 'HEAD')).trim()}`)
    return { name, checkout }
  }
  return () => (checkouts ??= Promise.all(addresses.map(checkOut)))
}

// A private entry belongs to its module, which may change or remove it, unless something outside the module names it.
export async function withoutUnusedPrivate(findings, published, { root, path, acceptedFile, consumers }) {
  const uses = new Map(), rest = []
  for (const id of new Set(findings.map(finding => finding.id).filter(id => isPrivate(published[id])))) {
    const own = path === '.' ? [] : await usesOf(id, root, [path, acceptedFile])
    const others = await Promise.all((await consumers()).map(async ({ name, checkout }) => (await usesOf(id, checkout)).map(at => `${name}/${at}`)))
    uses.set(id, [...own, ...others.flat()])
  }
  for (const finding of findings) {
    if (!uses.has(finding.id)) rest.push(finding)
    else if (uses.get(finding.id).length) rest.push({ ...finding, uses: uses.get(finding.id) })
  }
  return rest
}

async function main({ root, wippy, hub, base, acceptedFile, only, consumers: urls }) {
  const accepted = existsSync(join(root, acceptedFile)) ? JSON.parse(readFileSync(join(root, acceptedFile), 'utf8')) : []
  let modules = Object.entries(JSON.parse(readFileSync(join(root, '.github/modules.json'), 'utf8')).modules)
    .map(([path, { organization, module, embed }]) => ({ path, source: resolve(root, path), module: `${organization}/${module}`, embed }))
  const unknown = only.filter(name => !modules.some(({ module }) => module === name))
  if (unknown.length) throw new Error(`.github/modules.json names no ${unknown.join(', ')}`)
  if (only.length) modules = modules.filter(({ module }) => only.includes(module))
  if (base) modules = await changedModules(root, base, modules, acceptedFile, accepted)
  if (!modules.length) console.log('No module changes')
  const work = mkdtempSync(join(tmpdir(), 'published-contract-')), consumers = consumerCheckouts(urls, work)
  let failed = 0, unchecked = 0
  const read = async (index, { module, path, source, embed }) => {
    const version = await newestVersion(module, hub)
    if (!version) return console.log(`${module}: not published yet`)
    const [published, current] = await Promise.all([
      entriesOf({ wippy, module, version, directory: join(work, `${index}-published`) }),
      entriesOf({ wippy, module, version, source, embed, directory: join(work, `${index}-source`) }),
    ])
    const findings = await withoutUnusedPrivate(compare(published, current), published, { root, path, acceptedFile, consumers })
    const { rest, stale } = withoutAccepted(module, version, findings, accepted)
    console.log(`${module} ${version}: ${Object.keys(published).length} published entries, ${rest.length + stale.length} findings`)
    for (const { id, code, path, uses } of rest) console.log(`  ${id}: ${code} ${path}${uses ? ` (private, used in ${uses.slice(0, 3).join(', ')})` : ''}`)
    for (const { id, code, path = '' } of stale) console.log(`  ${id}: accepted ${code} ${path} does not occur`)
    failed += rest.length + stale.length
  }
  try {
    for (const [index, module] of modules.entries()) {
      try {
        await read(index, module)
      } catch (error) {
        if (!(error instanceof NotChecked)) throw error
        console.log(`${module.module}: not checked, ${error.message}`)
        unchecked += 1
      }
    }
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
  if (unchecked) console.log(`::error title=Not checked::${unchecked} of ${modules.length} modules could not be compared. This is no defect of the change: running the job again is enough.`)
  process.exitCode = failed ? 1 : unchecked ? 2 : 0
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { CONTRACT_ROOT: root = '.', CONTRACT_WIPPY: wippy = 'wippy', CONTRACT_HUB: hub = 'https://hub.wippy.ai', CONTRACT_BASE: base = '',
    CONTRACT_ACCEPTED: acceptedFile = '.github/accepted-contract-changes.json', CONTRACT_MODULES: only = '', CONTRACT_CONSUMERS: consumers = '' } = process.env
  const words = text => text.split(/\s+/).filter(Boolean)
  await main({ root, wippy, hub, base, acceptedFile, only: words(only), consumers: words(consumers) })
}
