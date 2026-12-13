# 变更记录

## [1.2.5] — 2026-12-14

### 新增

- 导入成功后多一句提示：**「刷新页面后，左侧工作区里就能看到这些会话」**。attach 已经写进
  `storages/workspace.json`，但侧栏的会话列表由进程内的 registry 渲染 —— 不刷新会以为导入没生效。
- 换路径时若旧 projectKey 目录里已经存在同一 session 的副本（同一台机器导到另一个目录），
  记一条 warning：`same session id also exists at sessions/<旧目录>`。跨机器没有这种情况。

## [1.2.4] — 2026-12-14

### 修复

- **一个坏会话文件让整个面板打不开**。DSH 列举会话时，只要有一个 artifact 布局不合法
  （例如早先版本留下的 `sessions/<projectKey>/session.v4.jsonl.zstd`），`persistence.list()`
  就整体抛错，`catalog` 跟着失败，页面只剩一行红字加「重试」。现在 `catalog` 容错：
  读不出来时返回 `indexError`，页面顶部提示「会话列表读不出来」，其余功能照常。
- **新增一键清理**：`catalog` 会列出 `flatLeftovers`（sessions 根下直接躺着的日志），
  页面顶部出现「发现无法加载的会话文件 · 清理它们」按钮，对应 `POST /api/workspace-porter/repair`。
  不用再手动 SSH 进去 rm。

## [1.2.3] — 2026-12-14

### 修复

- **装了 1.2.2 再导入，仍旧报 flat 布局**。原因：本机已经「认识」这些会话 id（上一次导入登记的），
  恢复循环把它们当 `skipped` 直接跳过，于是日志既没重写、也没搬到正确的两层目录，
  DSH 继续加载那份旧的 flat 文件并拒绝。现在**换了路径就必须重写**：
  * 已有会话在 remap 时也进入恢复集合，写成功计为 `imported`；
  * 目标文件已存在也覆盖，不再短路；
  * 顺手删掉同一 projectKey 下的 `session.v4.jsonl.zstd` flat 残留（早先版本的产物），
    并记一条 `host.logger.warn`。

### 测试

- `tests/remap-test.mjs` 9 → 15 项：新增「重复导入（本机已有会话 + flat 残留）」场景，
  断言日志被重写、flat 文件被清掉、header cwd 是目标路径。

## [1.2.2] — 2026-12-14

### 修复

- **导入后工作区是空的：会话日志被写成了 flat 布局**。真实归档里 `session.directory` 是
  「projectKey/sessionId」两层，换路径时我只替换了 projectKey 就整段丢掉（`bucket` 变成单层），
  文件于是落到 `sessions/<projectKey>/session.v4.jsonl.zstd`，DSH 以
  `unsupported flat-file layout` 拒绝加载，会话全部 `stayed unattached`。
  现在只替换第一段 projectKey，session 那一层保留。
- 目标机上工作区已注册过时（上次导入只建了目录），`registry.create` 失败后改为复用已有条目
  并通过 `attachSession` 挂会话；实在没有该 API 时给出明确 warning 而不是静默失败。

### 测试

- `tests/remap-test.mjs` 改用真实的两层 `session.directory` 形态，断言最终路径是
  `sessions/<新projectKey>/<sessionId>/session.v4.jsonl.zstd`。

## [1.2.1] — 2026-12-14

### 修复

- **「恢复到」里显示的是建议路径，但提交时没带上它**。输入框的默认值是 Host 给的
  `suggestedPath`，可 state 只在用户手动编辑过才有内容，于是不改就提交空 `targets`，
  Host 仍按归档里的原路径恢复 → 又去建源机的 `/home/cocou` → `EACCES`。
  现在按「输入框最终显示的值」提交（targets → suggestedPath → 原路径）。
- **Host 侧兜底**：没给目标路径、且原路径在本机建不出来时（最近的存在的祖先不可写，
  例如 `/home` 属 root），直接恢复到这台的 `$HOME/<目录名>`，并把改道记进 warnings，
  不再让 `mkdir` 抛裸 `EACCES`。
- 祖先探测改为「最近的那个存在的祖先」——以前只看直接父级，`/home/cocou` 不存在时
  会误判为「父级不存在，可以递归创建」。

### 测试

- `tests/remap-test.mjs` 从 9 项增到 12 项：覆盖「不给 targets + 原路径不可建」的自动改道，
  断言落点、warning 文案与会话 header 的新 cwd。

## [1.2.0] — 2026-12-14

### 新增

- **导入时可以为每个工作区指定目标路径**。归档里记的是源机的绝对路径，搬到另一台机器上
  几乎一定不一样；以前只能照原路径恢复，于是 `mkdir` 去建源机的 home（如 `/home/cocou`），
  父目录 `/home` 属 root 不可写，直接 `EACCES`。
  * `inspect` 现在返回 `suggestedPath`（目标机上不存在时给 `$HOME/<工作区目录名>`）；
  * 导入面板每个工作区多一个「恢复到」输入框，可改、可一键采用建议值；
  * `POST /import` 接受 `targets: { 工作区id: "/abs/path" }`。
- 路径变了的时候，会话日志跟着改：写入新的 `projectKey` 桶，并**逐帧改写 header 里的
  `cwd`**（DSH 会校验它与所在目录一致，不改就判 `corrupt session log`）。帧数与顺序保持
  不变，与迁移器 `scripts/session-log.mjs` 同一套做法。

### 测试

- 新增 `tests/remap-test.mjs`（9 项）：合成归档 → 指定目标路径导入 → 断言目标目录、项目文件、
  会话落在新桶、旧桶无副本、**日志 header 的 cwd 已改写**；不传 targets 时仍报可读错误。

## [1.1.4] — 2026-12-14

