import { createRoot } from 'react-dom/client'
import { setGenuiAssetBase } from '@changfenhuang/dsh-genui/embed'
import { setLocale as setGenuiLocale } from '@genui-runtime-locale'
import { App } from './app/App.js'
import { dismissBootSplash } from './app/bootSplash.js'
import { setupTheme } from './app/theme.js'
import { ensureKatex } from './services/markdown/katex.js'
import { initBrowserToken } from './services/browserToken.js'
import { useSettings } from './services/settings.js'
import './services/genui/limits.js'
import './app/theme.css'
import './app/global.css'

initBrowserToken()
ensureKatex()
setupTheme()
setGenuiAssetBase('genui-assets/')
setGenuiLocale(useSettings.getState().locale)
useSettings.subscribe((state, previous) => {
  if (state.locale !== previous.locale) {
    setGenuiLocale(state.locale)
  }
})

createRoot(document.getElementById('root') as HTMLElement).render(<App />)
dismissBootSplash()
