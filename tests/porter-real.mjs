/**
 * Read-only rehearsal against a real DSH home: builds workspace/session
 * snapshots from the live files, plans an export, writes the archive into the
 * system temp directory and checks it with GNU tar. Nothing in the DSH home is
 * modified, and no path is assumed: DSH_HOME must be set explicitly.
 *
 *   DSH_HOME=/path/to/dsh-home node tests/porter-real.mjs
 */
import fsp from 'node:fs/promises'
import { createWriteStream } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname, basename } from 'node:path'
import { execFileSync } from 'node:child_process'
import { zstdDecompressSync } from 'node:zlib'
import { createEngine } from '../engine.js'

const HOME = process.env.DSH_HOME
if (!HOME) {
  console.error('DSH_HOME is not set: point it at the DSH home directory to rehearse against, e.g. DSH_HOME="$HOME/dsh-home".')
  process.exit(2)
}
const SESSIONS = join(HOME, 'sessions')

const notes = []
const failures = []
const check = (name, ok, detail = '') => {
  if (ok) notes.push(`ok   ${name}${detail ? ` — ${detail}` : ''}`)
  else failures.push(`FAIL ${name}${detail ? ` — ${detail}` : ''}`)
}

async function walk(dir, sink = []) {
  let entries
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true })
  } catch {
    return sink
  }
  for (const entry of entries) {
    const absolute = join(dir, entry.name)
    if (entry.isDirectory()) await walk(absolute, sink)
    else sink.push(absolute)
  }
  return sink
}

function decodeLog(buffer) {
  const text = zstdDecompressSync(buffer).toString('utf8')
  const lines = text.split('\n').filter((line) => line.length > 0)
  const header = JSON.parse(lines[0])
  const events = []
  for (const line of lines.slice(1)) {
    try {
      events.push(JSON.parse(line))
    } catch {
      // a torn tail row is exactly what the log format tolerates
    }
  }
  return { header, events }
}

const files = await walk(SESSIONS)
const logs = files.filter((file) => /session\.v\d+\.jsonl\.zstd$/.test(basename(file)))
check('found session logs on disk', logs.length > 0, `${logs.length} logs`)

const sessions = []
for (const logPath of logs) {
  const raw = await fsp.readFile(logPath)
  const { header, events } = decodeLog(raw)
  sessions.push({
    id: String(header.id),
    cwd: header.cwd,
    header,
    events,
    sizeBytes: raw.length,
    logPath,
  })
}
check('every log carries a readable header', sessions.every((session) => typeof session.id === 'string'))
check('every log carries a working directory', sessions.every((session) => typeof session.cwd === 'string'),
  sessions.map((session) => session.cwd).join(', '))

const registryState = JSON.parse(await fsp.readFile(join(HOME, 'storages', 'workspace.json'), 'utf8'))
const records = registryState.tables.workspaces
const workspaces = (registryState.global.workspaceIds ?? Object.keys(records)).map((id) => ({
  id,
  title: records[id].title,
  path: records[id].path,
  createdAt: records[id].createdAt,
  updatedAt: records[id].updatedAt,
  sessionIds: records[id].sessionIds,
}))
check('read the live workspace registry', workspaces.length > 0,
  workspaces.map((workspace) => `${workspace.title}(${workspace.sessionIds.length})`).join(' '))

const registry = {
  list: () => workspaces.map((workspace) => ({
    ...workspace,
    get sessionIds() {
      return workspace.sessionIds
    },
  })),
  get: (id) => workspaces.find((workspace) => workspace.id === id),
}

const persistence = {
  async list() {
    return sessions.map((session) => ({
      header: session.header,
      sizeBytes: session.sizeBytes,
      eventCount: session.events.length,
      revision: 'live',
      location: { kind: 'jsonl', path: session.logPath },
    }))
  },
  async stat(id) {
    const found = sessions.find((session) => session.id === id)
    return found ? { header: found.header, revision: 'live' } : undefined
  },
  async open(id) {
    const found = sessions.find((session) => session.id === id)
    if (!found) throw new Error(`no session ${id}`)
    return {
      id,
      header: found.header,
      async read(offset = 0, length = 200) {
        return { eventState: 'shared-frozen', events: found.events.slice(offset, offset + length) }
      },
      async close() {},
    }
  },
}

const storageDomain = {
  get: (name) => (name === 'workspace'
    ? { global: { get: () => registryState.global } }
    : undefined),
}

const engine = createEngine({
  dshHome: HOME,
  registry: () => registry,
  persistence: () => persistence,
  storageDomain: () => storageDomain,
  logger: { warn: (message) => notes.push(`warn ${message}`) },
})

const catalog = await engine.catalog()
check('catalog reads live workspaces', catalog.workspaces.length === workspaces.length,
  JSON.stringify(catalog.counts))
