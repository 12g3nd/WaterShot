import { runLocalOcr } from '../ocr/ocr-engine';
import { filterAndTransformOverlays, generateAgentPdfFromCanvas } from '../pdf/pdf-generator';
import { getCapture } from '../shared/storage';
import type {
  DomTextWord,
  OcrResult,
  PdfPageLayout,
  Rect,
  RedactionRect,
  RedactionStyle,
  StoredCapture,
} from '../shared/types';

type ActiveTool = 'view' | 'crop' | 'redact-black' | 'redact-blur';
type ActiveTab = 'ocr' | 'dom';

const titleEl = document.getElementById('page-title') as HTMLHeadingElement;
const urlEl = document.getElementById('page-url') as HTMLAnchorElement;
const statsEl = document.getElementById('capture-stats') as HTMLSpanElement;
const canvas = document.getElementById('preview-canvas') as HTMLCanvasElement;
const ctx = canvas.getContext('2d')!;
const wrapperEl = document.getElementById('canvas-wrapper') as HTMLDivElement;
const dragOverlayEl = document.getElementById('drag-overlay') as HTMLDivElement;
const toastEl = document.getElementById('toast') as HTMLSpanElement;

const pdfLayoutEl = document.getElementById('pdf-layout') as HTMLSelectElement;
const pdfIncludeOcrEl = document.getElementById('pdf-include-ocr') as HTMLInputElement;
const btnSavePdf = document.getElementById('btn-save-pdf') as HTMLButtonElement;
const btnSavePng = document.getElementById('btn-save-png') as HTMLButtonElement;
const btnSaveJpeg = document.getElementById('btn-save-jpeg') as HTMLButtonElement;
const btnCopyImg = document.getElementById('btn-copy-img') as HTMLButtonElement;
const btnRunOcr = document.getElementById('btn-run-ocr') as HTMLButtonElement;
const btnPrint = document.getElementById('btn-print') as HTMLButtonElement;

const btnUndoRedact = document.getElementById('btn-undo-redact') as HTMLButtonElement;
const btnResetEdits = document.getElementById('btn-reset-edits') as HTMLButtonElement;
const btnTogglePanel = document.getElementById('btn-toggle-panel') as HTMLButtonElement;
const sidePanelEl = document.getElementById('side-panel') as HTMLElement;

const ocrLangEl = document.getElementById('ocr-lang') as HTMLSelectElement;
const ocrControlsEl = document.getElementById('ocr-controls') as HTMLDivElement;
const ocrProgressWrap = document.getElementById('ocr-progress-wrap') as HTMLDivElement;
const ocrProgressLabel = document.getElementById('ocr-progress-label') as HTMLDivElement;
const ocrProgressBar = document.getElementById('ocr-progress-bar') as HTMLDivElement;
const ocrConfidenceEl = document.getElementById('ocr-confidence') as HTMLSpanElement;
const textOutputEl = document.getElementById('text-output') as HTMLTextAreaElement;
const btnCopyText = document.getElementById('btn-copy-text') as HTMLButtonElement;
const btnDlTxt = document.getElementById('btn-dl-txt') as HTMLButtonElement;
const btnDlMd = document.getElementById('btn-dl-md') as HTMLButtonElement;

let capture: StoredCapture | null = null;
let originalBitmap: ImageBitmap | null = null;
let activeTool: ActiveTool = 'view';
let activeTab: ActiveTab = 'dom';
let cropRect: Rect | null = null;
let redactions: RedactionRect[] = [];
let ocrResult: OcrResult | null = null;
let ocrEditsKey = '';
let toastTimer: number | null = null;

function showToast(msg: string, isError = false): void {
  toastEl.textContent = msg;
  toastEl.classList.toggle('error', isError);
  toastEl.classList.remove('hidden');
  if (toastTimer !== null) window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => toastEl.classList.add('hidden'), 3500);
}

function updateTextActions(): void {
  const empty = !textOutputEl.value;
  btnCopyText.disabled = empty;
  btnDlTxt.disabled = empty;
  btnDlMd.disabled = empty;
}

