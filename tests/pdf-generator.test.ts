import { describe, expect, it } from 'vitest';
import { PDFArray, PDFDict, PDFDocument, PDFName, PDFRawStream, PDFString } from 'pdf-lib';
import { inflateSync } from 'node:zlib';
import {
  buildAgentPdfFromSlices,
  computePageSlices,
  filterAndTransformOverlays,
  mergeDomAndOcrWords,
  sanitizeForWinAnsi,
  splitLineIntoRuns,
} from '../src/pdf/pdf-generator';
import type { CaptureMetadata, DomLink, DomTextWord, RedactionRect } from '../src/shared/types';

// Minimal valid 1x1 white JPEG bytes for pure Node PDF generation tests
const TINY_JPEG_BASE64 =
  '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AVN//2Q==';
const TINY_JPEG = Uint8Array.from(Buffer.from(TINY_JPEG_BASE64, 'base64'));

describe('sanitizeForWinAnsi', () => {
  it('normalizes curly quotes, dashes, arrows, and strips unsupported codepoints', () => {
    const input = '“Hello” — ‘world’ → test\u00A0• ok 🚀';
    const out = sanitizeForWinAnsi(input);
    expect(out).toBe('"Hello" - \'world\' -> test * ok ');
  });
});

describe('filterAndTransformOverlays', () => {
  it('strips words and links overlapping redactions and shifts coordinates by crop', () => {
    const words: DomTextWord[] = [
      { text: 'PublicHeader', x: 100, y: 100, width: 120, height: 20 },
      { text: 'SECRET_API_KEY_999', x: 100, y: 200, width: 180, height: 20 },
      { text: 'OutsideCrop', x: 10, y: 10, width: 80, height: 20 },
    ];
    const links: DomLink[] = [
      { href: 'https://example.com/public', rects: [{ x: 100, y: 100, width: 120, height: 20 }] },
      { href: 'https://secret.internal/token', rects: [{ x: 100, y: 200, width: 180, height: 20 }] },
    ];
    const redactions: RedactionRect[] = [
      { id: 'r1', style: 'black', x: 90, y: 190, width: 220, height: 40 },
    ];
    const crop = { x: 80, y: 80, width: 400, height: 400 };

    const res = filterAndTransformOverlays(words, links, crop, redactions);
    expect(res.words).toHaveLength(1);
    expect(res.words[0].text).toBe('PublicHeader');
    expect(res.words[0].x).toBe(20);
    expect(res.words[0].y).toBe(20);

    expect(res.links).toHaveLength(1);
    expect(res.links[0].href).toBe('https://example.com/public');
    expect(res.links[0].rects[0].x).toBe(20);
  });
});

describe('mergeDomAndOcrWords', () => {
  it('keeps non-overlapping OCR words (e.g. inside images) without duplicating DOM text', () => {
    const dom: DomTextWord[] = [{ text: 'Heading', x: 10, y: 10, width: 80, height: 20 }];
    const ocr: DomTextWord[] = [
      { text: 'Heading', x: 12, y: 12, width: 76, height: 18 },
      { text: 'DiagramLabel', x: 10, y: 120, width: 110, height: 20 },
    ];
    const merged = mergeDomAndOcrWords(dom, ocr);
    expect(merged.map((w) => w.text)).toEqual(['Heading', 'DiagramLabel']);
  });
});

describe('splitLineIntoRuns', () => {
  it('separates side-by-side columns but keeps normally spaced words together', () => {
    const word = (text: string, x: number): DomTextWord => ({ text, x, y: 10, width: 50, height: 20 });
    const runs = splitLineIntoRuns([word('Left', 0), word('column', 56), word('Right', 300), word('column', 356)]);
    expect(runs.map((r) => r.map((w) => w.text).join(' '))).toEqual(['Left column', 'Right column']);
  });
});

describe('computePageSlices', () => {
  it('paginates tall captures into clean Letter pages', () => {
    const geom = computePageSlices(1200, 4000, 'letter');
    expect(geom.pageWidthPt).toBe(612);
    expect(geom.pageHeightPt).toBe(792);
    expect(geom.slices.length).toBeGreaterThanOrEqual(3);
    const totalCovered = geom.slices.reduce((acc, s) => acc + s.heightPx, 0);
    expect(totalCovered).toBe(4000);
  });

  it('auto-paginates single layout if height exceeds PDF 14,400pt limit', () => {
    const geom = computePageSlices(1000, 40000, 'single');
    expect(geom.slices.length).toBeGreaterThan(1);
    expect(geom.pageHeightPt).toBeLessThanOrEqual(14400);
  });
});

