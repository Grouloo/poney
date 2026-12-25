// In each page of the browser panel (sandboxed, isolated from the page's own scripts): tells the window what the
// user selected, and where, for its "Citer" button. Nothing else crosses.
const { ipcRenderer } = require('electron') as typeof Electron;

let timer: ReturnType<typeof setTimeout> | undefined;
let shown = false;

function report() {
  clearTimeout(timer);
  timer = setTimeout(() => {
    const sel = window.getSelection();
    const text = sel && !sel.isCollapsed && sel.rangeCount ? sel.toString() : '';
    if (!text.trim()) {
      if (shown) ipcRenderer.sendToHost('selection', { text: '' });
      shown = false;
      return;
    }
    const range = sel!.getRangeAt(0);
    const rects = range.getClientRects();
    const r = rects[rects.length - 1] ?? range.getBoundingClientRect();
    shown = true;
    ipcRenderer.sendToHost('selection', { text: text.slice(0, 20_000), right: r.right, bottom: r.bottom, title: document.title, url: location.href });
  }, 80);
}

const hide = () => {
  clearTimeout(timer);
  if (shown) ipcRenderer.sendToHost('selection', { text: '' });
  shown = false;
};

window.addEventListener('mouseup', report, true);
window.addEventListener('keyup', (e) => { if (e.shiftKey || e.key.startsWith('Arrow') || (e.key === 'a' && (e.metaKey || e.ctrlKey))) report(); }, true);
window.addEventListener('mousedown', hide, true);
window.addEventListener('scroll', hide, true);
