import {
  PDFDocument,
  PDFName,
  PDFString,
  StandardFonts,
  TextRenderingMode,
  pushGraphicsState,
  popGraphicsState,
  setTextRenderingMode,
} from 'pdf-lib';
import type {
  CaptureMetadata,
  DomLink,
  DomTextWord,
  PdfExportOptions,
  PdfPageLayout,
  Rect,
  RedactionRect,
} from '../shared/types';

const PAGE_SIZES: Record<Exclude<PdfPageLayout, 'single'>, { width: number; height: number; margin: number }> = {
  letter: { width: 612, height: 792, margin: 24 },
  a4: { width: 595.28, height: 841.89, margin: 24 },
};

const MAX_SINGLE_PAGE_HEIGHT_PT = 13800; // Stay safely under PDF 1.5 14,400pt limit

export interface PageSliceInput {
  jpegBytes: Uint8Array;
  /** Slice origin Y in the cropped image coordinate space (pixels) */
  sliceTopPx: number;
  /** Slice height in pixels */
  sliceHeightPx: number;
  /** Full cropped image width in pixels */
  imageWidthPx: number;
}

/**
 * Normalize Unicode text to WinAnsi-safe ASCII/Latin-1 so StandardFonts.Helvetica
 * never throws while preserving full readability for AI agents and PDF text extractors.
 */
export function sanitizeForWinAnsi(input: string): string {
  const mapped = input
    .replace(/[\u2018\u2019\u201A\u201B]/g, "'")
    .replace(/[\u201C\u201D\u201E\u201F]/g, '"')
    .replace(/[\u2013\u2014\u2015]/g, '-')
    .replace(/\u2026/g, '...')
    .replace(/\u00A0/g, ' ')
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .replace(/\u2022/g, '*')
    .replace(/\u2192/g, '->')
    .replace(/\u2190/g, '<-')
    .replace(/\u00D7/g, 'x');

  let out = '';
  for (let i = 0; i < mapped.length; i++) {
    const code = mapped.charCodeAt(i);
    // WinAnsi printable range: 0x20..0x7E and 0xA0..0xFF
    if ((code >= 0x20 && code <= 0x7e) || (code >= 0xa0 && code <= 0xff)) {
      out += mapped[i];
    } else if (code === 0x09 || code === 0x0a || code === 0x0d) {
      out += ' ';
    }
  }
  return out;
}

export function rectsIntersect(a: Rect, b: Rect): boolean {
  return (
    a.x < b.x + b.width &&
    a.x + a.width > b.x &&
    a.y < b.y + b.height &&
    a.y + a.height > b.y
  );
}

/**
 * Filter & transform words and links against active crop and redaction regions.
 * Anything overlapping a redaction box is strictly stripped so sensitive data never leaks
 * into the PDF's invisible text layer or link annotations.
 */
export function filterAndTransformOverlays(
  words: DomTextWord[],
  links: DomLink[],
  crop: Rect | null | undefined,
  redactions: RedactionRect[] | undefined
): { words: DomTextWord[]; links: DomLink[] } {
  const redactionList = redactions ?? [];
  const cropX = crop ? crop.x : 0;
  const cropY = crop ? crop.y : 0;

  const filteredWords: DomTextWord[] = [];
  for (const w of words) {
    const box: Rect = { x: w.x, y: w.y, width: w.width, height: w.height };
    if (crop && !rectsIntersect(box, crop)) continue;
    if (redactionList.some((r) => rectsIntersect(box, r))) continue;

    filteredWords.push({
      ...w,
      x: w.x - cropX,
      y: w.y - cropY,
    });
  }

  const filteredLinks: DomLink[] = [];
  for (const link of links) {
    const survivingRects: Rect[] = [];
    for (const r of link.rects) {
      if (crop && !rectsIntersect(r, crop)) continue;
      if (redactionList.some((red) => rectsIntersect(r, red))) continue;
      survivingRects.push({
        x: r.x - cropX,
        y: r.y - cropY,
        width: r.width,
        height: r.height,
      });
    }
    if (survivingRects.length > 0) {
      filteredLinks.push({ href: link.href, rects: survivingRects });
    }
  }

  return { words: filteredWords, links: filteredLinks };
}

/**
 * Merge DOM words with optional OCR words (e.g., from images/canvases), avoiding duplicates
 * where OCR overlaps existing DOM text.
 */