check('catalog resolves the live session root', catalog.paths.sessionsRoot === SESSIONS, catalog.paths.sessionsRoot)

const plan = await engine.planExport({ workspaceIds: 'all', includeFiles: false, includeAttachments: true })
check('plan covers every workspace', plan.manifest.workspaces.length === workspaces.length)
// Attached sessions plus the delegated children they spawned travel.
const attachedIds = new Set(workspaces.flatMap((workspace) => workspace.sessionIds.map(String)))
const childrenOf = new Map()
for (const session of sessions) {
  const parent = session.header?.parentSession ? String(session.header.parentSession) : null
  if (!parent) continue
  childrenOf.set(parent, [...(childrenOf.get(parent) ?? []), session.id])
}
const expected = new Set()
const queue = [...attachedIds]
while (queue.length > 0) {
  const id = queue.shift()
  if (expected.has(id)) continue
  expected.add(id)
  for (const child of childrenOf.get(id) ?? []) queue.push(child)
}
check('plan covers every attached session and every delegated child',
  plan.entries.filter((entry) => entry.name.startsWith('sessions/')).length === expected.size,
  `${plan.entries.filter((entry) => entry.name.startsWith('sessions/')).length} vs ${expected.size} (${attachedIds.size} attached, ${sessions.length} on disk)`)
check('delegated children carry no workspace attachment',
  plan.manifest.workspaces.every((workspace) => workspace.sessions.filter((session) => !attachedIds.has(String(session.id))).every((session) => session.attached === false)))
check('plan keeps a readable project directory',
  plan.manifest.workspaces.every((workspace) => workspace.sessions.every((session) => /^-{2}.+-{2}\/[A-Za-z0-9-]+$/.test(session.directory))),
  plan.manifest.workspaces.flatMap((workspace) => workspace.sessions.map((session) => session.directory)).join(' '))
check('no lock file is planned', !plan.entries.some((entry) => entry.name.endsWith('session.lock')))
check('manifest describes pins and archives',
  plan.manifest.workspaces.every((workspace) => Array.isArray(workspace.pinnedSessionIds) && Array.isArray(workspace.archivedSessionIds)),
  JSON.stringify(plan.manifest.workspaces.map((workspace) => [workspace.pinnedSessionIds.length, workspace.archivedSessionIds.length])))

const referenced = new Set()
const imageBlocks = []
for (const session of sessions) {
  const text = JSON.stringify(session.events)
  const matches = text.match(/"attachmentId":"[^"]+"/g) ?? []
  for (const match of matches) referenced.add(match.slice('"attachmentId":"'.length, -1))
  if (text.includes('"type":"image"')) imageBlocks.push(session.id)
}
check('live sessions reference attachments', plan.manifest.attachments.length === referenced.size,
  `${plan.manifest.attachments.length} planned vs ${referenced.size} referenced (${imageBlocks.length} sessions carry images)`)

const target = join(tmpdir(), 'dsh-workspace-porter-real-export.tar.gz')
const out = createWriteStream(target)
const written = await engine.streamExport(plan, out)
const size = (await fsp.stat(target)).size
check('archive written', size > 1024, `${(size / 1024).toFixed(1)} KiB, ${written.entries} entries`)

const listing = execFileSync('tar', ['-tzf', target], { encoding: 'utf8' }).trim().split('\n')
check('gnu tar accepts the archive', listing.includes('manifest.json'))
check('gnu tar sees every entry', listing.length - 1 === written.entries, `${listing.length - 1} vs ${written.entries}`)

const inspected = await engine.inspect(target)
check('inspect reads the live manifest back', inspected.manifest.workspaces.length === workspaces.length)
check('inspect sees every entry', inspected.entryCount === written.entries)

const extracted = join(tmpdir(), 'dsh-workspace-porter-real-extract')
await fsp.rm(extracted, { recursive: true, force: true })
await fsp.mkdir(extracted, { recursive: true })
execFileSync('tar', ['-xzf', target, '-C', extracted])
let identical = 0
const plannedSessions = plan.entries.filter((item) => item.name.startsWith('sessions/'))
for (const entry of plannedSessions) {
  // A live session keeps appending while the archive is written: compare the
  // planned prefix, which is exactly what the archive promised to carry.
  const a = await fsp.readFile(entry.absolute)
  const b = await fsp.readFile(join(extracted, entry.name))
  if (b.length === entry.size && a.subarray(0, entry.size).equals(b)) identical += 1
}
check('every extracted session log matches its planned bytes', identical === plannedSessions.length, `${identical}/${plannedSessions.length}`)

for (const note of notes) console.log(note)
for (const failure of failures) console.log(failure)
console.log(`\n${failures.length === 0 ? 'REAL-DATA REHEARSAL PASSED' : `${failures.length} FAILED`} (${notes.length} ok)`)
process.exitCode = failures.length === 0 ? 0 : 1
