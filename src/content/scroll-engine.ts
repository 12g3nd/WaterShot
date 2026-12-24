import type { CaptureInitResponse, CaptureMode, FinishCaptureResponse, Rect, ScrollStepResponse } from '../shared/types';
import { extractDomLinks, extractDomText } from './dom-extractor';

interface StyleBackup {
  element: HTMLElement;
  property: string;
  value: string;
  priority: string;
}

const STICKY_OVERLAP_PX = 140;
const MAX_CAPTURE_HEIGHT_CSS = 32000;
const SCROLL_SETTLE_MS = 140;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function getRootScroller(): HTMLElement {
  return (document.scrollingElement as HTMLElement | null) ?? document.documentElement ?? document.body;
}

function isScrollableElement(el: Element): boolean {
  const cs = window.getComputedStyle(el);
  const oy = cs.overflowY;
  const ox = cs.overflowX;
  const scrollableY = (oy === 'auto' || oy === 'scroll' || oy === 'overlay') && el.scrollHeight > el.clientHeight + 20;
  const scrollableX = (ox === 'auto' || ox === 'scroll' || ox === 'overlay') && el.scrollWidth > el.clientWidth + 20;
  return scrollableY || scrollableX;
}

/**
 * Detect SPA inner scroll containers when the root document itself does not scroll
 * (learned from FireShot's findScrolledElement heuristic).
 */
function findScrollContainer(): HTMLElement | null {
  const root = getRootScroller();
  const rootScrollsY = root.scrollHeight > window.innerHeight + 40;
  if (rootScrollsY) return null;

  let best: HTMLElement | null = null;
  let bestArea = 0;
  const walker = document.createTreeWalker(document.body ?? document.documentElement, NodeFilter.SHOW_ELEMENT);
  let node: Node | null;
  while ((node = walker.nextNode())) {
    const el = node as HTMLElement;
    if (el === document.body || el === document.documentElement) continue;
    if (!isScrollableElement(el)) continue;
    const rect = el.getBoundingClientRect();
    if (rect.width < window.innerWidth * 0.45 || rect.height < window.innerHeight * 0.5) continue;
    const area = rect.width * rect.height;
    if (area > bestArea) {
      bestArea = area;
      best = el;
    }
  }
  return best;
}

export class ScrollCaptureSession {
  private mode: CaptureMode = 'full';
  private scroller: HTMLElement = getRootScroller();
  private innerContainer: HTMLElement | null = null;
  private containerRect: Rect | null = null;
  private selectionRect: Rect | null = null;

  private origScrollX = 0;
  private origScrollY = 0;
  private totalWidth = 0;
  private totalHeight = 0;
  private viewportWidth = 0;
  private viewportHeight = 0;
  private originX = 0;
  private originY = 0;

  private styleBackups: StyleBackup[] = [];
  private hiddenFixed: StyleBackup[] = [];
  private injectedStyle: HTMLStyleElement | null = null;

  private currentRow = 0;
  private currentCol = 0;
  private started = false;
  private finished = false;
  private fixedHiddenApplied = false;

  private setStyle(el: HTMLElement, prop: string, val: string, bucket = this.styleBackups): void {
    bucket.push({
      element: el,
      property: prop,
      value: el.style.getPropertyValue(prop),
      priority: el.style.getPropertyPriority(prop),
    });
    el.style.setProperty(prop, val, 'important');
  }

  private restoreBucket(bucket: StyleBackup[]): void {
    for (let i = bucket.length - 1; i >= 0; i--) {
      const b = bucket[i];
      if (b.value) {
        b.element.style.setProperty(b.property, b.value, b.priority);
      } else {
        b.element.style.removeProperty(b.property);
      }
    }
    bucket.length = 0;
  }

  private hideScrollbarsAndFixBehaviors(): void {
    this.setStyle(document.documentElement, 'scroll-behavior', 'unset');
    this.setStyle(document.documentElement, 'scrollbar-width', 'none');
    if (document.body) {
      this.setStyle(document.body, 'scrollbar-width', 'none');
    }
    if (this.innerContainer) {
      this.setStyle(this.innerContainer, 'scroll-behavior', 'unset');
      this.setStyle(this.innerContainer, 'scrollbar-width', 'none');
    }

    const style = document.createElement('style');
    style.id = '__watershot_capture_style';
    style.textContent = `
      html::-webkit-scrollbar, body::-webkit-scrollbar, *::-webkit-scrollbar {
        display: none !important;
        width: 0 !important;
        height: 0 !important;
      }
    `;
    (document.head ?? document.documentElement).appendChild(style);
    this.injectedStyle = style;

    // Disable background-attachment: fixed so backgrounds don't smear across stitched tiles
    const walker = document.createTreeWalker(document.documentElement, NodeFilter.SHOW_ELEMENT);
    let node: Node | null;
    while ((node = walker.nextNode())) {
      const el = node as HTMLElement;
      const cs = window.getComputedStyle(el);
      if (cs.backgroundAttachment === 'fixed') {
        this.setStyle(el, 'background-attachment', 'scroll');
      }
    }
  }