export function mergeDomAndOcrWords(domWords: DomTextWord[], ocrWords?: DomTextWord[]): DomTextWord[] {
  if (!ocrWords || ocrWords.length === 0) return domWords;
  if (domWords.length === 0) return ocrWords;

  const merged = [...domWords];
  for (const ow of ocrWords) {
    const oBox: Rect = { x: ow.x, y: ow.y, width: ow.width, height: ow.height };
    const overlapsDom = domWords.some((dw) =>
      rectsIntersect(oBox, { x: dw.x, y: dw.y, width: dw.width, height: dw.height })
    );
    if (!overlapsDom) {
      merged.push(ow);
    }
  }

  merged.sort((a, b) => {
    const tol = Math.max(4, Math.min(a.height, b.height) * 0.55);
    if (Math.abs(a.y - b.y) <= tol) return a.x - b.x;
    return a.y - b.y;
  });

  return merged;
}

/**
 * Split a visual line (sorted left-to-right) at wide gaps, so side-by-side columns become
 * separate text runs instead of one string that drifts over its neighbours.
 */
export function splitLineIntoRuns(line: DomTextWord[]): DomTextWord[][] {
  const runs: DomTextWord[][] = [];
  let right = 0;
  for (const w of line) {
    const run = runs[runs.length - 1];
    if (run && w.x - right <= Math.max(run[0].height, w.height)) {
      run.push(w);
      right = Math.max(right, w.x + w.width);
    } else {
      runs.push([w]);
      right = w.x + w.width;
    }
  }
  return runs;
}

/**
 * Compute page slicing geometry for Letter, A4, or Single-Continuous layout.
 */
export function computePageSlices(
  imageWidthPx: number,
  imageHeightPx: number,
  layout: PdfPageLayout
): {
  pageWidthPt: number;
  pageHeightPt: number;
  marginPt: number;
  scalePtPerPx: number;
  slices: Array<{ topPx: number; heightPx: number }>;
} {
  if (layout === 'single') {
    const marginPt = 16;
    const pageWidthPt = 612;
    const usableWidthPt = pageWidthPt - marginPt * 2;
    const scalePtPerPx = usableWidthPt / Math.max(1, imageWidthPx);
    const totalHeightPt = imageHeightPx * scalePtPerPx + marginPt * 2;

    if (totalHeightPt <= MAX_SINGLE_PAGE_HEIGHT_PT) {
      return {
        pageWidthPt,
        pageHeightPt: Math.max(100, totalHeightPt),
        marginPt,
        scalePtPerPx,
        slices: [{ topPx: 0, heightPx: imageHeightPx }],
      };
    }
    // Auto-paginate if single page would exceed PDF's 14,400pt maximum page height
    const maxSliceHeightPx = Math.floor((MAX_SINGLE_PAGE_HEIGHT_PT - marginPt * 2) / scalePtPerPx);
    const slices: Array<{ topPx: number; heightPx: number }> = [];
    for (let y = 0; y < imageHeightPx; y += maxSliceHeightPx) {
      slices.push({ topPx: y, heightPx: Math.min(maxSliceHeightPx, imageHeightPx - y) });
    }
    return {
      pageWidthPt,
      pageHeightPt: MAX_SINGLE_PAGE_HEIGHT_PT,
      marginPt,
      scalePtPerPx,
      slices,
    };
  }

  const spec = PAGE_SIZES[layout];
  const usableWidthPt = spec.width - spec.margin * 2;
  const usableHeightPt = spec.height - spec.margin * 2;
  const scalePtPerPx = usableWidthPt / Math.max(1, imageWidthPx);
  const sliceHeightPx = Math.max(1, Math.floor(usableHeightPt / scalePtPerPx));

  const slices: Array<{ topPx: number; heightPx: number }> = [];
  for (let y = 0; y < imageHeightPx; y += sliceHeightPx) {
    slices.push({ topPx: y, heightPx: Math.min(sliceHeightPx, imageHeightPx - y) });
  }

  return {
    pageWidthPt: spec.width,
    pageHeightPt: spec.height,
    marginPt: spec.margin,
    scalePtPerPx,
    slices,
  };
}

/**
 * Pure PDF builder that assembles an agent-readable PDF from sliced JPEG page buffers,
 * invisible reading-order text layer (PDF 3 Tr), direct clickable URI links, and rich metadata.
 */
