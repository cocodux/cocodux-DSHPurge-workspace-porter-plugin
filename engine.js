/**
 * Workspace porter engine — the Host-side implementation of workspace export and
 * import.
 *
 * Everything here is plain Node: no Harness package is imported, so the bundle
 * stays dependency-free and can be installed from a local directory.
 *
 * What travels in one archive:
 *   manifest.json                        – archive index and restore plan
 *   sessions/<dir>/<file>               – every format generation of every session log
 *   attachments/<xx>/<id>               – content-addressed attachments the sessions reference
 *   files/<workspaceId>/<relative-path> – working-directory files (optional)
 *
 * The archive is a POSIX ustar stream inside gzip, written and read incrementally
 * so a 5 GiB workspace never has to fit in memory.
 */
import { constants, createGzip, createGunzip, zstdCompressSync, zstdDecompressSync } from 'node:zlib'
import { createReadStream, createWriteStream } from 'node:fs'
import { once } from 'node:events'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { pipeline } from 'node:stream/promises'
import fsp from 'node:fs/promises'
import { randomUUID } from 'node:crypto'

/** Archive identity. */
export const FORMAT = 'dsh-workspace-porter'
export const FORMAT_VERSION = 1
export const MANIFEST_NAME = 'manifest.json'

/** One archive may hold many workspaces; each workspace is capped on its own. */
export const DEFAULT_MAX_WORKSPACE_BYTES = 5 * 1024 * 1024 * 1024

/** Directory names a working-directory export leaves out (dependencies and build output). */
const SKIP_DIRS = new Set([
  'node_modules', '.git', '.hg', '.svn', '.venv', 'venv', '__pycache__',
  '.mypy_cache', '.pytest_cache', '.next', '.nuxt', '.cache', '.turbo',
  '.gradle', 'target', 'dist', 'build', 'out', '.dsh',
])

const BLOCK = 512

// ---------------------------------------------------------------------------
// small filesystem helpers
// ---------------------------------------------------------------------------

async function statSafe(target) {
  try {
    return await fsp.stat(target)
  } catch {
    return undefined
  }
}

async function isDirectory(target) {
  const st = await statSafe(target)
  return st?.isDirectory() === true
}

/** 目标路径还不存在时，真正决定成败的是「最近的那个存在的祖先」写不写得进去。 */
async function nearestWritableAncestor(target) {
  let probe = dirname(target)
  for (;;) {
    const parent = dirname(probe)
    if (await statSafe(probe)) {
      try {
        await fsp.access(probe, 2 /* W_OK */)
        return { path: probe, writable: true }
      } catch {
        return { path: probe, writable: false }
      }
    }
    if (probe === parent) return { path: probe, writable: false }
    probe = parent
  }
}

async function ensureDir(target) {
  try {
    await fsp.mkdir(target, { recursive: true })
  } catch (error) {
    // 记到 Host 日志里：目标路径、错误码、进程 uid 与 cwd 一起，才定位得到是谁不可写。
    const uid = typeof process.getuid === 'function' ? process.getuid() : '?'
    const detail = `ensureDir(${JSON.stringify(String(target))}) ${error.code} uid=${uid} cwd=${process.cwd()}`
    try { console.error(`[workspace-porter] ${detail}`) } catch { /* ignore */ }
    error.message = `${error.message} · ${detail}`
    throw error
  }
}

// ── 会话日志：路径映射时必须改写 header 里的 cwd ────────────────────────────
// DSH 打开会话时会校验「header 的 cwd 推出的目录」与「文件实际所在目录」是否一致，
// 不一致直接判 corrupt。日志是若干个带 checksum 的 zstd 帧，所以逐帧解压 → 替换文本 →
// 逐帧重新压缩，帧数和顺序保持不变（与迁移器的 scripts/session-log.mjs 同一套做法）。
const ZSTD_MAGIC = 0xfd2fb528
const ZSTD_CHECKSUM = { params: { [constants.ZSTD_c_checksumFlag]: 1 } }

function scanZstdFrames(buffer) {
  const frames = []
  let offset = 0
  while (offset < buffer.length) {
    const start = offset
    if (buffer.length - offset < 4) throw new Error(`torn frame header at byte ${start}`)
    if (buffer.readUInt32LE(offset) !== ZSTD_MAGIC) throw new Error(`invalid zstd magic at byte ${offset}`)
    offset += 4
    if (offset === buffer.length) throw new Error(`torn frame header at byte ${start}`)
    const descriptor = buffer.readUInt8(offset)
    offset += 1
    if ((descriptor & 24) !== 0) throw new Error(`reserved frame-header bit at byte ${offset - 1}`)
    const contentSizeFlag = descriptor >>> 6
    const singleSegment = (descriptor & 32) !== 0
    const checksum = (descriptor & 4) !== 0
    const dictionaryFlag = descriptor & 3
    const dictionaryBytes = dictionaryFlag === 3 ? 4 : dictionaryFlag
    const contentSizeBytes = contentSizeFlag === 0 ? (singleSegment ? 1 : 0) : 1 << contentSizeFlag
    const rest = (singleSegment ? 0 : 1) + dictionaryBytes + contentSizeBytes
    if (buffer.length - offset < rest) throw new Error(`torn frame header at byte ${start}`)
    offset += rest
    for (;;) {
      if (buffer.length - offset < 3) throw new Error(`torn block header at byte ${start}`)
      const blockHeader = buffer.readUIntLE(offset, 3)
      offset += 3
      const lastBlock = (blockHeader & 1) !== 0
      const blockType = (blockHeader >>> 1) & 3
      const blockSize = blockHeader >>> 3
      if (blockType === 3) throw new Error(`reserved block type at byte ${start}`)
      const payload = blockType === 1 ? 1 : blockSize
      if (buffer.length - offset < payload) throw new Error(`torn block at byte ${start}`)
      offset += payload
      if (lastBlock) break
    }
    if (checksum) {
      if (buffer.length - offset < 4) throw new Error(`torn frame checksum at byte ${start}`)
      offset += 4
    }
    frames.push({ start, end: offset })
  }
  if (frames.length === 0) throw new Error('no zstd frame found')
  return frames
}

/** 把一个会话日志里的 oldPath 全换成 newPath，返回新 buffer 与替换次数。 */
export function rewriteSessionLogPaths(buffer, oldPath, newPath) {
  if (!oldPath || !newPath || oldPath === newPath) return { buffer, replaced: 0 }
  const frames = scanZstdFrames(buffer)
  const parts = []
  let replaced = 0
  for (const frame of frames) {
    const text = zstdDecompressSync(buffer.subarray(frame.start, frame.end)).toString('utf8')
    const next = text.split(oldPath).join(newPath)
    if (next !== text) replaced += text.split(oldPath).length - 1
    parts.push(zstdCompressSync(Buffer.from(next, 'utf8'), ZSTD_CHECKSUM))
  }
  return { buffer: Buffer.concat(parts), replaced }
}

/** DSH 把 cwd 编成会话目录名的那套规则。 */
export function projectKeyOf(cwd) {
  const trimmed = String(cwd).replace(/^\/+|\/+$/g, '')
  const key = trimmed.split(/[\\/:]/).join('-').replace(/[^A-Za-z0-9._-]/g, '_') || 'root'
  return `--${key}--`
}

function humanSize(bytes) {
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB']
  let value = Number(bytes) || 0
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit += 1
  }
  return `${value < 10 && unit > 0 ? value.toFixed(1) : Math.round(value)} ${units[unit]}`
}

