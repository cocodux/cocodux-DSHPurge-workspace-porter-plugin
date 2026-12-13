# 变更记录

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
