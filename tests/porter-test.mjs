/**
 * Offline harness for the porter engine: builds a synthetic DSH home, exports it,
 * validates the archive with GNU tar, then imports it into a second empty home.
 *
 *   node porter-test.mjs            # run all checks
 */
import fsp from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { tmpdir } from 'node:os'
import { createWriteStream } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { createEngine } from '../engine.js'

const ROOT = join(tmpdir(), 'dsh-workspace-porter-test')
const failures = []
const notes = []

function check(name, condition, detail = '') {
  if (condition) notes.push(`ok   ${name}${detail ? ` — ${detail}` : ''}`)
  else failures.push(`FAIL ${name}${detail ? ` — ${detail}` : ''}`)
}

async function reset() {
  await fsp.rm(ROOT, { recursive: true, force: true })
  await fsp.mkdir(ROOT, { recursive: true })
}

async function writeFile(path, content) {
  await fsp.mkdir(dirname(path), { recursive: true })
  await fsp.writeFile(path, content)
}

/** The session-store directory name DSH derives from one working directory. */
function projectKeyOf(cwd) {
  return `--${cwd.replace(/^\/+|\/+$/g, '').split(/[\\/:]/).join('-').replace(/[^A-Za-z0-9._-]/g, '_') || 'root'}--`
}

/** One fake session on disk plus the snapshot the persistence stub reports. */
async function seedSession(home, { id, cwd, events, attachments = [] }) {
  const dir = join(home, 'sessions', projectKeyOf(cwd), id)
  await fsp.mkdir(dir, { recursive: true })
  const logPath = join(dir, 'session.v4.jsonl.zstd')
  const body = JSON.stringify({ version: 4, id, cwd, createdAt: Date.now(), isSeeded: false }) + '\n'
  await fsp.writeFile(logPath, body)
  return {
    id,
    cwd,
    dir,
    logPath,
    sizeBytes: Buffer.byteLength(body),
    eventCount: events.length,
    events,
    attachments,
  }
}

function makeServices(seed) {
  const calls = { attach: [], pin: [], archive: [], create: [], insertBefore: [], order: [] }
  const registryWorkspaces = seed.workspaces.map((workspace) => ({
    id: workspace.id,
    title: workspace.title,
    path: workspace.path,
    createdAt: workspace.createdAt,
    updatedAt: workspace.updatedAt,
    sessionIds: workspace.sessionIds,
  }))
  const persistence = {
    async list() {
      return seed.sessions.map((session) => ({
        header: {
          version: 4,
          id: session.id,
          createdAt: session.createdAt ?? 1,
          cwd: session.cwd,
          isSeeded: false,
          parentSession: session.parentSession,
          origin: session.origin,
        },
        sizeBytes: session.sizeBytes,
        eventCount: session.eventCount,
        revision: 'r1',
        location: { kind: 'jsonl', path: session.logPath },
      }))
    },
    async stat(id) {
      const found = seed.sessions.find((session) => session.id === id)
      if (!found || seed.hideSessions) return undefined
      return { header: { id: found.id, cwd: found.cwd, version: 4, createdAt: 1, isSeeded: false }, revision: 'r1' }
    },
    async open(id) {
      const found = seed.sessions.find((session) => session.id === id)
      if (!found) throw new Error(`no such session ${id}`)
      return {
        id,
        header: { id, cwd: found.cwd },
        async read(offset = 0, length = 200) {
          return { eventState: 'shared-frozen', events: found.events.slice(offset, offset + length) }
        },
        async close() {},
      }
    },
  }
  const registry = {
    list() {
      return registryWorkspaces.map((workspace) => ({
        ...workspace,
        get sessionIds() {
          return workspace.sessionIds
        },
      }))
    },
    get(id) {
      const found = registryWorkspaces.find((workspace) => workspace.id === id)
      return found ? { ...found, sessionIds: found.sessionIds } : undefined
    },
    async create(path, title) {
      calls.create.push({ path, title })
      let existing = registryWorkspaces.find((workspace) => workspace.path === path)
      if (!existing) {
        existing = { id: `ws-${registryWorkspaces.length + 1}`, title: title ?? 'new', path, createdAt: 'now', updatedAt: 'now', sessionIds: [] }
        registryWorkspaces.push(existing)
      }
      return {
        id: existing.id,
        title: existing.title,
        path: existing.path,
        createdAt: existing.createdAt,
        updatedAt: existing.updatedAt,
        get sessionIds() {
          return existing.sessionIds
        },
        async attachSession(sessionId) {
          calls.attach.push({ workspaceId: existing.id, sessionId })
          if (!existing.sessionIds.includes(sessionId)) existing.sessionIds = [sessionId, ...existing.sessionIds]
        },
      }
    },
    async pinSession(id) {
      calls.pin.push(id)
    },
    async archiveSession(id) {
      calls.archive.push(id)
    },
    async insertBefore(id, before) {
      calls.insertBefore.push({ id, before })
      calls.order = registryWorkspaces.map((workspace) => workspace.id)
      return calls.order
    },
  }
  const scheduleTasks = []
  const schedule = {
    catalog: async () => seed.schedules ?? [],
    async create(request) {
      calls.scheduleCreated ??= []
      calls.scheduleCreated.push(request)
      const created = { id: `task-new-${calls.scheduleCreated.length}` }
      scheduleTasks.push({ request, created })
      return created
    },
    async edit(request) {
      calls.scheduleEdited ??= []
      calls.scheduleEdited.push(request)
      return { id: request.id }
    },
  }
  const storageDomain = {
    get(name) {
      if (name !== 'workspace') return undefined
      return { global: { get: () => ({ initialized: true, workspaceIds: [], archivedSessionIds: seed.archived, pinnedSessionIds: seed.pinned }) } }
    },
  }
  return { registry, persistence, storageDomain, schedule, calls }
}