/** Reject archive paths that could escape their destination. */
function assertInside(relativePath) {
  if (typeof relativePath !== 'string' || relativePath.length === 0) {
    throw new Error('archive entry carries an empty path')
  }
  if (isAbsolute(relativePath) || /^[A-Za-z]:[\\/]/.test(relativePath)) {
    throw new Error(`archive entry carries an absolute path: ${relativePath}`)
  }
  const parts = relativePath.split(/[\\/]+/)
  if (parts.includes('..')) throw new Error(`archive entry escapes its destination: ${relativePath}`)
  return parts.join('/')
}

/** Resolve `child` under `root`, refusing anything that leaves it. */
function resolveInside(root, child) {
  const target = resolve(root, child)
  const base = resolve(root)
  if (target !== base && !target.startsWith(base + sep)) {
    throw new Error(`refusing to write outside ${base}: ${child}`)
  }
  return target
}

// ---------------------------------------------------------------------------
// tar writer (ustar, POSIX)
// ---------------------------------------------------------------------------

function writeAscii(buf, offset, length, text) {
  buf.write(text, offset, length, 'utf8')
}

function writeOctal(buf, offset, length, value) {
  const text = Math.max(0, Math.floor(Number(value) || 0)).toString(8).padStart(length - 1, '0')
  writeAscii(buf, offset, length, text.slice(-(length - 1)) + '\0')
}

function splitTarPath(name) {
  const bytes = Buffer.from(name, 'utf8')
  if (bytes.length <= 100) return { name, prefix: '' }
  for (let index = bytes.length - 1; index > 0; index -= 1) {
    if (bytes[index] !== 47) continue
    const nameBytes = bytes.length - index - 1
    if (nameBytes > 100 || index > 155) continue
    return {
      prefix: bytes.subarray(0, index).toString('utf8'),
      name: bytes.subarray(index + 1).toString('utf8'),
    }
  }
  throw new Error(`tar path is too long for ustar: ${name}`)
}

function tarHeader(name, size, mtime, type) {
  const buf = Buffer.alloc(BLOCK)
  const parts = splitTarPath(name)
  writeAscii(buf, 0, 100, parts.name)
  writeOctal(buf, 100, 8, 0o644)
  writeOctal(buf, 108, 8, 0)
  writeOctal(buf, 116, 8, 0)
  writeOctal(buf, 124, 12, size)
  writeOctal(buf, 136, 12, mtime)
  buf.write('        ', 148, 8, 'ascii')
  writeAscii(buf, 156, 1, type)
  writeAscii(buf, 257, 6, 'ustar\0')
  writeAscii(buf, 263, 2, '00')
  writeAscii(buf, 345, 155, parts.prefix)
  let sum = 0
  for (const byte of buf) sum += byte
  writeAscii(buf, 148, 8, `${sum.toString(8).padStart(6, '0')}\0 `)
  return buf
}

class TarWriter {
  constructor(out) {
    this.out = out
    this.written = 0
  }

  async push(buf) {
    this.written += buf.length
    if (!this.out.write(buf)) await once(this.out, 'drain')
  }

  async addBuffer(name, data, mtime = Math.floor(Date.now() / 1000)) {
    await this.push(tarHeader(name, data.length, mtime, '0'))
    await this.push(data)
    await this.pad(data.length)
  }

  /** Stream exactly `size` bytes from `source`; short files are zero-padded, long ones clipped. */
  async addFile(name, size, mtime, source) {
    await this.push(tarHeader(name, size, mtime, '0'))
    let read = 0
    if (size > 0) {
      const stream = createReadStream(source)
      try {
        for await (const chunk of stream) {
          const room = size - read
          if (room <= 0) break
          const slice = chunk.length > room ? chunk.subarray(0, room) : chunk
          read += slice.length
          await this.push(slice)
          if (read >= size) break
        }
      } finally {
        stream.destroy()
      }
      if (read < size) await this.push(Buffer.alloc(size - read))
    }
    await this.pad(size)
  }

  async pad(size) {
    const remainder = size % BLOCK
    if (remainder !== 0) await this.push(Buffer.alloc(BLOCK - remainder))
  }

  async finish() {
    await this.push(Buffer.alloc(BLOCK * 2))
  }
}

// ---------------------------------------------------------------------------
// tar reader
// ---------------------------------------------------------------------------

function parseOctal(buf) {
  if (buf.length > 0 && (buf[0] & 0x80) !== 0) {
    // base-256 (GNU large number) — rare, but do not misread it as zero.
    let value = 0
    for (const byte of buf.subarray(1)) value = value * 256 + byte
    return value
  }
  const text = buf.toString('ascii').replace(/[\0 ]+$/u, '').replace(/^ +/u, '')
  if (text.length === 0) return 0
  const value = Number.parseInt(text, 8)
  return Number.isFinite(value) ? value : 0
}

function readString(buf) {
  const end = buf.indexOf(0)
  return (end === -1 ? buf : buf.subarray(0, end)).toString('utf8')
}

function isZeroBlock(buf) {
  for (const byte of buf) if (byte !== 0) return false
  return true
}

class TarReader {
  constructor(stream) {
    this.iterator = stream[Symbol.asyncIterator]()
    this.buf = Buffer.alloc(0)
    this.ended = false
  }

  async fill(size) {
    while (this.buf.length < size) {
      if (this.ended) return false
      const next = await this.iterator.next()
      if (next.done) {
        this.ended = true
        return false
      }
      this.buf = this.buf.length === 0 ? next.value : Buffer.concat([this.buf, next.value])
    }
    return true
  }

  /** Read the next header, or null at the end-of-archive marker. */
  async header() {
    if (!(await this.fill(BLOCK))) return null
    const raw = this.buf.subarray(0, BLOCK)
    this.buf = this.buf.subarray(BLOCK)
    if (isZeroBlock(raw)) return null

    const name = readString(raw.subarray(0, 100))
    const prefix = readString(raw.subarray(345, 500))
    const size = parseOctal(raw.subarray(124, 136))
    const mtime = parseOctal(raw.subarray(136, 148))
    const type = readString(raw.subarray(156, 157)) || '0'
    const expected = parseOctal(raw.subarray(148, 156))
    let sum = 0
    for (let index = 0; index < BLOCK; index += 1) {
      sum += index >= 148 && index < 156 ? 32 : raw[index]
    }
    if (expected !== 0 && expected !== sum) {
      throw new Error(`archive is damaged: header checksum mismatch at "${name}"`)
    }
    return {
      name: prefix.length > 0 ? `${prefix}/${name}` : name,
      size,
      mtime,
      type,
    }
  }

  /** Yield the body of the current entry, then swallow its padding. */
  async *body(size) {
    let left = size
    while (left > 0) {
      if (!(await this.fill(1))) throw new Error('archive ended inside a file body')
      const take = Math.min(left, this.buf.length)
      const chunk = this.buf.subarray(0, take)
      this.buf = this.buf.subarray(take)
      left -= take
      yield chunk
    }
    const remainder = size % BLOCK
    if (remainder !== 0) {
      const padding = BLOCK - remainder
      if (!(await this.fill(padding))) throw new Error('archive ended inside entry padding')
      this.buf = this.buf.subarray(padding)
    }
  }
}

async function drainBody(iterator) {
  for await (const _chunk of iterator) {
    // discard
  }
}

