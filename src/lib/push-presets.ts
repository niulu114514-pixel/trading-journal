/**
 * 推送渠道平台预设与事件定义（前后端共享同一份，保证模板和文案一致）。
 */

export type PushEventType = 'reminder' | 'review' | 'backup' | 'task_failed'
export type PushBodyType = 'json' | 'form' | 'text'
export type PushHttpMethod = 'POST' | 'GET' | 'PUT'

export interface PushEventOption {
  value: PushEventType
  label: string
  description: string
}

export const PUSH_EVENT_OPTIONS: PushEventOption[] = [
  { value: 'reminder', label: '定时提醒', description: '「定时任务与提醒」中的提醒任务到点触发时推送' },
  { value: 'review', label: 'AI 复盘完成', description: '手动或定时 AI 日评成功生成后推送评级与明日规则' },
  { value: 'backup', label: '定时备份结果', description: '定时备份成功完成时推送备份行数与校验结果' },
  { value: 'task_failed', label: '任务失败告警', description: '定时备份 / AI 复盘 / 定时任务执行失败时立即告警' }
]

export const PUSH_EVENT_VALUES = PUSH_EVENT_OPTIONS.map((e) => e.value) as PushEventType[]

export interface PushHeaderItem {
  key: string
  value: string
}

export interface PushChannelConfig {
  id: string
  name: string
  enabled: boolean
  url: string
  method: PushHttpMethod
  body_type: PushBodyType
  headers: PushHeaderItem[]
  body_template: string
  timeout_ms: number
  events: PushEventType[]
  preset: string
  created_at: string
  updated_at: string
}

export interface PushPreset {
  key: string
  label: string
  hint: string
  url: string
  url_placeholder: string
  method: PushHttpMethod
  body_type: PushBodyType
  headers: PushHeaderItem[]
  body_template: string
}

