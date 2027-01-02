// Tool calls that follow each other fold behind one line: the call under way while they go on, then how many there
// were. The steps stay where they are, children of the conversation (what places, cuts or searches them is unchanged):
// a header comes before them, and they are hidden while it is closed.
import { runCount, runKinds } from './format.ts';
import { stepIconSvg } from './step-icons.ts';

interface Run { els: HTMLElement[]; header: HTMLElement | null }
const MIN_CALLS = 2; // (a call alone is a line already)
const isCall = (el: HTMLElement) => el.matches('.step[data-tool]:not([data-tool=agent]):not([data-tool=ask])'); // (a sub-agent and the questions stay in view)
const isReasoning = (el: HTMLElement) => el.matches('.step.thinking');
/** Kept in a run once it has begun: warnings, and the assessment's updates. */
const isAside = (el: HTMLElement) => el.matches('.step.note, .step.triage');
/** An answer with nothing to read yet: its tool call comes next. */
const isBlank = (el: HTMLElement) => el.matches('.msg.assistant') && [...el.firstElementChild?.childNodes ?? []].every((n) => (n instanceof Element ? n.matches('.muted, .live-action, .caret') : !n.textContent?.trim()));

const set = (el: HTMLElement, text: string) => { if (el.textContent !== text) el.textContent = text; };
const part = (header: HTMLElement, name: string) => header.querySelector<HTMLElement>(name)!;

function makeHeader(): HTMLElement {
  const header = document.createElement('div');
  header.className = 'card step step-run';
  header.innerHTML = '<span class="step-icon"></span><div class="card-head" role="button" tabindex="0"><span class="tool"></span><span class="summary"></span><span class="tag run-failed"></span><span class="tag run-count"></span><span class="run-chev" aria-hidden="true">›</span></div>';
  const head = part(header, '.card-head');
  head.onclick = () => { if (!getSelection()?.toString()) openRun(header, !header.classList.contains('open')); };
  head.onkeydown = (e) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    e.preventDefault();
    openRun(header, !header.classList.contains('open'));
  };
  return header;
}

function openRun(header: HTMLElement, open: boolean) {
  header.classList.toggle('open', open);
  part(header, '.card-head').setAttribute('aria-expanded', String(open));
  for (let el = header.nextElementSibling; el?.classList.contains('in-run') || el?.matches('.msg.assistant'); el = el.nextElementSibling) {
    if (el.classList.contains('in-run')) el.classList.toggle('run-folded', !open);
  }
}

/** Opens the run a folded step is in (a search found a text there). */
export function revealStep(node: Node) {
  const step = (node instanceof Element ? node : node.parentElement)?.closest<HTMLElement>('.run-folded');
  let header = step?.previousElementSibling;
  while (header && !header.classList.contains('step-run')) header = header.previousElementSibling;
  if (header instanceof HTMLElement) openRun(header, true);
}

function drawHeader(header: HTMLElement, els: HTMLElement[], live: boolean) {
  const calls = els.filter(isCall);
  const failed = calls.filter((c) => c.classList.contains('fail')).length;
  const waiting = els.some((el) => el.querySelector('.approval, .ask-wait'));
  // The one under way, else the last one: the model thinks or writes the next (not said here: the line would flicker).
  const shown = live ? calls.findLast((c) => c.classList.contains('running')) ?? calls.at(-1)! : null;
  const icon = shown ? shown.querySelector('.step-icon')?.innerHTML ?? '' : stepIconSvg('tool');
  const key = shown ? `${shown.dataset.tool} ${shown.dataset.path ?? ''}` : '';
  if (header.dataset.icon !== key) {
    header.dataset.icon = key;
    part(header, '.step-icon').innerHTML = icon;
  }
  set(part(header, '.tool'), shown ? part(shown, '.tool').textContent ?? '' : runCount(calls.length));
  set(part(header, '.summary'), shown ? part(shown, '.summary').textContent ?? '' : runKinds(calls.map((c) => c.dataset.tool ?? '')));
  set(part(header, '.run-count'), shown ? runCount(calls.length) : '');
  set(part(header, '.run-failed'), failed ? `${failed} en échec` : '');
  header.classList.toggle('running', live);
  header.classList.toggle('waiting', waiting);
}

/** Folds the runs of tool calls of a conversation (or of a sub-agent's log). `live`: its last one may go on. */
export function groupRuns(box: HTMLElement, live: boolean) {
  const runs: Run[] = [];
  let run: Run = { els: [], header: null };
  let header: HTMLElement | null = null;
  const end = () => {
    runs.push(run);
    run = { els: [], header: null };
  };
  const stale = new Set<HTMLElement>();
  for (const el of box.children) {
    if (!(el instanceof HTMLElement)) continue;
    if (el.classList.contains('step-run')) {
      stale.add(el);
      header = el;
    } else if (isCall(el) || isReasoning(el) || (run.els.length && isAside(el))) {
      run.els.push(el);
      run.header ??= header;
      header = null;
    } else if (!isBlank(el)) {
      end();
      header = null;
    }
  }
  const last = run;
  end();
  const inRun = new Set<HTMLElement>();
  for (const r of runs) {
    // (a warning at the end stays in view: "Arrêté.", or one about what comes next)
    while (r.els.length && isAside(r.els.at(-1)!)) r.els.pop();
    if (r.els.filter(isCall).length < MIN_CALLS) continue;
    const h = r.header ?? makeHeader();
    stale.delete(h);
    if (h.nextElementSibling !== r.els[0]) r.els[0].before(h);
    drawHeader(h, r.els, live && r === last);
    const open = h.classList.contains('open');
    for (const el of r.els) {
      inRun.add(el);
      if (!el.classList.contains('in-run')) el.classList.add('in-run');
      if (el.classList.contains('run-folded') === open) el.classList.toggle('run-folded', !open);
    }
  }
  for (const h of stale) h.remove();
  for (const el of box.querySelectorAll<HTMLElement>(':scope > .in-run')) if (!inRun.has(el)) el.classList.remove('in-run', 'run-folded');
}

/** Keeps the runs of `box` folded as its steps come and change, before each change is painted. */
export function watchRuns(box: HTMLElement, live: () => boolean) {
  const observer = new MutationObserver(() => {
    groupRuns(box, live());
    observer.takeRecords(); // (its own changes)
  });
  observer.observe(box, { childList: true, subtree: true, attributes: true, attributeFilter: ['class'] });
}
