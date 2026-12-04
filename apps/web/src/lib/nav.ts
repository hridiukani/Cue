/** The signed-in app's top navigation. */
export const NAV_LINKS = [
  { href: '/playbooks', label: 'Playbooks' },
  { href: '/calls', label: 'Calls' },
  { href: '/latency', label: 'Latency' },
] as const;

/** Only when live microphone mode is on (local development): see docs/live-mic.md. */
export const LIVE_NAV_LINK = { href: '/live', label: 'Live mic' } as const;

/** The nav links to show; the live link only when CUE_LIVE_MIC is on. */
export function navLinks(liveMic: boolean): readonly { href: string; label: string }[] {
  return liveMic ? [...NAV_LINKS, LIVE_NAV_LINK] : NAV_LINKS;
}

/** A nav link is active on its own page and every page under it (/calls/123 → Calls). */
export function isNavActive(pathname: string, href: string): boolean {
  return pathname === href || pathname.startsWith(`${href}/`);
}