function setText(text: string): void {
  textOutputEl.value = text;
  updateTextActions();
}

function setPanelOpen(open: boolean): void {
  sidePanelEl.classList.toggle('hidden', !open);
  btnTogglePanel.textContent = open ? 'Hide text' : 'Show text';
  btnTogglePanel.setAttribute('aria-expanded', String(open));
}

function sanitizeFilename(title: string): string {
  return (
    title
      .replace(/[<>:"/\\|?*\x00-\x1f]/g, '')
      .replace(/\s+/g, '_')
      .slice(0, 64) || 'watershot-capture'
  );
}

function downloadBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 10000);
}

/**
 * Reconstruct clean line-grouped readable text from live DOM words (respecting crop & redactions).
 */
function formatDomWordsAsText(words: DomTextWord[]): string {
  if (words.length === 0) return '';
  const lines: DomTextWord[][] = [];
  for (const w of words) {
    const last = lines[lines.length - 1];
    if (last) {
      const ref = last[0];
      const tol = Math.max(4, Math.min(ref.height, w.height) * 0.6);
      if (Math.abs(w.y - ref.y) <= tol) {
        last.push(w);
        continue;
      }
    }
    lines.push([w]);
  }
  return lines
    .map((line) => {
      line.sort((a, b) => a.x - b.x);
      return line.map((w) => w.text).join(' ');
    })
    .join('\n');
}

function currentEditsKey(): string {
  return JSON.stringify([cropRect, redactions]);
}

/**
 * OCR text for display/export. Once crop or redactions change after OCR ran, rebuild it from the
 * surviving words so redacted text never remains in the panel, clipboard, .txt or .md.
 */
function currentOcrText(): string {
  if (!ocrResult) return '';
  if (currentEditsKey() === ocrEditsKey) return ocrResult.text;
  return formatDomWordsAsText(
    filterAndTransformOverlays(ocrResult.words, [], cropRect, redactions).words
  );
}

function renderCanvas(): void {
  if (!originalBitmap) return;
  const sx = cropRect ? cropRect.x : 0;
  const sy = cropRect ? cropRect.y : 0;
  const sw = cropRect ? cropRect.width : originalBitmap.width;
  const sh = cropRect ? cropRect.height : originalBitmap.height;

  canvas.width = Math.max(1, Math.round(sw));
  canvas.height = Math.max(1, Math.round(sh));

  ctx.clearRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(originalBitmap, sx, sy, sw, sh, 0, 0, canvas.width, canvas.height);

  // Apply redactions visually onto the composited canvas
  for (const r of redactions) {
    const rx = Math.round(r.x - sx);
    const ry = Math.round(r.y - sy);
    const rw = Math.round(r.width);
    const rh = Math.round(r.height);
    if (rx + rw <= 0 || ry + rh <= 0 || rx >= canvas.width || ry >= canvas.height) continue;

    if (r.style === 'black') {
      ctx.fillStyle = '#000000';
      ctx.fillRect(rx, ry, rw, rh);
    } else {
      // Strong pixelation blur so redacted text is irreversible
      const block = Math.max(8, Math.round(Math.min(rw, rh) / 6));
      const tmp = document.createElement('canvas');
      tmp.width = Math.max(1, Math.ceil(rw / block));
      tmp.height = Math.max(1, Math.ceil(rh / block));
      const tctx = tmp.getContext('2d')!;
      tctx.imageSmoothingEnabled = false;
      tctx.drawImage(canvas, rx, ry, rw, rh, 0, 0, tmp.width, tmp.height);
      ctx.save();
      ctx.imageSmoothingEnabled = false;
      ctx.drawImage(tmp, 0, 0, tmp.width, tmp.height, rx, ry, rw, rh);
      ctx.restore();
    }
  }

  btnUndoRedact.disabled = redactions.length === 0;
  btnResetEdits.disabled = !cropRect && redactions.length === 0;

  if (capture) {
    const { words, links } = filterAndTransformOverlays(
      capture.domWords,
      capture.domLinks,
      cropRect,
      redactions
    );
    statsEl.textContent = `${canvas.width} × ${canvas.height}px, ${words.length} words, ${links.length} links`;
    if (activeTab === 'dom') {
      setText(formatDomWordsAsText(words));
    } else if (ocrResult) {
      setText(currentOcrText());
    }
  }
}

