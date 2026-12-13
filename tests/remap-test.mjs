/**
 * 路径映射：把归档恢复到另一台机器的不同路径。
 *
 *   node tests/remap-test.mjs
 *
 * 造一个最小的合成归档（源机路径 /home/source/Test），导入到临时 home、目标路径
 * /home/target/Test，断言：目录建了、会话落到新的 projectKey 桶、日志 header 的 cwd
 * 被改写、工作目录文件写到新路径。
 */
import { constants, createGzip, zstdCompressSync, zstdDecompressSync } from 'node:zlib'
import { createWriteStream } from 'node:fs'
import fsp from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { once } from 'node:events'
import { createEngine, FORMAT, FORMAT_VERSION, projectKeyOf } from '../engine.js'

const failures = []
const notes = []
const check = (name, ok, detail = '') => {
  if (ok) notes.push(`ok   ${name}${detail ? ` — ${detail}` : ''}`)
  else failures.push(`FAIL ${name}${detail ? ` — ${detail}` : ''}`)
}

const ROOT = join(tmpdir(), 'dsh-porter-remap-test')
await fsp.rm(ROOT, { recursive: true, force: true })
await fsp.mkdir(ROOT, { recursive: true })

// 用「父目录 /home 存在但不可写、这个用户不存在」来模拟另一台 VPS
const SOURCE_PATH = '/home/definitely-no-such-user/Test'
const TARGET_PATH = join(ROOT, 'target/Test')
const SESSION_ID = 'session-remap-1'
const SESSION_BUCKET = projectKeyOf(SOURCE_PATH)

/** 一条最小会话日志：一帧，首行是 header（带 identity.cwd），后面跟一个事件。 */
function makeSessionLog(cwd) {
  const header = JSON.stringify({
    version: 4,
    id: SESSION_ID,
    identity: { id: SESSION_ID, cwd, agentPreset: 'standard' },
    createdAt: 1,
  })
  const event = JSON.stringify({ type: 'user', at: 2, text: 'hello' })
  return zstdCompressSync(Buffer.from(`${header}\n${event}\n`, 'utf8'), {
    params: { [constants.ZSTD_c_checksumFlag]: 1 },
  })
}

function readSessionLogCwd(buffer) {
  const text = zstdDecompressSync(buffer).toString('utf8')
  const first = text.slice(0, text.indexOf('\n'))
  return JSON.parse(first).identity.cwd
}

// ---- 合成归档 ----------------------------------------------------------------
const manifest = {
  format: FORMAT,
  version: FORMAT_VERSION,
  createdAt: new Date().toISOString(),
  dshVersion: '0.2.2-rc.3',
  limits: { maxWorkspaceBytes: 5 * 1024 * 1024 * 1024 },
  workspaces: [{
    id: 'ws-1',
    title: 'Test',
    path: SOURCE_PATH,
    bytes: 2048,
    sessionBytes: 1024,
    attachmentBytes: 0,
    fileBytes: 24,
    sessions: [{ id: SESSION_ID, directory: `${SESSION_BUCKET}/${SESSION_ID}`, bytes: 1024 }],
    files: { count: 1, bytes: 24 },
    pinnedSessionIds: [],
    archivedSessionIds: [],
    schedules: [],
    warnings: [],
  }],
  attachments: [],
}

const entries = [
  ['manifest.json', Buffer.from(JSON.stringify(manifest, null, 2), 'utf8')],
  [`sessions/${SESSION_BUCKET}/${SESSION_ID}/session.v4.jsonl.zstd`, makeSessionLog(SOURCE_PATH)],
  ['files/ws-1/notes.txt', Buffer.from('hello from the other machine\n', 'utf8')],
]

function tarHeader(name, size) {
  const header = Buffer.alloc(512)
  header.write(name, 0, 100, 'utf8')
  header.write('0000644\0', 100)
  header.write('0000000\0', 108)
  header.write('0000000\0', 116)
  header.write(`${size.toString(8).padStart(11, '0')}\0`, 124)
  header.write('00000000000\0', 136)
  header.write('        ', 148)
  header.write('0', 156)
  header.write('ustar\0', 257)
  header.write('00', 263)
  let sum = 0
  for (const byte of header) sum += byte
  header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148)
  return header
}

const archivePath = join(ROOT, 'archive.tar.gz')
const out = createWriteStream(archivePath)
const gzip = createGzip()
gzip.pipe(out)
for (const [name, body] of entries) {
  gzip.write(tarHeader(name, body.length))
  gzip.write(body)
  const pad = (512 - (body.length % 512)) % 512
  if (pad) gzip.write(Buffer.alloc(pad))
}
gzip.end(Buffer.alloc(1024))
await once(out, 'close')

// ---- 目标 home + 引擎 --------------------------------------------------------
const home = join(ROOT, 'home')
await fsp.mkdir(join(home, 'sessions'), { recursive: true })
await fsp.mkdir(join(home, 'storages'), { recursive: true })
await fsp.mkdir(join(home, 'attachments', 'v1', 'objects'), { recursive: true })

const engine = createEngine({
  dshHome: home,
  maxWorkspaceBytes: 5 * 1024 * 1024 * 1024,
  registry: () => ({
    workspaces: new Map(),
    sessions: new Map(),
    create: async () => ({
      attachSession: async () => {},
      setPinned: async () => {},
      setArchived: async () => {},
    }),
    insertBefore: async () => {},
    attachSession: async () => {},
    setPinned: async () => {},
    setArchived: async () => {},
  }),
  persistence: () => ({ list: async () => [], stat: async () => undefined, attach: async () => {} }),
  storageDomain: () => ({ list: async () => [] }),
  schedule: () => ({ list: async () => [], create: async () => ({}) }),
  logger: { warn: (message) => notes.push(`warn ${message}`) },
})

