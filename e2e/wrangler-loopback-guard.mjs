// 仅供本地 E2E 启动脚本通过 node --import 注入，注册源码加载钩子（不提前 require wrangler，避免干扰 CLI 入口判断）。
import { register } from 'node:module'

register('./wrangler-loader-hooks.mjs', import.meta.url)
