# Toonflow fork 踩坑录

## 供应商目录与报价

- 云绘在架名单认广场 `/api/pricing`。即便 `/v1/models` 还能列出某个模型，也可能已经下架，不能凭这个列表恢复模型。
- 乘风渡广场数量和 API 目录数量可能不同。维护中的模型仍能在广场看到，却不会出现在 API 目录里。先查维护状态，别直接补齐差额。
- `onlySd` 默认关。开启后只保留 SD 视频，乘风渡的图片模型也会被过滤。排查图片消失先看这个开关。
- 每次供应商巡检的 brief 都要明确写上「保留图片模型 `gpt-image-2.6-sunburst-s2` 和 `generateImage`」。只更新视频目录时也不能删掉图片能力。
- 2026-12-25 价格消失的根因是 `getPrice` 遇到空提示词就 `return null`。用户选好参数、还没写提示词时就需要看到价格。两家都要保留本地估价，乘风渡图片按 1 积分/张 × 张数计费。
- 乘风渡 `seedance_v2.6` 的 4k 目录价只有 11 积分，远低于 720p 的 500 积分。选用前核对实时报价和扣费，别把异常低价当作承诺。
- 云绘查余额用 `yhbal_` 开头的只读令牌访问 `/api/account/balance`。即便返回 USD，`data.balance` 也直接按元显示，不能除以 500000 或换汇。缺令牌须用中文提醒。
- Key 和令牌只填在软件设置中，绝不进 GitHub、日志或聊天。回归只用模拟请求，发 Issue 前再看一遍日志。

## 桌面与画布

- M8 曾因缺少桌面请求头而返回 403。提交诊断日志到 `/api/desktop/diagnostics` 时必须带 `x-toonflow-desktop: 1`，保留本机同源校验。构建未注入 commit 时如实标未知。
- Command + 滚轮是新增手势，Control + 滚轮继续可用。两键同时按只缩放一次，保留触控板捏合。
- 视频采用纯点播，平时只显示封面。不要让每个视频节点常驻播放器，否则大画布拖动会变慢。
- 缩略图经过缩放，只适合预览。它的尺寸不得写回 `mediaSize`，否则重新打开画布可能改变节点大小。

## 更新与交付

- 供应商更新源和桌面发布的 `baseUrl` 都必须指向 fork `yyh-lwj/Toonflow-app`。桌面更新指向官方源会升回官方版，丢失定制功能。
- workflow 的默认版本号可能滞后。打包时在 GitHub Actions 的 `workflow_dispatch` 输入目标版本覆盖默认值。Mac 走 CircleCI，单独核对环境变量和产物路径。
- 未签名包的应用内更新可能被系统拦截。遇到这种情况，核对 fork 和版本，手动安装对应平台的安装包。
- Mac 热更新（2.0.7 起）：默认走 `macAppUpdater` 下载 tar.zst 原地替换 `.app`，不走 pkg 公证校验；`TOONFLOW_MAC_UPDATER=pkg` 切回旧路径。构建期必须把 externalRuntime 回写进 tar 并重算 checksum/manifest.artifact、ad-hoc 重签，否则热更新装到缺 runtimeInfo 的包。回滚 mv 失败不得删临时应用；启动确认须核对路径+版本+hash 防多副本误确认。
- 自动发版（2.0.7 起）：push tag `vX.Y.Z` 触发 build-installers，tag 必须等于 appVersion.ts；已发布正式 Release 拒绝覆盖重发，要重发先删 Release 或升版本。CircleCI 仅 v* tag 触发作 Mac 备用，不推 Release；其 resource_class 勿写已退役的 macos.m1.medium.gen1。
- 本地克隆是上游基线叠加大量未提交改动。Muse 推送前先与 fork 远程逐文件比对，只挑本次确认的文件，切勿全量提交。节点尺寸改动暂停且未推送，不得顺带推送。
