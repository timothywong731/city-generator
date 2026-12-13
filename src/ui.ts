// Control panel UI: theme picker, block count, park density, seed field with
// randomise button, shareable URL. Built in plain DOM — no framework needed
// for a handful of controls.

import { randomSeedWord } from './rng';

export interface UiState {
  theme: string;
  blockCount: number;
  parkDensity: number;
  seed: string;
}

export interface UiCallbacks {
  onRegenerate(state: UiState): void;
  onStatus(message: string): void;
}

interface ThemeOption {
  id: string;
  label: string;
}

const PANEL_CSS = `
  #citygen-panel {
    position: fixed; top: 12px; left: 12px; z-index: 10;
    width: 280px; padding: 14px 16px;
    background: rgba(16, 22, 32, 0.92); color: #dfe7f2;
    border: 1px solid rgba(255,255,255,0.12); border-radius: 10px;
    font: 13px/1.45 system-ui, sans-serif;
    backdrop-filter: blur(6px);
    box-shadow: 0 6px 24px rgba(0,0,0,0.4);
  }
  #citygen-panel h1 { margin: 0 0 2px; font-size: 15px; letter-spacing: .02em; }
  #citygen-panel .attribution { margin: 0 0 4px; font-size: 11px; color: #8fa1b8; }
  #citygen-panel .attribution a { color: #8fb8e8; }
  #citygen-panel label { display: block; margin: 10px 0 3px; font-size: 12px; color: #a8b6c8; }
  #citygen-panel select, #citygen-panel input[type="text"] {
    width: 100%; box-sizing: border-box; padding: 6px 8px;
    background: #1c2534; color: #e8eef6; border: 1px solid #3a4658; border-radius: 6px;
    font: inherit;
  }
  #citygen-panel input[type="range"] { width: 100%; }
  #citygen-panel .row { display: flex; gap: 6px; align-items: center; }
  #citygen-panel .row input[type="text"] { flex: 1; }
  #citygen-panel button {
    padding: 6px 10px; background: #2c3a50; color: #e8eef6;
    border: 1px solid #44546c; border-radius: 6px; cursor: pointer; font: inherit;
  }
  #citygen-panel button:hover { background: #38496a; }
  #citygen-panel button.primary { background: #2f5f9e; border-color: #4a7ec2; }
  #citygen-panel button.primary:hover { background: #3a70b8; }
  #citygen-panel .status { margin-top: 10px; font-size: 11px; color: #8fa1b8; min-height: 15px; }
  #citygen-panel .keys { margin-top: 6px; font-size: 11px; color: #6f7f95; }
  #citygen-panel kbd {
    background: #1c2534; border: 1px solid #3a4658; border-radius: 3px;
    padding: 0 4px; font: inherit; font-size: 10px;
  }
`;

function el<K extends keyof HTMLElementTagNameMap>(tag: K): HTMLElementTagNameMap[K] {
  return document.createElement(tag);
}

/** Label with an optional live value readout (e.g. "Blocks — 64"). */
function labelled(text: string, valueFn?: () => string): HTMLLabelElement {
  const label = el('label');
  label.appendChild(document.createTextNode(text));
  if (valueFn) {
    const span = el('span');
    span.style.cssText = 'float:right;color:#dfe7f2;font-variant-numeric:tabular-nums;';
    label.appendChild(span);
    // The readout is wired to its sibling control via bindRange().
    (label as HTMLLabelElement & { __sync?: () => void }).__sync = () => (span.textContent = valueFn());
  }
  return label;
}

/** Attach a range input to its label so the readout updates live. */
function bindRange(label: HTMLLabelElement, range: HTMLInputElement): void {
  const sync = (label as HTMLLabelElement & { __sync?: () => void }).__sync;
  if (!sync) return;
  sync();
  range.addEventListener('input', sync);
}

