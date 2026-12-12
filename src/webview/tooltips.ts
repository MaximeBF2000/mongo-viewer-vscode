// Shows every `title` in our own tooltip, styled like VS Code's. Native tooltips in
// webviews are slow and unreliable, and this also covers disabled buttons. Handling it
// here means any element with a title gets one, with nothing to wire up per component.

const SHOW_DELAY_MS = 300;

let tip: HTMLDivElement | undefined;
let timer: number | undefined;
let current: HTMLElement | undefined;

function hide(): void {
  window.clearTimeout(timer);
  current = undefined;
  if (tip) tip.style.display = 'none';
}

function show(el: HTMLElement, text: string): void {
  if (!tip) {
    tip = document.createElement('div');
    tip.className = 'mv-tooltip';
    tip.setAttribute('role', 'tooltip');
    document.body.appendChild(tip);
  }
  tip.textContent = text;
  tip.style.display = 'block';
  const r = el.getBoundingClientRect();
  const t = tip.getBoundingClientRect();
  const left = Math.max(4, Math.min(r.left + r.width / 2 - t.width / 2, window.innerWidth - t.width - 4));
  const below = r.bottom + 6 + t.height <= window.innerHeight;
  tip.style.left = `${left}px`;
  tip.style.top = `${below ? r.bottom + 6 : Math.max(4, r.top - t.height - 6)}px`;
}

/** Moves a title into our own attribute, so the native tooltip doesn't appear as well. */
function claim(el: HTMLElement): string | null {
  const title = el.getAttribute('title');
  if (title) {
    el.dataset.tip = title;
    el.removeAttribute('title');
    if (!el.hasAttribute('aria-label') && !el.textContent?.trim()) el.setAttribute('aria-label', title);
  }
  return el.dataset.tip ?? null;
}

export function installTooltips(): void {
  document.addEventListener('mouseover', (e) => {
    const el = (e.target as Element | null)?.closest?.<HTMLElement>('[title], [data-tip]');
    if (el === current) return;
    hide();
    if (!el) return;
    const text = claim(el);
    if (!text) return;
    current = el;
    timer = window.setTimeout(() => {
      if (current === el && el.isConnected) show(el, el.dataset.tip ?? text);
    }, SHOW_DELAY_MS);
  }, true);
  for (const type of ['mousedown', 'keydown', 'scroll', 'blur']) window.addEventListener(type, hide, true);
  document.addEventListener('mouseleave', hide);
}
