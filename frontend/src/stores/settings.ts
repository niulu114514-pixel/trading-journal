import { defineStore } from 'pinia'
import { ref } from 'vue'
import { api } from '../services/api'
import type { Setting } from '../types'

export const useSettingsStore = defineStore('settings', () => {
  const groups = ref<Record<string, Setting[]>>({})
  const loaded = ref(false)

  async function load(force = false) {
    if (loaded.value && !force) return
    groups.value = await api.get<Record<string, Setting[]>>('/settings/all')
    loaded.value = true
  }

  return { groups, loaded, load }
})
