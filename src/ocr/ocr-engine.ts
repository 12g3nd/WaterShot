import { createWorker, type Worker } from 'tesseract.js';
import type { DomTextWord, OcrResult } from '../shared/types';

export interface OcrProgressCallback {
  (status: string, progress: number): void;
}

let cachedWorker: Worker | null = null;
let cachedLang = '';

function getBundledAssetUrl(relativePath: string): string {
  return browser.runtime.getURL(relativePath);
}

/**
 * Runs 100% local offline OCR using bundled Tesseract.js worker, WASM core,
 * and bundled English traineddata (or on-demand language data cached by Tesseract).
 */
export async function runLocalOcr(
  imageSource: HTMLCanvasElement | Blob | string,
  language = 'eng',
  onProgress?: OcrProgressCallback
): Promise<OcrResult> {
  if (!cachedWorker || cachedLang !== language) {
    if (cachedWorker) {
      await cachedWorker.terminate();
      cachedWorker = null;
    }

    const workerPath = getBundledAssetUrl('vendor/tesseract/worker.min.js');
    const corePath = getBundledAssetUrl('vendor/tesseract');
    // For bundled English, load 100% offline from extension package.
    // For any extra user-chosen language, fall back to jsDelivr CDN (cached in IndexedDB by Tesseract).
    const langPath =
      language === 'eng'
        ? getBundledAssetUrl('vendor/tesseract/lang-data')
        : 'https://cdn.jsdelivr.net/npm/@tesseract.js-data/4.0.0_best_int';

    onProgress?.('Initializing offline OCR engine...', 0.05);

    cachedWorker = await createWorker(language, 1, {
      workerPath,
      corePath,
      langPath,
      workerBlobURL: false,
      gzip: true,
      logger: (m) => {
        if (m.status && typeof m.progress === 'number') {
          onProgress?.(m.status, m.progress);
        }
      },
    });
    cachedLang = language;
  }

  onProgress?.('Recognizing text...', 0.2);
  const { data } = await cachedWorker.recognize(imageSource);

  const words: DomTextWord[] = (data.words ?? [])
    .filter((w) => w.text && w.text.trim().length > 0 && w.confidence >= 25)
    .map((w) => ({
      text: w.text.trim(),
      x: Math.round(w.bbox.x0),
      y: Math.round(w.bbox.y0),
      width: Math.max(1, Math.round(w.bbox.x1 - w.bbox.x0)),
      height: Math.max(1, Math.round(w.bbox.y1 - w.bbox.y0)),
      fontSize: Math.max(8, Math.round((w.bbox.y1 - w.bbox.y0) * 0.85)),
    }));

  return {
    text: (data.text ?? '').trim(),
    words,
    confidence: Math.round(data.confidence ?? 0),
    language,
  };
}

export async function terminateOcrWorker(): Promise<void> {
  if (cachedWorker) {
    await cachedWorker.terminate();
    cachedWorker = null;
    cachedLang = '';
  }
}
