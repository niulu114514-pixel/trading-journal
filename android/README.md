# 交易日志安卓版

原生 Kotlin / Jetpack Compose App，位于 `android-app` 分支的 `android/` 目录。

- 手机：底部导航；平板（宽度 ≥840dp）：侧边导航、看板四列、交易列表+详情双栏、图片四列。
- 仅打包 arm64-v8a，固定签名（keystore 在仓库 Secrets，本地备份勿丢失，否则无法覆盖升级）。
- 对接 https://trading.312522.xyz/ API，登录密码在 App 内输入，不硬编码。
- 功能：数据看板/收益曲线/品种表现、交易列表/详情/新增/编辑、图片库。
- CI：`.github/workflows/android.yml` 构建并发布 Release（中文描述）。
