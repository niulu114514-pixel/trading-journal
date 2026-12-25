<script setup lang="ts">
import { computed } from 'vue'
import {
  darkTheme,
  lightTheme,
  NConfigProvider,
  NDialogProvider,
  NLoadingBarProvider,
  NMessageProvider,
  NNotificationProvider,
  zhCN,
  dateZhCN
} from 'naive-ui'
import { useTheme } from './stores/theme'

const { resolved } = useTheme()

// 与 styles/main.css 中的设计变量保持同一套色板：浅色「暖白纸感」、深色「石墨夜航」。
const palettes = {
  light: {
    primary: '#2f5d8a',
    primaryHover: '#3c6e9e',
    primaryPressed: '#254b70',
    body: '#f3f5f2',
    card: '#ffffff',
    modal: '#ffffff',
    popover: '#ffffff',
    input: '#ffffff',
    border: '#dfe6e1',
    divider: '#e9efea',
    text: '#18231e',
    text2: '#40514a',
    text3: '#6c7c74',
    placeholder: '#8b9a92'
  },
  dark: {
    primary: '#7da9d6',
    primaryHover: '#96bae0',
    primaryPressed: '#648fbc',
    body: '#111417',
    card: '#191d21',
    modal: '#191d21',
    popover: '#1f2328',
    input: '#14181b',
    border: '#2b3238',
    divider: '#23292e',
    text: '#e7ecef',
    text2: '#b6c0c7',
    text3: '#88949d',
    placeholder: '#626e77'
  }
} as const

const themeOverrides = computed(() => {
  const palette = palettes[resolved.value]
  return {
    common: {
      primaryColor: palette.primary,
      primaryColorHover: palette.primaryHover,
      primaryColorPressed: palette.primaryPressed,
      primaryColorSuppl: palette.primary,
      bodyColor: palette.body,
      cardColor: palette.card,
      modalColor: palette.modal,
      popoverColor: palette.popover,
      inputColor: palette.input,
      borderColor: palette.border,
      dividerColor: palette.divider,
      textColorBase: palette.text,
      textColor1: palette.text,
      textColor2: palette.text2,
      textColor3: palette.text3,
      placeholderColor: palette.placeholder,
      fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif',
      borderRadius: '10px',
      borderRadiusSmall: '8px'
    }
  }
})
</script>

<template>
  <n-config-provider
    :theme="resolved === 'dark' ? darkTheme : lightTheme"
    :theme-overrides="themeOverrides"
    :locale="zhCN"
    :date-locale="dateZhCN"
  >
    <n-loading-bar-provider>
      <n-dialog-provider>
        <n-notification-provider>
          <n-message-provider placement="top-right">
            <router-view />
          </n-message-provider>
        </n-notification-provider>
      </n-dialog-provider>
    </n-loading-bar-provider>
  </n-config-provider>
</template>
