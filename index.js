/**
 * Host half of the workspace porter bundle.
 *
 * It registers four exact routes on the composition's web server and leaves all
 * work to `engine.js`:
 *
 *   GET  /api/workspace-porter/catalog          workspaces with live memory sizes
 *   GET  /api/workspace-porter/export           stream the selected workspaces as one .tar.gz
 *   POST /api/workspace-porter/import/inspect   stage an uploaded archive and read its index
 *   POST /api/workspace-porter/import           restore the selected workspaces from the staged archive
 *   POST /api/workspace-porter/import/cancel    drop a staged archive
 *
 * Trust is decided by the composition's `connection` service (`requestRejection`),
 * the same Host/Origin and browser-authentication fence the shipped routes use,
 * so the page's cookie is required and a cross-site caller is refused.
 */
import fsp from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'
import { createEngine, DEFAULT_MAX_WORKSPACE_BYTES } from './engine.js'
import { applyUpdate, checkUpdate, localVersion, REPOSITORY } from './update.js'

export const name = 'workspace-porter'
export const inject = ['webServer']

const API = '/api/workspace-porter'
const MAX_JSON_BODY = 1024 * 1024

function sendJson(res, status, payload) {
  const text = JSON.stringify(payload)
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.setHeader('content-length', String(Buffer.byteLength(text)))
  res.end(text)
}

function sendError(res, error) {
  const status = Number(error?.status) || 500
  if (status >= 500) {
    try {
      console.warn('[workspace-porter]', error)
    } catch {
      // logging is best-effort
    }
  }
  if (res.headersSent) {
    res.destroy()
    return
  }
  const payload = { error: error?.message ?? String(error) }
  if (typeof error?.code === 'string') payload.code = error.code
  if (typeof error?.workspace === 'string') payload.workspace = error.workspace
  if (typeof error?.path === 'string') payload.path = error.path
  if (Number.isFinite(error?.size)) payload.size = Number(error.size)
  sendJson(res, status, payload)
}

async function readJsonBody(req) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > MAX_JSON_BODY) {
      req.resume()
      throw Object.assign(new Error('request body is too large'), { status: 413 })
    }
    chunks.push(chunk)
  }
  if (chunks.length === 0) return {}
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    throw Object.assign(new Error('request body is not valid JSON'), { status: 400 })
  }
}

