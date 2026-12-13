# 变更记录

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
