import { execFileSync } from 'node:child_process'
import { posix } from 'node:path'
import { pathToFileURL } from 'node:url'

const PRIVATE_PATH = /(^|\/)(ops|scratchpad|helm|evidence|runbooks|handbook)\/|\.py[co]$|(^|\/)(CLAUDE|REPORT|MEMORY|SECURITY-REVIEW)\.md$/
// The shared address range that private networks between hosts use (RFC 6598).
const PRIVATE_ADDRESS = /\b100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3}\b/

// The committed files as { path: text }; a file with a zero byte has no text, a link has none either.
export function committed(root) {
  const git = (args, input) => execFileSync('git', args, { cwd: root, input, maxBuffer: 1 << 30 })
  const files = git(['ls-tree', '-r', '-z', 'HEAD']).toString().split('\0').filter(Boolean).map(line => {
    const [, mode, kind, id, path] = /^(\d+) (\w+) (\w+)\t([^]*)$/.exec(line)
    return { path, id, read: kind === 'blob' && mode !== '120000' }
  })
  const read = files.filter(file => file.read)
  const out = git(['cat-file', '--batch'], read.map(file => file.id + '\n').join(''))
  const tree = Object.fromEntries(files.map(file => [file.path, null]))
  let at = 0
  for (const { path } of read) {
    const end = out.indexOf(10, at)
    const size = Number(out.toString('utf8', at, end).split(' ')[2])
    const bytes = out.subarray(end + 1, end + 1 + size)
    tree[path] = bytes.includes(0) ? null : bytes.toString('utf8')
    at = end + 1 + size + 1
  }
  return tree
}

const field = (text, name) => new RegExp(`^${name}:\\s*["']?([^"'\\s#]+)`, 'm').exec(text ?? '')?.[1]

// The files under internal/ that a module publishes on purpose: its index names the namespace `….internal`, every entry of it
// is private, and every other file is the source of one of those entries.
export function declaredInternal(tree) {
  const allowed = new Set()
  const sources = Object.keys(tree).filter(path => posix.basename(path) === 'wippy.yaml' && field(tree[path], 'organization') && field(tree[path], 'module'))
    .map(path => posix.join(posix.dirname(path), /^directories:\n(?:\s+.*\n)*?\s+src:\s*["']?([^"'\s#]+)/m.exec(tree[path])?.[1] ?? 'src') + '/')
  for (const path of Object.keys(tree)) {
    const directory = posix.dirname(path)
    if (posix.basename(path) !== '_index.yaml' || posix.basename(directory) !== 'internal') continue
    if (!sources.some(source => path.startsWith(source)) || !field(tree[path], 'namespace')?.endsWith('.internal')) continue
    const entries = (/^entries:\n([^]*)/m.exec(tree[path])?.[1] ?? '').split(/^ *- (?=name:)/m).slice(1)
    const files = entries.map(entry => {
      const source = /^ *source:\s*["']?(\S+?)["']?\s*$/m.exec(entry)?.[1]
      const isPrivate = /^ *meta:\s*\{[^}]*\bprivate:\s*true\b/m.test(entry) || /^( *)meta:\s*\n(?:\1 +.*\n)*?\1 +private:\s*true\b/m.test(entry)
      const file = source?.startsWith('file://') ? posix.join(directory, source.slice(7)) : undefined
      if (!isPrivate || (source ? !file?.startsWith(directory + '/') || !(file in tree) : /^ *kind:\s*\S+\.lua\b/m.test(entry))) return null
      return file ?? path
    })
    if (files.length && !files.includes(null)) for (const file of [path, ...files]) allowed.add(file)
  }
  return allowed
}

export function check(tree, license) {
  const findings = []
  const internal = declaredInternal(tree)
  for (const [path, text] of Object.entries(tree)) {
    if (PRIVATE_PATH.test(path)) findings.push(`${path}: private working material`)
    else if (path.split('/').includes('internal') && !internal.has(path)) findings.push(`${path}: file under internal/ without a private entry`)
    for (const [index, line] of (text ?? '').split('\n').entries()) {
      if (PRIVATE_ADDRESS.test(line)) findings.push(`${path}:${index + 1}: address of a private network`)
    }
  }
  const modules = Object.keys(JSON.parse(tree['.github/modules.json'] ?? '{}').modules ?? {})
  if (!modules.length) findings.push('.github/modules.json: names no module')
  for (const module of modules) {
    const manifest = posix.join(module, 'wippy.yaml'), found = field(tree[manifest], 'license')
    if (found !== license) findings.push(`${manifest}: licence ${found ?? 'is missing'}, expected ${license}`)
  }
  return findings
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { SOURCE_ROOT: root = '.', SOURCE_LICENSE: license } = process.env
  if (!license) throw new Error('SOURCE_LICENSE names the licence of the modules')
  const tree = committed(root)
  const findings = check(tree, license)
  for (const finding of findings) console.log(finding)
  console.log(`${Object.keys(tree).length} files, ${findings.length} findings`)
  process.exitCode = findings.length ? 1 : 0
}
