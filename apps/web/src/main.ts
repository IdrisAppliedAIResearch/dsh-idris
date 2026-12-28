/** Browser entry for the Web client. */
import '@deepseek-ai/dsh-client-ui-theme/brand-font.css'
import { AppWebEntry, applyIndexInjections } from '@deepseek-ai/dsh-client-web'

/**
 * How long, in milliseconds, the bare browser surface holds its connection
 * to the serve after the document has painted. A home-screen Safari launch
 * shows the boot canvas (the host-injected boot style colors it before
 * first paint) while the browser chrome settles; the hold gives the
 * toolbar time to take the page's dark color scheme before the client
 * bundles and the live stream arrive, so the dark page and dark chrome do
 * not race on first paint.
 */
const BROWSER_BOOT_DELAY_MS = 1000

interface DesktopBootGlobal {
  dshDesktopBoot?: {
    failed(message: string): Promise<void>
    ready(): Promise<{ injections: Parameters<typeof applyIndexInjections>[0]; streamBaseUrl: string }>
  }
}
const desktop = (globalThis as DesktopBootGlobal).dshDesktopBoot
const reportFailure = (reason: unknown): void => {
  if (desktop === undefined) throw reason
  void desktop.failed(reason instanceof Error ? reason.message : String(reason)).catch(console.error)
}

try {
  const el = document.getElementById('root')
  if (el === null) throw new Error('web app: missing #root')
  const entry = new AppWebEntry(el)
  if (desktop !== undefined) {
    const gate = (globalThis as { __DSH_BOOT_READY__?: PromiseWithResolvers<void> }).__DSH_BOOT_READY__
    if (gate === undefined) throw new Error('desktop web: boot readiness is missing')
    void desktop.ready().then(async ({ injections, streamBaseUrl }) => {
      const transport = globalThis as { __DSH_TRANSPORT__?: { ownsHost: boolean; streamBaseUrl: string } }
      transport.__DSH_TRANSPORT__ = { ownsHost: true, streamBaseUrl }
      await applyIndexInjections(injections, src => new Promise<void>((resolve, reject) => {
        const script = document.createElement('script')
        script.src = src
        script.onload = () => { resolve() }
        script.onerror = () => { reject(new Error(`desktop web: failed to load ${src}`)) }
        document.head.append(script)
      }))
      gate.resolve()
    }).catch((error: unknown) => { gate.reject(error) })
  }
  if (desktop === undefined) {
    // The hold: the boot page (dark canvas, spinner) paints with the
    // document, and only BROWSER_BOOT_DELAY_MS later does the client start
    // loading its bundles and opening its live connection to the serve.
    void new Promise<void>(resolve => setTimeout(resolve, BROWSER_BOOT_DELAY_MS)).then(() => entry.run())
  } else {
    void entry.run(reportFailure)
  }
} catch (reason) {
  reportFailure(reason)
}
