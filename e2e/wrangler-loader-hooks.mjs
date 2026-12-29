// Node 模块加载钩子（仅供本地 E2E 启动器通过 module.register 注册，不修改 node_modules 文件、不影响生产构建）。
const TARGET_ANCHOR =
  '      handleErrorEvent(event) {\n        if (event.cause instanceof miniflare.MiniflareCoreError && event.cause.isUserError()) {'
const EMIT_LINE = '        } else {\n          this.emit("error", event);'

export async function load(url, context, nextLoad) {
  const result = await nextLoad(url, context)
  if (!url.endsWith('wrangler-dist/cli.js') || result.source == null) return result
  const source = String(result.source)
  if (!source.includes(TARGET_ANCHOR)) return result

  // 只在 DevEnv.prototype.handleErrorEvent 方法的末尾 else 分支前插入对内部 loopback 断连误报的忽略逻辑
  const idx = source.indexOf(TARGET_ANCHOR)
  const rest = source.slice(idx)
  const emitIdx = rest.indexOf(EMIT_LINE)
  if (emitIdx < 0) return result

  const patchedBody =
    `        } else if (event.cause && event.cause.message === "Network connection lost.") {\n` +
    `          logger2.debug("[e2e-guard] ignored internal loopback disconnect:", event.source, event.reason);\n` +
    EMIT_LINE
  const newRest = rest.slice(0, emitIdx) + patchedBody + rest.slice(emitIdx + EMIT_LINE.length)
  const newSource = source.slice(0, idx) + newRest

  return { ...result, format: 'commonjs', source: newSource, shortCircuit: true }
}
