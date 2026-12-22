// Compares the contracts and migrations of every module in the repository with those of its latest version on the public Hub.
// Installed modules call a published method until they are updated themselves, so a method, its input and its answer stay as published.
// A database runs a migration once, so a changed text never reaches the databases that ran the published one.
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { build, published } from './hub.mjs'
import { compare, describe, readPack } from './pack-rules.mjs'

const root = resolve(process.env.COMPAT_ROOT || '.')

const isContract = entry => entry.kind === 'contract.definition' || entry.kind === 'contract.binding'
const isMigration = entry => entry.meta?.type === 'migration'

const modules = Object.values(JSON.parse(readFileSync(join(root, '.github/modules.json'), 'utf8')).modules).filter(module => module.type !== 'application')
let failed = modules.length === 0
if (failed) console.log('.github/modules.json names no module')
for (const { organization, module, path } of modules) {
  const name = `${organization}/${module}`
  try {
    const release = await published(name)
    if (!release) { console.log(`${name} has no public version yet`); continue }
    const kept = new Map([...readPack(release.bytes).entries].filter(([, entry]) => isContract(entry) || isMigration(entry)))
    const lost = kept.size ? compare(kept, readPack(build(root, name, path)).entries).filter(item => item.stop && kept.has(item.id)) : []
    for (const item of lost) console.log(`::error title=Published compatibility::${name} ${describe(item)}, compared with ${release.version}`)
    if (lost.length) failed = true
    else console.log(`${name} keeps the contracts and migrations of ${release.version}`)
  } catch (error) { failed = true; console.log(`::error title=Published compatibility::${name}: ${error.message.replace(/\s*\n\s*/g, ' ')}`) }
}
if (failed) console.log('Installed modules call these contracts and installed databases ran these migrations. Keep what is published and add a new method or migration beside it.')
process.exitCode = failed ? 1 : 0
