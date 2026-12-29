import type { CapacitorConfig } from '@capacitor/cli'

// App de celular da Áion Edu: as telas são as mesmas do site, guardadas dentro do app.
const config: CapacitorConfig = {
  appId: 'br.com.aion.edu',
  appName: 'Áion Edu',
  webDir: 'dist',
  backgroundColor: '#00695F',
  ios: { contentInset: 'never', scheme: 'Aion Edu' },
  android: { allowMixedContent: false },
  plugins: {
    SplashScreen: { launchShowDuration: 1200, launchAutoHide: true, backgroundColor: '#00695F', showSpinner: false },
  },
}

export default config
