# Trading Journal

部署在 Cloudflare Workers 上的交易日志与复盘系统：记录交易、统计复盘、管理图片，并提供 MCP 接口。数据存 D1，图片存 R2。

线上地址：https://trading.312522.xyz/

## 分支

- `main`：网页版（当前线上版本）。
- `android-app`：原生安卓 App 源码，说明见该分支 README。
- `archive/mindmap-rules`：归档分支，保留已移除的脑图与交易规则功能，不再跟随主线更新；不能直接连接当前线上数据库。

## 功能

- 交易记录：品种、方向、精确到秒的开/平仓时间、止损止盈、盈亏、错误标签（`mistake_tags`）、复盘与交易形态；同一天的交易可关联多张 K 线图（支持手动多选上传）。
- 程序绘制买卖点复盘图（「自动获取K线」）：从 FX MCP 拉取行情在本地 Canvas 画出 2880px 超清大图，默认全天完整走势（可切放大交易时段），自动把 MT5 墙钟按冬令时 +6h / 夏令时 +5h 对齐到北京时间（可切「不偏移」），并从 `review` 备注解析秒级开平仓时间；图上用多空三角与持仓连线标记，配防重叠序号圆徽标（实心=精确价位、空心=基差贴边），图下方附当日逐笔明细表（序号、方向、北京时间开平、入出价、手数、盈亏、持仓时长）。K 线原始数据不落 D1，确认后只把 PNG 存到图床并关联；纪律复盘的 AI 行情指标也按同一时区规则对齐计算。
- TradingView 独立行情（与程序复盘图分离）：日志页当日 K 线卡片和交易详情内均提供「TradingView 在线行情」入口，点击直接在新标签页打开 TradingView 当天开盘行情链接（带 `symbol`/`interval`/`date` 参数，`date` 传当天开盘时刻：黄金/外汇按 MT5 日界北京冬令时 06:00/夏令时 05:00，美股指数按美股开盘北京夏令时 21:30/冬令时 22:30；品种默认 OANDA 报价），点击时自动把开盘日期时间复制到剪贴板（若 TV 未自动定位，可在 TV 按 Alt+G 粘贴回车直达），项目内不内嵌任何 TV 在线图表。
- 数据看板：胜率、盈亏比、利润因子、收益曲线、盈亏日历、品种表现，可生成只读分享链接（手机端半屏原地弹详情），也可下载看板图片。
- 纪律复盘：独立「纪律」页。用 Cloudflare Workers AI（主 `@cf/meta/llama-3.3-70b-instruct-fp8-fast`，失败自动降级）分析当天全部交易，并通过 FX MCP（`https://fx.312522.xyz/mcp`）临时拉取当天及前两天 1 分钟 K 线（K 线只在内存使用，不落库）；支持逐笔指正日历、交易详情内逐笔指正、历史错误档案、近期最严重错误、AI 记忆库与历史补标，以及 YAF 笔记上传与点击标题直达 `#交易日志/纪律复盘` 标签页。笔记/行情状态为实时真实连接检测。
- 纪律设置与 AI 用量：在「设置 → 纪律复盘」可查看 Workers AI 免费额度（10,000 Neurons/天，UTC 00:00 重置）的实际 token 消耗与 Neurons 估算、近 7 天趋势，并可独立开关 AI 日评、单笔立即分析、自动上传笔记与页面各模块。交易详情的 AI 逐笔指正卡片提供「立即分析」按钮，只针对当前一笔交易调用 AI（约几秒出结果），结果合并进当天复盘记录而不改动 YAF 笔记。
- 图片库：上传、文件夹、分类、只读分享（可设密码、限时、阅后即焚）。
- 自定义选项：交易类型、市场周期、形态、出场方式、时间级别等。
- 完整备份与恢复：后台快照 D1（含交易、纪律复盘 `discipline_reviews`、AI 记忆 `discipline_memories` 等全部业务表）与图片，可导出 ZIP 到本地，也可从 ZIP 导入。
- MCP 接口（v2.9.0，共 13 个工具）：交易增删改查（含秒级时间、平仓时间与 `mistake_tags`）、统计、复盘洞察、图片（`upload_chart_image` 默认覆盖当日关联、传 `append: true` 追加多张），以及纪律复盘只读工具 `get_discipline_review`（按日查看 AI 复盘与逐笔指正）和 `get_discipline_overview`（错误档案、近期最严重错误与 AI 记忆库，用于降温自检）。密钥分只读（read）与读写（write）两种权限。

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

纪律复盘相关配置（均通过 `wrangler secret put` 设置，不进仓库）：

- `YAF_MCP_TOKEN`：YAF 笔记 MCP Token（`https://yaf.benttey.de5.net/mcp`），需具备 `memos:read` 与 `memos:write` 权限，用于上传复盘笔记、重新分析时先传新版再删旧版（`delete_memo` 替换旧笔记）与真实连通检测；可选 `YAF_MCP_URL` 覆盖默认地址。
- `FX_MCP_AUTH`：FX 行情 MCP 的 Authorization 头（如 `Basic ...`），用于拉取 1 分钟 K 线与行情真实连通检测；可选 `FX_MCP_URL` 覆盖默认地址。
- Workers AI：`wrangler.jsonc` 已配置 `ai: { "binding": "AI" }`；可选 `AI_MODEL_PRIMARY` / `AI_MODEL_FALLBACK` 环境变量覆盖默认模型。
