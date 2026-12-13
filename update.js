/**
 * Version facts and the online-update path for this bundle.
 *
 * The Host half exposes three routes on top of this module:
 *
 *   GET  /api/workspace-porter/version        the installed version and where it comes from
 *   GET  /api/workspace-porter/update/check   compare against the latest GitHub release (10 min cache)
 *   POST /api/workspace-porter/update/apply   download that release and install it into this profile
 *
 * Nothing here runs on its own: no timer, no background request. The page asks
 * when it opens or when someone presses the button.
 *
 * Install is deliberately narrow — one whitelisted repository, one asset name
 * pattern, one fixed command (`dsh plugin add <local tgz>`). It never runs an
 * arbitrary URL and never touches the profile by hand.
 */
import { createHash } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import fsp from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { spawn } from 'node:child_process'

export const REPOSITORY = 'cocodux/cocodux-DSHPurge-workspace-porter-plugin'
export const PACKAGE_NAME = 'dsh-workspace-porter'
export const STATE_DIR_NAME = 'workspace-porter'

const ASSET_RE = /^dsh-workspace-porter-\d+\.\d+\.\d+\.tgz$/
const RELEASE_HOSTS = new Set(['github.com', 'www.github.com'])
const CACHE_MS = 10 * 60 * 1000
const NET_TIMEOUT_MS = 8000

let cached = null

export function dshHome(env = process.env) {
  const explicit = String(env.DSH_HOME || '').trim()
  if (explicit) return explicit
  return join(env.HOME || homedir(), '.dsh')
}

export async function localVersion() {
  const manifest = JSON.parse(await fsp.readFile(new URL('./package.json', import.meta.url), 'utf8'))
  return manifest.version
}

/** SemVer precedence, prerelease included. Returns <0, 0 or >0. */
export function compareVersions(a, b) {
  const parse = (value) => {
    const [core, pre = ''] = String(value).trim().replace(/^v/, '').split('-', 2)
    const nums = core.split('.').map((part) => Number.parseInt(part, 10) || 0)
    while (nums.length < 3) nums.push(0)
    return { nums, pre }
  }
  const left = parse(a)
  const right = parse(b)
  for (let i = 0; i < 3; i += 1) {
    if (left.nums[i] !== right.nums[i]) return left.nums[i] - right.nums[i]
  }
  if (left.pre === right.pre) return 0
  if (!left.pre) return 1
  if (!right.pre) return -1
  return left.pre < right.pre ? -1 : 1
}

function pickAsset(release) {
  for (const asset of release.assets ?? []) {
    if (!ASSET_RE.test(asset.name ?? '')) continue
    const url = String(asset.browser_download_url ?? '')
    try {
      const parsed = new URL(url)
      if (parsed.protocol !== 'https:' || !RELEASE_HOSTS.has(parsed.hostname)) continue
      if (!parsed.pathname.startsWith(`/${REPOSITORY}/releases/download/`)) continue
      return { name: asset.name, url, size: Number(asset.size) || 0 }
    } catch {
      // a release asset we cannot parse is simply not installable here
    }
  }
  return null
}

/**
 * Compare the installed version with the latest published release.
 *
 * Never throws: a network or metadata problem comes back as `{ error }` so the
 * page can show it without breaking the rest of the bundle.
 */
export async function checkUpdate({ fetchImpl = globalThis.fetch, force = false } = {}) {
  const current = await localVersion()
  const now = Date.now()
  if (!force && cached && now - cached.at < CACHE_MS) {
    return { ...cached.value, current, cached: true }
  }

  const url = `https://api.github.com/repos/${REPOSITORY}/releases/latest`
  let value
  try {
    const response = await fetchImpl(url, {
      headers: {
        accept: 'application/vnd.github+json',
        'user-agent': `${PACKAGE_NAME}/${current}`,
      },
      signal: AbortSignal.timeout(NET_TIMEOUT_MS),
    })
    if (!response.ok) throw new Error(`GitHub API ${response.status}`)
    const release = await response.json()
    const latest = String(release.tag_name ?? '').replace(/^v/, '')
    if (!/^\d+\.\d+\.\d+/.test(latest)) throw new Error('发行版没有可用的版本号')
    const asset = pickAsset(release)
    value = {
      current,
      latest,
      hasUpdate: compareVersions(latest, current) > 0,
      pageUrl: release.html_url ?? `https://github.com/${REPOSITORY}/releases`,
      publishedAt: release.published_at ?? null,
      notes: String(release.body ?? '').slice(0, 4000),
      asset,
      installable: Boolean(asset),
      checkedAt: new Date(now).toISOString(),
    }
  } catch (error) {
    value = {
      current,
      latest: null,
      hasUpdate: null,
      error: error?.name === 'TimeoutError' ? '检查超时（8 秒）' : String(error?.message ?? error),
      checkedAt: new Date(now).toISOString(),
    }
  }

  cached = { at: now, value }
  return value
}