function setActiveTool(tool: ActiveTool): void {
  activeTool = tool;
  document.querySelectorAll<HTMLButtonElement>('.tool-btn[data-tool]').forEach((b) => {
    b.setAttribute('aria-pressed', String(b.dataset.tool === tool));
  });
  wrapperEl.classList.toggle('crosshair', tool !== 'view');
}

function setActiveTab(tab: ActiveTab): void {
  activeTab = tab;
  document.querySelectorAll<HTMLButtonElement>('.panel-tab').forEach((b) => {
    b.setAttribute('aria-pressed', String(b.dataset.tab === tab));
  });
  ocrControlsEl.classList.toggle('hidden', tab !== 'ocr');
  textOutputEl.placeholder =
    tab === 'ocr' ? 'No text read from the image yet' : 'No selectable text in this capture';

  if (tab === 'ocr') {
    setText(currentOcrText());
    ocrConfidenceEl.classList.toggle('hidden', !ocrResult);
  } else if (capture) {
    const { words } = filterAndTransformOverlays(
      capture.domWords,
      capture.domLinks,
      cropRect,
      redactions
    );
    setText(formatDomWordsAsText(words));
    ocrConfidenceEl.classList.add('hidden');
  }
}

// Canvas drag interaction for Crop and Redact
let dragStart: { x: number; y: number } | null = null;

function clientToCanvasCoords(clientX: number, clientY: number): { x: number; y: number } {
  const rect = canvas.getBoundingClientRect();
  const scaleX = canvas.width / Math.max(1, rect.width);
  const scaleY = canvas.height / Math.max(1, rect.height);
  return {
    x: Math.max(0, Math.min(canvas.width, (clientX - rect.left) * scaleX)),
    y: Math.max(0, Math.min(canvas.height, (clientY - rect.top) * scaleY)),
  };
}

canvas.addEventListener('mousedown', (e) => {
  if (activeTool === 'view' || e.button !== 0) return;
  e.preventDefault();
  dragStart = clientToCanvasCoords(e.clientX, e.clientY);
  dragOverlayEl.classList.remove('hidden');
  dragOverlayEl.classList.toggle('redact', activeTool !== 'crop');
});

window.addEventListener('mousemove', (e) => {
  if (!dragStart) return;
  const cur = clientToCanvasCoords(e.clientX, e.clientY);
  const rect = canvas.getBoundingClientRect();
  const invX = rect.width / Math.max(1, canvas.width);
  const invY = rect.height / Math.max(1, canvas.height);

  const x = Math.min(dragStart.x, cur.x) * invX;
  const y = Math.min(dragStart.y, cur.y) * invY;
  const w = Math.abs(cur.x - dragStart.x) * invX;
  const h = Math.abs(cur.y - dragStart.y) * invY;

  dragOverlayEl.style.left = `${x}px`;
  dragOverlayEl.style.top = `${y}px`;
  dragOverlayEl.style.width = `${w}px`;
  dragOverlayEl.style.height = `${h}px`;
});