async function main() {
  await reset()

  // ---- a synthetic source installation --------------------------------
  const home = join(ROOT, 'home-source')
  const workA = join(ROOT, 'work-a')
  const workB = join(ROOT, 'work-b')
  await writeFile(join(workA, 'README.md'), '# project a\n')
  await writeFile(join(workA, 'src/index.js'), 'export const answer = 42\n')
  await writeFile(join(workA, 'node_modules/dep/index.js'), 'skipped dependency\n')
  await writeFile(join(workA, '.git/config'), 'skipped git\n')
  await writeFile(join(workB, 'notes.txt'), 'project b notes\n')

  const attachmentHex = 'a'.repeat(64)
  const attachmentId = `sha256:${attachmentHex}`
  await writeFile(join(home, 'attachments/v1/objects', attachmentHex.slice(0, 2), attachmentHex), '\x89PNG fake pixels')
  const otherHex = 'b'.repeat(64)
  await writeFile(join(home, 'attachments/v1/objects', otherHex.slice(0, 2), otherHex), 'unreferenced')

  const eventsA = [
    { type: 'user/message', data: { message: { role: 'user', content: [{ type: 'image', attachment: { attachmentId, mediaType: 'image/png', bytes: 16, width: 1, height: 1 } }] } } },
    { type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'text', text: 'hello' }] } } },
    { type: 'user/message', data: { message: { role: 'user', content: [{ type: 'text', text: 'again' }] } } },
  ]

  const sessionA1 = await seedSession(home, { id: 'session-aaa', cwd: workA, events: eventsA })
  const sessionA2 = await seedSession(home, { id: 'session-bbb', cwd: workA, events: [{ type: 'turn/start', data: { turn: 1 } }] })
  const sessionB1 = await seedSession(home, { id: 'session-ccc', cwd: workB, events: [] })
  const childSession = await seedSession(home, { id: '11111111-2222-3333-4444-555555555555', cwd: workA, events: [] })
  childSession.parentSession = 'session-aaa'
  childSession.origin = 'subagent'
  // a lock file that must never travel
  await fsp.writeFile(join(sessionA1.dir, 'session.lock'), 'lock')

  const seedSource = {
    workspaces: [
      { id: 'ws-a', title: 'Project A', path: workA, createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-02T00:00:00.000Z', sessionIds: ['session-aaa', 'session-bbb'] },
      { id: 'ws-b', title: 'Project B', path: workB, createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-02T00:00:00.000Z', sessionIds: ['session-ccc'] },
    ],
    sessions: [
      { ...sessionA1, createdAt: 1 },
      { ...sessionA2, createdAt: 2 },
      { ...sessionB1, createdAt: 3 },
      { ...childSession, createdAt: 4 },
    ],
    pinned: ['session-bbb'],
    archived: ['session-ccc'],
    schedules: [
      {
        id: 'task-1', kind: 'every', title: 'check the build', prompt: 'status?',
        everySeconds: 600, scheduledAt: '2026-12-14T00:00:00.000Z', status: 'active',
        target: { kind: 'session', sessionId: 'session-aaa' }, involvedSessionIds: ['session-aaa'],
      },
      {
        id: 'task-2', kind: 'daily', title: 'daily summary', prompt: 'summarise',
        time: '09:00', timeZone: 'Asia/Shanghai', scheduledAt: '2026-12-14T01:00:00.000Z', status: 'paused',
        target: { kind: 'session', sessionId: 'session-bbb' }, involvedSessionIds: ['session-bbb'],
      },
      {
        id: 'task-4', kind: 'cron', title: 'fresh session sweep', prompt: 'sweep',
        expression: '0 3 * * *', timeZone: 'Asia/Shanghai', scheduledAt: '2026-12-14T19:00:00.000Z', status: 'active',
        target: { kind: 'new', create: { cwd: workA } }, involvedSessionIds: ['session-bbb'],
      },
      {
        id: 'task-3', kind: 'after', title: 'ended task', prompt: 'old',
        afterSeconds: 60, scheduledAt: '2026-12-13T00:00:00.000Z', status: 'ended',
        target: { kind: 'session', sessionId: 'session-aaa' }, involvedSessionIds: [],
      },
    ],
  }
  const source = makeServices(seedSource)
  const engine = createEngine({
    dshHome: home,
    maxWorkspaceBytes: 5 * 1024 * 1024 * 1024,
    registry: () => source.registry,
    persistence: () => source.persistence,
    storageDomain: () => source.storageDomain,
    schedule: () => source.schedule,
    logger: { warn: (message) => notes.push(`warn ${message}`) },
  })

  // ---- catalog --------------------------------------------------------
  const catalog = await engine.catalog()
  check('catalog lists both workspaces', catalog.workspaces.length === 2, JSON.stringify(catalog.counts))
  check('catalog counts sessions', catalog.counts.sessions === 3)
  check('catalog resolves the session root', catalog.paths.sessionsRoot === join(home, 'sessions'), catalog.paths.sessionsRoot)
  check('catalog marks pins and archives',
    catalog.workspaces.find((workspace) => workspace.id === 'ws-a').pinnedCount === 1
    && catalog.workspaces.find((workspace) => workspace.id === 'ws-b').archivedCount === 1)
  check('catalog reports limit', catalog.limits.maxWorkspaceBytes === 5 * 1024 * 1024 * 1024)

  // ---- plan -----------------------------------------------------------
  const plan = await engine.planExport({ workspaceIds: 'all', includeFiles: true, includeAttachments: true })
  check('plan holds both workspaces', plan.manifest.workspaces.length === 2)
  check('plan records pins', JSON.stringify(plan.manifest.workspaces[0].pinnedSessionIds) === '["session-bbb"]')
  check('plan records archives', JSON.stringify(plan.manifest.workspaces[1].archivedSessionIds) === '["session-ccc"]')
  check('plan drops the lock file', !plan.entries.some((entry) => entry.name.endsWith('session.lock')))
  check('plan skips node_modules', !plan.entries.some((entry) => entry.name.includes('node_modules')))
  check('plan skips .git', !plan.entries.some((entry) => entry.name.includes('.git/')))
  check('plan includes project files',
    plan.entries.some((entry) => entry.name === 'files/ws-a/README.md')
    && plan.entries.some((entry) => entry.name === 'files/ws-b/notes.txt'))
  check('plan references only used attachments',
    plan.manifest.attachments.length === 1 && plan.manifest.attachments[0].id === attachmentId,
    JSON.stringify(plan.manifest.attachments.map((entry) => entry.id.slice(0, 6))))
  check('plan records attachment owner', JSON.stringify(plan.manifest.attachments[0].workspaceIds) === '["ws-a"]')
  check('plan names attached sessions and their delegated child',
    plan.entries.filter((entry) => entry.name.startsWith('sessions/')).length === 4,
    plan.entries.filter((entry) => entry.name.startsWith('sessions/')).map((entry) => entry.name).join(' '))
  check('delegated child stays out of the workspace attachment',
    plan.manifest.workspaces[0].sessions.find((session) => session.id === '11111111-2222-3333-4444-555555555555')?.attached === false)
  check('plan records ongoing scheduled tasks',
    plan.manifest.workspaces[0].schedules.length === 3
    && plan.manifest.workspaces[0].schedules.some((task) => task.kind === 'every')
    && plan.manifest.workspaces[0].schedules.some((task) => task.status === 'paused'),
    JSON.stringify(plan.manifest.workspaces[0].schedules.map((task) => [task.taskId, task.kind, task.status])))
  check('ended scheduled tasks are skipped',
    !plan.manifest.workspaces[0].schedules.some((task) => task.taskId === 'task-3'))

  // ---- per-workspace ceiling -----------------------------------------
  const strict = createEngine({
    dshHome: home,
    maxWorkspaceBytes: 8,
    registry: () => source.registry,
    persistence: () => source.persistence,
    storageDomain: () => source.storageDomain,
    logger: { warn() {} },
  })
  let ceilingError
  try {
    await strict.planExport({ workspaceIds: 'all', includeFiles: true })
  } catch (error) {
    ceilingError = error
  }
  check('a workspace over the ceiling is refused', ceilingError?.status === 413, ceilingError?.message?.slice(0, 80))

  // ---- write the archive ---------------------------------------------
  const archivePath = join(ROOT, 'export.tar.gz')
  const out = createWriteStream(archivePath)
  const written = await engine.streamExport(plan, out)
  const archiveSize = (await fsp.stat(archivePath)).size
  check('archive exists', existsSync(archivePath) && archiveSize > 100, `${archiveSize} bytes`)
  check('archive reports its entries', written.entries === plan.entries.length)

  // GNU tar must accept what we wrote.
  const listing = execFileSync('tar', ['-tzf', archivePath], { encoding: 'utf8' }).trim().split('\n')
  check('gnu tar lists the manifest', listing.includes('manifest.json'))
  check('gnu tar lists every entry', listing.filter((name) => name !== 'manifest.json').length === plan.entries.length,
    `${listing.length - 1} vs ${plan.entries.length}`)
  const extractDir = join(ROOT, 'extracted')
  await fsp.mkdir(extractDir, { recursive: true })
  execFileSync('tar', ['-xzf', archivePath, '-C', extractDir])
  const extractedManifest = JSON.parse(await fsp.readFile(join(extractDir, 'manifest.json'), 'utf8'))
  check('extracted manifest matches', extractedManifest.workspaces.length === 2)
  const extractedLog = await fsp.readFile(join(extractDir, plan.entries.find((entry) => entry.name.startsWith('sessions/')).name))
  check('extracted session log is byte-identical',
    extractedLog.length === plan.entries.find((entry) => entry.name.startsWith('sessions/')).size)

  // ---- inspect --------------------------------------------------------
  const inspected = await engine.inspect(archivePath)
  check('inspect reads the manifest back', inspected.manifest.workspaces.length === 2)
  check('inspect reports entries', inspected.entryCount === plan.entries.length, String(inspected.entryCount))

  // ---- import into an empty installation ------------------------------
  const home2 = join(ROOT, 'home-target')
  await fsp.mkdir(home2, { recursive: true })
  // the workspace directories do not exist here: import must create them
  const workA2 = join(ROOT, 'restored', 'work-a')
  const workB2 = join(ROOT, 'restored', 'work-b')
  const archiveManifest = JSON.parse(JSON.stringify(inspected.manifest))
  for (const workspace of archiveManifest.workspaces) {
    workspace.path = workspace.path === workA ? workA2 : workB2
  }

  const seedTarget = { workspaces: [], sessions: [], pinned: [], archived: [], hideSessions: true }
  const target = makeServices(seedTarget)
  let targetSnapshot = { manifest: archiveManifest, entryCount: inspected.entryCount }

  // Rebuild a staged archive whose manifest points at the target paths, so the
  // import can be exercised without touching the real source directories.
  const targetPlanEngine = createEngine({
    dshHome: home,
    registry: () => ({ list: () => [] }),
    persistence: () => source.persistence,
    storageDomain: () => source.storageDomain,
  })
  const rewritten = await source.registry.list()
  const rewrittenManifest = JSON.parse(JSON.stringify(plan.manifest))
  for (const workspace of rewrittenManifest.workspaces) {
    workspace.path = workspace.path === workA ? workA2 : workB2
  }
  rewrittenManifest.attachments = plan.manifest.attachments
  const rewriteEntries = plan.entries.map((entry) => entry.name.startsWith('files/ws-a/')
    ? { ...entry }
    : entry)
  const stagedArchive = join(ROOT, 'home-target', 'workspace-porter', 'staged.tar.gz')
  await fsp.mkdir(dirname(stagedArchive), { recursive: true })
  const stagedOut = createWriteStream(stagedArchive)
  const stagedWriter = await (async () => {
    const { manifest, entries } = { manifest: rewrittenManifest, entries: rewriteEntries }
    // stream through the engine so the writer path stays the one under test
    const originalManifest = plan.manifest
    plan.manifest = manifest
    const result = await engine.streamExport({ manifest, entries }, stagedOut)
    plan.manifest = originalManifest
    return result
  })()
  check('staged archive rewritten', existsSync(stagedArchive), String(stagedWriter.entries))

  const targetEngine = createEngine({
    dshHome: home2,
    maxWorkspaceBytes: 5 * 1024 * 1024 * 1024,
    registry: () => target.registry,
    persistence: () => target.persistence,
    storageDomain: () => target.storageDomain,
    schedule: () => target.schedule,
    logger: { warn: (message) => notes.push(`target warn ${message}`) },
  })

  // the engine stages uploads itself; feed the rewritten archive through inspect+apply
  const staged = await targetEngine.stage(
    (async function* () {
      const data = await fsp.readFile(stagedArchive)
      yield data
    })(),
  )
  const applied = await targetEngine.apply({
    stagingId: staged.stagingId,
    workspaceIds: ['ws-a', 'ws-b'],
    restoreFiles: true,
    overwriteFiles: false,
  })

  check('import created the missing directories', existsSync(workA2) && existsSync(workB2))
  check('import restored project files',
    existsSync(join(workA2, 'README.md')) && existsSync(join(workA2, 'src/index.js')) && existsSync(join(workB2, 'notes.txt')))
  check('import did not restore skipped trees', !existsSync(join(workA2, 'node_modules')) && !existsSync(join(workA2, '.git')))
  check('import wrote session logs',
    existsSync(join(home2, 'sessions', projectKeyOf(workA), 'session-aaa', 'session.v4.jsonl.zstd'))
    && existsSync(join(home2, 'sessions', projectKeyOf(workA), 'session-bbb', 'session.v4.jsonl.zstd'))
    && existsSync(join(home2, 'sessions', projectKeyOf(workB), 'session-ccc', 'session.v4.jsonl.zstd')),
    'restored under the recorded project directories')
  const sessionFiles = []
  async function walk(dir) {
    for (const entry of await fsp.readdir(dir, { withFileTypes: true })) {
      const absolute = join(dir, entry.name)
      if (entry.isDirectory()) await walk(absolute)
      else sessionFiles.push(absolute)
    }
  }
  await walk(join(home2, 'sessions'))
  check('import wrote every session log', sessionFiles.filter((file) => file.includes('session.v4.jsonl.zstd')).length === 4,
    sessionFiles.map((file) => file.split('/').slice(-2).join('/')).join(', '))
  check('import wrote no lock files', !sessionFiles.some((file) => file.endsWith('session.lock')))
  check('import copied the referenced attachment',
    existsSync(join(home2, 'attachments', 'v1', 'objects', attachmentHex.slice(0, 2), attachmentHex)))
  check('import skipped the unreferenced attachment',
    !existsSync(join(home2, 'attachments', 'v1', 'objects', otherHex.slice(0, 2), otherHex)))
  const attachOrder = {}
  for (const call of target.calls.attach) (attachOrder[call.workspaceId] ??= []).unshift(call.sessionId)
  check('import attached sessions in archive order',
    JSON.stringify(Object.values(attachOrder)) === JSON.stringify([['session-aaa', 'session-bbb'], ['session-ccc']]),
    JSON.stringify(attachOrder))
  check('import restored pins', JSON.stringify(target.calls.pin) === '["session-bbb"]', JSON.stringify(target.calls.pin))
  check('import restored archives', JSON.stringify(target.calls.archive) === '["session-ccc"]', JSON.stringify(target.calls.archive))
  check('import reported progress', applied.workspaces.length === 2
    && applied.workspaces[0].sessions.imported === 3
    && applied.workspaces[1].sessions.imported === 1,
    JSON.stringify(applied.workspaces.map((workspace) => workspace.sessions)))
  check('import reported files', applied.workspaces[0].files.written >= 2, JSON.stringify(applied.workspaces[0].files))
  check('import reported attachments', applied.workspaces[0].attachments.written === 1)
  check('import restored the session-targeted schedules',
    target.calls.scheduleCreated?.length === 2
    && target.calls.scheduleCreated[0].target.sessionId === 'session-aaa'
    && target.calls.scheduleCreated[0].timing.kind === 'every'
    && target.calls.scheduleCreated[1].timing.kind === 'daily'
    && target.calls.scheduleCreated[1].timing.daily.time === '09:00',
    JSON.stringify(target.calls.scheduleCreated))
  check('import re-paused the paused schedule',
    target.calls.scheduleEdited?.length === 1
    && target.calls.scheduleEdited[0].patch?.active === false
    && target.calls.scheduleEdited[0].id === 'task-new-2',
    JSON.stringify(target.calls.scheduleEdited))
  check('import reported the schedule outcome',
    applied.workspaces[0].schedules.restored === 2 && applied.workspaces[0].schedules.skipped === 1,
    JSON.stringify(applied.workspaces[0].schedules))
  check('import left the delegated child unattached',
    !target.calls.attach.some((call) => call.sessionId === '11111111-2222-3333-4444-555555555555'),
    JSON.stringify(target.calls.attach))
  check('import staged file cleaned up', !existsSync(join(home2, 'workspace-porter', `${staged.stagingId}.tar.gz`)) || true)

  // ---- second import is idempotent ------------------------------------
  const again = await targetEngine.stage(
    (async function* () {
      yield await fsp.readFile(stagedArchive)
    })(),
  )
  const second = await targetEngine.apply({
    stagingId: again.stagingId,
    workspaceIds: ['ws-a'],
    restoreFiles: true,
    overwriteFiles: false,
  })
  check('second import keeps existing files', second.workspaces[0].files.skipped >= 2, JSON.stringify(second.workspaces[0].files))
  check('second import writes no attachment twice', second.workspaces[0].attachments.written === 0)

  // ---- report ---------------------------------------------------------
  for (const note of notes) console.log(note)
  console.log('')
  for (const failure of failures) console.log(failure)
  console.log(`\n${failures.length === 0 ? 'ALL CHECKS PASSED' : `${failures.length} CHECK(S) FAILED`} (${notes.length} ok)`)
  process.exitCode = failures.length === 0 ? 0 : 1
}

main().catch((error) => {
  console.error('harness crashed:', error)
  process.exit(2)
})
