/**
 * Offline checks for the version / online-update path.
 *
 *   node tests/update-test.mjs
 *
 * No network and no real install: `fetch` is a stub, and the install step is
 * only exercised on its failure branches (a stub `dsh` that cannot spawn).
 */
import { existsSync } from 'node:fs'
import fsp from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { compareVersions, checkUpdate, applyUpdate, localVersion, statePaths } from '../update.js'

const failures = []
const notes = []
const check = (name, ok, detail = '') => {
  if (ok) notes.push(`ok   ${name}${detail ? ` — ${detail}` : ''}`)
  else failures.push(`FAIL ${name}${detail ? ` — ${detail}` : ''}`)
}

const manifest = JSON.parse(await fsp.readFile(new URL('../package.json', import.meta.url), 'utf8'))
const VERSION = manifest.version

// ---- semver precedence ------------------------------------------------------
check('equal versions compare 0', compareVersions('1.0.0', '1.0.0') === 0)
check('patch bump is newer', compareVersions('1.0.1', '1.0.0') > 0)
check('minor bump is newer', compareVersions('1.2.0', '1.9.0') < 0)
check('v prefix ignored', compareVersions('v1.10.0', '1.9.9') > 0)
check('release beats prerelease', compareVersions('1.0.0', '1.0.0-rc.1') > 0)
check('prerelease ordering', compareVersions('1.0.0-rc.2', '1.0.0-rc.1') > 0)

check('localVersion reads the manifest', (await localVersion()) === VERSION, `v${VERSION}`)

// ---- release metadata -------------------------------------------------------
const release = (over = {}) => ({
  tag_name: 'v9.9.9',
  html_url: 'https://github.com/cocodux/cocodux-DSHPurge-workspace-porter-plugin/releases/tag/v9.9.9',
  published_at: '2026-12-14T00:00:00Z',
  body: 'notes',
  assets: [
    {
      name: 'dsh-workspace-porter-9.9.9.tgz',
      browser_download_url: 'https://github.com/cocodux/cocodux-DSHPurge-workspace-porter-plugin/releases/download/v9.9.9/dsh-workspace-porter-9.9.9.tgz',
      size: 1024,
    },
  ],
  ...over,
})

const stub = (payload, { status = 200 } = {}) => async () => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => payload,
  body: null,
})

const found = await checkUpdate({ fetchImpl: stub(release()), force: true })
check('check finds a newer release', found.hasUpdate === true, `${found.current} -> ${found.latest}`)
check('check picks the release asset', found.asset?.name === 'dsh-workspace-porter-9.9.9.tgz')
check('check reports the release page', String(found.pageUrl).includes('/releases/tag/v9.9.9'))
check('check reports installable', found.installable === true)

const same = await checkUpdate({
  fetchImpl: stub(release({ tag_name: `v${VERSION}`, assets: [] })),
  force: true,
})
check('same version means no update', same.hasUpdate === false, `v${same.latest}`)

const foreign = await checkUpdate({
  fetchImpl: stub(release({
    assets: [{
      name: 'dsh-workspace-porter-9.9.9.tgz',
      browser_download_url: 'https://evil.example.com/dsh-workspace-porter-9.9.9.tgz',
      size: 10,
    }],
  })),
  force: true,
})
check('asset on a foreign host is not installable', foreign.installable === false)

const wrongFolder = await checkUpdate({
  fetchImpl: stub(release({
    assets: [{
      name: 'dsh-workspace-porter-9.9.9.tgz',
      browser_download_url: 'https://github.com/other/repo/releases/download/v9/dsh-workspace-porter-9.9.9.tgz',
      size: 10,
    }],
  })),
  force: true,
})
check('asset outside this repository is not installable', wrongFolder.installable === false)

const offline = await checkUpdate({
  fetchImpl: async () => { throw new Error('getaddrinfo ENOTFOUND api.github.com') },
  force: true,
})
check('network failure becomes an error field', typeof offline.error === 'string' && offline.hasUpdate === null)

const http500 = await checkUpdate({ fetchImpl: stub({}, { status: 500 }), force: true })
check('http failure becomes an error field', String(http500.error).includes('500'))

