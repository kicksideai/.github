// SPDX-License-Identifier: LicenseRef-KickSide-Community-1.0
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { beforeEach, describe, test } from 'node:test'
import { gzipSync } from 'node:zlib'
import { collect, headerFindings, npmTexts, render, wippyWorkspaceTexts } from './notices.mjs'

function temporary(context) {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'notices-')))
  context.after(() => rmSync(directory, { recursive: true, force: true }))
  return directory
}

const write = (path, content) => {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, content)
}

function tarball(files) {
  const blocks = []
  for (const [name, content] of Object.entries(files)) {
    const body = Buffer.from(content)
    const header = Buffer.alloc(512)
    header.write(name, 0)
    header.write(body.length.toString(8).padStart(11, '0'), 124)
    header.write('0', 156)
    blocks.push(header, body, Buffer.alloc((512 - body.length % 512) % 512))
  }
  return gzipSync(Buffer.concat([...blocks, Buffer.alloc(1024)]))
}

test('a locked archive keeps its copyright and tampering is rejected', async (context) => {
  const data = tarball({
    'package/LICENSE': 'MIT License\nCopyright Example Authors\n',
    'package/package.json': JSON.stringify({ license: 'UNLICENSED' }),
  })
  const component = {
    name: 'example', version: '1.0',
    hashes: [{ alg: 'SHA-512', content: createHash('sha512').update(data).digest('hex') }],
    externalReferences: [{ type: 'distribution', url: 'https://registry.npmjs.org/example.tgz' }],
  }
  const cache = temporary(context)
  const [license, texts] = await npmTexts(component, cache, async () => new Response(data))
  assert.equal(license, 'UNLICENSED')
  assert.ok(texts.LICENSE.includes('Copyright Example Authors'))
  writeFileSync(join(cache, readdirSync(cache)[0]), 'corrupt')
  await assert.rejects(npmTexts(component, cache), /integrity/)
})

test('generation keeps curated notices and is stable', () => {
  const curated = '# Third-Party Notices\n\nExisting font and C library notices.\n'
  const records = new Map([['npm\0example\x001.0', {
    ecosystem: 'npm', name: 'example', version: '1.0', license: 'MIT', sources: new Set(['ui/package-lock.json']),
    texts: { LICENSE: 'Copyright Example Authors\nMIT License\n' },
  }]])
  const first = render(curated, records)
  assert.equal(render(first, records), first)
  assert.ok(first.startsWith(curated))
  assert.ok(first.includes('Copyright Example Authors'))
  assert.ok(first.includes('ui/package-lock.json'))
})

test('a changed legacy file needs no header edit and new source does', (context) => {
  const root = temporary(context)
  write(join(root, 'legacy.lua'), 'return {}\n')
  write(join(root, 'new.lua'), 'return {}\n')
  const changes = [['M', 'legacy.lua'], ['A', 'new.lua']]
  assert.deepEqual(headerFindings(root, changes), ['new.lua: missing SPDX-License-Identifier'])
  write(join(root, 'new.lua'), '-- SPDX-License-Identifier: MIT\nreturn {}\n')
  assert.deepEqual(headerFindings(root, changes), [])
})

test('modified source retains its existing header', (context) => {
  const root = temporary(context)
  write(join(root, 'source.lua'), 'return {}\n')
  const before = { 'source.lua': '-- SPDX-License-Identifier: MIT\nreturn {}\n' }
  assert.deepEqual(headerFindings(root, [['M', 'source.lua']], before), ['source.lua: missing SPDX-License-Identifier'])
})

test('a source symlink to in-repository source is not new authored code', (context) => {
  const root = temporary(context)
  write(join(root, 'legacy.lua'), 'return {}\n')
  symlinkSync('legacy.lua', join(root, 'assist_under_test.lua'))
  assert.deepEqual(headerFindings(root, [['A', 'assist_under_test.lua']]), [])
})

