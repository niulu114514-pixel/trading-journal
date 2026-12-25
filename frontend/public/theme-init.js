;(function () {
  try {
    var saved = localStorage.getItem('trading-journal:theme')
    var dark = saved === 'dark' || (saved !== 'light' && window.matchMedia('(prefers-color-scheme: dark)').matches)
    document.documentElement.dataset.theme = dark ? 'dark' : 'light'
    document.documentElement.style.colorScheme = dark ? 'dark' : 'light'
    var meta = document.querySelector('meta[name="theme-color"]')
    if (meta) meta.setAttribute('content', dark ? '#111417' : '#f3f5f2')
  } catch (error) {
    /* 存储不可用时保持默认主题。 */
  }
})()
