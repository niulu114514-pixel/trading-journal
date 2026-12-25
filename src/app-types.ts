export type Bindings = Env & {
  CONFIG_ENCRYPTION_KEY: string
  SETUP_TOKEN?: string
  REQUEST_DB_SESSION?: D1DatabaseSession
  YAF_MCP_TOKEN?: string
  YAF_MCP_URL?: string
  TWELVE_DATA_API_KEY?: string
  FX_MCP_AUTH?: string
  FX_MCP_URL?: string
  AI_MODEL_PRIMARY?: string
  AI_MODEL_FALLBACK?: string
}

export type Variables = {
  user: { id: number; username: string }
}

export type AppEnv = {
  Bindings: Bindings
  Variables: Variables
}