test('a source symlink resolves to in-repository source outside ignored areas', (context) => {
  const root = temporary(context)
  const outside = join(temporary(context), 'outside.lua')
  write(outside, '-- SPDX-License-Identifier: MIT\nreturn {}\n')
  write(join(root, 'vendor/library.lua'), '-- SPDX-License-Identifier: MIT\nreturn {}\n')
  write(join(root, 'not_source.txt'), 'not source\n')
  mkdirSync(join(root, 'directory.lua'))
  symlinkSync('missing.lua', join(root, 'dangling.lua'))
  symlinkSync(outside, join(root, 'outside.lua'))
  symlinkSync('vendor/library.lua', join(root, 'vendor.lua'))
  symlinkSync('not_source.txt', join(root, 'not_source.lua'))
  symlinkSync('directory.lua', join(root, 'directory_target.lua'))
  assert.deepEqual(headerFindings(root, [
    ['A', 'dangling.lua'],
    ['M', 'outside.lua'],
    ['A', 'vendor.lua'],
    ['A', 'not_source.lua'],
    ['A', 'directory_target.lua'],
  ]), [
    'dangling.lua: source symlink is dangling',
    'outside.lua: source symlink escapes repository root',
    'vendor.lua: source symlink targets ignored source area',
    'not_source.lua: source symlink target is not a source file',
    'directory_target.lua: source symlink target is not a regular file',
  ])
})

describe('a Wippy workspace', () => {
  const name = '@example/widgets'
  const location = '.wippy/npm/' + name
  let root
  let lock
  let data
  let component

  const save = () => write(lock, JSON.stringify(data))
  const inspect = () => wippyWorkspaceTexts(component, lock, root)
  const metadata = (license) => JSON.stringify({ name, version: '1.2.3', license })
  const materialize = () => {
    const directory = join(dirname(lock), location)
    write(join(directory, 'package.json'), metadata('MIT'))
    return directory
  }

  beforeEach((context) => {
    root = temporary(context)
    lock = join(root, 'ui/package-lock.json')
    data = { packages: {
      [location]: { version: '1.2.3', license: 'MIT' },
      ['node_modules/' + name]: { link: true, resolved: location },
    } }
    component = {
      name, version: '1.2.3',
      properties: [{ name: 'cdx:npm:package:path', value: location }],
      licenses: [{ license: { id: 'MIT' } }],
    }
    save()
  })

  test('a built artifact keeps its locked license in the inventory', async () => {
    materialize()
    write(join(root, 'ui/package.json'), JSON.stringify({ name: '@example/app' }))
    const records = await collect(root, join(root, 'cache'), {
      list: () => ['ui/package.json', 'ui/package-lock.json'],
      json: () => ({ components: [component] }),
      download: () => assert.fail('a workspace must not fetch an npm archive'),
    })
    const row = records.get(['npm', name, '1.2.3'].join('\0'))
    assert.equal(row.license, 'MIT')
    assert.deepEqual([...row.sources], ['ui/package-lock.json'])
    const rendered = render('# Notices\n', records)
    assert.ok(rendered.includes('@example/widgets@1.2.3'))
    assert.ok(rendered.includes('License: MIT'))
  })

  test('an unbuilt artifact requires materialization', () => {
    assert.throws(inspect, /Materialize Wippy build inputs/)
  })

  test('materialized attribution is preserved', () => {
    write(join(materialize(), 'LICENSE'), 'MIT\nCopyright Widget Authors\n')
    assert.deepEqual(inspect(), ['MIT', { LICENSE: 'MIT\nCopyright Widget Authors\n' }])
  })

  test('a mismatched version and link are rejected', () => {
    for (const [field, value] of [['version', '9.9.9'], ['license', '']]) {
      const original = data.packages[location][field]
      data.packages[location][field] = value
      save()
      assert.throws(inspect, Error, field)
      data.packages[location][field] = original
    }
    data.packages['node_modules/' + name].resolved = '../somewhere'
    save()
    assert.throws(inspect, /match its lock/)
  })

  test('the SBOM license and the materialized license match the lock', () => {
    component.licenses = [{ license: { id: 'Apache-2.0' } }]
    assert.throws(inspect, /license differs/)
    component.licenses = [{ license: { id: 'MIT' } }]
    write(join(materialize(), 'package.json'), metadata('Apache-2.0'))
    assert.throws(inspect, /differs from its lock/)
  })

  test('an unknown dependency without an archive keeps its failure', async () => {
    component.properties[0].value = '../outside'
    assert.equal(inspect(), null)
    await assert.rejects(npmTexts(component, root), /no unique locked archive/)
  })

  test('a symlinked artifact and legal file stay inside the repository', (context) => {
    const external = temporary(context)
    const directory = join(dirname(lock), location)
    mkdirSync(dirname(directory), { recursive: true })
    symlinkSync(external, directory, 'dir')
    assert.throws(inspect, /outside the repository/)
    unlinkSync(directory)
    materialize()
    const text = join(external, 'LICENSE')
    write(text, 'outside')
    symlinkSync(text, join(directory, 'LICENSE'))
    assert.throws(inspect, /outside the repository/)
  })
})