describe('buildAgentPdfFromSlices', () => {
  it('generates a valid multi-page searchable PDF with metadata, direct links, and zero redacted leaks', async () => {
    const metadata: CaptureMetadata = {
      url: 'https://example.com/article',
      title: 'Agent Readable Test Page',
      capturedAt: '2026-12-23T22:00:00.000Z',
      mode: 'full',
      devicePixelRatio: 2,
      width: 1200,
      height: 3200,
    };

    const geom = computePageSlices(1200, 3200, 'letter');
    const slices = geom.slices.map((s) => ({
      jpegBytes: TINY_JPEG,
      sliceTopPx: s.topPx,
      sliceHeightPx: s.heightPx,
      imageWidthPx: 1200,
    }));

    const words: DomTextWord[] = [
      { text: 'VisibleParagraph', x: 40, y: 100, width: 200, height: 24, fontSize: 20 },
      { text: 'SecondPageMarker', x: 40, y: 2000, width: 200, height: 24, fontSize: 20 },
      { text: 'TOP_SECRET_PASSWORD', x: 40, y: 300, width: 240, height: 24, fontSize: 20 },
    ];
    const links: DomLink[] = [
      { href: 'https://example.com/docs', rects: [{ x: 40, y: 100, width: 200, height: 24 }] },
      { href: 'https://secret.example/leak', rects: [{ x: 40, y: 300, width: 240, height: 24 }] },
    ];
    const redactions: RedactionRect[] = [
      { id: 'r1', style: 'black', x: 30, y: 290, width: 260, height: 40 },
    ];

    const pdfBytes = await buildAgentPdfFromSlices(metadata, slices, words, links, {
      layout: 'letter',
      includeTextLayer: true,
      redactions,
    });

    // Verify with pdf-lib reload
    const loaded = await PDFDocument.load(pdfBytes);
    expect(loaded.getPageCount()).toBe(slices.length);
    expect(loaded.getTitle()).toBe('Agent Readable Test Page');
    expect(loaded.getAuthor()).toBe('https://example.com/article');

    // Decompress all page content streams to verify invisible text layer (3 Tr) & zero redacted leaks
    const decodedStreams: string[] = [];
    for (const page of loaded.getPages()) {
      const contents = page.node.lookup(PDFName.of('Contents'));
      const streams: PDFRawStream[] = [];
      if (contents instanceof PDFRawStream) {
        streams.push(contents);
      } else if (contents instanceof PDFArray) {
        for (let i = 0; i < contents.size(); i++) {
          const item = contents.lookup(i);
          if (item instanceof PDFRawStream) streams.push(item);
        }
      }
      for (const s of streams) {
        decodedStreams.push(inflateSync(s.contents).toString('latin1'));
      }
    }
    const allRawStreams = decodedStreams.join('\n');
    // Decode PDF hex strings <...> Tj as well as literal text so we check actual extracted text
    const decodedText = allRawStreams.replace(/<([0-9A-Fa-f]+)>/g, (_, hex: string) =>
      Buffer.from(hex, 'hex').toString('latin1')
    );

    expect(allRawStreams).toContain('3 Tr');
    expect(decodedText).toContain('VisibleParagraph');
    expect(decodedText).toContain('SecondPageMarker');
    expect(decodedText).toContain('https://example.com/article');
    expect(decodedText).not.toContain('TOP_SECRET_PASSWORD');

    // Verify direct URI link annotations (and zero redacted links or FireShot proxies)
    const uris: string[] = [];
    for (const page of loaded.getPages()) {
      const annots = page.node.lookupMaybe(PDFName.of('Annots'), PDFArray);
      if (!annots) continue;
      for (let i = 0; i < annots.size(); i++) {
        const annot = annots.lookupMaybe(i, PDFDict);
        const action = annot?.lookupMaybe(PDFName.of('A'), PDFDict);
        const uri = action?.lookupMaybe(PDFName.of('URI'), PDFString);
        if (uri) uris.push(uri.decodeText());
      }
    }
    expect(uris).toContain('https://example.com/docs');
    expect(uris).not.toContain('https://secret.example/leak');
    expect(uris.join(' ')).not.toContain('getfireshot.com');
  });
});
