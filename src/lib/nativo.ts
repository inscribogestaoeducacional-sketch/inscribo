import { Capacitor } from '@capacitor/core'

// Recursos do app instalado pela loja (Android e iPhone). No navegador nada disso roda.
export const ehApp = () => Capacitor.isNativePlatform()

export async function iniciarApp() {
  if (!ehApp()) return
  document.documentElement.classList.add('app-nativo')
  const [{ StatusBar, Style }, { SplashScreen }, { App }] = await Promise.all([
    import('@capacitor/status-bar'), import('@capacitor/splash-screen'), import('@capacitor/app'),
  ])
  try { await StatusBar.setStyle({ style: Style.Dark }); await StatusBar.setBackgroundColor({ color: '#00695F' }) } catch { /* iPhone não troca a cor */ }
  // Botão voltar do Android: volta uma tela; na primeira tela, fecha o app.
  App.addListener('backButton', ({ canGoBack }) => { if (canGoBack) history.back(); else App.exitApp() })
  import('./pushNativo').then(m => m.iniciarAvisosApp())
  setTimeout(() => SplashScreen.hide(), 300)
}