const bytes = await fsp.readFile(archivePath)
const staged = await engine.stage((async function* () { yield bytes })())
check('归档可读', staged.manifest.workspaces.length === 1, `${staged.entryCount} 条目`)

// 源路径在这台机器上不存在 → 界面会给 suggestedPath；这里直接指定目标
const result = await engine.apply({
  stagingId: staged.stagingId,
  workspaceIds: ['ws-1'],
  restoreFiles: true,
  overwriteFiles: true,
  targets: { 'ws-1': TARGET_PATH },
})

const workspace = result.workspaces[0]
check('恢复到目标路径', workspace.path === TARGET_PATH, workspace.path)
check('没有失败告警', (workspace.warnings ?? []).length === 0, JSON.stringify(workspace.warnings))

const targetDir = await fsp.stat(TARGET_PATH).then((stat) => stat.isDirectory()).catch(() => false)
check('目标目录已创建', targetDir)

const file = join(TARGET_PATH, 'notes.txt')
check('工作目录文件写到新路径', await fsp.stat(file).then(() => true).catch(() => false))

const newBucket = projectKeyOf(TARGET_PATH)
const logPath = join(home, 'sessions', newBucket, SESSION_ID, 'session.v4.jsonl.zstd')
const logExists = await fsp.stat(logPath).then(() => true).catch(() => false)
check('会话落到新的 projectKey 桶', logExists, newBucket)

const oldLog = join(home, 'sessions', SESSION_BUCKET, SESSION_ID, 'session.v4.jsonl.zstd')
check('旧桶没有留下副本', !(await fsp.stat(oldLog).then(() => true).catch(() => false)))

if (logExists) {
  const buffer = await fsp.readFile(logPath)
  const cwd = readSessionLogCwd(buffer)
  check('日志 header 的 cwd 已改写', cwd === TARGET_PATH, cwd)
}

// ---- 不给 targets：源路径不可建时自动改道到 $HOME/<目录名> ------------------
const staged2 = await engine.stage((async function* () { yield bytes })())
const fallbackResult = await engine.apply({
  stagingId: staged2.stagingId,
  workspaceIds: ['ws-1'],
  restoreFiles: false,
})
const fallbackWs = fallbackResult.workspaces[0]
const expectedFallback = join(homedir(), 'Test')
check('没有 targets 时自动改道到 $HOME', fallbackWs.path === expectedFallback, fallbackWs.path)
check('改道写进 warnings', (fallbackWs.warnings ?? []).some((line) => /restored to/.test(line)),
  JSON.stringify(fallbackWs.warnings))
check('改道后会话 header 也是新路径',
  readSessionLogCwd(await fsp.readFile(join(home, 'sessions', projectKeyOf(expectedFallback), SESSION_ID, 'session.v4.jsonl.zstd'))) === expectedFallback)

// ---- 重复导入（本机已有会话）也必须按目标路径重写 --------------------------
// 这正是「第一次导错、第二次装新版再导」的现场：会话已登记，但日志是旧布局/旧 cwd。
const home2 = join(ROOT, 'home2')
await fsp.mkdir(join(home2, 'sessions'), { recursive: true })
await fsp.mkdir(join(home2, 'storages'), { recursive: true })
await fsp.mkdir(join(home2, 'attachments', 'v1', 'objects'), { recursive: true })
// 先放一份 flat 布局的旧日志（上次导入的残留）
await fsp.mkdir(join(home2, 'sessions', projectKeyOf(TARGET_PATH)), { recursive: true })
await fsp.writeFile(join(home2, 'sessions', projectKeyOf(TARGET_PATH), 'session.v4.jsonl.zstd'),
  makeSessionLog(SOURCE_PATH))

const engine2 = createEngine({
  dshHome: home2,
  maxWorkspaceBytes: 5 * 1024 * 1024 * 1024,
  registry: () => ({
    workspaces: new Map(), sessions: new Map(),
    create: async () => ({ attachSession: async () => {} }),
    insertBefore: async () => {}, attachSession: async () => {},
  }),
  // 会话「已存在」——真实场景里 DSH 会这么回答
  persistence: () => ({ list: async () => [], stat: async () => ({ id: SESSION_ID }), attach: async () => {} }),
  storageDomain: () => ({ list: async () => [] }),
  schedule: () => ({ list: async () => [], create: async () => ({}) }),
  logger: { warn: () => {} },
})

const staged3 = await engine2.stage((async function* () { yield bytes })())
const again = await engine2.apply({
  stagingId: staged3.stagingId,
  workspaceIds: ['ws-1'],
  restoreFiles: false,
  targets: { 'ws-1': TARGET_PATH },
})
const log2 = join(home2, 'sessions', projectKeyOf(TARGET_PATH), SESSION_ID, 'session.v4.jsonl.zstd')
const log2Exists = await fsp.stat(log2).then(() => true).catch(() => false)
check('重复导入仍写日志', log2Exists && again.workspaces[0].sessions.imported === 1,
  JSON.stringify(again.workspaces[0].sessions))
check('flat 残留被清掉',
  !(await fsp.stat(join(home2, 'sessions', projectKeyOf(TARGET_PATH), 'session.v4.jsonl.zstd')).then(() => true).catch(() => false)))
if (log2Exists) check('重复导入后 cwd 也是目标路径', readSessionLogCwd(await fsp.readFile(log2)) === TARGET_PATH)

for (const note of notes) console.log(note)
console.log('')
for (const failure of failures) console.log(failure)
console.log(`\n${failures.length === 0 ? 'ALL CHECKS PASSED' : `${failures.length} CHECK(S) FAILED`} (${notes.length} ok)`)
process.exitCode = failures.length === 0 ? 0 : 1
