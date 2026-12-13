# dsh-workspace-porter

把整个 DeepSeek Harness 工作区连同**记忆**一起搬走：会话日志、附件、固定、归档、
指向会话的定时任务、可选的工作目录文件，全部装进一个 `.tar.gz`，在另一台机器上导回去。

左侧栏入口，两条流程：

- **导出** —— 勾选工作区（全部或几个）、选择是否带附件与项目文件，Host 流式产出归档；
- **导入** —— 上传归档 → 读取索引 → 勾选要恢复的工作区 → 确认摘要 → 应用。

![preview](docs/preview.svg)

## 安装

需要 **DSH ≥ 0.2.2**、**Node ≥ 22.19**、**web profile**、系统里有 `tar`（`zstd` 用于读会话日志）。

```bash
# 方式一：本仓目录
dsh plugin --profile web add link:$PWD

# 方式二：Release 里的 tgz
dsh plugin --profile web add ./dsh-workspace-porter-1.0.0.tgz

# 方式三：界面 —— Plugins → Add plugin → 选这个目录
```

然后登记 bundle 名（只装包不登记不会激活）：

```bash
node -e '
  const { readFileSync, writeFileSync } = require("node:fs")
  const file = process.env.DSH_HOME + "/profiles/web/package.json"
  const doc = JSON.parse(readFileSync(file, "utf8"))
  doc.dsh ??= {}; doc.dsh.profile ??= {}
  const list = doc.dsh.profile.bundles ??= []
  if (!list.includes("dsh-workspace-porter")) list.push("dsh-workspace-porter")
  writeFileSync(file, JSON.stringify(doc, null, 2) + "\n")
'
```

重启 Harness，刷新页面，侧栏出现「工作区迁移」。

## 版本与在线更新

装好之后，页面底部有一块「版本与更新」：

| 能力 | 说明 |
|---|---|
| 看当前版本 | 直接读 `package.json`，页面显示 `v1.1.0` 这样的标签 |
| 检查更新 | 点一次才请求 `https://api.github.com/repos/cocodux/cocodux-DSHPurge-workspace-porter-plugin/releases/latest`，结果缓存 10 分钟 |
| 一键更新 | 有新版时出现按钮：下载该发行版的 tgz → `dsh plugin add <本地 tgz>` → 提示重启 |

**更新完必须重启 Harness**。替换已安装的包不会加载新的模块代际，页面刷新只是换前端。

装更新的约束（都在 Host 里硬校验，不是提示）：

- 只认 `cocodux/cocodux-DSHPurge-workspace-porter-plugin` 这一个仓库的发行版；
- 资产名必须匹配 `dsh-workspace-porter-<x.y.z>.tgz`；
- 资产地址必须是 `https://github.com/dsh-workspace-porter/releases/download/…`，别的域名或别的仓库一律拒装；
- 安装只跑一条固定命令，不拼 shell，不碰 profile 文件。

**API 限额怎么办**：GitHub 匿名 API 只有 60 次/小时。用完时插件自动改用
`https://github.com/<repo>/releases/latest` 的 302 重定向（不占配额）确定版本，再按命名规则构造
资产地址探测。想走认证额度（5000 次/小时），把 `GH_TOKEN` 放进 Host 环境即可。

页面之外也能更新：

```bash
dsh plugin --profile web add https://github.com/cocodux/cocodux-DSHPurge-workspace-porter-plugin/releases/latest/download/dsh-workspace-porter-<version>.tgz
```

## 兼容性

| 项 | 值 |
|---|---|
| DSH | `>=0.2.2-rc.1 <0.3.0`（`package.json` 的 `dsh.compatibility`） |
| profile | `web`（`dsh.client.platform: "web"`） |
| Node | `>=22.19.0` |
| 第三方依赖 | 无（`node:fs` / `node:zlib` / `node:stream/promises` / `node:crypto`） |

**在别的 DSH 上要注意的**：

- **它自己要找 DSH home**：`index.js` 里是 `process.env.DSH_HOME || ~/.dsh`。
  宿主的 home 不是默认 `~/.dsh`、又没在进程环境里导出 `DSH_HOME` 时，会读错目录。
  这一点在页面里可以直接看出来（catalog 返回 `homeDirectory`），排障先看它。
