import { computed, ref, watchEffect } from 'vue'

export type ThemeMode = 'system' | 'light' | 'dark'
export type ResolvedTheme = 'light' | 'dark'

export const THEME_STORAGE_KEY = 'trading-journal:theme'

const media =
  typeof window !== 'undefined' && window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)') : null

function readStoredMode(): ThemeMode {
  try {
    const value = localStorage.getItem(THEME_STORAGE_KEY)
    return value === 'light' || value === 'dark' || value === 'system' ? value : 'system'
  } catch {
    return 'system'
  }
}

const mode = ref<ThemeMode>(readStoredMode())
const systemDark = ref(Boolean(media?.matches))

function syncSystem() {
  systemDark.value = Boolean(media?.matches)
}

const resolved = computed<ResolvedTheme>(() =>
  mode.value === 'system' ? (systemDark.value ? 'dark' : 'light') : mode.value
)

function applyTheme(theme: ResolvedTheme) {
  if (typeof document === 'undefined') return
  document.documentElement.dataset.theme = theme
  document.documentElement.style.colorScheme = theme
  const meta = document.querySelector('meta[name="theme-color"]')
  if (meta) meta.setAttribute('content', theme === 'dark' ? '#111417' : '#f3f5f2')
}

watchEffect(() => applyTheme(resolved.value))

if (media) {
  if (typeof media.addEventListener === 'function') media.addEventListener('change', syncSystem)
  else if (typeof media.addListener === 'function') media.addListener(syncSystem)
}

export function useTheme() {
  function setMode(next: ThemeMode) {
    mode.value = next
    try {
      localStorage.setItem(THEME_STORAGE_KEY, next)
    } catch {
      /* 禁用存储时仅在当前会话生效。 */
    }
  }
  function toggle() {
    setMode(resolved.value === 'dark' ? 'light' : 'dark')
  }
  return { mode, resolved, setMode, toggle }
}

export const themeMode = mode
export const resolvedTheme = resolved
