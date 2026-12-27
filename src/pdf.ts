// The PDFs of the file viewer: each is shown by Chromium's own PDF viewer, in a <webview> of its own partition. That
// viewer is a page of an extension built in Chromium, with no script of ours: what is selected there and the page in
// view are asked of it from here. Should its internals change, the PDF still shows, without "Citer".
import type { WebContents } from 'electron';
import { num, rec, str } from './unknown.ts';

/** (a persistent partition: Chromium's PDF viewer does not start in one kept in memory) */
export const PDF_PARTITION = 'persist:pdf';

/** What a PDF's <webview> may open: a PDF file. */
export function isPdfFile(url: string): boolean {
  try {
    const { protocol, pathname, host } = new URL(url);
    return protocol === 'file:' && !host && /\.pdf$/i.test(pathname);
  } catch {
    return false;
  }
}

const VIEWER = "document.querySelector('pdf-viewer')";
const PAGE = `(${VIEWER}?.viewport_?.getMostVisiblePage() ?? 0) + 1`;
// The next selection: the text once it holds still (empty: nothing selected any more). Chromium's viewer tells nothing
// of the mouse, so it is asked again and again; the longer the answer takes (a whole book selected), the less often.
const NEXT_SELECTION = `(async () => {
  const pause = (ms) => new Promise((r) => setTimeout(r, ms));
  let plugin;
  for (let i = 0; i < 100 && !(plugin = ${VIEWER}?.pluginController_); i++) await pause(100);
  if (!plugin) return null;
  for (let before = null, ms = 250; ; await pause(ms)) {
    if (!innerWidth) continue; // (its tab is not in view)
    const t0 = performance.now();
    const { selectedText: text } = await plugin.getSelectedText();
    ms = Math.max(250, 10 * (performance.now() - t0));
    if (text === before && text !== (window.poneySelection ?? '')) {
      window.poneySelection = text;
      return { text, page: ${PAGE} };
    }
    before = text;
  }
})()`;

const viewerFrame = (wc: WebContents) => (wc.isDestroyed() ? undefined : wc.mainFrame.framesInSubtree.find((f) => f.url.startsWith('chrome-extension://')));

/** The page in view of a PDF, from 1. */
export async function pdfPage(wc: WebContents): Promise<number> {
  try {
    return num(await viewerFrame(wc)?.executeJavaScript(PAGE)) || 1;
  } catch {
    return 1;
  }
}

/** Tells each selection made in a PDF, load after load. */
export function watchPdf(wc: WebContents, onSelection: (selection: { text: string; page: number }) => void) {
  let load = 0;
  wc.on('did-finish-load', async () => {
    const mine = ++load;
    try {
      // (Chromium's viewer comes a moment after the page it is in)
      let frame = viewerFrame(wc);
      for (let i = 0; i < 100 && !frame && !wc.isDestroyed(); i++) {
        await new Promise((r) => setTimeout(r, 100));
        frame = viewerFrame(wc);
      }
      while (frame) {
        const got: unknown = await frame.executeJavaScript(NEXT_SELECTION);
        if (!got || wc.isDestroyed() || mine !== load) return;
        onSelection({ text: str(rec(got).text), page: num(rec(got).page) });
      }
    } catch {} // (the frame is gone, or Chromium's viewer changed)
  });
}
