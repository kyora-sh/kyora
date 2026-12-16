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

export const CONTROL_TTL_SECONDS = 7200

export interface ControlLink {
  url: string
  id?: string
  expiresAt?: string
}

// whether an answer's share has all that a person needs to use the link and to end it
const complete = (share: DesktopLink["share"] | null): share is NonNullable<DesktopLink["share"]> =>
  share?.control === true && typeof share.id === "string" && /^share_[A-Za-z0-9_-]{16}$/.test(share.id)
  && typeof share.url === "string" && /^https?:\/\/[^\s#]+#kctl_\S+$/.test(share.url)
  && typeof share.expiresAt === "string" && !Number.isNaN(Date.parse(share.expiresAt))

// a link to a desktop with full control: durable where the account has those, else the 60 s sign-in link
export async function controlLink(api: VmsClient, id: string, ttlSeconds = CONTROL_TTL_SECONDS): Promise<ControlLink> {
  try {
    const share = (await api.openDesktop(id, undefined, { share: true, ttlSeconds }) as DesktopLink | null)?.share
    if (!complete(share)) throw new Error(`the server answered with an incomplete control link. If it made one, kyora vms share ${id} --list shows it`)
    return { url: share.url, id: share.id, expiresAt: share.expiresAt }
  } catch (error) {
    if (!(error instanceof ApiError)) throw error
    if (error.status === 400 && error.message.includes("{share: true} to share control")) throw new Error("This kyora server is too old for durable control links. Update it, or sign in yourself with kyora vms desktop.")
    if (error.code !== "control_links_not_enabled") throw error
  }
  const link = await api.openDesktop(id, undefined, { share: true })
  const login = `${link.url}/_kyora/login#`
  if (!link.loginUrl?.startsWith(login) || !/^\S+$/.test(link.loginUrl.slice(login.length))) throw new Error("the sandbox did not return a desktop sign-in link")
  return { url: link.loginUrl }
}