export async function buildAgentPdfFromSlices(
  metadata: CaptureMetadata,
  slices: PageSliceInput[],
  domWords: DomTextWord[],
  domLinks: DomLink[],
  options: PdfExportOptions
): Promise<Uint8Array> {
  if (slices.length === 0) {
    throw new Error('Cannot build PDF with zero slices');
  }

  const pdfDoc = await PDFDocument.create();
  const font = await pdfDoc.embedFont(StandardFonts.Helvetica);

  // Rich PDF document metadata for agent inspection
  pdfDoc.setTitle(sanitizeForWinAnsi(metadata.title || 'WaterShot Capture'));
  pdfDoc.setSubject(sanitizeForWinAnsi(`Captured from ${metadata.url} at ${metadata.capturedAt}`));
  pdfDoc.setAuthor(sanitizeForWinAnsi(metadata.url));
  pdfDoc.setCreator('WaterShot — Agent-Readable Web Capture');
  pdfDoc.setProducer('WaterShot (pdf-lib)');
  pdfDoc.setKeywords(['watershot', 'web-capture', metadata.mode, sanitizeForWinAnsi(metadata.url)]);
  pdfDoc.setCreationDate(new Date(metadata.capturedAt));

  const combinedWords = mergeDomAndOcrWords(domWords, options.ocrWords);
  const { words, links } = filterAndTransformOverlays(
    combinedWords,
    domLinks,
    options.crop,
    options.redactions
  );

  const imageWidthPx = slices[0].imageWidthPx;
  const totalHeightPx = slices.reduce((sum, s) => sum + s.sliceHeightPx, 0);
  const layoutGeom = computePageSlices(imageWidthPx, totalHeightPx, options.layout);

  for (let pageIdx = 0; pageIdx < slices.length; pageIdx++) {
    const slice = slices[pageIdx];
    const sliceBottomPx = slice.sliceTopPx + slice.sliceHeightPx;
    const drawWidthPt = slice.imageWidthPx * layoutGeom.scalePtPerPx;
    const drawHeightPt = slice.sliceHeightPx * layoutGeom.scalePtPerPx;

    const pageHeightPt =
      options.layout === 'single' && slices.length === 1
        ? Math.max(100, drawHeightPt + layoutGeom.marginPt * 2)
        : layoutGeom.pageHeightPt;

    const page = pdfDoc.addPage([layoutGeom.pageWidthPt, pageHeightPt]);
    const embeddedImg = await pdfDoc.embedJpg(slice.jpegBytes);

    const imgLeftPt = layoutGeom.marginPt;
    const imgTopPt = pageHeightPt - layoutGeom.marginPt;
    const imgBottomPt = imgTopPt - drawHeightPt;

    page.drawImage(embeddedImg, {
      x: imgLeftPt,
      y: imgBottomPt,
      width: drawWidthPt,
      height: drawHeightPt,
    });

    // Invisible selectable text layer (RenderingMode.Invisible = PDF `3 Tr`)
    if (options.includeTextLayer) {
      page.pushOperators(pushGraphicsState(), setTextRenderingMode(TextRenderingMode.Invisible));

      // On page 1, include invisible provenance line so plain-text extractors always see source URL & timestamp
      if (pageIdx === 0) {
        const provenance = sanitizeForWinAnsi(
          `[WaterShot] Title: ${metadata.title} | URL: ${metadata.url} | Captured: ${metadata.capturedAt}`
        );
        if (provenance) {
          page.drawText(provenance, {
            x: imgLeftPt,
            y: Math.min(pageHeightPt - 10, imgTopPt + 4),
            size: 6,
            font,
          });
        }
      }

      const pageWords = words.filter(
        (w) => w.y + w.height * 0.5 >= slice.sliceTopPx && w.y + w.height * 0.5 < sliceBottomPx
      );

      // Group words into visual lines so PDF text extractors output clean, spaced sentences
      const lines: DomTextWord[][] = [];
      for (const w of pageWords) {
        const lastLine = lines[lines.length - 1];
        if (lastLine) {
          const ref = lastLine[0];
          const tol = Math.max(4, Math.min(ref.height, w.height) * 0.6);
          if (Math.abs(w.y - ref.y) <= tol) {
            lastLine.push(w);
            continue;
          }
        }
        lines.push([w]);
      }

      const runs = lines.flatMap((line) => splitLineIntoRuns(line.sort((a, b) => a.x - b.x)));
      for (const run of runs) {
        const lineText = sanitizeForWinAnsi(run.map((w) => w.text).join(' ')).trim();
        if (!lineText) continue;

        const first = run[0];
        const relY = first.y - slice.sliceTopPx;
        const heightPt = Math.max(4, first.height * layoutGeom.scalePtPerPx);
        const nominalSize = Math.max(
          4,
          Math.min(48, (first.fontSize ? first.fontSize * layoutGeom.scalePtPerPx : heightPt * 0.85))
        );
        // Shrink to the run's on-page width so Helvetica never spills into the next column
        const runWidthPt =
          (Math.max(...run.map((w) => w.x + w.width)) - first.x) * layoutGeom.scalePtPerPx;
        const fontSize = Math.max(
          1,
          nominalSize * Math.min(1, runWidthPt / font.widthOfTextAtSize(lineText, nominalSize))
        );
        const xPt = imgLeftPt + Math.max(0, first.x * layoutGeom.scalePtPerPx);
        const yPt = imgTopPt - (relY * layoutGeom.scalePtPerPx + heightPt * 0.85);

        if (yPt >= 2 && yPt <= pageHeightPt - 2) {
          page.drawText(lineText, {
            x: xPt,
            y: yPt,
            size: fontSize,
            font,
          });
        }
      }

      page.pushOperators(popGraphicsState());
    }

    // Direct clickable URI Link annotations (no redirect proxies)
    for (const link of links) {
      for (const r of link.rects) {
        if (r.y + r.height <= slice.sliceTopPx || r.y >= sliceBottomPx) continue;
        const clippedTop = Math.max(r.y, slice.sliceTopPx) - slice.sliceTopPx;
        const clippedBottom = Math.min(r.y + r.height, sliceBottomPx) - slice.sliceTopPx;
        if (clippedBottom <= clippedTop) continue;

        const x1 = imgLeftPt + Math.max(0, r.x * layoutGeom.scalePtPerPx);
        const x2 = imgLeftPt + Math.min(drawWidthPt, (r.x + r.width) * layoutGeom.scalePtPerPx);
        const y2 = imgTopPt - clippedTop * layoutGeom.scalePtPerPx;
        const y1 = imgTopPt - clippedBottom * layoutGeom.scalePtPerPx;

        if (x2 <= x1 || y2 <= y1) continue;

        const linkAnnot = pdfDoc.context.register(
          pdfDoc.context.obj({
            Type: 'Annot',
            Subtype: 'Link',
            Rect: [x1, y1, x2, y2],
            Border: [0, 0, 0],
            A: {
              Type: 'Action',
              S: 'URI',
              URI: PDFString.of(link.href),
            },
          })
        );
        page.node.addAnnot(linkAnnot);
      }
    }
  }

  // Ensure Annots arrays are valid PDFName references (pdf-lib addAnnot handles this cleanly)
  void PDFName;
  return pdfDoc.save();
}

