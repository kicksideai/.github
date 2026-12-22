// Runs the pinned signature action with the inputs of cla.yml against a local GitHub API and signature store.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after, before, test } from 'node:test'
import { fileURLToPath } from 'node:url'

const workflow = await readFile(join(dirname(fileURLToPath(import.meta.url)), '../.github/workflows/cla.yml'), 'utf8')
const [, action, pin] = /uses: (contributor-assistant\/github-action)@([0-9a-f]{40})\n/.exec(workflow)
const person = { login: 'fixture-contributor', id: 424242 }
const caller = '/repos/fixture-org/caller'

// The `with:` block of the signature step: plain and quoted values, and folded text.
function inputs(text) {
  const block = /\n {6}with:\n((?: {8}.*\n?)+)/.exec(text)[1]
  return Object.fromEntries([...block.matchAll(/^ {8}([\w-]+): (.*(?:\n {10}.*)*)/gm)].map(([, name, value]) =>
    [name, value.replace(/^>-\n/, '').split('\n').map(line => line.trim()).join(' ').replace(/^"(.*)"$/, '$1')]))
}
const settings = inputs(workflow)
const phrase = settings['custom-pr-sign-comment']
const store = `/repos/${settings['remote-organization-name']}/${settings['remote-repository-name']}/contents/${settings['path-to-signatures']}`

let directory, script, server, state
before(async () => {
  directory = await mkdtemp(join(tmpdir(), 'cla-'))
  script = join(directory, 'index.cjs')
  const answer = await fetch(`https://raw.githubusercontent.com/${action}/${pin}/dist/index.js`)
  assert.equal(answer.status, 200, 'the pinned action is published')
  await writeFile(script, await answer.text())
  server = createServer(async (request, response) => {
    const path = decodeURIComponent(new URL(request.url, 'http://fixture').pathname)
    let raw = ''
    for await (const part of request) raw += part
    const [status, body] = answerTo(request.method, path, raw ? JSON.parse(raw) : {})
    response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body))
  })
  await new Promise(done => server.listen(0, '127.0.0.1', done))
})
after(async () => {
  server?.closeAllConnections()
  server?.close()
  await rm(directory, { recursive: true, force: true })
})

function answerTo(method, path, body) {
  const at = `${method} ${path}`
  if (at === 'POST /graphql') {
    const author = { name: 'Fixture', user: { id: 'fixture', databaseId: person.id, login: person.login } }
    const edges = [{ node: { commit: { author, committer: author } } }]
    return [200, { data: { repository: { pullRequest: { commits: { totalCount: 1, edges, pageInfo: { endCursor: '', hasNextPage: false } } } } } }]
  }
  if (at === `GET ${store}`) {
    if (!state.signatures) return [404, { message: 'Not Found' }]
    return [200, { sha: 'fixture-sha', content: Buffer.from(JSON.stringify(state.signatures)).toString('base64') }]
  }
  if (at === `PUT ${store}`) {
    state.branch = body.branch
    state.signatures = JSON.parse(Buffer.from(body.content, 'base64').toString())
    return [200, { content: { sha: 'fixture-sha' } }]
  }
  if (at === `GET ${caller}/issues/17/comments`) return [200, state.comments]
  if (at === `POST ${caller}/issues/17/comments`) return [201, comment(body.body, { login: 'github-actions[bot]', id: 41898282 })]
  if (at === `GET ${caller}/pulls/17`) return [200, { head: { ref: 'fixture-branch' } }]
  if (at === `GET ${caller}/actions/workflows`) return [200, { total_count: 1, workflows: [{ id: 1, name: 'CLA' }] }]
  if (at === `GET ${caller}/actions/workflows/1/runs`) return [200, { total_count: 0, workflow_runs: [] }]
  const edited = method === 'PATCH' && state.comments.find(item => path === `${caller}/issues/comments/${item.id}`)
  if (edited) return [200, Object.assign(edited, { body: body.body })]
  return [404, { message: `unhandled ${at}` }]
}

function comment(body, user) {
  const item = { id: 100 + state.comments.length, body, user, created_at: '2026-01-01T00:00:00Z' }
  state.comments.push(item)
  return item
}

async function check(name, action) {
  const event = join(directory, 'event.json')
  await writeFile(event, JSON.stringify({ action, issue: { number: 17, pull_request: { url: 'https://fixture.invalid/17' } },
    repository: { id: 7001, owner: { login: 'fixture-org' }, name: 'caller' } }))
  const env = {
    PATH: process.env.PATH, GITHUB_API_URL: `http://127.0.0.1:${server.address().port}`, GITHUB_EVENT_PATH: event, GITHUB_EVENT_NAME: name,
    GITHUB_REPOSITORY: 'fixture-org/caller', GITHUB_WORKFLOW: 'CLA', GITHUB_ACTOR: person.login,
    GITHUB_TOKEN: 'fixture-caller', PERSONAL_ACCESS_TOKEN: 'fixture-store',
    'INPUT_USE-DCO-FLAG': 'false', 'INPUT_LOCK-PULLREQUEST-AFTERMERGE': 'true', 'INPUT_SUGGEST-RECHECK': 'true',
  }
  for (const [key, value] of Object.entries(settings)) env['INPUT_' + key.toUpperCase()] = value
  const child = spawn(process.execPath, [script], { env })
  let output = ''
  for (const stream of [child.stdout, child.stderr]) stream.on('data', part => { output += part })
  const code = await new Promise(done => child.on('close', done))
  return { code, output }
}

test('the workflow starts on the statement that the action accepts as a signature', () => {
  assert.ok(workflow.includes(`github.event.comment.body == '${phrase}'`), phrase)
})

test('a missing signature store fails the check and is not created', async () => {
  state = { comments: [] }
  const run = await check('pull_request', 'opened')
  assert.equal(run.code, 1, run.output)
  assert.equal(state.signatures, undefined)
})

test('a contributor is asked to sign, signs once, and stays signed', async () => {
  state = { comments: [], signatures: { signedContributors: [] } }
  const unsigned = await check('pull_request', 'opened')
  assert.equal(unsigned.code, 1, unsigned.output)
  assert.deepEqual(state.signatures, { signedContributors: [] })
  assert.equal(state.comments.length, 1)
  assert.ok(state.comments[0].body.includes(phrase), state.comments[0].body)

  const statement = comment(phrase, person)
  const signed = await check('issue_comment', 'created')
  assert.equal(signed.code, 0, signed.output)
  assert.equal(state.branch, settings.branch)
  assert.deepEqual(state.signatures, { signedContributors: [{ name: person.login, id: person.id, comment_id: statement.id,
    created_at: statement.created_at, repoId: 7001, pullRequestNo: 17 }] })

  state.comments = []
  const later = await check('pull_request', 'synchronize')
  assert.equal(later.code, 0, later.output)
})