async function readBody(iterator, limit = 16 * 1024 * 1024) {
  const chunks = []
  let total = 0
  for await (const chunk of iterator) {
    total += chunk.length
    if (total > limit) throw new Error('manifest.json is larger than expected')
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}

// ---------------------------------------------------------------------------
// engine
// ---------------------------------------------------------------------------

/**
 * @param host services and environment the engine runs against
 *   registry()        → ctx.workspaceRegistry (required)
 *   persistence()     → ctx.sessionPersistence (required)
 *   storageDomain()   → ctx.storageDomain (optional, for pin/archive sets)
 *   dshHome           → absolute DSH home
 *   sessionsRoot      → override for the session-log root (optional)
 *   maxWorkspaceBytes → per-workspace archive ceiling
 *   logger            → { warn(message) }
 */
export function createEngine(host) {
  const dshHome = host.dshHome
  const maxWorkspaceBytes = host.maxWorkspaceBytes ?? DEFAULT_MAX_WORKSPACE_BYTES
  const logger = host.logger ?? { warn() {} }
  const stagingRoot = join(dshHome, 'workspace-porter')
  const warn = (message) => {
    try {
      logger.warn(message)
    } catch {
      // a logging failure must never break an archive operation
    }
  }

  /** Where the session-log backend keeps its files. */
  async function sessionsRoot() {
    if (host.sessionsRoot) return resolve(host.sessionsRoot)
    const persistence = host.persistence()
    const snapshots = await persistence.list()
    for (const snapshot of snapshots) {
      const location = snapshot?.location?.path
      if (typeof location === 'string' && location.length > 0) {
        // <root>/<project-dir>/<session-dir>/<generation file>
        return resolve(dirname(dirname(dirname(location))))
      }
    }
    return join(dshHome, 'sessions')
  }

  function objectsRoot() {
    return join(dshHome, 'attachments', 'v1')
  }

  /**
   * Turn one stored ScheduleRecord back into the `timing` a create call accepts.
   * A one-shot task is re-armed at the instant it still holds; a rule keeps its shape.
   */
  function scheduleTiming(record) {
    switch (record?.kind) {
      case 'every':
        return { kind: 'every', every_seconds: record.everySeconds }
      case 'daily':
        return { kind: 'daily', daily: { time: record.time, time_zone: record.timeZone } }
      case 'weekly':
        return { kind: 'weekly', weekly: { time: record.time, weekdays: record.weekdays, time_zone: record.timeZone } }
      case 'cron':
        return { kind: 'cron', cron: { expression: record.expression, time_zone: record.timeZone } }
      case 'rrule':
        return { kind: 'rrule', rrule: record.rrule }
      case 'at':
      case 'after':
        return { kind: 'at', at: record.scheduledAt }
      default:
        return null
    }
  }

  /** Every scheduled task the Host holds, or an empty list without a schedule service. */
  async function allSchedules() {
    const schedule = host.schedule?.()
    if (!schedule || typeof schedule.catalog !== 'function') return []
    try {
      return await schedule.catalog()
    } catch (error) {
      warn(`could not read scheduled tasks: ${error?.message ?? error}`)
      return []
    }
  }

  /** Scheduled reminders that belong to one of the given sessions. */
  function schedulesOf(entries, sessionIds) {
    const wanted = new Set(sessionIds.map(String))
    return entries.filter((entry) => {
      if (entry?.target?.kind === 'session' && wanted.has(String(entry.target.sessionId))) return true
      return (entry?.involvedSessionIds ?? []).some((id) => wanted.has(String(id)))
    })
  }

  /**
   * On-disk artifacts of one attachment id (`sha256:<hex>`):
   *   objects/<xx>/<hex>              normalized image bytes
   *   file-objects/<xx>/<hex>         generic file bytes
   *   files/<xx>/<hex>/<name>         display-name aliases of that file
   */
  function attachmentArtifacts(id) {
    const match = /^(?:sha256:)?([a-f0-9]{64})$/u.exec(String(id))
    if (!match) return []
    const hex = match[1]
    const shard = join(hex.slice(0, 2), hex)
    const base = objectsRoot()
    return [
      { rel: `objects/${hex.slice(0, 2)}/${hex}`, absolute: join(base, 'objects', shard) },
      { rel: `file-objects/${hex.slice(0, 2)}/${hex}`, absolute: join(base, 'file-objects', shard) },
      { rel: `files/${hex.slice(0, 2)}/${hex}`, absolute: join(base, 'files', shard), directory: true },
    ]
  }

  /** Registry-wide pin and archive sets, read from the workspace domain state. */
  function workspaceGlobals() {
    const empty = { pinnedSessionIds: [], archivedSessionIds: [] }
    try {
      const domain = host.storageDomain?.()?.get?.('workspace')
      const state = domain?.global?.get?.()
      if (!state) return empty
      return {
        pinnedSessionIds: Array.isArray(state.pinnedSessionIds) ? state.pinnedSessionIds.map(String) : [],
        archivedSessionIds: Array.isArray(state.archivedSessionIds) ? state.archivedSessionIds.map(String) : [],
      }
    } catch {
      return empty
    }
  }

  /** Every attachment id one session log references, read through the persistence API. */
  async function collectAttachmentIds(persistence, sessionId, signal) {
    const found = new Set()
    let handle
    try {
      handle = await persistence.open(sessionId, 'read', signal ? { signal } : undefined)
    } catch {
      return found
    }
    try {
      let offset = 0
      for (;;) {
        const page = await handle.read(offset, 200, signal ? { signal } : undefined)
        const events = page?.events ?? []
        if (events.length === 0) break
        for (const event of events) collectIdsFrom(event?.data, found)
        offset += events.length
        if (events.length < 200) break
      }
    } catch (error) {
      warn(`could not read session ${sessionId} while collecting attachments: ${error?.message ?? error}`)
    } finally {
      try {
        await handle?.close()
      } catch {
        // closing a read handle cannot fail in a way that matters here
      }
    }
    return found
  }

  function collectIdsFrom(value, found, depth = 0) {
    if (value === null || typeof value !== 'object' || depth > 12) return
    if (Array.isArray(value)) {
      for (const item of value) collectIdsFrom(item, found, depth + 1)
      return
    }
    for (const key of Object.keys(value)) {
      const item = value[key]
      if (key === 'attachmentId' && typeof item === 'string') found.add(item)
      else if (item !== null && typeof item === 'object') collectIdsFrom(item, found, depth + 1)
    }
  }

  async function snapshotIndex() {
    const persistence = host.persistence()
    try {
      const list = await persistence.list()
      const map = new Map()
      for (const snapshot of list) map.set(String(snapshot.header.id), snapshot)
      return { map, error: null }
    } catch (error) {
      // DSH 列举会话时只要有一个 artifact 布局不合法就整体抛错（例如早先版本留下的
      // sessions/<projectKey>/session.v4.jsonl.zstd）。面板不能因此打不开。
      return { map: new Map(), error: String(error?.message ?? error) }
    }
  }

  /** sessions 根下直接躺着的日志文件（flat 布局），DSH 一律拒绝加载。 */
  async function flatLeftovers() {
    const root = await sessionsRoot()
    let buckets
    try {
      buckets = await fsp.readdir(root, { withFileTypes: true })
    } catch {
      return []
    }
    const found = []
    for (const bucket of buckets) {
      if (!bucket.isDirectory()) continue
      const candidate = join(root, bucket.name, 'session.v4.jsonl.zstd')
      if (await statSafe(candidate)) found.push(candidate)
    }
    return found
  }

  /** 删掉那些 flat 残留；返回删掉的文件。 */
  async function repairFlatLeftovers() {
    const found = await flatLeftovers()
    const removed = []
    for (const file of found) {
      try {
        await fsp.rm(file, { force: true })
        removed.push(file)
      } catch {
        // 删不掉就留在列表里，下次再说
      }
    }
    return { removed, remaining: await flatLeftovers() }
  }

  /** Workspaces with the live size of their memory. */
  async function catalog() {
    const registry = host.registry()
    const { map: snapshots, error: indexError } = await snapshotIndex()
    const globals = workspaceGlobals()
    const pinned = new Set(globals.pinnedSessionIds)
    const archived = new Set(globals.archivedSessionIds)
    const scheduleEntries = await allSchedules()
    const workspaces = []
    for (const workspace of registry.list()) {
      const sessions = []
      let sessionBytes = 0
      for (const rawId of workspace.sessionIds) {
        const id = String(rawId)
        const snapshot = snapshots.get(id)
        const bytes = Number(snapshot?.sizeBytes ?? 0)
        sessionBytes += bytes
        sessions.push({
          id,
          createdAt: snapshot?.header?.createdAt ?? null,
          cwd: snapshot?.header?.cwd ?? null,
          bytes,
          eventCount: Number(snapshot?.eventCount ?? 0),
          pinned: pinned.has(id),
          archived: archived.has(id),
          materialized: Boolean(snapshot?.location?.path),
        })
      }
      workspaces.push({
        id: String(workspace.id),
        title: workspace.title,
        path: workspace.path,
        createdAt: workspace.createdAt,
        updatedAt: workspace.updatedAt,
        exists: await isDirectory(workspace.path),
        sessions,
        sessionCount: sessions.length,
        sessionBytes,
        pinnedCount: sessions.filter((session) => session.pinned).length,
        archivedCount: sessions.filter((session) => session.archived).length,
        scheduleCount: schedulesOf(scheduleEntries, sessions.map((session) => session.id)).length,
      })
    }
    const flat = await flatLeftovers()
    return {
      workspaces,
      indexError,
      flatLeftovers: flat,
      paths: { dshHome, sessionsRoot: await sessionsRoot(), attachments: objectsRoot() },
      limits: { maxWorkspaceBytes, maxWorkspaceLabel: humanSize(maxWorkspaceBytes) },
      counts: {
        workspaces: workspaces.length,
        sessions: workspaces.reduce((total, workspace) => total + workspace.sessionCount, 0),
        bytes: workspaces.reduce((total, workspace) => total + workspace.sessionBytes, 0),
      },
    }
  }

  /** Walk a working directory, skipping dependency and build trees and every symlink. */
  async function walkWorkspaceFiles(root, budget) {
    const files = []
    const warnings = []
    let bytes = 0
    const stack = ['']
    while (stack.length > 0) {
      const current = stack.pop()
      const absolute = current ? join(root, current) : root
      let entries
      try {
        entries = await fsp.readdir(absolute, { withFileTypes: true })
      } catch (error) {
        warnings.push(`cannot read ${absolute}: ${error?.message ?? error}`)
        continue
      }
      for (const entry of entries) {
        const childRelative = current ? `${current}/${entry.name}` : entry.name
        if (entry.isSymbolicLink()) continue
        if (entry.isDirectory()) {
          if (SKIP_DIRS.has(entry.name)) continue
          stack.push(childRelative)
          continue
        }
        if (!entry.isFile()) continue
        let stat
        try {
          stat = await fsp.lstat(join(root, childRelative))
        } catch {
          continue
        }
        if (!stat.isFile()) continue
        files.push({ relative: childRelative, bytes: stat.size, mtime: stat.mtimeMs })
        bytes += stat.size
        if (bytes > budget) return { files, bytes, warnings, exceeded: true }
      }
    }
    return { files, bytes, warnings, exceeded: false }
  }

  /**
   * Build the archive index without writing anything: every entry, every size,
   * and the per-workspace ceiling are known before the first byte streams.
   */
  async function planExport(request) {
    const registry = host.registry()
    const persistence = host.persistence()
    const { map: snapshots, error: indexError } = await snapshotIndex()
    const root = await sessionsRoot()
    const globals = workspaceGlobals()
    const pinned = new Set(globals.pinnedSessionIds)
    const archived = new Set(globals.archivedSessionIds)
    const scheduleEntries = await allSchedules()
    const all = registry.list()
    const wanted = request.workspaceIds === 'all' || !Array.isArray(request.workspaceIds) || request.workspaceIds.length === 0
      ? all
      : all.filter((workspace) => request.workspaceIds.includes(String(workspace.id)))
    if (wanted.length === 0) {
      throw Object.assign(new Error('no workspace was selected for export'), { status: 400, code: 'noSelection' })
    }

    const includeFiles = request.includeFiles === true
    const includeAttachments = request.includeAttachments !== false

    // A delegated child session is not attached to a workspace, but its log is
    // part of the parent's memory: export it with the parent that spawned it.
    const childrenOf = new Map()
    for (const [id, snapshot] of snapshots) {
      const parent = snapshot.header?.parentSession ? String(snapshot.header.parentSession) : null
      if (!parent) continue
      const list = childrenOf.get(parent) ?? []
      list.push(id)
      childrenOf.set(parent, list)
    }

    const manifest = {
      format: FORMAT,
      version: FORMAT_VERSION,
      createdAt: new Date().toISOString(),
      dshVersion: request.dshVersion ?? null,
      limits: { maxWorkspaceBytes },
      workspaces: [],
      attachments: [],
    }
    const entries = []
    const attachmentMap = new Map()
    const warnings = []
    let totalBytes = 0

    for (const workspace of wanted) {
      const record = {
        id: String(workspace.id),
        title: workspace.title,
        path: workspace.path,
        createdAt: workspace.createdAt,
        updatedAt: workspace.updatedAt,
        pinnedSessionIds: [],
        archivedSessionIds: [],
        sessionBytes: 0,
        attachmentBytes: 0,
        fileBytes: 0,
        bytes: 0,
        sessions: [],
        schedules: [],
        files: null,
        warnings: [],
      }

      // Attached sessions first, then the delegated children they spawned.
      const exportedIds = []
      const exportedSeen = new Set()
      const pending = workspace.sessionIds.map(String)
      while (pending.length > 0) {
        const next = pending.shift()
        if (exportedSeen.has(next)) continue
        exportedSeen.add(next)
        exportedIds.push(next)
        for (const child of childrenOf.get(next) ?? []) {
          if (!exportedSeen.has(child)) pending.push(child)
        }
      }
      const attachedIds = new Set(workspace.sessionIds.map(String))

      for (const id of exportedIds) {
        const snapshot = snapshots.get(id)
        if (!snapshot) {
          record.warnings.push(`session ${id} has no stored log on this machine and was left out`)
          continue
        }
        if (!snapshot.location?.path) {
          record.warnings.push(`session ${id} was never materialized to disk and was left out`)
          continue
        }
        const sessionDir = dirname(snapshot.location.path)
        let directory = relative(root, sessionDir).split(sep).join('/')
        if (directory.startsWith('..') || isAbsolute(directory)) {
          directory = `_adopted/${id}`
          record.warnings.push(`session ${id} sits outside the session root; restored under ${directory}`)
        }
        const files = []
        let sessionBytes = 0
        let listing = []
        try {
          listing = await fsp.readdir(sessionDir, { withFileTypes: true })
        } catch (error) {
          record.warnings.push(`cannot read session ${id} files: ${error?.message ?? error}`)
        }
        for (const entry of listing) {
          if (!entry.isFile() || entry.name === 'session.lock') continue
          const absolute = join(sessionDir, entry.name)
          const stat = await statSafe(absolute)
          if (!stat?.isFile()) continue
          files.push({ name: entry.name, bytes: stat.size })
          sessionBytes += stat.size
          entries.push({
            name: `sessions/${directory}/${entry.name}`,
            absolute,
            size: stat.size,
            mtime: Math.floor(stat.mtimeMs / 1000),
            workspaceId: String(workspace.id),
          })
        }
        if (files.length === 0) {
          record.warnings.push(`session ${id} has no readable log file and was left out`)
          continue
        }
        record.sessionBytes += sessionBytes
        record.sessions.push({
          id,
          cwd: snapshot.header?.cwd ?? null,
          createdAt: snapshot.header?.createdAt ?? null,
          parentSession: snapshot.header?.parentSession ? String(snapshot.header.parentSession) : null,
          agentPreset: snapshot.header?.agentPreset ?? null,
          origin: snapshot.header?.origin ?? null,
          isSeeded: snapshot.header?.isSeeded === true,
          eventCount: Number(snapshot.eventCount ?? 0),
          pinned: pinned.has(id),
          archived: archived.has(id),
          /** False for a delegated child: its log travels, but it stays out of the workspace list. */
          attached: attachedIds.has(id),
          directory,
          bytes: sessionBytes,
          files,
        })
        if (attachedIds.has(id)) {
          if (pinned.has(id)) record.pinnedSessionIds.push(id)
          if (archived.has(id)) record.archivedSessionIds.push(id)
        }

        if (includeAttachments) {
          const ids = await collectAttachmentIds(persistence, id)
          for (const attachmentId of ids) {
            const artifacts = attachmentArtifacts(attachmentId)
            if (artifacts.length === 0) continue
            const found = []
            let attachmentBytes = 0
            for (const artifact of artifacts) {
              if (artifact.directory) {
                let names = []
                try {
                  names = await fsp.readdir(artifact.absolute, { withFileTypes: true })
                } catch {
                  names = []
                }
                for (const name of names) {
                  if (!name.isFile()) continue
                  const absolute = join(artifact.absolute, name.name)
                  const stat = await statSafe(absolute)
                  if (!stat?.isFile()) continue
                  found.push({ rel: `${artifact.rel}/${name.name}`, absolute, bytes: stat.size, mtime: Math.floor(stat.mtimeMs / 1000) })
                  attachmentBytes += stat.size
                }
                continue
              }
              const stat = await statSafe(artifact.absolute)
              if (!stat?.isFile()) continue
              found.push({
                rel: artifact.rel,
                absolute: artifact.absolute,
                bytes: stat.size,
                mtime: Math.floor(stat.mtimeMs / 1000),
              })
              attachmentBytes += stat.size
            }
            if (found.length === 0) continue
            record.attachmentBytes += attachmentBytes
            let known = attachmentMap.get(String(attachmentId))
            if (!known) {
              known = { id: String(attachmentId), bytes: 0, entries: [], workspaceIds: new Set(), sessionIds: new Set() }
              attachmentMap.set(String(attachmentId), known)
            }
            for (const artifact of found) {
              known.entries.push(artifact.rel)
              known.bytes += artifact.bytes
              entries.push({
                name: `attachments/${artifact.rel}`,
                absolute: artifact.absolute,
                size: artifact.bytes,
                mtime: artifact.mtime,
                workspaceId: String(workspace.id),
              })
            }
            known.workspaceIds.add(String(workspace.id))
            known.sessionIds.add(id)
          }
        }
      }

      // Scheduled reminders are the one per-session store outside the session log.
      for (const entry of schedulesOf(scheduleEntries, record.sessions.map((session) => session.id))) {
        if (entry.status === 'ended') continue
        const timing = scheduleTiming(entry)
        if (!timing) {
          record.warnings.push(`scheduled task ${entry.id} has a shape this build cannot restore and was left out`)
          continue
        }
        record.schedules.push({
          taskId: String(entry.id),
          title: entry.title,
          prompt: entry.prompt,
          kind: entry.kind,
          status: entry.status ?? 'active',
          scheduledAt: entry.scheduledAt ?? null,
          targetKind: entry.target?.kind ?? null,
          targetSessionId: entry.target?.kind === 'session' ? String(entry.target.sessionId) : null,
          timing,
        })
      }

      if (includeFiles) {
        const walked = await walkWorkspaceFiles(workspace.path, maxWorkspaceBytes)
        record.warnings.push(...walked.warnings)
        if (walked.exceeded) {
          throw Object.assign(new Error(
            `workspace "${workspace.title}" is larger than the ${humanSize(maxWorkspaceBytes)} per-workspace limit `
            + 'when its working-directory files are included; export it without files, or archive the directory yourself',
          ), { status: 413, code: 'workspaceTooLarge', workspace: workspace.title, size: walked.bytes })
        }
        record.files = { count: walked.files.length, bytes: walked.bytes, directory: `files/${workspace.id}` }
        record.fileBytes = walked.bytes
        for (const file of walked.files) {
          entries.push({
            name: `files/${workspace.id}/${file.relative}`,
            absolute: join(workspace.path, file.relative),
            size: file.bytes,
            mtime: Math.floor(file.mtime / 1000),
            workspaceId: String(workspace.id),
          })
        }
      }

      record.bytes = record.sessionBytes + record.attachmentBytes + record.fileBytes
      if (record.bytes > maxWorkspaceBytes) {
        throw Object.assign(new Error(
          `workspace "${workspace.title}" needs ${humanSize(record.bytes)} and exceeds the `
          + `${humanSize(maxWorkspaceBytes)} per-workspace limit`,
        ), { status: 413, code: 'workspaceTooLarge', workspace: workspace.title, size: record.bytes })
      }
      totalBytes += record.bytes
      manifest.workspaces.push(record)
    }

    for (const attachment of attachmentMap.values()) {
      manifest.attachments.push({
        id: attachment.id,
        bytes: attachment.bytes,
        entries: attachment.entries,
        workspaceIds: [...attachment.workspaceIds],
        sessionIds: [...attachment.sessionIds],
      })
    }

    totalBytes = entries.reduce((total, entry) => total + entry.size, 0)
    return { manifest, entries, warnings, totalBytes, limits: { maxWorkspaceBytes } }
  }

  /** Stream a planned archive as gzip'd tar into `out` (an HTTP response). */
  async function streamExport(plan, out) {
    const gzip = createGzip({ level: 6 })
    const finished = pipeline(gzip, out)
    const writer = new TarWriter(gzip)
    try {
      await writer.addBuffer(MANIFEST_NAME, Buffer.from(JSON.stringify(plan.manifest, null, 2), 'utf8'))
      for (const entry of plan.entries) {
        await writer.addFile(entry.name, entry.size, entry.mtime, entry.absolute)
      }
      await writer.finish()
      gzip.end()
      await finished
      return { bytes: writer.written, entries: plan.entries.length }
    } catch (error) {
      out.destroy(error)
      throw error
    }
  }

  // -------------------------------------------------------------------------
  // import
  // -------------------------------------------------------------------------

  function stagingPath(stagingId) {
    if (!/^[A-Za-z0-9-]+$/u.test(String(stagingId))) throw new Error('invalid staging id')
    return join(stagingRoot, `${stagingId}.tar.gz`)
  }

  /** Read one archive's manifest without extracting bodies. */
  async function inspect(archivePath) {
    await ensureDir(stagingRoot)
    const source = createReadStream(archivePath)
    const gunzip = createGunzip()
    source.on('error', (error) => gunzip.destroy(error))
    source.pipe(gunzip)
    const reader = new TarReader(gunzip)
    let manifest
    let entryCount = 0
    try {
      for (;;) {
        const header = await reader.header()
        if (!header) break
        if (header.type !== '0' && header.type !== '5') {
          await drainBody(reader.body(header.size))
          continue
        }
        if (header.type === '0' && header.name === MANIFEST_NAME) {
          const body = await readBody(reader.body(header.size))
          try {
            manifest = JSON.parse(body.toString('utf8'))
          } catch (error) {
            throw Object.assign(new Error('manifest.json is not valid JSON'), { status: 400, code: 'noManifest', cause: error })
          }
          continue
        }
        entryCount += 1
        await drainBody(reader.body(header.size))
      }
    } catch (error) {
      if (error?.status) throw error
      // A gzip/tar read failure means this file is not an archive of ours.
      throw Object.assign(new Error(`cannot read this file as a gzip archive: ${error?.message ?? error}`), {
        status: 400,
        code: 'notAnArchive',
        cause: error,
      })
    } finally {
      source.destroy()
      gunzip.destroy()
    }
    if (!manifest) {
      throw Object.assign(new Error('this archive carries no manifest.json'), { status: 400, code: 'noManifest' })
    }
    if (manifest.format !== FORMAT) {
      throw Object.assign(new Error(`unknown archive format "${String(manifest.format)}"`), { status: 400, code: 'badFormat' })
    }
    if (Number(manifest.version) > FORMAT_VERSION) {
      throw Object.assign(new Error(
        `this archive was written by a newer porter (format ${manifest.version}); update the plugin first`,
      ), { status: 400, code: 'newerFormat' })
    }
    return { manifest, entryCount }
  }

  /** Move an uploaded archive into the staging area and read its index. */
  async function stage(incoming, options = {}) {
    await ensureDir(stagingRoot)
    const stagingId = `${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`
    const target = stagingPath(stagingId)
    const limit = options.maxBytes ?? maxWorkspaceBytes * 8
    const sink = createWriteStream(target)
    let bytes = 0
    try {
      for await (const chunk of incoming) {
        bytes += chunk.length
        if (bytes > limit) {
          throw Object.assign(new Error(`this archive is larger than ${humanSize(limit)}`), {
            status: 413,
            code: 'archiveTooLarge',
            size: bytes,
          })
        }
        if (!sink.write(chunk)) await once(sink, 'drain')
      }
    } catch (error) {
      sink.destroy()
      await fsp.rm(target, { force: true })
      throw error
    }
    await new Promise((resolveDone, rejectDone) => {
      sink.end((error) => (error ? rejectDone(error) : resolveDone()))
    })
    try {
      const inspected = await inspect(target)
      return { stagingId, bytes, archivePath: target, ...inspected }
    } catch (error) {
      await fsp.rm(target, { force: true })
      throw error
    }
  }

  async function discardStaged(stagingId) {
    await fsp.rm(stagingPath(stagingId), { force: true })
  }

  /** Delete staging files older than one day. */
  async function cleanupStaging() {
    try {
      const entries = await fsp.readdir(stagingRoot, { withFileTypes: true })
      const cutoff = Date.now() - 24 * 60 * 60 * 1000
      for (const entry of entries) {
        if (!entry.isFile()) continue
        const absolute = join(stagingRoot, entry.name)
        const stat = await statSafe(absolute)
        if (stat && stat.mtimeMs < cutoff) await fsp.rm(absolute, { force: true })
      }
    } catch {
      // an empty or missing staging directory needs no cleanup
    }
  }

  /**
   * Restore selected workspaces out of a staged archive.
   * Sessions land in their original project directory; a workspace directory is
   * recreated when it is gone, so the restored session headers still resolve.
   */
  async function apply(request) {
    const registry = host.registry()
    const persistence = host.persistence()
    const archivePath = stagingPath(request.stagingId)
    if (!(await statSafe(archivePath))) {
      throw Object.assign(new Error('the staged archive is gone; upload it again'), { status: 410, code: 'notStaged' })
    }
    const { manifest } = await inspect(archivePath)
    const selectedIds = Array.isArray(request.workspaceIds) && request.workspaceIds.length > 0
      ? request.workspaceIds.map(String)
      : manifest.workspaces.map((workspace) => String(workspace.id))
    const selected = manifest.workspaces.filter((workspace) => selectedIds.includes(String(workspace.id)))
    if (selected.length === 0) {
      throw Object.assign(new Error('no workspace in this archive was selected'), { status: 400, code: 'noSelection' })
    }
    // 归档里记的是源机的绝对路径。搬到另一台机器时路径通常不同，调用方可以按工作区
    // 指定目标路径；不给就照原路径恢复。
    const targets = request.targets && typeof request.targets === 'object' ? request.targets : {}

    const limit = Number(manifest.limits?.maxWorkspaceBytes) || maxWorkspaceBytes
    const restoreFiles = request.restoreFiles === true
    const overwriteFiles = request.overwriteFiles === true
    const root = await sessionsRoot()
    const objects = objectsRoot()

    // ---- pre-flight: every target must be usable before a byte is written ----
    const prepared = []
    for (const workspace of selected) {
      const requested = targets[String(workspace.id)]
      const explicit = typeof requested === 'string' && requested.trim().length > 0
      let targetPath = explicit ? requested.trim() : workspace.path
      let autoTargeted = false
      if (!explicit) {
        // 没指定目标就按归档里的原路径恢复。可原路径在这种机器上常常不存在（源机的 home），
        // 而它的父目录（如 /home）属 root 不可写 —— 那时 mkdir 只会抛裸 EACCES。
        // 与其让导入失败，不如落到这台机器的 $HOME/<目录名>，并把改道记进 warning。
        if (!(await statSafe(targetPath))) {
          const ancestor = await nearestWritableAncestor(targetPath)
          if (!ancestor.writable) {
            targetPath = join(homedir(), basename(targetPath) || 'workspace')
            autoTargeted = true
            try {
              host.logger?.warn?.(`workspace-porter: "${workspace.path}" is not creatable here; restoring to "${targetPath}"`)
            } catch { /* logger 可选 */ }
          }
        }
      }
      if (typeof targetPath !== 'string' || !isAbsolute(targetPath)) {
        throw Object.assign(new Error(`workspace "${workspace.title}" carries no absolute path`), { status: 400, code: 'badPath' })
      }
      const remap = targetPath === workspace.path ? null : { from: workspace.path, to: targetPath }
      // 下游一律用 workspace.path（此时已是目标路径），源路径留在 sourcePath 里用于改写 cwd。
      const effective = { ...workspace, sourcePath: workspace.path, path: targetPath, remap, autoTargeted }

      const bytes = Number(effective.bytes) || 0
      if (bytes > limit) {
        throw Object.assign(new Error(
          `workspace "${effective.title}" is ${humanSize(bytes)}, over the ${humanSize(limit)} limit`,
        ), { status: 413, code: 'workspaceTooLarge', workspace: effective.title, size: bytes })
      }
      const existing = await statSafe(effective.path)
      if (existing && !existing.isDirectory()) {
        throw Object.assign(new Error(`"${effective.path}" exists and is not a directory`), { status: 409, code: 'notADirectory', path: effective.path })
      }
      if (!existing) {
        if (request.createDirectories === false) {
          throw Object.assign(new Error(`"${effective.path}" does not exist on this machine`), { status: 409, code: 'targetMissing', path: effective.path })
        }
        // 找不到目标目录时先看父级：父级缺失或不可写，都要报出可读的原因，
        // 而不是让 mkdir 抛一个没有上文的 EACCES。
        // 父级存在但不可写时，mkdir 只会抛裸 EACCES；先探测一下，给出可读的原因。
        // 父级本来就不存在是正常情况（归档恢复到一个新位置），交给 ensureDir 递归创建。
        const ancestor = await nearestWritableAncestor(effective.path)
        if (!ancestor.writable) {
          throw Object.assign(
            new Error(`cannot create "${effective.path}": "${ancestor.path}" is not writable`),
            { status: 403, code: 'parentNotWritable', path: ancestor.path },
          )
        }
        await ensureDir(effective.path)
      }
      prepared.push(effective)
    }

    const byId = new Map()
    const existingSessions = new Set()
    for (const workspace of prepared) {
      for (const session of workspace.sessions ?? []) {
        byId.set(String(session.id), { session, workspace })
        const snapshot = await persistence.stat(session.id).catch(() => undefined)
        if (snapshot) existingSessions.add(String(session.id))
      }
    }

    /** Every attachment artifact the archive declares, keyed by its archive-relative path. */
    const declaredAttachments = new Map()
    for (const attachment of manifest.attachments ?? []) {
      const paths = Array.isArray(attachment.entries)
        ? attachment.entries
        : [`objects/${String(attachment.id).slice(0, 2)}/${String(attachment.id)}`]
      for (const rel of paths) {
        declaredAttachments.set(String(rel), {
          id: attachment.id,
          workspaceIds: (attachment.workspaceIds ?? []).map(String),
        })
      }
    }

    const result = new Map()
    for (const workspace of prepared) {
      result.set(String(workspace.id), {
        id: String(workspace.id),
        title: workspace.title,
        path: workspace.path,
        sessions: { imported: 0, skipped: 0, attached: 0, failed: 0 },
        files: { written: 0, skipped: 0, failed: 0 },
        attachments: { written: 0, skipped: 0 },
        pinned: 0,
        archived: 0,
        schedules: { restored: 0, skipped: 0 },
        warnings: [
          ...(workspace.warnings ?? []),
          ...(workspace.autoTargeted
            ? [`"${workspace.sourcePath}" cannot be created here; restored to "${workspace.path}" instead`]
            : []),
        ],
      })
    }

    const restoreSessionIds = new Set()
    for (const [id, entry] of byId) {
      // 换了路径时不能把「本机已有会话」当成不必处理：那份副本的 cwd 还指着旧路径，
      // 也可能躺在 flat 布局里。这时必须按目标路径重写。
      if (!existingSessions.has(id) || entry.workspace?.remap) restoreSessionIds.add(id)
      else result.get(String(entry.workspace.id)).sessions.skipped += 1
    }
    /** Session ids whose log files this run actually wrote. */
    const sessionWritten = new Set()

    // ---- single streaming pass over the archive ----
    const source = createReadStream(archivePath)
    const gunzip = createGunzip()
    source.on('error', (error) => gunzip.destroy(error))
    source.pipe(gunzip)
    const reader = new TarReader(gunzip)
    try {
      for (;;) {
        const header = await reader.header()
        if (!header) break
        if (header.type === '5') continue
        if (header.type !== '0') {
          await drainBody(reader.body(header.size))
          continue
        }
        const name = header.name
        if (name === MANIFEST_NAME) {
          await drainBody(reader.body(header.size))
          continue
        }

        if (name.startsWith('sessions/')) {
          const relativePath = name.slice('sessions/'.length)
          const owner = [...byId.values()].find((entry) => relativePath.startsWith(`${entry.session.directory}/`))
          if (!owner) {
            await drainBody(reader.body(header.size))
            continue
          }
          const fileName = relativePath.slice(String(owner.session.directory).length + 1)
          if (fileName.length === 0 || fileName.endsWith('/session.lock')) {
            await drainBody(reader.body(header.size))
            continue
          }
          const sessionId = String(owner.session.id)
          const bucket = result.get(String(owner.workspace.id))
          if (existingSessions.has(sessionId) && !owner.workspace.remap) {
            await drainBody(reader.body(header.size))
            continue
          }
          try {
            // 改了路径就要落到新的 projectKey 目录，并把日志 header 里的 cwd 一起改掉，
            // 否则 DSH 打开时会判 corrupt session log。
            // session.directory 是「projectKey/sessionId」两层（真实归档就是这个形态）。
            // 换路径时只能替换第一段 projectKey，session 那一层必须保留，
            // 否则文件会落成 sessions/<projectKey>/session.v4.jsonl.zstd 这种 flat 布局，
            // DSH 会以 "unsupported flat-file layout" 拒绝加载。
            const directory = String(owner.session.directory)
            const bucket = owner.workspace.remap
              ? [projectKeyOf(owner.workspace.path), ...directory.split('/').slice(1)].join('/')
              : directory
            const target = resolveInside(root, `${assertInside(bucket)}/${assertInside(fileName)}`)
            await ensureDir(dirname(target))
            if (!owner.workspace.remap && await statSafe(target).then((stat) => stat?.isFile())) {
              await drainBody(reader.body(header.size))
              continue
            }
            if (owner.workspace.remap) {
              // 同一台机器换路径时，旧的 projectKey 目录里可能已经有这个 session 的副本；
              // DSH 按 id 找 artifact 可能命中旧那份（cwd 还是旧路径），attach 就会失败。
              // 跨机器没有这种情况，这里只提示、不删除（那是别人的真实数据）。
              const staleDir = join(root, directory)
              if (await statSafe(join(staleDir, 'session.v4.jsonl.zstd'))) {
                const bucketEntry = result.get(String(owner.workspace.id))
                bucketEntry?.warnings.push(`same session id also exists at sessions/${directory}; DSH may attach that older copy`)
              }
              // 清掉同 projectKey 下的 flat 文件（早先版本的产物）：DSH 会以
              // "unsupported flat-file layout" 拒绝加载，留着它这部分永远挂不上。
              const flat = join(root, bucket.split('/')[0], 'session.v4.jsonl.zstd')
              if (await statSafe(flat)) {
                await fsp.rm(flat, { force: true })
                try {
                  host.logger?.warn?.(`workspace-porter: removed flat-layout log ${flat}`)
                } catch { /* logger 可选 */ }
              }
              const chunks = []
              for await (const chunk of reader.body(header.size)) chunks.push(chunk)
              const raw = Buffer.concat(chunks)
              let rewritten
              try {
                rewritten = rewriteSessionLogPaths(raw, owner.workspace.remap.from, owner.workspace.remap.to)
              } catch (error) {
                // 帧结构不认识时不要硬写坏文件：报出来，让调用方决定
                throw new Error(`cannot rewrite session log ${fileName}: ${error?.message ?? error}`)
              }
              await fsp.writeFile(target, rewritten.buffer)
            } else {
              await writeEntryBody(reader, header.size, target)
            }
            sessionWritten.add(sessionId)
          } catch (error) {
            bucket.warnings.push(`session ${sessionId}: ${error?.message ?? error}`)
          }
          continue
        }

        if (name.startsWith('attachments/')) {
          const rel = name.slice('attachments/'.length)
          const declared = declaredAttachments.get(rel)
          const owners = prepared
            .filter((workspace) => declared?.workspaceIds?.includes(String(workspace.id)))
            .map((workspace) => result.get(String(workspace.id)))
            .filter(Boolean)
          if (!declared || owners.length === 0) {
            await drainBody(reader.body(header.size))
            continue
          }
          let target
          try {
            target = resolveInside(objects, assertInside(rel))
          } catch (error) {
            for (const bucket of owners) bucket.warnings.push(`attachment ${rel}: ${error?.message ?? error}`)
            await drainBody(reader.body(header.size))
            continue
          }
          if (await statSafe(target).then((stat) => stat?.isFile())) {
            for (const bucket of owners) bucket.attachments.skipped += 1
            await drainBody(reader.body(header.size))
            continue
          }
          try {
            await ensureDir(dirname(target))
            await writeEntryBody(reader, header.size, target)
            for (const bucket of owners) bucket.attachments.written += 1
          } catch (error) {
            for (const bucket of owners) bucket.warnings.push(`attachment ${rel}: ${error?.message ?? error}`)
          }
          continue
        }

        if (name.startsWith('files/')) {
          const rest = name.slice('files/'.length)
          const slash = rest.indexOf('/')
          const workspaceId = slash === -1 ? rest : rest.slice(0, slash)
          const relativeFile = slash === -1 ? '' : rest.slice(slash + 1)
          const workspace = prepared.find((entry) => String(entry.id) === workspaceId)
          if (!restoreFiles || !workspace || relativeFile.length === 0) {
            await drainBody(reader.body(header.size))
            continue
          }
          const bucket = result.get(String(workspace.id))
          try {
            const target = resolveInside(workspace.path, assertInside(relativeFile))
            await ensureDir(dirname(target))
            if (!overwriteFiles && await statSafe(target).then((stat) => stat !== undefined)) {
              bucket.files.skipped += 1
              await drainBody(reader.body(header.size))
              continue
            }
            await writeEntryBody(reader, header.size, target)
            bucket.files.written += 1
          } catch (error) {
            bucket.files.failed += 1
            bucket.warnings.push(`file ${relativeFile}: ${error?.message ?? error}`)
          }
          continue
        }

        await drainBody(reader.body(header.size))
      }
    } finally {
      source.destroy()
      gunzip.destroy()
    }

    for (const sessionId of restoreSessionIds) {
      const entry = byId.get(sessionId)
      const bucket = result.get(String(entry.workspace.id))
      if (sessionWritten.has(sessionId)) bucket.sessions.imported += 1
      else bucket.warnings.push(`session ${sessionId} carried no log file this run could write`)
    }

    // ---- register the workspaces and reattach their memory ----
    for (const workspace of prepared) {
      const bucket = result.get(String(workspace.id))
      let entity
      try {
        entity = await registry.create(workspace.path, workspace.title)
      } catch (error) {
        // 目标机上这个工作区可能已经注册过（上一次导入建了目录但没挂上会话）。
        // 复用已有条目，而不是直接放弃 —— 否则会话永远挂不上去。
        const existing = (() => {
          try {
            return (registry.list() ?? []).find((entry) => String(entry.path) === String(workspace.path))
          } catch {
            return undefined
          }
        })()
        if (existing && typeof registry.attachSession === 'function') {
          entity = { attachSession: (sessionId) => registry.attachSession(existing.id, sessionId) }
        } else if (existing) {
          bucket.warnings.push(`workspace already registered as "${existing.id}" but this DSH exposes no attachSession; sessions stay unattached`)
          continue
        } else {
          bucket.warnings.push(`cannot register workspace: ${error?.message ?? error}`)
          continue
        }
      }
      const ordered = [...(workspace.sessions ?? [])].filter((session) => session.attached !== false).reverse()
      for (const session of ordered) {
        try {
          await entity.attachSession(session.id)
          bucket.sessions.attached += 1
        } catch (error) {
          bucket.sessions.failed += 1
          bucket.warnings.push(`session ${session.id} stayed unattached: ${error?.message ?? error}`)
        }
      }
      for (const sessionId of workspace.archivedSessionIds ?? []) {
        try {
          await registry.archiveSession(sessionId, { stopActivity: true })
          bucket.archived += 1
        } catch (error) {
          bucket.warnings.push(`session ${sessionId} was not archived: ${error?.message ?? error}`)
        }
      }
      for (const sessionId of workspace.pinnedSessionIds ?? []) {
        try {
          await registry.pinSession(sessionId)
          bucket.pinned += 1
        } catch (error) {
          bucket.warnings.push(`session ${sessionId} was not pinned: ${error?.message ?? error}`)
        }
      }
      await restoreSchedules(workspace, bucket)
    }

    // ---- reproduce the archive's workspace order ----
    const orderedIds = prepared.map((workspace) => {
      try {
        return String(registry.list().find((entry) => entry.path === workspace.path)?.id ?? workspace.id)
      } catch {
        return String(workspace.id)
      }
    })
    for (let index = orderedIds.length - 1; index > 0; index -= 1) {
      try {
        await registry.insertBefore(orderedIds[index - 1], orderedIds[index])
      } catch (error) {
        const bucket = result.get(String(prepared[index - 1].id))
        bucket?.warnings.push(`workspace order not reproduced: ${error?.message ?? error}`)
      }
    }

    return {
      stagingId: request.stagingId,
      archive: { createdAt: manifest.createdAt ?? null, workspaces: manifest.workspaces.length },
      workspaces: [...result.values()],
      options: { restoreFiles, overwriteFiles },
    }
  }

  /** Re-create the scheduled reminders one restored workspace carried. */
  async function restoreSchedules(workspace, bucket) {
    const declared = workspace.schedules ?? []
    if (declared.length === 0) return
    const schedule = host.schedule?.()
    if (!schedule || typeof schedule.create !== 'function') {
      if (declared.length > 0) {
        bucket.schedules.skipped += declared.length
        bucket.warnings.push(`${declared.length} scheduled task(s) were not restored: no schedule service is mounted`)
      }
      return
    }
    for (const task of declared) {
      if (task.targetKind !== 'session' || !task.targetSessionId) {
        bucket.schedules.skipped += 1
        bucket.warnings.push(`scheduled task "${task.title}" targets a new session and was not restored`)
        continue
      }
      const timing = task.timing ?? scheduleTiming(task)
      if (!timing) {
        bucket.schedules.skipped += 1
        bucket.warnings.push(`scheduled task "${task.title}" has an unsupported timing and was not restored`)
        continue
      }
      if (timing.kind === 'at') {
        const when = Date.parse(String(timing.at))
        if (Number.isFinite(when) && when <= Date.now()) {
          bucket.schedules.skipped += 1
          bucket.warnings.push(`scheduled task "${task.title}" was already due at ${timing.at} and was not restored`)
          continue
        }
      }
      try {
        const created = await schedule.create({
          title: task.title ?? 'Restored task',
          prompt: task.prompt ?? '',
          timing,
          target: { kind: 'session', sessionId: task.targetSessionId },
        })
        bucket.schedules.restored += 1
        if (task.status === 'paused' && typeof schedule.edit === 'function' && created?.id) {
          await schedule.edit({ id: created.id, action: 'update', patch: { active: false } })
        }
      } catch (error) {
        bucket.schedules.skipped += 1
        bucket.warnings.push(`scheduled task "${task.title}" was not restored: ${error?.message ?? error}`)
      }
    }
  }

  async function writeEntryBody(reader, size, target) {
    const temporary = `${target}.porter-${process.pid}-${Date.now()}`
    const sink = createWriteStream(temporary)
    try {
      for await (const chunk of reader.body(size)) {
        if (!sink.write(chunk)) await once(sink, 'drain')
      }
      await new Promise((resolveDone, rejectDone) => {
        sink.end((error) => (error ? rejectDone(error) : resolveDone()))
      })
      await fsp.rename(temporary, target)
    } catch (error) {
      sink.destroy()
      await fsp.rm(temporary, { force: true })
      throw error
    }
  }

  return {
    paths: { dshHome, stagingRoot },
    sessionsRoot,
    flatLeftovers,
    repairFlatLeftovers,
    catalog,
    planExport,
    streamExport,
    inspect,
    stage,
    discardStaged,
    cleanupStaging,
    apply,
  }
}
