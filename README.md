# Trading Journal

部署在 Cloudflare Workers 上的交易日志与复盘系统：记录交易、统计复盘、管理图片，并提供 MCP 接口。数据存 D1，图片存 R2。

线上地址：https://trading.312522.xyz/

## 分支

- `main`：网页版（当前线上版本）。
- `android-app`：原生安卓 App 源码，说明见该分支 README。
- `archive/mindmap-rules`：归档分支，保留已移除的脑图与交易规则功能，不再跟随主线更新；不能直接连接当前线上数据库。

## 功能

- 交易记录：品种、方向、进出场、止损止盈、盈亏、复盘与交易形态；同一天的交易共用一张全天 K 线图。
- 数据看板：胜率、盈亏比、利润因子、收益曲线、盈亏日历、品种表现，可生成只读分享链接，也可下载看板图片。
- 图片库：上传、文件夹、分类、只读分享（可设密码、限时、阅后即焚）。
- 自定义选项：交易类型、市场周期、形态、出场方式、时间级别等。
- 完整备份与恢复：后台快照 D1 与图片，可导出 ZIP 到本地，也可从 ZIP 导入。
- MCP 接口：交易、统计、图片等常用工具，密钥分只读与读写两种权限。

## 技术栈

Vue 3 + TypeScript + Vite、Pinia、Naive UI；Cloudflare Workers + Hono、D1、R2。

## 本地开发

```bash
pnpm install
pnpm db:init:local   # 仅首次创建本地数据库
pnpm dev
```

本地开发前在未提交的 `.dev.vars` 中设置 `CONFIG_ENCRYPTION_KEY` 和 `SETUP_TOKEN`，首次打开用 `SETUP_TOKEN` 创建管理员账户。

测试：`pnpm test` 跑单元 / Worker 测试；`pnpm test:e2e` 跑 Playwright 冒烟测试（首次先执行 `pnpm exec playwright install chromium`）。

## 部署

已有数据库：`pnpm db:migrate` 应用增量迁移后 `pnpm deploy`，不要重新初始化。
全新部署需先创建 D1、R2 并把资源 ID 写入 `wrangler.jsonc`，设置 `CONFIG_ENCRYPTION_KEY`、`SETUP_TOKEN` 两个 Secret，再 `pnpm db:init`（仅空库、仅一次）与 `pnpm deploy`。也可以用 `./deploy.sh` 一键预检、迁移、构建、部署。
