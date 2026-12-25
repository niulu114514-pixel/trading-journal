# Trading Journal 安卓 App

Trading Journal 的原生安卓客户端，源码在本分支 `android/` 目录。数据来自线上服务 https://trading.312522.xyz/ ，与网页版共用同一套账号与数据。

## 下载

到 [Releases](https://github.com/niulu114514-pixel/trading-journal/releases) 下载最新 `trading-journal-android-arm64.apk` 安装。仅支持 arm64 设备（绝大多数近几年手机和平板）。

## 功能

- 密码登录：App 内输入站点访问密码，会话保存在本机。
- 数据看板：核心指标、收益曲线、品种表现。
- 交易：列表、详情、新增、编辑。
- 图片库：浏览线上图片。

## 手机与平板

- 手机：底部导航，单栏布局。
- 平板（宽度 ≥840dp）：侧边导航，看板多列，交易列表与详情双栏，图片多列。

## 技术

Kotlin + Jetpack Compose 原生开发，非 WebView 套壳。仅打包 arm64-v8a，固定签名，后续版本可直接覆盖升级。

## 构建

用 Android Studio 打开 `android/` 目录构建，或在该目录运行 Gradle 的 assembleRelease。正式签名密钥通过仓库 Secrets 注入 CI，不在源码中。

## 说明

- 网页版源码与部署说明在 `main` 分支。
- App 只是客户端，交易数据、图片与备份都在服务端（Cloudflare），换设备登录即可看到同一份数据。