export const PUSH_TEMPLATE_PRESETS: PushPreset[] = [
  {
    key: 'generic_json',
    label: '通用 JSON',
    hint: '标准 JSON POST，包含标题、正文、纯文本、级别、事件与时间字段，适合自建服务 / n8n / Node-RED。',
    url: '',
    url_placeholder: 'https://your-server.com/api/webhook（或 http://IP:端口/hook）',
    method: 'POST',
    body_type: 'json',
    headers: [{ key: 'Content-Type', value: 'application/json' }],
    body_template:
      '{"title":"{{title}}","body":"{{body}}","text":"{{text}}","level":"{{level}}","event":"{{event}}","time":"{{time}}","source":"trading-journal"}'
  },
  {
    key: 'wecom',
    label: '企业微信',
    hint: '企业微信群机器人：在群聊「… → 群机器人 → 添加」复制 Webhook 地址填入下方 URL。',
    url: 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=',
    url_placeholder: 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=你的KEY',
    method: 'POST',
    body_type: 'json',
    headers: [{ key: 'Content-Type', value: 'application/json' }],
    body_template: '{"msgtype":"text","text":{"content":"{{text}}"}}'
  },
  {
    key: 'dingtalk',
    label: '钉钉',
    hint: '钉钉群自定义机器人（安全设置若选「自定义关键词」，建议关键词填「交易」或「复盘」）。',
    url: 'https://oapi.dingtalk.com/robot/send?access_token=',
    url_placeholder: 'https://oapi.dingtalk.com/robot/send?access_token=你的TOKEN',
    method: 'POST',
    body_type: 'json',
    headers: [{ key: 'Content-Type', value: 'application/json' }],
    body_template: '{"msgtype":"text","text":{"content":"{{text}}"}}'
  },
  {
    key: 'feishu',
    label: '飞书',
    hint: '飞书群自定义机器人 Webhook 地址（若开启签名校验，可在 Headers 中加自定义头或关闭签名校验）。',
    url: 'https://open.feishu.cn/open-apis/bot/v2/hook/',
    url_placeholder: 'https://open.feishu.cn/open-apis/bot/v2/hook/你的TOKEN',
    method: 'POST',
    body_type: 'json',
    headers: [{ key: 'Content-Type', value: 'application/json' }],
    body_template: '{"msg_type":"text","content":{"text":"{{text}}"}}'
  },
  {
    key: 'bark',
    label: 'Bark',
    hint: 'iOS Bark 推送：URL 末尾填你的 Bark Key，下方默认 POST JSON；也可切换 GET 方法用 URL 变量推送。',
    url: 'https://api.day.app/',
    url_placeholder: 'https://api.day.app/你的BarkKey',
    method: 'POST',
    body_type: 'json',
    headers: [{ key: 'Content-Type', value: 'application/json' }],
    body_template: '{"title":"{{title}}","body":"{{body}}"}'
  },
  {
    key: 'serverchan',
    label: 'Server酱',
    hint: 'Server酱 Turbo 版：把 URL 中的 SendKey 换成你的 SendKey，使用表单格式自动发送微信服务通知。',
    url: 'https://sctapi.ftqq.com/SendKey.send',
    url_placeholder: 'https://sctapi.ftqq.com/你的SendKey.send',
    method: 'POST',
    body_type: 'form',
    headers: [{ key: 'Content-Type', value: 'application/x-www-form-urlencoded' }],
    body_template: 'title={{title}}&desp={{body}}'
  },
  {
    key: 'pushplus',
    label: 'PushPlus',
    hint: 'PushPlus 微信公众号推送：把 Body 里的「填写你的token」替换为你的 token。',
    url: 'https://www.pushplus.plus/send',
    url_placeholder: 'https://www.pushplus.plus/send',
    method: 'POST',
    body_type: 'json',
    headers: [{ key: 'Content-Type', value: 'application/json' }],
    body_template: '{"token":"填写你的token","title":"{{title}}","content":"{{body}}"}'
  },
  {
    key: 'ntfy',
    label: 'ntfy',
    hint: 'ntfy 开源推送：URL 末尾填你的主题名，正文走 text/plain，标题放在 Title 请求头里。',
    url: 'https://ntfy.sh/',
    url_placeholder: 'https://ntfy.sh/你的主题名',
    method: 'POST',
    body_type: 'text',
    headers: [
      { key: 'Content-Type', value: 'text/plain; charset=utf-8' },
      { key: 'Title', value: '{{title}}' },
      { key: 'Tags', value: 'bell' }
    ],
    body_template: '{{body}}'
  },
  {
    key: 'telegram',
    label: 'Telegram',
    hint: 'Telegram Bot 直连推送：URL 里替换 BotToken，Body 里替换 Chat ID（聊天 ID 数字）。',
    url: 'https://api.telegram.org/botBotToken/sendMessage',
    url_placeholder: 'https://api.telegram.org/bot你的BotToken/sendMessage',
    method: 'POST',
    body_type: 'json',
    headers: [{ key: 'Content-Type', value: 'application/json' }],
    body_template: '{"chat_id":"填写ChatID","text":"{{text}}"}'
  },
  {
    key: 'discord',
    label: 'Discord',
    hint: 'Discord 频道 Webhook：直接粘贴频道「编辑频道 → 整合 → Webhook」生成的链接。',
    url: '',
    url_placeholder: 'https://discord.com/api/webhooks/...',
    method: 'POST',
    body_type: 'json',
    headers: [{ key: 'Content-Type', value: 'application/json' }],
    body_template: '{"content":"{{text}}"}'
  },
  {
    key: 'slack',
    label: 'Slack',
    hint: 'Slack Incoming Webhook：粘贴你的 Incoming Webhook URL。',
    url: '',
    url_placeholder: 'https://hooks.slack.com/services/...',
    method: 'POST',
    body_type: 'json',
    headers: [{ key: 'Content-Type', value: 'application/json' }],
    body_template: '{"text":"{{text}}"}'
  },
  {
    key: 'text_post',
    label: '纯文本 POST',
    hint: '直接以 text/plain 发送完整文本，适合自建脚本 / 树莓派 / Home Assistant 简单接收。',
    url: '',
    url_placeholder: 'http://192.168.1.50:8080/notify',
    method: 'POST',
    body_type: 'text',
    headers: [{ key: 'Content-Type', value: 'text/plain; charset=utf-8' }],
    body_template: '{{text}}'
  }
]

export const PUSH_TEMPLATE_VARIABLES: Array<{ token: string; label: string }> = [
  { token: '{{title}}', label: '标题' },
  { token: '{{body}}', label: '正文' },
  { token: '{{text}}', label: '标题+正文' },
  { token: '{{level}}', label: '级别' },
  { token: '{{event}}', label: '事件' },
  { token: '{{time}}', label: '时间' },
  { token: '{{date}}', label: '日期' }
]

export function getPushPreset(key: string): PushPreset {
  return PUSH_TEMPLATE_PRESETS.find((p) => p.key === key) || PUSH_TEMPLATE_PRESETS[0]
}
