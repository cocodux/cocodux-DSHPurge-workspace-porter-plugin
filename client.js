/**
 * Client half of the workspace porter bundle.
 *
 * Left-sidebar entry: `sidebar.panellist` id `workspace-porter`, whose page is the
 * `main` panel keyed `workspace-porter`. The page offers two flows:
 *   Export – pick workspaces (all or a few), optionally include working-directory
 *            files, and download one .tar.gz the Host streams.
 *   Import – upload such an archive, pick which workspaces inside it to restore,
 *            confirm what will be written, then apply.
 *
 * Every colour comes from a Host theme token, every string from the Client locale
 * service, and every request goes to this bundle's /api/workspace-porter routes on
 * the same origin.
 */
window.__ModuleLoader__.load({
  id: 'dsh-workspace-porter',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const NS = 'dsh-workspace-porter'
    const API = '/api/workspace-porter'
    /** Shown only before the Host reports the real ceiling. */
    const FALLBACK_LIMIT = 5 * 1024 * 1024 * 1024
    const DOWNLOAD_NAME = 'dsh-workspaces.tar.gz'
    /** Above this planned size the page hands the URL to the browser instead of buffering a blob. */
    const LARGE_EXPORT_BYTES = 1.5 * 1024 * 1024 * 1024

    const en = {
      'panel.label': 'Workspace porter',
      'page.title': 'Workspace import and export',
      'page.subtitle': 'Move a whole workspace together with its memory: session logs, pins and archives, attachment files, the reminders attached to its sessions, and optionally the files in its directory. One workspace may hold at most {limit}.',
      'page.subtitlePending': 'Move a whole workspace together with its memory: session logs, pins and archives, attachment files, the reminders attached to its sessions, and optionally the files in its directory.',
      'tabs.export': 'Export',
      'tabs.import': 'Import',
      'common.refresh': 'Refresh',
      'common.loading': 'Loading workspaces…',
      'common.retry': 'Try again',
      'common.cancel': 'Cancel',
      'common.back': 'Back',
      'common.selectAll': 'Select all',
      'common.selectNone': 'Clear',
      'common.selected': '{count} workspaces selected',
      'common.memoryTotal': 'Session memory {size}',
      'common.limitNote': 'Limit per workspace {limit}',
      'common.none': 'No workspace yet. Start a session in a directory to create one.',
      'common.sessions': '{count} sessions',
      'common.pinned': '{count} pinned',
      'common.archived': '{count} archived',
      'common.reminders': '{count} reminders',
      'common.missingDir': 'Directory is missing',
      'common.flatTitle': 'Broken session files found',
      'common.flatBody': '{count} session log(s) sit directly under sessions/<project>/, a layout DSH refuses to load. They came from an earlier version of this plugin.',
      'common.flatRepair': 'Clean them up',
      'common.flatFixed': 'Removed {count} file(s).',
      'common.indexDegraded': 'Session list is unavailable: {error}',
      'common.existsUnknown': 'Cannot read directory state ({code})',
      'common.warnings': '{count} notes',
      'common.summary': '{workspaces} workspaces · {sessions} sessions',
      'export.options': 'What goes into the archive',
      'export.includeAttachments': 'Include attachment files',
      'export.includeAttachmentsHint': 'Images and files the sessions reference.',
      'export.includeFiles': 'Include working-directory files',
      'export.includeFilesHint': 'Dependency and build folders (.git, node_modules, dist, …) are skipped. With its files, one workspace must still fit {limit}.',
      'export.button': 'Export selected',
      'export.packing': 'Packing the archive… {size} received',
      'export.done': 'Saved the archive ({size}).',
      'export.handedOff': 'The archive is about {size}; the browser is downloading it directly.',
      'export.cancelled': 'Export cancelled; nothing was written.',
      'export.empty': 'Select at least one workspace.',
      'err.workspaceTooLarge': 'Workspace "{title}" needs {size}, over the {limit} per-workspace limit. Export without working-directory files, or move workspaces one at a time.',
      'err.archiveTooLarge': 'That archive is {size}, larger than this plugin accepts in one upload.',
      'export.cancel': 'Stop',
      'import.pick': 'Choose an archive',
      'import.hint': 'A .tar.gz written by this plugin. The upload is stored aside and only indexed; nothing in your workspaces is touched until you confirm an import.',
      'import.drop': 'Drop the archive here, or',
      'import.uploading': 'Uploading… {percent}%',
      'import.inspecting': 'Reading the archive…',
      'import.archiveMeta': 'Archive written {date} · {size} · {count} workspaces',
      'import.choose': 'Workspaces in this archive',
      'import.options': 'Restore options',
      'import.restoreFiles': 'Restore working-directory files',
      'import.restoreFilesHint': 'These workspaces carry {count} files ({size}).',
      'import.targetPath': 'Restore to',
      'import.targetPathHint': 'The archive records the source machine\'s absolute path. Change it when this machine differs.',
      'import.useSuggested': 'Use {path}',
      'import.overwriteFiles': 'Overwrite existing files',
      'import.overwriteFilesHint': 'Otherwise a file already on disk is left untouched.',
      'import.button': 'Import selected',
      'import.confirmTitle': 'Review before writing',
      'import.confirm': 'Confirm import',
      'import.busy': 'Restoring…',
      'import.dirExists': 'directory exists · merges into it',
      'import.dirNew': 'directory will be created',
      'import.present': '{present} of {count} sessions already here',
      'import.confirmLine': 'Writing {count} workspaces, {sessions} sessions and {files} files into the directories below.',
      'import.empty': 'Select at least one workspace from the archive.',
      'import.done': 'Import finished',
      'import.doneHint': 'Reload the page to see these sessions in the workspace list on the left.',
      'import.resultSessions': 'sessions: {imported} written, {skipped} already present, {attached} reattached, {failed} failed',
      'import.resultFiles': 'files: {written} written, {skipped} kept, {failed} failed',
      'import.resultAttachments': 'attachments: {written} written, {skipped} kept',
      'import.resultSchedules': 'reminders: {restored} restored, {skipped} skipped',
      'import.resultPins': '{pinned} pins and {archived} archives restored',
      'import.stagedPending': 'An archive is still staged on this machine ({size}, {date}).',
      'import.stagedDiscard': 'Discard it',
      'import.files': '{count} files',
      'err.notADirectory': 'A workspace path exists on this machine but is not a directory: {path}',
      'err.targetMissing': 'A workspace directory does not exist and could not be created: {path}',
      'err.noManifest': 'This file is not a workspace archive: its manifest.json is missing.',
      'err.badFormat': 'This file was written by something else, not the workspace porter.',
      'err.notAnArchive': 'This file is not a gzip archive, or it is damaged.',
      'err.newerFormat': 'This archive needs a newer version of the plugin.',
      'err.notStaged': 'The upload expired. Choose the archive again.',
      'err.storageMissing': 'Workspace storage is not mounted in this DSH composition, so nothing can be moved.',
      'err.noSelection': 'Select at least one workspace.',
      'err.badPath': 'The archive carries a workspace without an absolute path.',
      'err.network': 'The request did not complete. Check the connection and try again.',
      'err.generic': 'The operation did not finish. Try again.',
      'upd.title': 'Version and updates',
      'upd.current': 'Installed',
      'upd.check': 'Check for updates',
      'upd.checking': 'Checking…',
      'upd.upToDate': 'Up to date',
      'upd.available': 'v{latest} is available',
      'upd.apply': 'Update to v{latest}',
      'upd.applying': 'Downloading and installing…',
      'upd.restart': 'Restart the Harness to load the new version.',
      'upd.installed': 'Installed v{version}. Restart the Harness to load it.',
      'upd.failed': 'The update did not complete.',
      'upd.checkedAt': 'last checked {when}',
      'upd.source': 'Releases',
      'upd.hint': 'Downloads this bundle\'s release archive and installs it into the profile with dsh plugin add.',
    }

    const zh = {
      'panel.label': '工作区迁移',
      'page.title': '工作区导入导出',
      'page.subtitle': '把整个工作区连同记忆一起搬走：会话日志、置顶与归档状态、附件文件、会话上的定时提醒；还可以选择带上工作目录里的文件。单个工作区上限 {limit}。',
      'page.subtitlePending': '把整个工作区连同记忆一起搬走：会话日志、置顶与归档状态、附件文件、会话上的定时提醒；还可以选择带上工作目录里的文件。',
      'tabs.export': '导出',
      'tabs.import': '导入',
      'common.refresh': '刷新',
      'common.loading': '正在读取工作区…',
      'common.retry': '重试',
      'common.cancel': '取消',
      'common.back': '返回',
      'common.selectAll': '全选',
      'common.selectNone': '清空',
      'common.selected': '已选 {count} 个工作区',
      'common.memoryTotal': '会话记忆合计 {size}',
      'common.limitNote': '单个工作区上限 {limit}',
      'common.none': '还没有工作区。在某个目录里开始一次会话就会创建。',
      'common.sessions': '{count} 个会话',
      'common.pinned': '置顶 {count}',
      'common.archived': '归档 {count}',
      'common.reminders': '提醒 {count}',
      'common.missingDir': '目录不存在',
      'common.flatTitle': '发现无法加载的会话文件',
      'common.flatBody': '有 {count} 个会话日志直接放在 sessions/<项目>/ 下（flat 布局），DSH 拒绝加载。这是本插件早先版本留下的。',
      'common.flatRepair': '清理它们',
      'common.flatFixed': '已删除 {count} 个文件。',
      'common.indexDegraded': '会话列表读不出来：{error}',
      'common.existsUnknown': '无法读取目录状态（{code}）',
      'common.warnings': '{count} 条提示',
      'common.summary': '共 {workspaces} 个工作区 · {sessions} 个会话',
      'export.options': '打包内容',
      'export.includeAttachments': '包含附件文件',
      'export.includeAttachmentsHint': '会话里引用过的图片与文件。',
      'export.includeFiles': '包含工作目录文件',
      'export.includeFilesHint': '会跳过依赖与构建目录（.git、node_modules、dist 等）；连同文件在内，单个工作区仍需控制在 {limit} 以内。',
      'export.button': '导出所选工作区',
      'export.packing': '正在打包… 已接收 {size}',
      'export.done': '已保存压缩包（{size}）。',
      'export.handedOff': '压缩包约 {size}，已交给浏览器直接下载。',
      'export.cancelled': '已取消导出，没有写入任何内容。',
      'export.empty': '至少选择一个工作区。',
      'err.workspaceTooLarge': '工作区「{title}」需要 {size}，超过单个工作区 {limit} 的上限。可以不带工作目录文件导出，或者分批搬。',
      'err.archiveTooLarge': '这个压缩包有 {size}，超过本插件单次上传能接受的大小。',
      'export.cancel': '停止',
      'import.pick': '选择压缩包',
      'import.hint': '由本插件导出的 .tar.gz。上传后只暂存并读取索引，在你确认导入之前不会改动任何会话或文件。',
      'import.drop': '把压缩包拖到这里，或',
      'import.uploading': '正在上传… {percent}%',
      'import.inspecting': '正在读取压缩包…',
      'import.archiveMeta': '压缩包写于 {date} · {size} · {count} 个工作区',
      'import.choose': '压缩包里的工作区',
      'import.options': '恢复选项',
      'import.restoreFiles': '恢复工作目录文件',
      'import.restoreFilesHint': '所选工作区在压缩包里带了 {count} 个文件（{size}）。',
      'import.targetPath': '恢复到',
      'import.targetPathHint': '归档里记的是源机的绝对路径；这台机器不一样时改这里。',
      'import.useSuggested': '用 {path}',
      'import.overwriteFiles': '覆盖已存在的文件',
      'import.overwriteFilesHint': '不勾选时，磁盘上已有的同名文件保持不变。',
      'import.button': '导入所选工作区',
      'import.confirmTitle': '写入前确认',
      'import.confirm': '确认导入',
      'import.busy': '正在恢复…',
      'import.dirExists': '目录已存在 · 将合并进该工作区',
      'import.dirNew': '目录不存在 · 将新建',
      'import.present': '{count} 个会话中已有 {present} 个在本机',
      'import.confirmLine': '将把 {count} 个工作区、{sessions} 个会话、{files} 个文件写进下列目录。',
      'import.empty': '至少选择压缩包里的一个工作区。',
      'import.done': '导入完成',
      'import.doneHint': '刷新页面后，左侧工作区里就能看到这些会话。',
      'import.resultSessions': '会话：新写入 {imported}，已存在而跳过 {skipped}，重新挂到工作区 {attached}，失败 {failed}',
      'import.resultFiles': '文件：写入 {written}，保留 {skipped}，失败 {failed}',
      'import.resultAttachments': '附件：写入 {written}，保留 {skipped}',
      'import.resultSchedules': '提醒：恢复 {restored}，跳过 {skipped}',
      'import.resultPins': '恢复置顶 {pinned} 个，恢复归档 {archived} 个',
      'import.stagedPending': '本机还留着一个已上传的压缩包（{size}，{date}）。',
      'import.stagedDiscard': '丢弃它',
      'import.files': '{count} 个文件',
      'err.notADirectory': '本机存在这个路径，但它不是目录：{path}',
      'err.targetMissing': '工作区目录不存在且无法创建：{path}',
      'err.noManifest': '这不是工作区压缩包：里面没有 manifest.json。',
      'err.badFormat': '这个文件不是由工作区迁移插件写出的。',
      'err.notAnArchive': '这个文件不是 gzip 压缩包，或者已经损坏。',
      'err.newerFormat': '这个压缩包需要更新版本的插件才能读取。',
      'err.notStaged': '上传已过期，请重新选择压缩包。',
      'err.storageMissing': '当前 DSH 组装没有挂载工作区存储，无法迁移。',
      'err.noSelection': '至少选择一个工作区。',
      'err.badPath': '压缩包里的某个工作区没有绝对路径。',
      'err.network': '请求没有完成，请检查连接后重试。',
      'err.generic': '操作未完成，请重试。',
      'upd.title': '版本与更新',
      'upd.current': '已安装',
      'upd.check': '检查更新',
      'upd.checking': '检查中…',
      'upd.upToDate': '已是最新',
      'upd.available': '有新版 v{latest}',
      'upd.apply': '更新到 v{latest}',
      'upd.applying': '正在下载并安装…',
      'upd.restart': '重启 Harness 后新版本才生效。',
      'upd.installed': '已安装 v{version}，重启 Harness 后生效。',
      'upd.failed': '更新没有完成。',
      'upd.checkedAt': '上次检查 {when}',
      'upd.source': '发行版',
      'upd.hint': '下载本插件的发行归档，用 dsh plugin add 装进当前 profile。',
    }

    const css = `
.wp-page{box-sizing:border-box;height:100%;overflow:auto;padding:calc(22px + var(--dsh-frame-top-clearance,0px)) clamp(16px,3.4vw,44px) 44px;color:var(--dsw-alias-label-primary);font-size:13px;line-height:1.55}
.wp-wrap{max-width:960px;margin:0 auto;display:flex;flex-direction:column;gap:16px}
.wp-head{display:flex;flex-direction:column;gap:6px;border-bottom:.5px solid var(--dsw-alias-border-l2);padding-bottom:14px}
.wp-head h1{margin:0;font-size:20px;font-weight:500;line-height:28px}
.wp-head p{margin:0;color:var(--dsw-alias-label-secondary);max-width:72ch}
.wp-bar{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.wp-tabs{display:inline-flex;gap:4px;padding:3px;border-radius:8px;background:var(--dsw-alias-bg-layer-2);border:.5px solid var(--dsw-alias-border-l2)}
.wp-tab{cursor:pointer;border:.5px solid transparent;background:transparent;color:var(--dsw-alias-label-secondary);border-radius:6px;padding:5px 14px;font:inherit}
.wp-tab[aria-selected="true"]{background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);border-color:var(--dsw-alias-border-l2)}
.wp-btn{cursor:pointer;font:inherit;border-radius:7px;padding:6px 14px;border:.5px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary)}
.wp-btn:hover:not(:disabled){border-color:var(--dsw-alias-label-secondary)}
.wp-btn:disabled{opacity:.5;cursor:not-allowed}
.wp-btn.primary{background:var(--dsw-alias-button-primary-fill,var(--dsw-alias-brand-primary));border-color:transparent;color:var(--dsw-alias-label-primary-foreground,var(--dsw-alias-bg-base));font-weight:500}
.wp-btn.quiet{background:transparent;border-color:transparent;color:var(--dsw-alias-label-secondary);padding:4px 8px}
.wp-btn.quiet:hover{color:var(--dsw-alias-label-primary);border-color:transparent}
.wp-list{display:flex;flex-direction:column;gap:8px}
.wp-row{display:flex;gap:11px;align-items:flex-start;padding:10px 12px;border-radius:9px;border:.5px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-1)}
.wp-row[data-checked="true"]{border-color:var(--dsw-alias-state-business-primary,var(--dsw-alias-border-l2))}
.wp-row input{margin:2px 0 0;accent-color:var(--dsw-alias-brand-primary);width:15px;height:15px;flex:none}
.wp-rowmain{min-width:0;display:flex;flex-direction:column;gap:3px;flex:1}
.wp-title{font-weight:500;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.wp-path{color:var(--dsw-alias-label-secondary);font-size:12px;word-break:break-all;font-family:ui-monospace,SFMono-Regular,Menlo,monospace}
.wp-meta{color:var(--dsw-alias-label-secondary);font-size:12px;display:flex;gap:10px;flex-wrap:wrap}
.wp-tag{font-size:11px;padding:1px 6px;border-radius:999px;border:.5px solid var(--dsw-alias-border-l2);color:var(--dsw-alias-label-secondary)}
.wp-tag.warn{color:var(--dsw-alias-state-warn-primary);border-color:var(--dsw-alias-state-warn-primary)}
.wp-panel{border:.5px solid var(--dsw-alias-border-l2);border-radius:10px;background:var(--dsw-alias-bg-layer-1);padding:12px 14px;display:flex;flex-direction:column;gap:10px}
.wp-panel h2{margin:0;font-size:12px;font-weight:500;color:var(--dsw-alias-label-secondary)}
.wp-check{display:flex;gap:9px;align-items:flex-start;cursor:pointer}
.wp-check input{margin:3px 0 0;accent-color:var(--dsw-alias-brand-primary);width:15px;height:15px;flex:none}
.wp-check small{display:block;color:var(--dsw-alias-label-secondary);font-size:12px}
.wp-foot{display:flex;align-items:center;gap:10px;flex-wrap:wrap;justify-content:space-between}
.wp-note{color:var(--dsw-alias-label-secondary);font-size:12px}
.wp-status{font-size:12.5px;color:var(--dsw-alias-label-secondary)}
.wp-error{color:var(--dsw-alias-state-error-primary);font-size:12.5px}
.wp-warnline{color:var(--dsw-alias-state-warn-primary);font-size:12.5px}
.wp-progress{height:4px;border-radius:999px;background:var(--dsw-alias-bg-layer-2);overflow:hidden}
.wp-progress div{height:100%;background:var(--dsw-alias-state-business-primary,var(--dsw-alias-brand-primary));transition:width .2s ease}
.wp-progress[data-mode="unknown"] div{width:35%;animation:wp-slide 1.1s ease-in-out infinite}
@keyframes wp-slide{0%{transform:translateX(-110%)}100%{transform:translateX(300%)}}
.wp-drop{border:1px dashed var(--dsw-alias-border-l2);border-radius:10px;padding:20px;text-align:center;display:flex;flex-direction:column;gap:8px;align-items:center;background:var(--dsw-alias-bg-layer-2)}
.wp-drop.drag{border-color:var(--dsw-alias-state-business-primary,var(--dsw-alias-brand-primary))}
.wp-drop[data-busy="true"]{opacity:.55;pointer-events:none}
.wp-confirm{border:.5px solid var(--dsw-alias-state-warn-primary);border-radius:10px;padding:12px 14px;display:flex;flex-direction:column;gap:9px}
.wp-results{display:flex;flex-direction:column;gap:10px}
.wp-result{border:.5px solid var(--dsw-alias-border-l2);border-radius:9px;padding:10px 12px;background:var(--dsw-alias-bg-layer-1)}
.wp-result ul{margin:6px 0 0;padding-left:18px;color:var(--dsw-alias-label-secondary);font-size:12px}
.wp-hidden{display:none}
.wp-update{display:flex;flex-direction:column;gap:8px}
.wp-updatebody{display:flex;flex-direction:column;gap:8px;font-size:12.5px;min-width:0}
.wp-updatebody p{margin:0;color:var(--dsw-alias-label-primary)}
.wp-updateactions{display:flex;flex-wrap:wrap;align-items:center;gap:8px}
.wp-updateactions a{font-size:12.5px;color:var(--dsw-alias-brand-primary)}
.wp-when{color:var(--dsw-alias-label-secondary)}
.wp-target{display:flex;flex-wrap:wrap;align-items:center;gap:6px;margin-top:4px;font-size:12px;color:var(--dsw-alias-label-secondary)}
.wp-targetlabel{white-space:nowrap}
.wp-target input{flex:1 1 220px;min-width:160px;font:inherit;font-size:12px;padding:3px 8px;border-radius:7px;border:.5px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary)}
.wp-targetuse{font-size:11.5px;padding:2px 8px}
.wp-updateok{color:var(--dsw-alias-state-business-primary,var(--dsw-alias-brand-primary))}
.wp-btnprimary{border-color:var(--dsw-alias-brand-primary);color:var(--dsw-alias-brand-primary)}
`

    function formatBytes(bytes) {
      const value = Number(bytes) || 0
      const units = ['B', 'KB', 'MB', 'GB', 'TB']
      let scaled = value
      let unit = 0
      while (scaled >= 1024 && unit < units.length - 1) {
        scaled /= 1024
        unit += 1
      }
      return `${scaled >= 10 || unit === 0 ? Math.round(scaled) : scaled.toFixed(1)} ${units[unit]}`
    }

    function formatDate(iso) {
      if (typeof iso !== 'string' || iso.length === 0) return '—'
      const date = new Date(iso)
      if (Number.isNaN(date.getTime())) return iso
      const pad = (value) => String(value).padStart(2, '0')
      return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
    }

    class RequestError extends Error {
      constructor(message, code, details) {
        super(message)
        this.code = code
        this.details = details ?? {}
      }
    }

    async function request(route, options) {
      let response
      try {
        response = await fetch(API + route, { cache: 'no-store', ...options })
      } catch {
        throw new RequestError('network', 'network')
      }
      const text = await response.text()
      let value
      try {
        value = text.length > 0 ? JSON.parse(text) : {}
      } catch {
        value = { error: text.slice(0, 400) }
      }
      if (!response.ok) {
        throw new RequestError(value?.error ?? `HTTP ${response.status}`, value?.code, value)
      }
      return value
    }

    /** Small inline glyph: a crate with one arrow in and one arrow out. */
    function PorterIcon({ size = 16 }) {
      return h('svg', {
        width: size,
        height: size,
        viewBox: '0 0 24 24',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.7,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': true,
        style: { display: 'block' },
      }, [
        h('path', { key: 'box', d: 'M3.6 8.2 12 4l8.4 4.2v7.6L12 20l-8.4-4.2z' }),
        h('path', { key: 'mid', d: 'M3.6 8.2 12 12.4l8.4-4.2M12 12.4V20' }),
        h('path', { key: 'down', d: 'M8.4 15.4v3.4m0 0-1.6-1.7m1.6 1.7 1.6-1.7' }),
        h('path', { key: 'up', d: 'M15.6 5.2v3.4m0-3.4-1.6 1.7m1.6-1.7 1.6 1.7' }),
      ])
    }

    function apply(ctx) {
      // Dictionaries are owned by this activation: a reload registers them again,
      // so the disposer has to run before the next generation registers.
      ctx.effect(() => {
        const disposers = []
        try {
          disposers.push(ctx.locale.register(NS, 'en', en))
          disposers.push(ctx.locale.register(NS, 'zh', zh))
        } catch (error) {
          console.warn('[workspace-porter] locale dictionaries not registered:', error?.message ?? error)
        }
        return () => {
          for (const dispose of disposers) {
            try {
              dispose()
            } catch {
              // a disposed dictionary needs no second removal
            }
          }
        }
      }, 'workspace-porter locale')

      const translate = ctx.locale.bind(NS)
      const t = (key) => {
        try {
          return translate(key)
        } catch {
          return en[key] ?? key
        }
      }

      /** Replace {placeholders} in a localized string. */
      const fill = (key, values = {}) => {
        let text = t(key)
        for (const [name, value] of Object.entries(values)) {
          text = text.replaceAll(`{${name}}`, () => String(value))
        }
        return text
      }

      /** Fill {name} placeholders; a function replacement keeps `$&` literal. */
      const count = (key, values = {}) => {
        let text = t(key)
        for (const [name, value] of Object.entries(values)) {
          text = text.replaceAll(`{${name}}`, () => String(value))
        }
        return text
      }

      /** Localized sentence for a failed request, with the Host detail attached. */
      const errorText = (failure) => {
        const code = failure?.code
        if (typeof code === 'string' && en[`err.${code}`]) {
          const details = failure.details ?? {}
          const size = Number(details.size)
          return count(`err.${code}`, {
            path: details.path ?? failure.path ?? '—',
            title: details.workspace ?? failure.workspace ?? '—',
            size: Number.isFinite(size) && size > 0 ? formatBytes(size) : '—',
            limit: formatBytes(limitOf()),
          })
        }
        return failure?.message || t('err.generic')
      }

      ctx.effect(() => {
        const style = document.createElement('style')
        style.textContent = css
        document.head.append(style)
        return () => style.remove()
      }, 'workspace-porter styles')

      /** The ceiling the Host reported for this session, when one has arrived. */
      let reportedLimit = 0
      const rememberLimit = (value) => {
        if (Number(value) > 0) reportedLimit = Number(value)
      }
      const limitOf = () => reportedLimit || FALLBACK_LIMIT

      function useLocaleTick() {
        const [, setRevision] = React.useState(0)
        React.useEffect(() => ctx.locale.subscribe(() => setRevision((value) => value + 1)), [])
      }

      function WorkspaceRow({ workspace, checked, onToggle, notes, target, onTargetChange }) {
        const facts = [count('common.sessions', { count: workspace.sessionCount ?? workspace.sessions ?? 0 })]
        facts.push(formatBytes(workspace.sessionBytes ?? workspace.bytes ?? 0))
        if ((workspace.pinnedCount ?? workspace.pinned ?? 0) > 0) {
          facts.push(count('common.pinned', { count: workspace.pinnedCount ?? workspace.pinned }))
        }
        if ((workspace.archivedCount ?? workspace.archived ?? 0) > 0) {
          facts.push(count('common.archived', { count: workspace.archivedCount ?? workspace.archived }))
        }
        if ((workspace.scheduleCount ?? workspace.schedules ?? 0) > 0) {
          facts.push(count('common.reminders', { count: workspace.scheduleCount ?? workspace.schedules }))
        }
        return h('label', { className: 'wp-row', 'data-checked': checked ? 'true' : 'false' }, [
          h('input', { key: 'box', type: 'checkbox', checked, onChange: onToggle }),
          h('span', { key: 'body', className: 'wp-rowmain' }, [
            h('span', { key: 'title', className: 'wp-title' }, workspace.title || workspace.id),
            h('span', { key: 'path', className: 'wp-path' }, workspace.path),
            h('span', { key: 'meta', className: 'wp-meta' }, facts.map((fact, index) => h('span', { key: index }, fact))),
            notes ? h('span', { key: 'notes', className: 'wp-meta' }, notes) : null,
            workspace.exists === false && !workspace.existsError
              ? h('span', { key: 'missing', className: 'wp-tag warn', style: { alignSelf: 'flex-start' } }, t('common.missingDir'))
              : null,
            workspace.existsError
              ? h('span', { key: 'unknown', className: 'wp-tag warn', style: { alignSelf: 'flex-start' } },
                  fill('common.existsUnknown', { code: workspace.existsError }))
              : null,
            // 搬到另一台机器时源路径通常不存在，这里给一个可改的落点，默认用 Host 的建议值。
            h('span', {
              key: 'target',
              className: 'wp-target',
              // 卡片本身是 <label>，点输入框不该顺带切换勾选
              onClick: (event) => { event.preventDefault(); event.stopPropagation() },
              onKeyDown: (event) => event.stopPropagation(),
            }, [
              h('span', { key: 'label', className: 'wp-targetlabel' }, t('import.targetPath')),
              h('input', {
                key: 'input',
                type: 'text',
                spellCheck: false,
                value: target ?? workspace.suggestedPath ?? workspace.path,
                placeholder: workspace.suggestedPath ?? workspace.path,
                onChange: (event) => onTargetChange?.(workspace.id, event.target.value),
              }),
              workspace.suggestedPath
                ? h('button', {
                    key: 'use',
                    type: 'button',
                    className: 'wp-btn wp-targetuse',
                    onClick: (event) => {
                      event.preventDefault()
                      event.stopPropagation()
                      onTargetChange?.(workspace.id, workspace.suggestedPath)
                    },
                  }, fill('import.useSuggested', { path: workspace.suggestedPath }))
                : null,
            ]),
          ]),
        ])
      }

      function ExportPanel({ catalog, onRefresh }) {
        useLocaleTick()
        const limit = catalog?.limits?.maxWorkspaceBytes ?? 0
        const workspaces = catalog?.workspaces ?? []
        const [selection, setSelection] = React.useState(() => new Set(workspaces.map((workspace) => workspace.id)))
        const [includeFiles, setIncludeFiles] = React.useState(false)
        const [includeAttachments, setIncludeAttachments] = React.useState(true)
        const [busy, setBusy] = React.useState(false)
        const [progress, setProgress] = React.useState(0)
        const [determinate, setDeterminate] = React.useState(false)
        const [received, setReceived] = React.useState(0)
        const [status, setStatus] = React.useState('')
        const [error, setError] = React.useState('')
        const abortRef = React.useRef(null)
        const signature = workspaces.map((workspace) => workspace.id).join(',')

        React.useEffect(() => {
          setSelection((current) => {
            const known = new Set(signature.split(',').filter(Boolean))
            const kept = new Set([...current].filter((id) => known.has(id)))
            if (kept.size === 0 && known.size > 0) for (const id of known) kept.add(id)
            return kept
          })
        }, [signature])

        const toggle = (id) => setSelection((current) => {
          const next = new Set(current)
          if (next.has(id)) next.delete(id)
          else next.add(id)
          return next
        })

        const chosen = workspaces.filter((workspace) => selection.has(workspace.id))
        const memoryBytes = chosen.reduce((total, workspace) => total + (workspace.sessionBytes ?? 0), 0)
        const planned = chosen.map((workspace) => workspace.id)
        const queryOf = () => new URLSearchParams({
          ids: planned.join(','),
          files: includeFiles ? '1' : '0',
          attachments: includeAttachments ? '1' : '0',
        })

        // A panel that unmounts mid-transfer stops the transfer; a leaked request
        // nobody can see is worse than a cancelled one.
        React.useEffect(() => () => abortRef.current?.(), [])

        /** Hand the URL to the browser: it downloads without navigating away. */
        const handOff = (query) => {
          const anchor = document.createElement('a')
          anchor.href = `${API}/export?${query.toString()}`
          anchor.download = DOWNLOAD_NAME
          anchor.rel = 'noopener'
          anchor.style.display = 'none'
          document.body.append(anchor)
          anchor.click()
          anchor.remove()
        }

        const runExport = async () => {
          if (chosen.length === 0) {
            setError(t('export.empty'))
            return
          }
          setError('')
          setStatus('')
          const query = queryOf()
          let plan
          try {
            // Size and limits first: a refusal arrives as JSON, never as a download.
            plan = await request(`/plan?${query.toString()}`)
          } catch (failure) {
            setError(errorText(failure))
            return
          }
          rememberLimit(plan?.limits?.maxWorkspaceBytes ?? limit)
          const totalBytes = Number(plan?.totalBytes ?? 0)
          if (totalBytes > LARGE_EXPORT_BYTES) {
            handOff(query)
            setStatus(count('export.handedOff', { size: formatBytes(totalBytes) }))
            return
          }
          setBusy(true)
          setDeterminate(false)
          setProgress(0)
          setReceived(0)
          const xhr = new XMLHttpRequest()
          xhr.open('GET', `${API}/export?${query.toString()}`)
          xhr.responseType = 'blob'
          abortRef.current = () => xhr.abort()
          xhr.onprogress = (event) => {
            setReceived(event.loaded)
            if (event.lengthComputable && event.total > 0) {
              setDeterminate(true)
              setProgress(Math.round((event.loaded / event.total) * 100))
            }
          }
          xhr.onerror = () => {
            setBusy(false)
            abortRef.current = null
            setError(t('err.network'))
          }
          xhr.onabort = () => {
            setBusy(false)
            abortRef.current = null
            setProgress(0)
            setStatus(t('export.cancelled'))
          }
          xhr.onload = async () => {
            setBusy(false)
            abortRef.current = null
            if (xhr.status !== 200) {
              let failure = { code: undefined, message: `HTTP ${xhr.status}` }
              try {
                const body = JSON.parse(await xhr.response.text())
                failure = { code: body?.code, message: body?.error, details: body }
              } catch {
                // a non-JSON error body keeps the status text
              }
              setError(errorText(failure))
              setProgress(0)
              return
            }
            const disposition = xhr.getResponseHeader('content-disposition') ?? ''
            const named = /filename="([^"]+)"/.exec(disposition)
            const url = URL.createObjectURL(xhr.response)
            const anchor = document.createElement('a')
            anchor.href = url
            anchor.download = named?.[1] ?? DOWNLOAD_NAME
            document.body.append(anchor)
            anchor.click()
            anchor.remove()
            window.setTimeout(() => URL.revokeObjectURL(url), 30_000)
            setProgress(100)
            setStatus(count('export.done', { size: formatBytes(xhr.response.size) }))
          }
          xhr.send()
        }

        return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 14 } }, [
          h('div', { key: 'bar', className: 'wp-bar' }, [
            h('button', {
              key: 'all',
              type: 'button',
              className: 'wp-btn quiet',
              onClick: () => setSelection(new Set(workspaces.map((workspace) => workspace.id))),
              disabled: busy,
            }, t('common.selectAll')),
            h('button', {
              key: 'none',
              type: 'button',
              className: 'wp-btn quiet',
              onClick: () => setSelection(new Set()),
              disabled: busy,
            }, t('common.selectNone')),
            h('span', { key: 'count', className: 'wp-note' }, count('common.selected', { count: chosen.length })),
            limit > 0 ? h('span', { key: 'limit', className: 'wp-note' }, count('common.limitNote', { limit: formatBytes(limit) })) : null,
            h('button', { key: 'refresh', type: 'button', className: 'wp-btn quiet', onClick: onRefresh, disabled: busy }, t('common.refresh')),
          ]),
          workspaces.length === 0
            ? h('div', { key: 'empty', className: 'wp-note' }, t('common.none'))
            : h('div', { key: 'list', className: 'wp-list' }, workspaces.map((workspace) => h(WorkspaceRow, {
              key: workspace.id,
              workspace,
              checked: selection.has(workspace.id),
              onToggle: () => toggle(workspace.id),
            }))),
          h('div', { key: 'options', className: 'wp-panel' }, [
            h('h2', { key: 'title' }, t('export.options')),
            h('label', { key: 'attachments', className: 'wp-check' }, [
              h('input', {
                key: 'box',
                type: 'checkbox',
                checked: includeAttachments,
                disabled: busy,
                onChange: (event) => setIncludeAttachments(event.target.checked),
              }),
              h('span', { key: 'text' }, [
                h('span', { key: 'label' }, t('export.includeAttachments')),
                h('small', { key: 'hint' }, t('export.includeAttachmentsHint')),
              ]),
            ]),
            h('label', { key: 'files', className: 'wp-check' }, [
              h('input', {
                key: 'box',
                type: 'checkbox',
                checked: includeFiles,
                disabled: busy,
                onChange: (event) => setIncludeFiles(event.target.checked),
              }),
              h('span', { key: 'text' }, [
                h('span', { key: 'label' }, t('export.includeFiles')),
                h('small', { key: 'hint' }, count('export.includeFilesHint', { limit: limit > 0 ? formatBytes(limit) : '5 GB' })),
              ]),
            ]),
          ]),
          busy
            ? h('div', { key: 'progress' }, [
              h('div', {
                key: 'track',
                className: 'wp-progress',
                'data-mode': determinate ? 'known' : 'unknown',
              }, h('div', { style: determinate ? { width: `${progress}%` } : undefined })),
              h('div', { key: 'label', className: 'wp-note', style: { marginTop: 6 } },
                count('export.packing', { size: formatBytes(received) })),
            ])
            : null,
          h('div', { key: 'foot', className: 'wp-foot' }, [
            h('span', { key: 'note', className: 'wp-note' }, count('common.memoryTotal', { size: formatBytes(memoryBytes) })),
            h('span', { key: 'actions', className: 'wp-bar' }, [
              busy
                ? h('button', {
                  key: 'stop',
                  type: 'button',
                  className: 'wp-btn quiet',
                  onClick: () => abortRef.current?.(),
                }, t('export.cancel'))
                : null,
              h('button', {
                key: 'go',
                type: 'button',
                className: 'wp-btn primary',
                onClick: runExport,
                disabled: busy || chosen.length === 0,
              }, t('export.button')),
            ]),
          ]),
          status ? h('div', { key: 'status', className: 'wp-status', role: 'status' }, status) : null,
          error ? h('div', { key: 'error', className: 'wp-error', role: 'alert' }, error) : null,
        ])
      }

      function ImportPanel({ catalog, onRefresh }) {
        useLocaleTick()
        const [stage, setStage] = React.useState(null)
        const [phase, setPhase] = React.useState('idle')
        const [progress, setProgress] = React.useState(0)
        const [selection, setSelection] = React.useState(() => new Set())
        const [restoreFiles, setRestoreFiles] = React.useState(false)
        const [overwriteFiles, setOverwriteFiles] = React.useState(false)
        // { workspaceId: "/abs/path" } —— 只存用户真的改过的那几个
        const [targets, setTargets] = React.useState({})
        const onTargetChange = (id, value) => {
          setTargets((previous) => ({ ...previous, [id]: value }))
        }
        const [confirming, setConfirming] = React.useState(false)
        const [busy, setBusy] = React.useState(false)
        const [status, setStatus] = React.useState('')
        const [error, setError] = React.useState('')
        const [result, setResult] = React.useState(null)
        const [dragging, setDragging] = React.useState(false)
        const inputRef = React.useRef(null)
        const confirmRef = React.useRef(null)

        // The confirmation block replaces the action row: put focus inside it,
        // and bring it into view when the workspace list is long.
        React.useEffect(() => {
          if (!confirming) return
          confirmRef.current?.focus()
          confirmRef.current?.scrollIntoView?.({ block: 'nearest' })
        }, [confirming])

        const pendingUploads = catalog?.staging ?? []

        const reset = () => {
          setStage(null)
          setResult(null)
          setProgress(0)
          setPhase('idle')
          setConfirming(false)
          setStatus('')
          setError('')
          if (inputRef.current) inputRef.current.value = ''
        }

        const upload = (file) => {
          if (!file || busy) return
          setError('')
          setResult(null)
          setConfirming(false)
          // A new upload replaces the Host's single staging slot, so any earlier
          // selection is dead the moment this request starts.
          setStage(null)
          setSelection(new Set())
          setBusy(true)
          setPhase('uploading')
          setProgress(0)
          setStatus(t('import.inspecting'))
          const xhr = new XMLHttpRequest()
          xhr.open('POST', `${API}/import/inspect`)
          xhr.setRequestHeader('content-type', 'application/gzip')
          xhr.upload.onprogress = (event) => {
            if (event.lengthComputable) setProgress(Math.round((event.loaded / event.total) * 100))
          }
          xhr.onerror = () => {
            setBusy(false)
            setPhase('idle')
            setError(t('err.network'))
          }
          xhr.onload = () => {
            setBusy(false)
            let payload
            try {
              payload = JSON.parse(xhr.responseText)
            } catch {
              payload = { error: xhr.responseText?.slice(0, 300) }
            }
            if (xhr.status < 200 || xhr.status >= 300) {
              setPhase('idle')
              setStatus('')
              setError(errorText({ code: payload?.code, message: payload?.error, details: payload }))
              return
            }
            const workspaces = payload.workspaces ?? []
            setStage({ ...payload, workspaces })
            setSelection(new Set(workspaces.map((workspace) => workspace.id)))
            setRestoreFiles(false)
            setOverwriteFiles(false)
            setPhase('staged')
            setStatus('')
            onRefresh?.()
          }
          xhr.send(file)
        }

        const discardStaged = async (stagingId) => {
          await request('/import/cancel', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ stagingId }),
          }).catch(() => {})
          onRefresh?.()
        }

        const cancel = async () => {
          const stagingId = stage?.stagingId
          reset()
          if (stagingId) await discardStaged(stagingId)
        }

        const applyImport = async () => {
          if (!stage) return
          const ids = [...selection]
          if (ids.length === 0) {
            setConfirming(false)
            setError(t('import.empty'))
            return
          }
          setBusy(true)
          setConfirming(false)
          setStatus(t('import.busy'))
          setError('')
          try {
            const payload = await request('/import', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({
                stagingId: stage.stagingId,
                workspaceIds: ids,
                restoreFiles,
                overwriteFiles,
                // 只把改过的路径发过去；空值或不等于原路径的才算改过
                // 输入框里可能只是「预填的建议值」（用户没动过它），state 里就没有这一项。
                // 所以按「输入框最终显示的值」算：targets[id] → suggestedPath → 原路径。
                targets: (() => {
                  const out = {}
                  for (const id of ids) {
                    const workspace = (stage.workspaces ?? []).find((item) => String(item.id) === String(id))
                    if (!workspace) continue
                    const typed = String(targets[id] ?? '').trim()
                    const next = typed.length > 0
                      ? typed
                      : String(workspace.suggestedPath ?? workspace.path ?? '').trim()
                    if (next.length > 0 && next !== workspace.path) out[id] = next
                  }
                  return out
                })(),
              }),
            })
            setResult(payload)
            setStage(null)
            setPhase('done')
            setStatus(t('import.done'))
            onRefresh?.()
          } catch (failure) {
            // The Host keeps a failed upload staged under the same id, so the
            // panel keeps `stage`: pressing the button again retries that upload.
            setPhase('staged')
            setError(errorText(failure))
          } finally {
            setBusy(false)
          }
        }

        const toggle = (id) => setSelection((current) => {
          const next = new Set(current)
          if (next.has(id)) next.delete(id)
          else next.add(id)
          return next
        })

        const archiveWorkspaces = stage?.workspaces ?? []
        const chosen = archiveWorkspaces.filter((workspace) => selection.has(workspace.id))
        const archivedFiles = chosen.reduce(
          (total, workspace) => ({ count: total.count + (workspace.files ?? 0), bytes: total.bytes + (workspace.fileBytes ?? 0) }),
          { count: 0, bytes: 0 },
        )
        const sessionsToWrite = chosen.reduce((total, workspace) => total + ((workspace.sessions ?? 0) - (workspace.presentSessions ?? 0)), 0)

        return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 14 } }, [
          pendingUploads.length > 0 && !stage
            ? h('div', { key: 'pending', className: 'wp-panel' }, [
              h('div', { key: 'text', className: 'wp-note' }, count('import.stagedPending', {
                size: formatBytes(pendingUploads[0].bytes),
                date: formatDate(pendingUploads[0].createdAt),
              })),
              h('div', { key: 'actions', className: 'wp-bar' }, h('button', {
                key: 'discard',
                type: 'button',
                className: 'wp-btn quiet',
                onClick: () => discardStaged(pendingUploads[0].stagingId),
              }, t('import.stagedDiscard'))),
            ])
            : null,
          h('div', { key: 'pick', className: 'wp-panel' }, [
            h('div', {
              key: 'drop',
              className: dragging ? 'wp-drop drag' : 'wp-drop',
              'data-busy': busy ? 'true' : 'false',
              onDragOver: (event) => {
                event.preventDefault()
                if (!busy) setDragging(true)
              },
              onDragLeave: (event) => {
                // Moving onto a child fires dragleave on the parent; ignore that.
                if (event.currentTarget.contains(event.relatedTarget)) return
                setDragging(false)
              },
              onDrop: (event) => {
                event.preventDefault()
                setDragging(false)
                if (busy) return
                upload(event.dataTransfer?.files?.[0])
              },
            }, [
              h(PorterIcon, { key: 'icon', size: 26 }),
              h('div', { key: 'text' }, t('import.hint')),
              h('div', { key: 'row', className: 'wp-bar', style: { justifyContent: 'center' } }, [
                h('span', { key: 'lead', className: 'wp-note' }, t('import.drop')),
                h('button', {
                  key: 'button',
                  type: 'button',
                  className: 'wp-btn',
                  onClick: () => inputRef.current?.click(),
                  disabled: busy,
                }, t('import.pick')),
              ]),
              h('input', {
                key: 'input',
                ref: inputRef,
                type: 'file',
                accept: '.gz,.tgz,.tar.gz,application/gzip,application/x-gzip',
                style: { display: 'none' },
                onChange: (event) => {
                  const file = event.target.files?.[0]
                  // Reset so choosing the same file twice still fires a change.
                  event.target.value = ''
                  upload(file)
                },
              }),
            ]),
            phase === 'uploading'
              ? h('div', { key: 'progress' }, [
                h('div', { key: 'bar', className: 'wp-progress' }, h('div', { style: { width: `${progress}%` } })),
                h('div', { key: 'label', className: 'wp-note', style: { marginTop: 6 } }, count('import.uploading', { percent: progress })),
              ])
              : null,
          ]),
          stage
            ? h('div', { key: 'archive', className: 'wp-panel' }, [
              h('h2', { key: 'title' }, t('import.choose')),
              h('div', { key: 'meta', className: 'wp-note' }, count('import.archiveMeta', {
                date: formatDate(stage.archive?.createdAt),
                size: formatBytes(stage.bytes),
                count: archiveWorkspaces.length,
              })),
              h('div', { key: 'bar', className: 'wp-bar' }, [
                h('button', {
                  key: 'all',
                  type: 'button',
                  className: 'wp-btn quiet',
                  onClick: () => setSelection(new Set(archiveWorkspaces.map((workspace) => workspace.id))),
                }, t('common.selectAll')),
                h('button', {
                  key: 'none',
                  type: 'button',
                  className: 'wp-btn quiet',
                  onClick: () => setSelection(new Set()),
                }, t('common.selectNone')),
                h('span', { key: 'count', className: 'wp-note' }, count('common.selected', { count: chosen.length })),
              ]),
              h('div', { key: 'list', className: 'wp-list' }, archiveWorkspaces.map((workspace) => h(WorkspaceRow, {
                key: workspace.id,
                workspace,
                checked: selection.has(workspace.id),
                onToggle: () => toggle(workspace.id),
                target: targets[workspace.id],
                onTargetChange,
                limit: stage.archive?.limits?.maxWorkspaceBytes ?? 0,
                notes: [
                  workspace.exists ? t('import.dirExists') : t('import.dirNew'),
                  (workspace.sessions ?? 0) > 0
                    ? count('import.present', { count: workspace.sessions, present: workspace.presentSessions ?? 0 })
                    : null,
                  (workspace.files ?? 0) > 0 ? count('import.files', { count: workspace.files }) : null,
                ].filter(Boolean).join(' · '),
              }))),
              h('h2', { key: 'optionsTitle' }, t('import.options')),
              h('label', { key: 'files', className: 'wp-check' }, [
                h('input', {
                  key: 'box',
                  type: 'checkbox',
                  checked: restoreFiles,
                  disabled: archivedFiles.count === 0,
                  onChange: (event) => setRestoreFiles(event.target.checked),
                }),
                h('span', { key: 'text' }, [
                  h('span', { key: 'label' }, t('import.restoreFiles')),
                  h('small', { key: 'hint' }, count('import.restoreFilesHint', {
                    count: archivedFiles.count,
                    size: formatBytes(archivedFiles.bytes),
                  })),
                ]),
              ]),
              h('label', { key: 'overwrite', className: 'wp-check' }, [
                h('input', {
                  key: 'box',
                  type: 'checkbox',
                  checked: overwriteFiles,
                  disabled: !restoreFiles,
                  onChange: (event) => setOverwriteFiles(event.target.checked),
                }),
                h('span', { key: 'text' }, [
                  h('span', { key: 'label' }, t('import.overwriteFiles')),
                  h('small', { key: 'hint' }, t('import.overwriteFilesHint')),
                ]),
              ]),
              confirming
                ? h('div', { key: 'confirm', className: 'wp-confirm', role: 'group', 'aria-label': t('import.confirmTitle') }, [
                  h('div', { key: 'title', className: 'wp-title' }, t('import.confirmTitle')),
                  h('div', { key: 'line', className: 'wp-note' }, count('import.confirmLine', {
                    count: chosen.length,
                    sessions: sessionsToWrite,
                    files: restoreFiles ? archivedFiles.count : 0,
                  })),
                  h('ul', { key: 'paths', style: { margin: 0, paddingLeft: 18, fontSize: 12, color: 'var(--dsw-alias-label-secondary)' } },
                    chosen.map((workspace) => h('li', { key: workspace.id }, [
                      h('span', { key: 'path' }, workspace.path),
                      h('span', { key: 'kind', style: { opacity: 0.75 } },
                        ` · ${workspace.exists ? t('import.dirExists') : t('import.dirNew')}`),
                    ]))),
                  h('div', { key: 'actions', className: 'wp-bar' }, [
                    h('button', {
                      key: 'back',
                      type: 'button',
                      className: 'wp-btn quiet',
                      ref: confirmRef,
                      onClick: () => setConfirming(false),
                    }, t('common.back')),
                    h('button', {
                      key: 'go',
                      type: 'button',
                      className: 'wp-btn primary',
                      onClick: applyImport,
                      disabled: busy || selection.size === 0,
                    }, busy ? t('import.busy') : t('import.confirm')),
                  ]),
                ])
                : h('div', { key: 'foot', className: 'wp-foot' }, [
                  h('button', { key: 'cancel', type: 'button', className: 'wp-btn quiet', onClick: cancel, disabled: busy }, t('common.cancel')),
                  h('button', {
                    key: 'go',
                    type: 'button',
                    className: 'wp-btn primary',
                    onClick: () => {
                      if (selection.size === 0) {
                        setError(t('import.empty'))
                        return
                      }
                      setError('')
                      setConfirming(true)
                    },
                    disabled: busy || selection.size === 0,
                  }, t('import.button')),
                ]),
            ])
            : null,
          result
            ? h('div', { key: 'result', className: 'wp-results' }, [
              h('h2', { key: 'title', style: { margin: 0, fontSize: 12, fontWeight: 500 } }, t('import.done')),
              h('p', { key: 'hint', className: 'wp-note', style: { margin: 0 } }, t('import.doneHint')),
              ...(result.workspaces ?? []).map((workspace) => h('div', { key: workspace.id, className: 'wp-result' }, [
                h('div', { key: 'title', className: 'wp-title' }, workspace.title || workspace.id),
                h('div', { key: 'path', className: 'wp-path' }, workspace.path),
                h('div', { key: 'sessions', className: 'wp-note' }, count('import.resultSessions', workspace.sessions ?? {})),
                h('div', { key: 'files', className: 'wp-note' }, count('import.resultFiles', workspace.files ?? {})),
                h('div', { key: 'attachments', className: 'wp-note' }, count('import.resultAttachments', workspace.attachments ?? {})),
                workspace.schedules
                  ? h('div', { key: 'schedules', className: 'wp-note' }, count('import.resultSchedules', workspace.schedules))
                  : null,
                h('div', { key: 'pins', className: 'wp-note' }, count('import.resultPins', {
                  pinned: workspace.pinned ?? 0,
                  archived: workspace.archived ?? 0,
                })),
                (workspace.warnings ?? []).length > 0
                  ? h('details', { key: 'warnings' }, [
                    h('summary', { key: 'summary', className: 'wp-note' }, count('common.warnings', { count: workspace.warnings.length })),
                    h('ul', { key: 'list' }, workspace.warnings.map((warning, index) => h('li', { key: index }, warning))),
                  ])
                  : null,
              ])),
            ])
            : null,
          status ? h('div', { key: 'status', className: 'wp-status', role: 'status' }, status) : null,
          error ? h('div', { key: 'error', className: 'wp-error', role: 'alert' }, error) : null,
        ])
      }

      /** "19:56" — good enough for "when did we last check". */
      function clockOf(iso) {
        const date = iso ? new Date(iso) : null
        if (!date || Number.isNaN(date.getTime())) return '—'
        const pad = (value) => String(value).padStart(2, '0')
        return `${pad(date.getHours())}:${pad(date.getMinutes())}`
      }

      function UpdateBar() {
        const [phase, setPhase] = React.useState('idle')
        const [info, setInfo] = React.useState(null)
        const [error, setError] = React.useState(null)
        const [result, setResult] = React.useState(null)

        async function load(force) {
          setPhase('checking')
          setError(null)
          try {
            const body = await request(`/update/check${force ? '?force=1' : ''}`)
            setInfo(body)
            if (body?.error) setError(body.error)
          } catch (failure) {
            setError(failure?.message || t('upd.failed'))
          } finally {
            setPhase('idle')
          }
        }

        React.useEffect(() => { void load(false) }, [])

        async function apply() {
          setPhase('applying')
          setError(null)
          setResult(null)
          try {
            const response = await fetch(`${API}/update/apply`, {
              method: 'POST',
              headers: { accept: 'application/json' },
              credentials: 'same-origin',
              body: '{}',
            })
            const body = await response.json().catch(() => null)
            if (!response.ok || !body?.ok) {
              setError(body?.error || `HTTP ${response.status}`)
              setResult(body ?? null)
            } else {
              setResult(body)
            }
          } catch (failure) {
            setError(failure?.message || t('upd.failed'))
          } finally {
            setPhase('idle')
          }
        }

        const current = info?.current ?? null
        const latest = info?.latest ?? null
        const hasUpdate = info?.hasUpdate === true
        const busy = phase === 'checking' || phase === 'applying'

        return h('section', { className: 'wp-panel wp-update' }, [
          h('div', { key: 'head', className: 'wp-panelhead' }, [
            h('h2', { key: 'title' }, t('upd.title')),
            h('span', { key: 'version', className: 'wp-pill', title: t('upd.current') },
              current ? `v${current}` : '…'),
          ]),
          h('div', { key: 'body', className: 'wp-updatebody' }, [
            h('p', { key: 'state' }, [
              hasUpdate && latest
                ? fill('upd.available', { latest })
                : (current && !error ? t('upd.upToDate') : (error ? t('upd.failed') : '…')),
              info?.checkedAt
                ? h('span', { key: 'when', className: 'wp-when' },
                    ` · ${fill('upd.checkedAt', { when: clockOf(info.checkedAt) })}`)
                : null,
            ]),
            error ? h('p', { key: 'err', className: 'wp-error' }, String(error)) : null,
            result?.ok
              ? h('p', { key: 'ok', className: 'wp-updateok' }, `${fill('upd.installed', { version: result.installed })} ${t('upd.restart')}`)
              : null,
            h('div', { key: 'actions', className: 'wp-updateactions' }, [
              h('button', {
                key: 'check',
                type: 'button',
                className: 'wp-btn',
                disabled: busy,
                onClick: () => { void load(true) },
              }, phase === 'checking' ? t('upd.checking') : t('upd.check')),
              hasUpdate
                ? h('button', {
                    key: 'apply',
                    type: 'button',
                    className: 'wp-btn wp-btnprimary',
                    disabled: busy,
                    onClick: () => { void apply() },
                  }, phase === 'applying' ? t('upd.applying') : fill('upd.apply', { latest }))
                : null,
              h('a', {
                key: 'source',
                href: 'https://github.com/cocodux/cocodux-DSHPurge-workspace-porter-plugin/releases',
                target: '_blank',
                rel: 'noreferrer noopener',
              }, t('upd.source')),
            ]),
          ]),
        ])
      }

      function PorterPage() {
        useLocaleTick()
        const [tab, setTab] = React.useState('export')
        const [catalog, setCatalog] = React.useState(null)
        const [loadError, setLoadError] = React.useState('')
        const [repairNote, setRepairNote] = React.useState('')

        const load = React.useCallback(async () => {
          setLoadError('')
          try {
            setCatalog(await request('/catalog'))
          } catch (failure) {
            setLoadError(errorText(failure))
          }
        }, [])

        React.useEffect(() => {
          load()
        }, [load])

        const limitLabel = catalog?.limits?.maxWorkspaceBytes ? formatBytes(catalog.limits.maxWorkspaceBytes) : null
        React.useEffect(() => {
          if (catalog?.limits?.maxWorkspaceBytes) rememberLimit(catalog.limits.maxWorkspaceBytes)
        }, [catalog?.limits?.maxWorkspaceBytes])

        return h('div', { className: 'wp-page' }, h('div', { className: 'wp-wrap' }, [
          h('header', { key: 'head', className: 'wp-head' }, [
            h('h1', { key: 'title' }, t('page.title')),
            h('p', { key: 'subtitle' },
              limitLabel ? count('page.subtitle', { limit: limitLabel }) : t('page.subtitlePending')),
          ]),
          h('div', { key: 'bar', className: 'wp-bar' }, [
            h('div', { key: 'tabs', className: 'wp-tabs', role: 'tablist' }, [
              h('button', {
                key: 'export',
                type: 'button',
                role: 'tab',
                className: 'wp-tab',
                'aria-selected': tab === 'export',
                onClick: () => setTab('export'),
              }, t('tabs.export')),
              h('button', {
                key: 'import',
                type: 'button',
                role: 'tab',
                className: 'wp-tab',
                'aria-selected': tab === 'import',
                onClick: () => setTab('import'),
              }, t('tabs.import')),
            ]),
            catalog?.counts
              ? h('span', { key: 'summary', className: 'wp-note' }, count('common.summary', {
                workspaces: catalog.counts.workspaces ?? 0,
                sessions: catalog.counts.sessions ?? 0,
              }))
              : null,
          ]),
          catalog && (catalog.flatLeftovers?.length ?? 0) > 0
            ? h('div', { key: 'flat', className: 'wp-panel wp-flat' }, [
              h('strong', { key: 'title' }, t('common.flatTitle')),
              h('p', { key: 'body', className: 'wp-note' },
                fill('common.flatBody', { count: catalog.flatLeftovers.length })),
              h('button', {
                key: 'fix',
                type: 'button',
                className: 'wp-btn',
                onClick: async () => {
                  try {
                    const result = await request('/repair', { method: 'POST' })
                    setRepairNote(fill('common.flatFixed', { count: (result?.removed ?? []).length }))
                    load()
                  } catch (failure) {
                    setRepairNote(errorText(failure))
                  }
                },
              }, t('common.flatRepair')),
              repairNote ? h('p', { key: 'note', className: 'wp-note' }, repairNote) : null,
            ])
            : null,
          catalog?.indexError
            ? h('div', { key: 'degraded', className: 'wp-panel wp-flat' }, [
              h('p', { key: 'text', className: 'wp-note' },
                fill('common.indexDegraded', { error: catalog.indexError })),
            ])
            : null,
          loadError
            ? h('div', { key: 'loadError', className: 'wp-panel' }, [
              h('div', { key: 'text', className: 'wp-error' }, loadError),
              h('button', { key: 'retry', type: 'button', className: 'wp-btn', onClick: load }, t('common.retry')),
            ])
            : null,
          !catalog && !loadError ? h('div', { key: 'loading', className: 'wp-note' }, t('common.loading')) : null,
          // Both panels mount with the first successful catalog read and stay
          // mounted, so a selection and its options survive a tab switch.
          catalog
            ? h('div', { key: 'export', className: tab === 'export' ? undefined : 'wp-hidden' },
              h(ExportPanel, { catalog, onRefresh: load }))
            : null,
          catalog
            ? h('div', { key: 'import', className: tab === 'import' ? undefined : 'wp-hidden' },
              h(ImportPanel, { catalog, onRefresh: load }))
            : null,
          h(UpdateBar, { key: 'update' }),
        ]))
      }

      ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
        name: 'sidebar.panellist',
        id: 'workspace-porter',
        order: 25,
        label: () => t('panel.label'),
      }, PorterIcon))

      ctx.slots.inject('main', () => ctx.slots.register({
        name: 'main',
        key: 'workspace-porter',
        inject: () => ({}),
      }, PorterPage))
    }

    return { inject: ['slots', 'locale'], apply }
  },
})
