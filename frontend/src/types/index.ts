export interface Trade {
  id: number
  symbol: string
  code?: string | null
  entry_time: string
  exit_time?: string | null
  lots: number
  entry_price?: number | null
  exit_price?: number | null
  direction: '多' | '空'
  timeframe: string
  trade_type?: string | null
  market_cycle?: string | null
  patterns?: string | null
  trade_logic?: string | null
  exit_type?: string | null
  return_amount?: number | null
  risk_reward_ratio?: number | null
  effective_rr?: number | null
  result?: '胜' | '败' | '平' | null
  review?: string | null
  daily_chart_id?: number | null
  daily_chart_image?: string | null
  daily_chart_count?: number
  created_at: string
  updated_at: string
}

export interface Setting {
  id: number
  category: string
  label: string
  value: string
  color?: string | null
  sort_order: number
  is_active: number | boolean
}

export interface StoredImage {
  id: number
  storage_type: 'r2' | 'tg'
  storage_key: string
  filename?: string | null
  mime_type?: string | null
  size_bytes?: number | null
  caption?: string | null
  trade_id?: number | null
  public_id?: string | null
  url: string
  public_url?: string
  created_at: string
}