// ---- anonymous quota exhausted: fall back to the redirect -------------------
const redirectFetch = (tag) => async (url, init) => {
  const text = String(url)
  if (text.includes('api.github.com')) {
    return {
      ok: false,
      status: 403,
      json: async () => ({}),
      headers: { get: (key) => (key === 'x-ratelimit-remaining' ? '0' : key === 'x-ratelimit-reset' ? '1700000000' : null) },
    }
  }
  if (text.endsWith('/releases/latest')) {
    return { status: 302, headers: { get: (key) => (key === 'location' ? `https://github.com/cocodux/cocodux-DSHPurge-workspace-porter-plugin/releases/tag/${tag}` : null) } }
  }
  if (text.includes('/releases/download/')) return { status: 302, headers: { get: () => null } }
  throw new Error(`unexpected fetch: ${text}`)
}

const viaRedirect = await checkUpdate({ fetchImpl: redirectFetch('v9.9.9'), force: true })
check('API 403 falls back to the release redirect', viaRedirect.source === 'redirect' && viaRedirect.latest === '9.9.9', `${viaRedirect.current} -> ${viaRedirect.latest}`)
check('fallback marks a newer version', viaRedirect.hasUpdate === true)
check('fallback builds the asset url', String(viaRedirect.asset?.url ?? '').endsWith('/releases/download/v9.9.9/dsh-workspace-porter-9.9.9.tgz'))
check('fallback keeps the API error as the reason', /403/.test(String(viaRedirect.fallbackReason)))

const sameViaRedirect = await checkUpdate({ fetchImpl: redirectFetch(`v${VERSION}`), force: true })
check('fallback reports no update when equal', sameViaRedirect.hasUpdate === false, `v${sameViaRedirect.latest}`)

const bothFail = await checkUpdate({
  fetchImpl: async (url) => {
    if (String(url).includes('api.github.com')) return { ok: false, status: 403, json: async () => ({}), headers: { get: () => null } }
    throw new Error('redirect blocked')
  },
  force: true,
})
check('both paths failing becomes one error', typeof bothFail.error === 'string' && /重定向/.test(bothFail.error), bothFail.error)

// ---- token is used when the environment provides one ----------------------
let seenHeaders = null
process.env.GH_TOKEN = 'ghp_test_token_value'
await checkUpdate({
  fetchImpl: async (url, init) => {
    seenHeaders = init?.headers ?? {}
    return stub(release())(url, init)
  },
  force: true,
})
delete process.env.GH_TOKEN
check('a token from the environment is sent', String(seenHeaders?.authorization ?? '').startsWith('Bearer '))

// ---- install path (failure branches only) ----------------------------------
const home = join(tmpdir(), 'dsh-update-test-home')
await fsp.rm(home, { recursive: true, force: true })
await fsp.mkdir(home, { recursive: true })

const upToDate = await applyUpdate({
  fetchImpl: stub(release({ tag_name: `v${VERSION}`, assets: [] })),
  env: { ...process.env, DSH_HOME: home },
})
check('apply refuses when already current', upToDate.ok === false, upToDate.error)

const notFetchable = await applyUpdate({
  fetchImpl: async (url) => {
    if (String(url).includes('/releases/latest')) return stub(release())()
    throw new Error('download exploded')
  },
  env: { ...process.env, DSH_HOME: home },
})
check('apply reports a download failure', notFetchable.ok === false && /下载失败/.test(notFetchable.error), notFetchable.error)
check('failed download leaves no tarball', !existsSync(join(statePaths({ ...process.env, DSH_HOME: home }).updates, 'dsh-workspace-porter-9.9.9.tgz')))

const foreignAsset = await applyUpdate({
  fetchImpl: stub(release({
    assets: [{
      name: 'dsh-workspace-porter-9.9.9.tgz',
      browser_download_url: 'https://evil.example.com/dsh-workspace-porter-9.9.9.tgz',
      size: 10,
    }],
  })),
  env: { ...process.env, DSH_HOME: home },
})
check('apply refuses a foreign asset before downloading', foreignAsset.ok === false && /地址|主机|不属于|本仓库/.test(foreignAsset.error), foreignAsset.error)

for (const note of notes) console.log(note)
console.log('')
for (const failure of failures) console.log(failure)
console.log(`\n${failures.length === 0 ? 'ALL CHECKS PASSED' : `${failures.length} CHECK(S) FAILED`} (${notes.length} ok)`)
process.exitCode = failures.length === 0 ? 0 : 1