- 侧栏入口挂在标准槽位 `sidebar.panellist` + `main` 上，TUI / desktop profile 里不会出现；
- Host 半 `inject: ['webServer']`，没有 web server 服务的 profile 里不激活；
- 归档格式只依赖会话日志的文件名规则（`sessions/<projectKey>/<sessionId>/session.v<n>.jsonl.zstd`），
  换 DSH 版本时若格式代际变化，导入会以 `newerFormat` / `badFormat` 明确拒绝，不会写坏数据。

## 归档里有什么

| 部分 | 内容 |
|---|---|
| `manifest.json` | 归档索引：工作区、会话、固定、归档、定时任务、体积 |
| `sessions/<dir>/<file>` | 每个会话日志的每个格式代际，逐字节，含被导出会话的子会话 |
| `attachments/<store>/<xx>/<id>` | 内容寻址附件：规范化图片、普通文件、显示名别名 |
| `files/<workspaceId>/…` | 工作目录文件，仅在你勾选时 |

指向已导出会话的定时任务随 manifest 走（它们是唯一存在会话日志之外的会话状态）。
新建会话的定时任务只记录、不恢复——目的地会话是另一个。

依赖与构建目录（`node_modules`、`.git`、`dist`、`build`、`.venv`、`__pycache__`、`target`…）
与符号链接在可选文件部分被跳过。

## 导入做了什么

1. 补建缺失的工作区目录（`mkdir -p`）；
2. 把会话日志写回会话存储在原来的项目目录下；
3. 注册工作区并重挂每个会话（子会话保留日志但不进工作区列表，与源机一致）；
4. 恢复固定与归档；
5. 内容寻址拷回附件（从不覆盖）；
6. 重挂指向已恢复会话的定时任务，时间已过的跳过；
7. 可选恢复工作目录文件，除非勾选「覆盖已有文件」，磁盘上已有的不覆盖。

会话 id 已存在的，原样保留并只重挂。恢复失败会保留暂存，可直接重试而不必重新上传。

## 限额与错误

- 单工作区 **5 GiB**；上传上限是它的八倍，留出多个工作区的余量。
- 归档里的绝对路径按记录恢复；工作区目录消失时创建，不静默搬家。
- 闲置一天的暂存上传会被清掉。

每条路由答 `{ error, code }`，页面把 `code` 翻成一句话，Host 的原文留在记录里：
`tooLarge`、`notADirectory`、`targetMissing`、`noManifest`、`badFormat`、`newerFormat`、
`notAnArchive`、`notStaged`、`noSelection`、`badPath`、`storageMissing`。

## 路由

| 路由 | 用途 |
|---|---|
| `GET /api/workspace-porter/catalog` | 工作区列表与实时占用（含 `homeDirectory`） |
| `GET /api/workspace-porter/export?ids=…&files=1` | 流式导出归档 |
| `POST /api/workspace-porter/import/inspect` | 暂存上传并读索引 |
| `POST /api/workspace-porter/import` | 恢复选中的工作区 |
| `POST /api/workspace-porter/import/cancel` | 丢弃暂存上传 |

全部经过 composition 的 `connection.requestRejection`，要求浏览器 cookie，跨站调用被拒。

## 测试

```bash
npm test                                   # 49 项离线断言（合成 DSH home，GNU tar 复核）
DSH_HOME="$HOME/.dsh" npm run test:real     # 对真实 home 的只读演练，19 项
```

`porter-real.mjs` 必须显式传 `DSH_HOME`，全程只读，归档写到 `os.tmpdir()`。

## 文件

| 文件 | 角色 |
|---|---|
| `index.js` | Host 半：五条路由，全部委托给引擎，自己做 HTTP 与上限 |
| `engine.js` | 纯逻辑：规划、导出、暂存、索引、恢复（可脱离 DSH 进程被测试直接驱动） |
| `client.js` | Client 半：导出/导入两条流程 |
| `cordis.patch.yml` | 往启动栈里插 `workspace-porter` 行 |
| `docs/` | 详情文档与特性图 |

## 许可

MIT，见 [LICENSE](LICENSE)。