### 修复

- **导入时 `EACCES: permission denied, mkdir '/home/cocou'`，界面还先声称「目录不存在」**。
  两处都是同一个毛病：把失败吞掉再猜。
  * `inspect` 里 `fsp.stat(workspace.path).catch(() => false)` —— stat 抛什么错都当成
    "目录不存在"，于是界面显示「将新建」，apply 再去 `mkdir`，就撞上裸的 `EACCES`。
    现在保留错误码：响应里多一个 `existsError`，界面显示「无法读取目录状态（EACCES）」，
    Host 日志记一行 `inspect stat("/home/cocou/kk") EACCES uid=1000 cwd=/home/cocou`。
  * apply 的 pre-flight 在 `mkdir` 前先看父目录：父级存在但不可写 → `parentNotWritable`
    （带路径），父级不存在 → 照旧递归创建（归档恢复到新位置本来就是允许的）。

### 说明

- 这版带够诊断后，同样的失败会自己说清楚是哪一级目录、什么错误码，不用再猜。

## [1.1.3] — 2026-12-14

### 修复

- **工作区迁移页面白屏**。1.1.0 起 `UpdateBar` 里调用了 `fill(...)`，但这个辅助函数只存在于
  系统监控那份 `client.js`，工作区迁移这份没有定义 —— 渲染到「版本与更新」那块就
  `ReferenceError: fill is not defined`，主区域整片空白，而侧栏、其它页面都正常
  （错误只波及这个面板的子树）。已补上 `fill()`。
- 新增 `tests/ui-helpers-test.mjs`：静态检查 `client.js` 里用到的局部辅助函数（`fill` / `t` /
  `clockOf` / `request` …）是否都有定义。`node --check` 只看语法，这类"调用了不存在的函数"
  要跑起来才暴露。测试已回验：对 1.1.2 报 FAIL，对 1.1.3 通过。

## [1.1.2] — 2026-12-14

### 新增

- 「版本与更新」那一行在状态后面显示**上次检查时间**（`已是最新 · 上次检查 19:56`，
  英文 `last checked`）。时间取 Host 返回的 `checkedAt`，只在真的检查过之后出现。

### 说明

- 工作区迁移面板此前没有这一行，现在与系统监控一致。

## [1.1.1] — 2026-12-14

### 修复

- **GitHub API 403（匿名配额 60 次/小时用完）导致「检查更新」直接失败**。现在 API 不可用时自动
  降级到 `https://github.com/<repo>/releases/latest` 的 302 重定向：从 `Location` 拿到 tag，
  按命名规则构造 `releases/download/<tag>/<包名>-<版本>.tgz`，再用 HEAD 探一次资产是否存在。
  这条路径**不消耗那 60 次配额**，页面因此能正常显示版本。
- 错误信息带上配额线索：403 时读出 `x-ratelimit-reset`，提示「匿名配额已用完，HH:MMZ 重置」。
- 支持环境变量 `GH_TOKEN` / `GITHUB_TOKEN`：有 token 就以认证请求（5000 次/小时）访问 API，
  仍拿不到才降级。

### 测试

- `tests/update-test.mjs` 从 20 项增到 27 项：403 降级、降级后仍能判新旧、降级构造资产地址、
  两条路都失败时合成一条错误、token 被带上。

## [1.1.0] — 2026-12-14

### 新增

- **版本与在线更新**：页面底部新增一块「版本与更新」，显示当前版本，点「检查更新」比对
  GitHub 最新发行版（10 分钟缓存，不点不发请求），有新版时出现「更新到 v…」按钮。
- Host 三条新路由：`GET /api/{ns}/version`、`GET /api/{ns}/update/check`、
  `POST /api/{ns}/update/apply`。全部经过 composition 的 `connection.requestRejection`，
  `apply` 还要求 `accept: application/json`，普通浏览器导航无法触发安装。
- 更新只走一条窄路：白名单仓库 + 资产名模式 + 固定命令 `dsh plugin add <本地 tgz>`；
  资产地址必须落在本仓库的 `releases/download/` 下，其他主机或别的仓库一律拒装。
  下载到 `$DSH_HOME/{ns}/updates/`，算 SHA-256，安装后返回「需要重启」。
- `tests/update-test.mjs`：20 项离线断言（SemVer 优先级、发行版解析、外来资产拒绝、
  网络失败降级、下载失败不残留）。

### 说明

- 更新不自动替换 `node_modules`：交给 `dsh plugin add`，装完需要重启 Harness 才生效。

## [1.0.0] — 2026-12-14

首次作为独立项目发布（从 cocodux-DSHPurge 主体拆出）。

- Host 半：五条路由（catalog / export / import/inspect / import / import/cancel），
  全部委托给 `engine.js`；JSON body 与单工作区 5 GiB 上限在 HTTP 层就挡住。
- `engine.js`：规划（哪些会话、附件、固定、归档、定时任务进归档）→ 流式导出 →
  暂存 → 索引 → 恢复（补目录、写日志、注册工作区并重挂、恢复固定与归档、内容寻址拷附件、
  重挂会话定时任务、可选恢复项目文件）。跳过依赖与构建目录、符号链接。
- Client 半：左侧栏导出/导入两条流程，带选择、摘要确认、进度与逐语言错误句。
- 测试：49 项离线断言（合成 DSH home + GNU tar 独立复核 + 二次导入验幂等），
  19 项真实 home 只读演练（必须显式 `DSH_HOME`，归档写 `os.tmpdir()`）。
- `package.json` 增加 `dsh.compatibility`（DSH 范围与 `profiles: ["web"]`）与 `repository`，
  去掉 `private`，`tests/` 不进发布包但随仓库分发。
- 自带 en/zh locale、图标、图文详情。
