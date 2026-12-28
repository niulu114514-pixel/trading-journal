export interface TradeDetailData {
  id: number
  symbol: string
  code?: string | null
  direction: string
  lots: number
  entry_time: string
  exit_time?: string | null
  hold_seconds?: number | null
  entry_price?: number | null
  exit_price?: number | null
  timeframe?: string | null
  trade_type?: string | null
  market_cycle?: string | null
  patterns?: string | null
  exit_type?: string | null
  return_amount?: number | null
  risk_reward_ratio?: number | null
  effective_rr?: number | null
  result?: string | null
  trade_logic?: string | null
  review?: string | null
  daily_chart_image?: string | null
  daily_chart_count?: number
  daily_chart_images?: Array<{ id?: number; image_url?: string; label?: string | null } | string> | null
}
