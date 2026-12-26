// What is typed in the browser panel's address bar (or given by a harness), as an address: shared by the window
// and the main process.

const LOCAL = /^(localhost|127\.0\.0\.1|\[::1\]|0\.0\.0\.0)(:\d+)?([/?#]|$)/i;
const DOMAIN = /^[\w-]+(\.[\w-]+)+(:\d+)?([/?#]\S*)?$/;

/** What is typed reads as an address (else it is searched). */
export function isAddress(input: string): boolean {
  const t = input.trim();
  return /^(https?|about):/i.test(t) || LOCAL.test(t) || DOMAIN.test(t);
}

/** An address as typed: a scheme added (http for this machine, https elsewhere), a Google search otherwise. */
export function browserUrl(input: string): string {
  const t = input.trim();
  if (!t) return 'about:blank';
  if (/^(https?|about):/i.test(t)) return t;
  if (LOCAL.test(t)) return `http://${t}`;
  if (DOMAIN.test(t)) return `https://${t}`;
  return `https://www.google.com/search?q=${encodeURIComponent(t)}`;
}