window.addEventListener('mouseup', (e) => {
  if (!dragStart) return;
  const end = clientToCanvasCoords(e.clientX, e.clientY);
  const start = dragStart;
  dragStart = null;
  dragOverlayEl.classList.add('hidden');

  const x = Math.round(Math.min(start.x, end.x));
  const y = Math.round(Math.min(start.y, end.y));
  const width = Math.round(Math.abs(end.x - start.x));
  const height = Math.round(Math.abs(end.y - start.y));
  if (width < 8 || height < 8) return;

  const offsetX = cropRect ? cropRect.x : 0;
  const offsetY = cropRect ? cropRect.y : 0;

  if (activeTool === 'crop') {
    cropRect = { x: offsetX + x, y: offsetY + y, width, height };
    setActiveTool('view');
    renderCanvas();
    showToast(`Cropped to ${width} × ${height}px`);
  } else {
    const style: RedactionStyle = activeTool === 'redact-blur' ? 'blur' : 'black';
    redactions.push({
      id: `red_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      x: offsetX + x,
      y: offsetY + y,
      width,
      height,
      style,
    });
    renderCanvas();
    showToast('Redacted, including text and links in the PDF');
  }
});

// Tool buttons
document.querySelectorAll<HTMLButtonElement>('.tool-btn[data-tool]').forEach((btn) => {
  btn.addEventListener('click', () => setActiveTool((btn.dataset.tool as ActiveTool) || 'view'));
});

document.querySelectorAll<HTMLButtonElement>('.panel-tab').forEach((btn) => {
  btn.addEventListener('click', () => setActiveTab((btn.dataset.tab as ActiveTab) || 'ocr'));
});

btnUndoRedact.addEventListener('click', () => {
  redactions.pop();
  renderCanvas();
});

btnResetEdits.addEventListener('click', () => {
  cropRect = null;
  redactions = [];
  renderCanvas();
  showToast('Edits reset');
});

btnTogglePanel.addEventListener('click', () => {
  setPanelOpen(sidePanelEl.classList.contains('hidden'));
});

// Export actions
async function handleRunOcr(): Promise<OcrResult | null> {
  if (!capture) return null;
  setPanelOpen(true);
  setActiveTab('ocr');
  btnRunOcr.disabled = true;
  ocrProgressWrap.classList.remove('hidden');

  try {
    const lang = ocrLangEl.value || 'eng';
    const editsKey = currentEditsKey();
    const res = await runLocalOcr(canvas, lang, (status, progress) => {
      ocrProgressLabel.textContent = `${status.replace(/\.+$/, '')}, ${Math.round(progress * 100)}%`;
      ocrProgressBar.style.width = `${Math.round(progress * 100)}%`;
    });

    // Shift OCR words into original capture coordinate space so PDF filtering works consistently
    const offX = cropRect ? cropRect.x : 0;
    const offY = cropRect ? cropRect.y : 0;
    ocrResult = {
      ...res,
      words: res.words.map((w) => ({ ...w, x: w.x + offX, y: w.y + offY })),
    };

    ocrEditsKey = editsKey;
    setText(currentOcrText());
    ocrConfidenceEl.textContent = `${res.confidence}% confidence`;
    ocrConfidenceEl.classList.remove('hidden');
    showToast(`Read ${res.words.length} words`);
    return ocrResult;
  } catch (err) {
    console.error('[WaterShot] OCR error:', err);
    showToast(err instanceof Error ? err.message : 'OCR failed', true);
    return null;
  } finally {
    ocrProgressWrap.classList.add('hidden');
    btnRunOcr.disabled = false;
  }
}

async function handleSavePdf(): Promise<void> {
  if (!capture) return;
  btnSavePdf.disabled = true;
  const origLabel = btnSavePdf.textContent;
  btnSavePdf.textContent = 'Saving PDF';

  try {
    let extraOcrWords: DomTextWord[] | undefined = ocrResult?.words;
    if (pdfIncludeOcrEl.checked && !extraOcrWords) {
      const res = await handleRunOcr();
      extraOcrWords = res?.words;
    }

    const layout = (pdfLayoutEl.value as PdfPageLayout) || 'letter';
    const pdfBlob = await generateAgentPdfFromCanvas(
      canvas,
      capture.metadata,
      capture.domWords,
      capture.domLinks,
      {
        layout,
        includeTextLayer: true,
        ocrWords: extraOcrWords,
        crop: cropRect,
        redactions,
      }
    );

    const filename = `${sanitizeFilename(capture.metadata.title)}.pdf`;
    downloadBlob(pdfBlob, filename);
    showToast('Saved PDF');
  } catch (err) {
    console.error('[WaterShot] PDF error:', err);
    showToast(err instanceof Error ? err.message : 'PDF export failed', true);
  } finally {
    btnSavePdf.textContent = origLabel;
    btnSavePdf.disabled = false;
  }
}

btnSavePdf.addEventListener('click', () => void handleSavePdf());
btnRunOcr.addEventListener('click', () => void handleRunOcr());

btnSavePng.addEventListener('click', () => {
  if (!capture) return;
  canvas.toBlob((blob) => {
    if (!blob) return;
    downloadBlob(blob, `${sanitizeFilename(capture!.metadata.title)}.png`);
    showToast('Saved PNG');
  }, 'image/png');
});

btnSaveJpeg.addEventListener('click', () => {
  if (!capture) return;
  canvas.toBlob(
    (blob) => {
      if (!blob) return;
      downloadBlob(blob, `${sanitizeFilename(capture!.metadata.title)}.jpg`);
      showToast('Saved JPEG');
    },
    'image/jpeg',
    0.92
  );
});

btnCopyImg.addEventListener('click', async () => {
  try {
    const blob = await new Promise<Blob>((resolve, reject) =>
      canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('toBlob failed'))), 'image/png')
    );
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
    showToast('Image copied to clipboard');
  } catch (err) {
    console.error('[WaterShot] Clipboard error:', err);
    showToast('Firefox blocked the clipboard. Save a PNG instead.', true);
  }
});

btnPrint.addEventListener('click', () => window.print());

btnCopyText.addEventListener('click', async () => {
  if (!textOutputEl.value) return;
  await navigator.clipboard.writeText(textOutputEl.value);
  showToast('Text copied to clipboard');
});

textOutputEl.addEventListener('input', updateTextActions);

btnDlTxt.addEventListener('click', () => {
  if (!capture || !textOutputEl.value) return;
  const blob = new Blob([textOutputEl.value], { type: 'text/plain;charset=utf-8' });
  downloadBlob(blob, `${sanitizeFilename(capture.metadata.title)}.txt`);
});

btnDlMd.addEventListener('click', () => {
  if (!capture || !textOutputEl.value) return;
  const md = [
    '---',
    `title: "${capture.metadata.title.replace(/"/g, '\\"')}"`,
    `source_url: "${capture.metadata.url}"`,
    `captured_at: "${capture.metadata.capturedAt}"`,
    `extraction: "${activeTab === 'ocr' ? 'local-ocr' : 'live-dom'}"`,
    '---',
    '',
    `# ${capture.metadata.title}`,
    '',
    textOutputEl.value,
    '',
  ].join('\n');
  const blob = new Blob([md], { type: 'text/markdown;charset=utf-8' });
  downloadBlob(blob, `${sanitizeFilename(capture.metadata.title)}.md`);
});

// Bootstrap from IndexedDB
async function init(): Promise<void> {
  const params = new URLSearchParams(window.location.search);
  const id = params.get('id');
  if (!id) {
    titleEl.textContent = 'No capture to show';
    return;
  }

  capture = await getCapture(id);
  if (!capture) {
    titleEl.textContent = 'This capture is no longer stored';
    return;
  }

  document.title = `${capture.metadata.title} (WaterShot)`;
  titleEl.textContent = capture.metadata.title;
  urlEl.href = capture.metadata.url;
  urlEl.textContent = capture.metadata.url;

  originalBitmap = await createImageBitmap(capture.imageBlob);
  renderCanvas();
  setActiveTab(capture.domWords.length > 0 ? 'dom' : 'ocr');
  document.body.classList.remove('no-capture');

  // Trigger quick actions if launched from quick-pdf or quick-ocr
  if (capture.autoAction === 'pdf') {
    await handleSavePdf();
  } else if (capture.autoAction === 'ocr') {
    await handleRunOcr();
  }
}

void init();