  /**
   * Hide position:fixed and position:sticky overlays after tile 0 so headers/chat widgets
   * don't repeat on every scrolled tile.
   */
  private hideFixedAndSticky(): void {
    if (this.fixedHiddenApplied) return;
    this.fixedHiddenApplied = true;

    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const walker = document.createTreeWalker(document.documentElement, NodeFilter.SHOW_ELEMENT);
    let node: Node | null;

    while ((node = walker.nextNode())) {
      const el = node as HTMLElement;
      if (el === this.scroller || el === document.body || el === document.documentElement) continue;
      if (this.innerContainer && el.contains(this.innerContainer)) continue;

      const cs = window.getComputedStyle(el);
      if (cs.display === 'none' || parseFloat(cs.opacity) === 0) continue;

      const pos = cs.position;
      if (pos !== 'fixed' && pos !== 'sticky') continue;

      const rect = el.getBoundingClientRect();
      // Skip full-viewport application wrappers
      if (rect.width > vw * 0.92 && rect.height > vh * 0.92) continue;
      if (rect.width <= 0 || rect.height <= 0) continue;

      this.setStyle(el, 'opacity', '0', this.hiddenFixed);
      this.setStyle(el, 'animation', 'none', this.hiddenFixed);
      this.setStyle(el, 'transition-duration', '0s', this.hiddenFixed);
    }
  }

  async init(mode: CaptureMode, selectionRect?: Rect | null): Promise<CaptureInitResponse> {
    this.restore();
    this.mode = mode;
    this.started = false;
    this.finished = false;
    this.fixedHiddenApplied = false;
    this.currentRow = 0;
    this.currentCol = 0;

    this.innerContainer = mode === 'full' ? findScrollContainer() : null;
    this.scroller = this.innerContainer ?? getRootScroller();
    this.origScrollX = this.scroller.scrollLeft;
    this.origScrollY = this.scroller.scrollTop;

    this.hideScrollbarsAndFixBehaviors();

    if (this.innerContainer) {
      const r = this.innerContainer.getBoundingClientRect();
      this.containerRect = {
        x: Math.max(0, Math.round(r.left)),
        y: Math.max(0, Math.round(r.top)),
        width: Math.round(this.innerContainer.clientWidth),
        height: Math.round(this.innerContainer.clientHeight),
      };
      this.viewportWidth = this.containerRect.width;
      this.viewportHeight = this.containerRect.height;
      this.totalWidth = Math.max(this.innerContainer.scrollWidth, this.viewportWidth);
      this.totalHeight = Math.min(
        MAX_CAPTURE_HEIGHT_CSS,
        Math.max(this.innerContainer.scrollHeight, this.viewportHeight)
      );
      this.originX = 0;
      this.originY = 0;
      this.scroller.scrollTop = 0;
      this.scroller.scrollLeft = 0;
    } else {
      this.containerRect = null;
      this.viewportWidth = window.innerWidth;
      this.viewportHeight = window.innerHeight;

      if (mode === 'visible') {
        this.originX = this.origScrollX;
        this.originY = this.origScrollY;
        this.totalWidth = this.viewportWidth;
        this.totalHeight = this.viewportHeight;
      } else if (mode === 'selection' && selectionRect) {
        this.selectionRect = selectionRect;
        this.originX = this.origScrollX;
        this.originY = this.origScrollY;
        this.totalWidth = this.viewportWidth;
        this.totalHeight = this.viewportHeight;
      } else {
        const docEl = document.documentElement;
        const body = document.body;
        this.originX = 0;
        this.originY = 0;
        this.totalWidth = Math.max(
          docEl?.scrollWidth ?? 0,
          body?.scrollWidth ?? 0,
          this.viewportWidth
        );
        this.totalHeight = Math.min(
          MAX_CAPTURE_HEIGHT_CSS,
          Math.max(
            docEl?.scrollHeight ?? 0,
            body?.scrollHeight ?? 0,
            this.viewportHeight
          )
        );
        this.scroller.scrollTop = 0;
        this.scroller.scrollLeft = 0;
      }
    }

    await sleep(SCROLL_SETTLE_MS);

    return {
      ok: true,
      url: window.location.href,
      title: document.title.replace(/[\u200B\u00A0]/g, ' ').trim() || 'Untitled Page',
      devicePixelRatio: window.devicePixelRatio || 1,
      viewportWidth: this.viewportWidth,
      viewportHeight: this.viewportHeight,
      totalWidth: this.totalWidth,
      totalHeight: this.totalHeight,
      originX: this.originX,
      originY: this.originY,
      containerRect: this.containerRect,
      selectionRect: this.selectionRect,
    };
  }

