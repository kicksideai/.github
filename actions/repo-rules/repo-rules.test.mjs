import { test } from 'node:test'
import assert from 'node:assert/strict'
import { check } from './repo-rules.mjs'

const MANIFEST = `organization: acme
module: notes
type: plugin
directories:
  src: src
embed:
  - acme.notes:ui_fs
`
const INDEX = `version: '1.0'
namespace: acme.notes
entries:
  - name: definition
    kind: ns.definition
  - name: dep.views
    kind: ns.dependency
    component: acme/views
    version: '>=1.2.0'
  - name: ui_fs
    kind: fs.directory
    directory: ./static
  - name: data
    kind: fs.directory
    directory: ./data
    auto_init: true
`
const listed = { path: 'notes', organization: 'acme', module: 'notes', type: 'plugin', visibility: 'public', embed: ['acme.notes:ui_fs'] }

const repository = (changes = {}, module = listed) => ({
  '.github/modules.json': JSON.stringify({ modules: { [module.path]: module } }),
  'notes/wippy.yaml': MANIFEST,
  'notes/src/_index.yaml': INDEX,
  'notes/test/wippy.yaml': 'organization: acme\nmodule: notes-test\ntype: application\n',
  'notes/test/wippy.lock': 'modules: []\n',
  ...changes,
})
const edit = (path, from, to) => {
  const text = repository()[path]
  assert.ok(text.includes(from), `${path} holds ${from}`)
  return repository({ [path]: text.replace(from, to) })
}
const found = (tree, pattern) => {
  const findings = check(tree)
  assert.equal(findings.length, 1, findings.join('\n'))
  assert.match(findings[0], pattern)
}

test('a module that keeps the rules has no finding', () => assert.deepEqual(check(repository()), []))

test('a module root carries no lock, an application does', () => {
  found(repository({ 'notes/wippy.lock': 'modules: []\n' }), /^notes\/wippy\.lock: a module carries no lock/)
  const application = repository({ 'notes/wippy.lock': '', 'notes/wippy.yaml': MANIFEST.replace('type: plugin', 'type: application') }, { ...listed, type: 'application' })
  assert.deepEqual(check(application), [])
})

test('a dependency asks for a range', () => {
  for (const version of ["'1.2.0'", "'= v1.2.0'", "'1.2.0-rc.1'", "''"]) {
    found(edit('notes/src/_index.yaml', "'>=1.2.0'", version), /^notes\/src\/_index\.yaml:6: acme\.notes:dep\.views asks for version/)
  }
  found(edit('notes/src/_index.yaml', "    version: '>=1.2.0'\n", ''), /asks for version \(none\)/)
  for (const version of ["'*'", "'^1.2.0'", "'~1.2'"]) assert.deepEqual(check(edit('notes/src/_index.yaml', "'>=1.2.0'", version)), [])
})

test('a published manifest declares no replacements', () => {
  found(edit('notes/wippy.yaml', 'embed:', 'replacements: []\nembed:'), /declares no replacements/)
})

test('embed lists the directories of the module', () => {
  found(edit('notes/src/_index.yaml', '    auto_init: true\n', ''), /^notes\/src\/_index\.yaml:13: acme\.notes:data is a directory that embed does not list/)
  found(edit('notes/src/_index.yaml', 'name: ui_fs\n    kind: fs.directory', 'name: ui_fs\n    kind: registry.entry'), /embed names acme\.notes:ui_fs, which is no fs\.directory/)
})

test('type and visibility are declared and valid', () => {
  found(edit('notes/wippy.yaml', 'type: plugin\n', ''), /type is not declared/)
  const module = repository({ 'notes/wippy.yaml': MANIFEST.replace('type: plugin', 'type: widget') }, { ...listed, type: 'widget' })
  found(module, /type is widget, expected one of/)
  found(repository({}, { ...listed, visibility: undefined }), /declares no visibility/)
})

test('.github/modules.json agrees with the manifests', () => {
  found(repository({}, { ...listed, organization: 'other' }), /organization is acme, \.github\/modules\.json says other/)
  found(repository({}, { ...listed, module: 'note' }), /module is notes, \.github\/modules\.json says note/)
  found(repository({}, { ...listed, type: 'library' }), /type is plugin, \.github\/modules\.json says library/)
  found(repository({}, { ...listed, embed: [] }), /embed is acme\.notes:ui_fs, \.github\/modules\.json says none/)
  found(edit('notes/wippy.yaml', 'type: plugin\n', 'type: plugin\nvisibility: private\n'), /visibility is private, \.github\/modules\.json says public/)
  found(repository({ 'tags/wippy.yaml': 'organization: acme\nmodule: tags\ntype: plugin\n' }), /^tags\/wippy\.yaml: the module is missing/)
})

test('an entry id is declared once in a module', () => {
  found(repository({ 'notes/src/more/_index.yaml': 'namespace: acme.notes\nentries:\n  - name: definition\n    kind: registry.entry\n' }),
    /^notes\/src\/more\/_index\.yaml:3: entry acme\.notes:definition is also declared at notes\/src\/_index\.yaml:4/)
})

test('a module declares exactly one ns.definition', () => {
  found(edit('notes/src/_index.yaml', '    kind: ns.definition\n', '    kind: registry.entry\n'),
    /^notes\/wippy\.yaml: expected exactly one ns\.definition, found 0 \(none\)/)
  found(repository({ 'notes/src/more/_index.yaml': 'namespace: acme.notes.more\nentries:\n  - name: definition\n    kind: ns.definition\n' }),
    /^notes\/wippy\.yaml: expected exactly one ns\.definition, found 2 \(acme\.notes:definition .*, acme\.notes\.more:definition .*\)/)
})