function list(value) {
  return String(value ?? '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean)
}

function flag(value, fallback) {
  if (value === undefined || value === '') return fallback
  return value === '1' || value === 'true' || value === 'yes'
}

function timestamp() {
  const now = new Date()
  const pad = (value) => String(value).padStart(2, '0')
  return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}`
    + `-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`
}

async function readDshVersion(env) {
  const installDir = env.DSH_INSTALL_DIR
  if (!installDir) return null
  try {
    const manifest = JSON.parse(await fsp.readFile(join(installDir, 'package.json'), 'utf8'))
    return typeof manifest.version === 'string' ? manifest.version : null
  } catch {
    return null
  }
}

export function apply(ctx, config = {}) {
  const env = process.env
  const dshHome = env.DSH_HOME || join(env.HOME || homedir(), '.dsh')
  const maxWorkspaceBytes = Number(config?.maxWorkspaceBytes) > 0
    ? Number(config.maxWorkspaceBytes)
    : DEFAULT_MAX_WORKSPACE_BYTES

  const engine = createEngine({
    dshHome,
    sessionsRoot: config?.sessionsRoot || undefined,
    maxWorkspaceBytes,
    registry: () => ctx.get('workspaceRegistry'),
    persistence: () => ctx.get('sessionPersistence'),
    storageDomain: () => ctx.get('storageDomain'),
    logger: { warn: (message) => ctx.logger?.warn?.(message) },
  })

  const staged = new Map()

  /** The composition's browser trust fence, when the connection service is mounted. */
  const reject = (req, res) => {
    const connection = ctx.get('connection')
    if (typeof connection?.requestRejection !== 'function') return false
    const rejection = connection.requestRejection(req)
    if (rejection === undefined) return false
    res.statusCode = rejection
    res.end()
    return true
  }

  const servicesReady = (res) => {
    const registry = ctx.get('workspaceRegistry')
    const persistence = ctx.get('sessionPersistence')
    if (!registry || !persistence) {
      sendJson(res, 503, {
        error: 'workspace storage is not mounted in this composition',
        code: 'storageMissing',
      })
      return false
    }
    return true
  }

  const route = (path, handler) => ctx.effect(
    () => ctx.webServer.register({
      kind: 'exact',
      path,
      handler: async (req, res) => {
        if (reject(req, res)) return
        try {
          await handler(req, res)
        } catch (error) {
          sendError(res, error)
        }
      },
    }),
    `workspace-porter: ${path}`,
  )

  // --- catalog -------------------------------------------------------------
  route(`${API}/catalog`, async (req, res) => {
    if (req.method !== 'GET') return sendJson(res, 405, { error: 'use GET' })
    if (!servicesReady(res)) return
    const catalog = await engine.catalog()
    sendJson(res, 200, {
      ...catalog,
      dshVersion: await readDshVersion(env),
      staging: [...staged.entries()].map(([id, entry]) => ({
        stagingId: id,
        bytes: entry.bytes,
        createdAt: entry.createdAt,
      })),
    })
  })

  // --- export planning (no archive) ---------------------------------------
  route(`${API}/plan`, async (req, res) => {
    if (req.method !== 'GET') return sendJson(res, 405, { error: 'use GET' })
    if (!servicesReady(res)) return
    const url = new URL(req.url ?? '/', 'http://porter.local')
    const ids = list(url.searchParams.get('ids'))
    const plan = await engine.planExport({
      workspaceIds: ids.length === 0 || ids.includes('all') ? 'all' : ids,
      includeFiles: flag(url.searchParams.get('files'), false),
      includeAttachments: flag(url.searchParams.get('attachments'), true),
    })
    sendJson(res, 200, {
      totalBytes: plan.totalBytes,
      entries: plan.entries.length,
      limits: plan.limits,
      workspaces: plan.manifest.workspaces.map((workspace) => ({
        id: workspace.id,
        title: workspace.title,
        sessions: workspace.sessions.length,
        schedules: workspace.schedules.length,
        sessionBytes: workspace.sessionBytes,
        attachmentBytes: workspace.attachmentBytes,
        fileBytes: workspace.fileBytes,
        bytes: workspace.bytes,
      })),
    })
  })

  // --- export --------------------------------------------------------------
  route(`${API}/export`, async (req, res) => {
    if (req.method !== 'GET') return sendJson(res, 405, { error: 'use GET' })
    if (!servicesReady(res)) return
    const url = new URL(req.url ?? '/', 'http://porter.local')
    const ids = list(url.searchParams.get('ids'))
    const plan = await engine.planExport({
      workspaceIds: ids.length === 0 || ids.includes('all') ? 'all' : ids,
      includeFiles: flag(url.searchParams.get('files'), false),
      includeAttachments: flag(url.searchParams.get('attachments'), true),
      dshVersion: await readDshVersion(env),
    })
    res.statusCode = 200
    res.setHeader('content-type', 'application/gzip')
    res.setHeader('content-disposition', `attachment; filename="dsh-workspaces-${timestamp()}.tar.gz"`)
    res.setHeader('cache-control', 'no-store')
    res.setHeader('x-porter-workspaces', String(plan.manifest.workspaces.length))
    res.setHeader('x-porter-entries', String(plan.entries.length))
    res.setHeader('x-porter-bytes', String(plan.totalBytes))
    await engine.streamExport(plan, res)
  })

  // --- import: stage an upload --------------------------------------------
  // 清理早先版本留下的 flat 布局日志（DSH 拒绝加载它们，而且会让面板整体报错）
  route(`${API}/repair`, async (req, res) => {
    if (req.method !== 'POST') return sendJson(res, 405, { error: 'use POST' })
    if (!servicesReady(res)) return
    try {
      const result = await engine.repairFlatLeftovers()
      sendJson(res, 200, result)
    } catch (error) {
      sendJson(res, 500, { error: error?.message ?? String(error) })
    }
  })

  route(`${API}/import/inspect`, async (req, res) => {
    if (req.method !== 'POST') return sendJson(res, 405, { error: 'use POST' })
    if (!servicesReady(res)) return
    const stagedEntry = await engine.stage(req, {})
    for (const previous of [...staged.keys()]) {
      staged.delete(previous)
      await engine.discardStaged(previous).catch(() => {})
    }
    const summary = {
      stagingId: stagedEntry.stagingId,
      bytes: stagedEntry.bytes,
      entryCount: stagedEntry.entryCount,
      createdAt: new Date().toISOString(),
      manifest: stagedEntry.manifest,
    }
    staged.set(stagedEntry.stagingId, summary)
    const persistence = ctx.get('sessionPersistence')
    const workspaces = []
    for (const workspace of stagedEntry.manifest.workspaces) {
      const sessions = workspace.sessions ?? []
      let present = 0
      for (let index = 0; index < sessions.length; index += 16) {
        const batch = sessions.slice(index, index + 16)
        const found = await Promise.all(batch.map((session) => persistence.stat(session.id).catch(() => undefined)))
        present += found.filter(Boolean).length
      }
      workspaces.push({
        id: workspace.id,
        title: workspace.title,
        path: workspace.path,
        sessions: sessions.length,
        presentSessions: present,
        bytes: workspace.bytes ?? 0,
        sessionBytes: workspace.sessionBytes ?? 0,
        attachmentBytes: workspace.attachmentBytes ?? 0,
        fileBytes: workspace.fileBytes ?? 0,
        files: workspace.files?.count ?? 0,
        pinned: workspace.pinnedSessionIds?.length ?? 0,
        archived: workspace.archivedSessionIds?.length ?? 0,
        schedules: workspace.schedules?.length ?? 0,
        warnings: workspace.warnings ?? [],
        // 目标机上没有这个路径时，给一个能落地的建议：$HOME/<工作区目录名>
        suggestedPath: null,
        ...(await fsp.stat(workspace.path)
          .then((stat) => (stat.isDirectory()
            ? { exists: true }
            : { exists: false, existsError: 'notADirectory' }))
          .catch((error) => {
            // 以前这里 catch 成 false，界面就说「目录不存在」，把真正的原因（EACCES？ENOENT？）全吞了。
            const uid = typeof process.getuid === 'function' ? process.getuid() : '?'
            try {
              console.error(`[workspace-porter] inspect stat(${JSON.stringify(String(workspace.path))}) ${error.code} uid=${uid} cwd=${process.cwd()}`)
            } catch { /* ignore */ }
            const base = basename(String(workspace.path)) || 'workspace'
            return { exists: false, existsError: error.code ?? 'unknown', suggestedPath: join(homedir(), base) }
          })),
      })
    }
    sendJson(res, 200, {
      stagingId: summary.stagingId,
      bytes: summary.bytes,
      entryCount: summary.entryCount,
      archive: {
        createdAt: stagedEntry.manifest.createdAt ?? null,
        dshVersion: stagedEntry.manifest.dshVersion ?? null,
        limits: stagedEntry.manifest.limits ?? { maxWorkspaceBytes },
      },
      workspaces,
    })
  })

  // --- import: restore -----------------------------------------------------
  route(`${API}/import`, async (req, res) => {
    if (req.method !== 'POST') return sendJson(res, 405, { error: 'use POST' })
    if (!servicesReady(res)) return
    const body = await readJsonBody(req)
    if (typeof body.stagingId !== 'string' || !staged.has(body.stagingId)) {
      return sendJson(res, 410, {
        error: 'this upload is no longer staged; upload the archive again',
        code: 'notStaged',
      })
    }
    const result = await engine.apply({
      stagingId: body.stagingId,
      workspaceIds: Array.isArray(body.workspaceIds) ? body.workspaceIds : undefined,
      restoreFiles: body.restoreFiles === true,
      overwriteFiles: body.overwriteFiles === true,
      createDirectories: body.createDirectories !== false,
      targets: body.targets && typeof body.targets === 'object' ? body.targets : undefined,
    })
    // Only a completed restore releases the upload; a failed one stays staged
    // so the same archive can be retried without uploading it again.
    staged.delete(body.stagingId)
    await engine.discardStaged(body.stagingId).catch(() => {})
    sendJson(res, 200, result)
  })

  // --- import: drop a staged upload ---------------------------------------
  route(`${API}/import/cancel`, async (req, res) => {
    if (req.method !== 'POST') return sendJson(res, 405, { error: 'use POST' })
    const body = await readJsonBody(req)
    if (typeof body.stagingId !== 'string') return sendJson(res, 400, { error: 'stagingId is required' })
    staged.delete(body.stagingId)
    await engine.discardStaged(body.stagingId).catch(() => {})
    sendJson(res, 200, { discarded: body.stagingId })
  })

  // ---- version and online update ------------------------------------------
  // Nothing here runs unless the page asks: no timer, no background request.
  let updateBusy = false
  let installedVersion = null
  void localVersion().then((value) => { installedVersion = value }).catch(() => {})

  route(`${API}/version`, (req, res) => {
    if (req.method !== 'GET') return sendJson(res, 405, { error: 'use GET' })
    sendJson(res, 200, {
      name: 'dsh-workspace-porter',
      version: installedVersion,
      repository: REPOSITORY,
      releasePage: `https://github.com/${REPOSITORY}/releases`,
      profile: process.env.DSH_PROFILE || null,
      node: process.version,
      busy: updateBusy,
    })
  })

  route(`${API}/update/check`, async (req, res) => {
    if (req.method !== 'GET') return sendJson(res, 405, { error: 'use GET' })
    const force = /(?:^|[?&])force=1(?:&|$)/.test(req.url ?? '')
    try {
      sendJson(res, 200, await checkUpdate({ force }))
    } catch (error) {
      sendJson(res, 500, { error: error?.message ?? String(error) })
    }
  })

  route(`${API}/update/apply`, async (req, res) => {
    if (req.method !== 'POST') return sendJson(res, 405, { error: 'use POST' })
    if (!String(req.headers?.accept ?? '').includes('application/json')) {
      return sendJson(res, 400, { error: 'send accept: application/json' })
    }
    if (updateBusy) return sendJson(res, 409, { error: 'an update is already running' })
    updateBusy = true
    try {
      const result = await applyUpdate({})
      sendJson(res, result.ok ? 200 : 500, result)
      if (result.ok) ctx.logger?.info?.(`workspace-porter: installed v${result.installed}; restart to load it`)
    } catch (error) {
      sendJson(res, 500, { error: error?.message ?? String(error) })
    } finally {
      updateBusy = false
    }
  })

  if (typeof ctx.effect === 'function') {
    // Drop yesterday's abandoned uploads once, off the activation path.
    ctx.effect(() => {
      const timer = setTimeout(() => {
        engine.cleanupStaging().catch(() => {})
      }, 5_000)
      timer.unref?.()
      return () => clearTimeout(timer)
    }, 'workspace-porter: staging cleanup')
  }
}