/**
 * Browser helper: slices a composited (already cropped & redacted) HTMLCanvasElement
 * into JPEG page buffers and produces the final agent-readable PDF Blob.
 */
export async function generateAgentPdfFromCanvas(
  canvas: HTMLCanvasElement,
  metadata: CaptureMetadata,
  domWords: DomTextWord[],
  domLinks: DomLink[],
  options: PdfExportOptions
): Promise<Blob> {
  const geom = computePageSlices(canvas.width, canvas.height, options.layout);
  const quality = options.jpegQuality ?? 0.92;
  const sliceInputs: PageSliceInput[] = [];

  const tempCanvas = document.createElement('canvas');
  const tempCtx = tempCanvas.getContext('2d');
  if (!tempCtx) throw new Error('Failed to create slice canvas context');

  for (const s of geom.slices) {
    tempCanvas.width = canvas.width;
    tempCanvas.height = s.heightPx;
    tempCtx.fillStyle = '#ffffff';
    tempCtx.fillRect(0, 0, tempCanvas.width, tempCanvas.height);
    tempCtx.drawImage(
      canvas,
      0,
      s.topPx,
      canvas.width,
      s.heightPx,
      0,
      0,
      canvas.width,
      s.heightPx
    );

    const blob = await new Promise<Blob>((resolve, reject) => {
      tempCanvas.toBlob(
        (b) => (b ? resolve(b) : reject(new Error('Failed to encode PDF page JPEG'))),
        'image/jpeg',
        quality
      );
    });
    const jpegBytes = new Uint8Array(await blob.arrayBuffer());

    sliceInputs.push({
      jpegBytes,
      sliceTopPx: s.topPx,
      sliceHeightPx: s.heightPx,
      imageWidthPx: canvas.width,
    });
  }

  const pdfBytes = await buildAgentPdfFromSlices(
    metadata,
    sliceInputs,
    domWords,
    domLinks,
    options
  );
  return new Blob([new Uint8Array(pdfBytes)], { type: 'application/pdf' });
}