function assertInstallable(asset) {
  if (!asset || !asset.url) throw new Error('发行版里没有来自本仓库的 tgz')
  if (!ASSET_RE.test(asset.name)) throw new Error(`资产名不符合约定：${asset.name}`)
  const parsed = new URL(asset.url)
  if (parsed.protocol !== 'https:' || !RELEASE_HOSTS.has(parsed.hostname)) {
    throw new Error(`资产地址不在允许的主机上：${parsed.hostname}`)
  }
  if (!parsed.pathname.startsWith(`/${REPOSITORY}/releases/download/`)) {
    throw new Error('资产地址不属于本仓库的 Release')
  }
}

async function download(url, target, fetchImpl) {
  const response = await fetchImpl(url, {
    headers: { accept: 'application/octet-stream', 'user-agent': PACKAGE_NAME },
    signal: AbortSignal.timeout(120000),
    redirect: 'follow',
  })
  if (!response.ok) throw new Error(`下载失败 HTTP ${response.status}`)
  const hash = createHash('sha256')
  const handle = createWriteStream(target)
  let bytes = 0
  try {
    if (response.body) {
      const reader = response.body.getReader()
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        bytes += value.byteLength
        hash.update(value)
        if (!handle.write(value)) await new Promise((resolve) => handle.once('drain', resolve))
      }
    } else {
      const buffer = Buffer.from(await response.arrayBuffer())
      bytes = buffer.byteLength
      hash.update(buffer)
      handle.write(buffer)
    }
  } finally {
    await new Promise((resolve) => handle.end(resolve))
  }
  return { bytes, sha256: hash.digest('hex') }
}

function runDsh(args, { timeoutMs = 5 * 60 * 1000 } = {}) {
  return new Promise((resolve) => {
    const child = spawn('dsh', args, { stdio: ['ignore', 'pipe', 'pipe'], env: process.env })
    const lines = []
    const push = (chunk) => {
      for (const line of String(chunk).split('\n')) {
        if (line.trim()) lines.push(line.slice(0, 400))
      }
      while (lines.length > 200) lines.shift()
    }
    child.stdout.on('data', push)
    child.stderr.on('data', push)
    const timer = setTimeout(() => child.kill('SIGTERM'), timeoutMs)
    child.on('error', (error) => {
      clearTimeout(timer)
      resolve({ ok: false, code: null, log: lines.join('\n'), error: String(error.message) })
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      resolve({ ok: code === 0, code, log: lines.join('\n') })
    })
  })
}

/**
 * Download the release asset and install it into the running profile.
 *
 * The profile is never edited by hand: `dsh plugin add <tgz>` performs the
 * manifest and lockfile work, and the bundle patch is already registered by the
 * install that put the older version there.
 */
export async function applyUpdate({ version = '', fetchImpl = globalThis.fetch, env = process.env } = {}) {
  const check = await checkUpdate({ fetchImpl, force: true })
  if (check.error) return { ok: false, error: `检查失败：${check.error}`, log: '' }
  if (check.latest && version && compareVersions(version, check.latest) !== 0) {
    return { ok: false, error: `发行版已变为 v${check.latest}，请重新检查`, log: '' }
  }
  if (!check.hasUpdate) return { ok: false, error: `已经是最新版本 v${check.current}`, log: '' }

  let asset
  try {
    asset = check.asset
    assertInstallable(asset)
  } catch (error) {
    return { ok: false, error: String(error.message), log: '' }
  }

  const dir = join(dshHome(env), STATE_DIR_NAME, 'updates')
  await fsp.mkdir(dir, { recursive: true })
  const target = join(dir, asset.name)

  let downloaded
  try {
    downloaded = await download(asset.url, target, fetchImpl)
  } catch (error) {
    await fsp.rm(target, { force: true })
    return { ok: false, error: `下载失败：${error.message}`, log: '' }
  }

  const profile = String(env.DSH_PROFILE || 'web').trim() || 'web'
  const result = await runDsh(['plugin', '--profile', profile, 'add', target])
  if (!result.ok) {
    return {
      ok: false,
      error: result.error ?? `dsh plugin add 退出码 ${result.code}`,
      log: result.log,
      downloaded: { path: target, ...downloaded },
    }
  }

  cached = null
  return {
    ok: true,
    installed: check.latest,
    profile,
    restartRequired: true,
    log: result.log,
    downloaded: { path: target, ...downloaded },
  }
}

export function statePaths(env = process.env) {
  const base = join(dshHome(env), STATE_DIR_NAME)
  return { base, updates: join(base, 'updates') }
}
