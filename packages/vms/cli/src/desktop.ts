import { ApiError, finalRefusal, type DesktopLink, type VmsClient } from "./api"
import { openBrowser } from "./login"
import { pause } from "./multipart"
import { note } from "./output"

const NEW_TRIES = 3
const NEW_PAUSE_MS = 2_000

// retry desktop link creation while a freshly booted sandbox's desktop is coming up
export async function newDesktop(api: VmsClient, id: string, signal: AbortSignal): Promise<DesktopLink> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await api.openDesktop(id, signal)
    } catch (error) {
      if (attempt >= NEW_TRIES || signal.aborted || !(error instanceof ApiError) || finalRefusal(error) || (error.status !== 502 && error.status !== 503)) throw error
      await pause(NEW_PAUSE_MS, signal)
    }
  }
}

// open the sign-in link in the browser, or print it when opening is disabled or unavailable
export function showSignIn(link: DesktopLink, open: boolean): void {
  if (!link.loginUrl) return
  if (open && openBrowser(link.loginUrl)) note("opening it in your browser")
  else note(`sign in within 60 s: ${link.loginUrl}`)
}