  async scrollNext(): Promise<ScrollStepResponse> {
    if (this.finished) {
      return { ok: true, done: true, scrollX: 0, scrollY: 0, rowIndex: this.currentRow, colIndex: this.currentCol, progress: 100 };
    }

    if (!this.started) {
      this.started = true;
      if (this.mode === 'visible' || this.mode === 'selection') {
        this.finished = true;
      }
      return {
        ok: true,
        done: false,
        scrollX: this.scroller.scrollLeft - this.originX,
        scrollY: this.scroller.scrollTop - this.originY,
        rowIndex: 0,
        colIndex: 0,
        progress: this.finished ? 100 : Math.min(99, Math.round((this.viewportHeight / Math.max(1, this.totalHeight)) * 100)),
      };
    }

    // Hide fixed/sticky elements for all tiles after the first row/col
    this.hideFixedAndSticky();

    const stepX = Math.max(100, this.viewportWidth - 40);
    const stepY = Math.max(120, this.viewportHeight - STICKY_OVERLAP_PX);

    // Horizontal advance first if page is wider than viewport
    const curX = this.scroller.scrollLeft;
    if (curX + this.viewportWidth < this.totalWidth - 2) {
      const nextX = Math.min(curX + stepX, this.totalWidth - this.viewportWidth);
      this.scroller.scrollLeft = nextX;
      if (Math.abs(this.scroller.scrollLeft - curX) > 1) {
        this.currentCol++;
        await sleep(SCROLL_SETTLE_MS);
        return {
          ok: true,
          done: false,
          scrollX: this.scroller.scrollLeft - this.originX,
          scrollY: this.scroller.scrollTop - this.originY,
          rowIndex: this.currentRow,
          colIndex: this.currentCol,
          progress: Math.min(99, Math.round(((this.scroller.scrollTop + this.viewportHeight) / Math.max(1, this.totalHeight)) * 100)),
        };
      }
    }

    // Vertical advance
    const curY = this.scroller.scrollTop;
    if (curY + this.viewportHeight < this.totalHeight - 2) {
      const nextY = Math.min(curY + stepY, this.totalHeight - this.viewportHeight);
      this.scroller.scrollLeft = 0;
      this.scroller.scrollTop = nextY;
      if (Math.abs(this.scroller.scrollTop - curY) > 1) {
        this.currentRow++;
        this.currentCol = 0;
        await sleep(SCROLL_SETTLE_MS);
        // Re-check dynamic height growth (lazy-loaded pages) within cap
        if (!this.innerContainer) {
          const grown = Math.max(document.documentElement.scrollHeight, document.body?.scrollHeight ?? 0);
          if (grown > this.totalHeight) {
            this.totalHeight = Math.min(MAX_CAPTURE_HEIGHT_CSS, grown);
          }
        }
        return {
          ok: true,
          done: false,
          scrollX: this.scroller.scrollLeft - this.originX,
          scrollY: this.scroller.scrollTop - this.originY,
          rowIndex: this.currentRow,
          colIndex: this.currentCol,
          progress: Math.min(99, Math.round(((this.scroller.scrollTop + this.viewportHeight) / Math.max(1, this.totalHeight)) * 100)),
        };
      }
    }

    this.finished = true;
    return {
      ok: true,
      done: true,
      scrollX: this.scroller.scrollLeft - this.originX,
      scrollY: this.scroller.scrollTop - this.originY,
      rowIndex: this.currentRow,
      colIndex: this.currentCol,
      progress: 100,
    };
  }

  async finish(): Promise<FinishCaptureResponse> {
    try {
      // Restore hidden fixed elements before DOM extraction so header text/links are included
      this.restoreBucket(this.hiddenFixed);
      if (this.mode === 'full') {
        this.scroller.scrollTop = 0;
        this.scroller.scrollLeft = 0;
        await sleep(40);
      }

      const dpr = window.devicePixelRatio || 1;
      const rootEl = this.innerContainer ?? document.body ?? document.documentElement;
      const scrollOffX = this.innerContainer ? this.innerContainer.scrollLeft - this.containerRect!.x : this.scroller.scrollLeft;
      const scrollOffY = this.innerContainer ? this.innerContainer.scrollTop - this.containerRect!.y : this.scroller.scrollTop;

      const captureBounds: Rect =
        this.mode === 'selection' && this.selectionRect
          ? this.selectionRect
          : { x: 0, y: 0, width: this.totalWidth, height: this.totalHeight };

      const words = extractDomText(
        rootEl,
        scrollOffX,
        scrollOffY,
        this.originX,
        this.originY,
        captureBounds,
        dpr
      );
      const links = extractDomLinks(
        rootEl,
        scrollOffX,
        scrollOffY,
        this.originX,
        this.originY,
        captureBounds,
        dpr
      );

      return { ok: true, words, links };
    } finally {
      this.restore();
    }
  }

  restore(): void {
    this.restoreBucket(this.hiddenFixed);
    this.restoreBucket(this.styleBackups);
    if (this.injectedStyle) {
      this.injectedStyle.remove();
      this.injectedStyle = null;
    }
    try {
      this.scroller.scrollLeft = this.origScrollX;
      this.scroller.scrollTop = this.origScrollY;
    } catch {
      // Ignore if DOM detached
    }
  }
}