export function buildPanel(container: HTMLElement, themes: ThemeOption[], initial: UiState, callbacks: UiCallbacks): void {
  const style = el('style');
  style.textContent = PANEL_CSS;
  document.head.appendChild(style);

  const panel = el('div');
  panel.id = 'citygen-panel';
  container.appendChild(panel);

  const h1 = el('h1');
  h1.textContent = 'city-gen';
  panel.appendChild(h1);

  const attr = el('p');
  attr.className = 'attribution';
  attr.innerHTML = 'Bundled 3D models are original works by their contributors, shared under <a href="https://creativecommons.org/licenses/by-sa/4.0/" target="_blank" rel="noopener">CC-BY-SA 4.0</a>.';
  panel.appendChild(attr);

  // ---- Theme ----
  panel.appendChild(labelled('Theme'));
  const themeSelect = el('select');
  for (const t of themes) {
    const opt = el('option');
    opt.value = t.id;
    opt.textContent = t.label;
    themeSelect.appendChild(opt);
  }
  themeSelect.value = initial.theme;
  panel.appendChild(themeSelect);

  // ---- Block count ----
  const blocksRange = el('input');
  Object.assign(blocksRange, { type: 'range', min: '1', max: '144', step: '1', value: String(initial.blockCount) });
  const blocksLabel = labelled('Blocks', () => blocksRange.value);
  bindRange(blocksLabel, blocksRange);
  panel.appendChild(blocksLabel);
  panel.appendChild(blocksRange);

  // ---- Park density ----
  const parkRange = el('input');
  Object.assign(parkRange, { type: 'range', min: '0', max: '100', step: '5', value: String(Math.round(initial.parkDensity * 100)) });
  const parkLabel = labelled('Park density', () => `${parkRange.value}%`);
  bindRange(parkLabel, parkRange);
  panel.appendChild(parkLabel);
  panel.appendChild(parkRange);

  // ---- Seed ----
  panel.appendChild(labelled('Seed'));
  const seedRow = el('div');
  seedRow.className = 'row';
  const seedInput = el('input');
  Object.assign(seedInput, { type: 'text', value: initial.seed, spellcheck: false });
  const randomBtn = el('button');
  randomBtn.textContent = '🎲';
  randomBtn.title = 'Randomise seed';
  seedRow.append(seedInput, randomBtn);
  panel.appendChild(seedRow);

  // ---- Actions ----
  const regenBtn = el('button');
  regenBtn.className = 'primary';
  regenBtn.textContent = 'Generate';
  regenBtn.style.width = '100%';
  regenBtn.style.marginTop = '12px';
  panel.appendChild(regenBtn);

  const shareBtn = el('button');
  shareBtn.textContent = 'Copy share link';
  shareBtn.style.width = '100%';
  shareBtn.style.marginTop = '6px';
  panel.appendChild(shareBtn);

  const status = el('div');
  status.className = 'status';
  panel.appendChild(status);

  const keys = el('div');
  keys.className = 'keys';
  keys.innerHTML = '<kbd>F</kbd> toggle fly · <kbd>WASD</kbd> move · <kbd>Q/E</kbd> down/up · drag to look';
  panel.appendChild(keys);

  // ---- Wiring ----
  const current = (): UiState => ({
    theme: themeSelect.value,
    blockCount: Number(blocksRange.value),
    parkDensity: Number(parkRange.value) / 100,
    seed: seedInput.value.trim() || 'city',
  });

  const regenerate = () => callbacks.onRegenerate(current());

  shareBtn.addEventListener('click', () => {
    const s = current();
    const hash = `#seed=${encodeURIComponent(s.seed)}&blocks=${s.blockCount}&park=${Math.round(s.parkDensity * 100)}&theme=${s.theme}`;
    history.replaceState(null, '', hash);
    const url = `${location.origin}${location.pathname}${hash}`;
    navigator.clipboard.writeText(url).then(
      () => callbacks.onStatus('Link copied ✓'),
      () => callbacks.onStatus('Copy failed — read the address bar')
    );
  });

  regenBtn.addEventListener('click', regenerate);
  randomBtn.addEventListener('click', () => {
    seedInput.value = randomSeedWord();
    regenerate();
  });
  seedInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') regenerate();
  });
  // Theme changes regenerate immediately; ranges fire on release.
  themeSelect.addEventListener('change', regenerate);
  blocksRange.addEventListener('change', regenerate);
  parkRange.addEventListener('change', regenerate);
}