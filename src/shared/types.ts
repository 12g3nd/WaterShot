export type CaptureMode = 'full' | 'visible' | 'selection';

export type QuickAction = 'result' | 'quick-pdf' | 'quick-ocr';

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface DomTextWord {
  /** Word text in visual reading order */
  text: string;
  /** Bounding box in stitched image pixel coordinates */
  x: number;
  y: number;
  width: number;
  height: number;
  /** Approximate font size in CSS pixels (scaled to image pixels) */
  fontSize?: number;
}

export interface DomLink {
  href: string;
  rects: Rect[];
}

export interface CaptureTile {
  /** Data URL of viewport PNG from tabs.captureVisibleTab */
  dataUrl: string;
  /** Scroll offset of this tile in CSS pixels relative to capture origin */
  scrollX: number;
  scrollY: number;
  /** Whether this is the first row (keep sticky header) */
  rowIndex: number;
  colIndex: number;
}

export interface CaptureMetadata {
  url: string;
  title: string;
  capturedAt: string; // ISO-8601
  mode: CaptureMode;
  devicePixelRatio: number;
  /** Stitched full canvas width & height in image pixels */
  width: number;
  height: number;
}

export interface StoredCapture {
  id: string;
  metadata: CaptureMetadata;
  /** Stitched image PNG blob */
  imageBlob: Blob;
  /** Extracted live-DOM text words in image pixel coordinates */
  domWords: DomTextWord[];
  /** Extracted clickable links in image pixel coordinates */
  domLinks: DomLink[];
  /** Optional quick action to trigger automatically in result tab */
  autoAction?: 'pdf' | 'ocr';
}

export type RedactionStyle = 'black' | 'blur';

export interface RedactionRect extends Rect {
  id: string;
  style: RedactionStyle;
}

export type PdfPageLayout = 'letter' | 'a4' | 'single';

export interface PdfExportOptions {
  layout: PdfPageLayout;
  /** Include invisible DOM text layer (always recommended for agent readability) */
  includeTextLayer: boolean;
  /** Optional extra OCR words (e.g. from images/canvases or full OCR pass) */
  ocrWords?: DomTextWord[];
  /** Active crop region in original image pixel coordinates */
  crop?: Rect | null;
  /** Redaction boxes in original image pixel coordinates (pixels & text/links inside are stripped) */
  redactions?: RedactionRect[];
  /** JPEG quality (0.5 - 0.98) for page images inside PDF */
  jpegQuality?: number;
}

export interface OcrResult {
  text: string;
  words: DomTextWord[];
  confidence: number;
  language: string;
}

// Content <-> Background runtime messages
export interface CaptureInitResponse {
  ok: true;
  url: string;
  title: string;
  devicePixelRatio: number;
  viewportWidth: number;
  viewportHeight: number;
  totalWidth: number;
  totalHeight: number;
  originX: number;
  originY: number;
  /** If capturing an inner scrollable element, its viewport offset & size */
  containerRect: Rect | null;
  /** If selection mode, the selected rect in capture-relative CSS pixels */
  selectionRect: Rect | null;
}

export interface ScrollStepResponse {
  ok: true;
  done: boolean;
  scrollX: number;
  scrollY: number;
  rowIndex: number;
  colIndex: number;
  progress: number;
}

export interface FinishCaptureResponse {
  ok: true;
  words: DomTextWord[];
  links: DomLink[];
}
