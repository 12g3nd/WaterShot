import type { DomLink, DomTextWord, Rect } from '../shared/types';

const SKIP_TAGS = new Set([
  'SCRIPT',
  'STYLE',
  'NOSCRIPT',
  'TEMPLATE',
  'SVG',
  'IFRAME',
  'OBJECT',
  'EMBED',
  'HEAD',
  'META',
  'LINK',
  'TITLE',
]);

function intersectRect(a: Rect, b: Rect): Rect | null {
  const x1 = Math.max(a.x, b.x);
  const y1 = Math.max(a.y, b.y);
  const x2 = Math.min(a.x + a.width, b.x + b.width);
  const y2 = Math.min(a.y + a.height, b.y + b.height);
  if (x2 <= x1 || y2 <= y1) return null;
  return { x: x1, y: y1, width: x2 - x1, height: y2 - y1 };
}

function isHiddenByStyle(el: Element): boolean {
  let cur: Element | null = el;
  while (cur && cur !== document.documentElement) {
    const cs = window.getComputedStyle(cur);
    if (
      cs.display === 'none' ||
      cs.visibility === 'hidden' ||
      cs.visibility === 'collapse' ||
      parseFloat(cs.opacity) === 0
    ) {
      return true;
    }
    // Screen-reader-only clip pattern (e.g., clip: rect(0 0 0 0))
    if (cs.position === 'absolute' && cs.clip && cs.clip.startsWith('rect(')) {
      const nums = cs.clip.match(/\d+/g);
      if (nums && nums.length === 4) {
        const top = Number(nums[0]);
        const right = Number(nums[1]);
        const bottom = Number(nums[2]);
        const left = Number(nums[3]);
        if (right - left <= 2 || bottom - top <= 2) return true;
      }
    }
    cur = cur.parentElement;
  }
  return false;
}

function collectTextNodes(root: Node, out: Text[]): void {
  const walker = document.createTreeWalker(
    root,
    NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT
  );
  let node: Node | null;
  while ((node = walker.nextNode())) {
    if (node.nodeType === Node.TEXT_NODE) {
      const parent = node.parentElement;
      if (parent && !SKIP_TAGS.has(parent.tagName) && node.textContent && node.textContent.trim().length > 0) {
        out.push(node as Text);
      }
    } else if (node.nodeType === Node.ELEMENT_NODE) {
      const el = node as Element;
      if (el.shadowRoot) {
        collectTextNodes(el.shadowRoot, out);
      }
    }
  }
}

/**
 * Clip rect imposed by overflow ancestors strictly inside `root`. The root itself is excluded:
 * for inner scroll containers its whole scrolled content is captured, not just the visible part.
 */
function getAncestorClipRect(el: Element, root: Element): Rect | null {
  if (el === root) return null;
  let clip: Rect | null = null;
  let cur = el.parentElement;
  while (cur && cur !== root && cur !== document.documentElement && cur !== document.body) {
    const cs = window.getComputedStyle(cur);
    const ox = cs.overflowX;
    const oy = cs.overflowY;
    if (
      ox === 'hidden' || ox === 'clip' || ox === 'scroll' || ox === 'auto' ||
      oy === 'hidden' || oy === 'clip' || oy === 'scroll' || oy === 'auto'
    ) {
      const r = cur.getBoundingClientRect();
      const box: Rect = {
        x: r.left,
        y: r.top,
        width: cs.display === 'inline' ? r.width : Math.min(r.width, cur.clientWidth || r.width),
        height: cs.display === 'inline' ? r.height : Math.min(r.height, cur.clientHeight || r.height),
      };
      clip = clip ? intersectRect(clip, box) : box;
      if (!clip) return { x: 0, y: 0, width: 0, height: 0 };
    }
    cur = cur.parentElement;
  }
  return clip;
}

/**
 * Extract all visible text words with exact bounding boxes in stitched image pixel coordinates,
 * sorted into visual reading order for clean agent PDF text extraction.
 */
export function extractDomText(
  root: Element,
  scrollOffsetX: number,
  scrollOffsetY: number,
  originX: number,
  originY: number,
  captureBoundsCss: Rect,
  dpr: number
): DomTextWord[] {
  const textNodes: Text[] = [];
  collectTextNodes(root, textNodes);

  const words: DomTextWord[] = [];
  const range = document.createRange();

  for (const textNode of textNodes) {
    const parent = textNode.parentElement;
    if (!parent) continue;
    const parentRect = parent.getBoundingClientRect();
    if (parentRect.width < 1 || parentRect.height < 1) continue;
    if (isHiddenByStyle(parent)) continue;

    const cs = window.getComputedStyle(parent);
    const fontSizeCss = parseFloat(cs.fontSize) || 14;
    const clipRect = getAncestorClipRect(parent, root);
    if (clipRect && (clipRect.width <= 0 || clipRect.height <= 0)) continue;

    const raw = textNode.textContent ?? '';
    const wordRegex = /\S+/g;
    let match: RegExpExecArray | null;

    while ((match = wordRegex.exec(raw)) !== null) {
      const start = match.index;
      const end = start + match[0].length;
      try {
        range.setStart(textNode, start);
        range.setEnd(textNode, end);
      } catch {
        continue;
      }

      const clientRects = range.getClientRects();
      if (clientRects.length === 0) continue;

      // Use first non-empty rect (words rarely wrap mid-word, and if they do, first rect anchors position)
      let chosen: Rect | null = null;
      for (let i = 0; i < clientRects.length; i++) {
        const cr = clientRects[i];
        if (cr.width < 0.5 || cr.height < 0.5) continue;
        let box: Rect = { x: cr.left, y: cr.top, width: cr.width, height: cr.height };
        if (clipRect) {
          const clipped = intersectRect(box, clipRect);
          if (!clipped) continue;
          box = clipped;
        }
        chosen = box;
        break;
      }

      if (!chosen) continue;

      // Convert viewport rect -> document/container-relative -> capture-relative CSS coords
      const docX = chosen.x + scrollOffsetX - originX;
      const docY = chosen.y + scrollOffsetY - originY;
      const rel: Rect = { x: docX, y: docY, width: chosen.width, height: chosen.height };

      const inBounds = intersectRect(rel, captureBoundsCss);
      if (!inBounds) continue;

      words.push({
        text: match[0],
        x: Math.round((inBounds.x - captureBoundsCss.x) * dpr),
        y: Math.round((inBounds.y - captureBoundsCss.y) * dpr),
        width: Math.max(1, Math.round(inBounds.width * dpr)),
        height: Math.max(1, Math.round(inBounds.height * dpr)),
        fontSize: Math.round(fontSizeCss * dpr),
      });
    }
  }

  // Sort in clean visual reading order: group lines within half a line height, then left-to-right
  words.sort((a, b) => {
    const lineTolerance = Math.max(4, Math.min(a.height, b.height) * 0.55);
    if (Math.abs(a.y - b.y) <= lineTolerance) {
      return a.x - b.x;
    }
    return a.y - b.y;
  });

  return words;
}

/**
 * Extract visible clickable hyperlinks with direct real hrefs (no tracking redirects).
 */
export function extractDomLinks(
  root: Element,
  scrollOffsetX: number,
  scrollOffsetY: number,
  originX: number,
  originY: number,
  captureBoundsCss: Rect,
  dpr: number
): DomLink[] {
  const anchors = root.querySelectorAll<HTMLAnchorElement>('a[href]');
  const linkMap = new Map<string, Rect[]>();

  for (const a of anchors) {
    const href = a.href;
    if (!href) continue;
    if (!/^(https?:|mailto:|tel:)/i.test(href)) continue;
    if (isHiddenByStyle(a)) continue;

    const clipRect = getAncestorClipRect(a, root);
    const clientRects = a.getClientRects();
    const collected: Rect[] = [];

    for (let i = 0; i < clientRects.length; i++) {
      const cr = clientRects[i];
      if (cr.width < 2 || cr.height < 2) continue;
      let box: Rect = { x: cr.left, y: cr.top, width: cr.width, height: cr.height };
      if (clipRect) {
        const clipped = intersectRect(box, clipRect);
        if (!clipped) continue;
        box = clipped;
      }
      const rel: Rect = {
        x: box.x + scrollOffsetX - originX,
        y: box.y + scrollOffsetY - originY,
        width: box.width,
        height: box.height,
      };
      const inBounds = intersectRect(rel, captureBoundsCss);
      if (!inBounds) continue;

      collected.push({
        x: Math.round((inBounds.x - captureBoundsCss.x) * dpr),
        y: Math.round((inBounds.y - captureBoundsCss.y) * dpr),
        width: Math.max(1, Math.round(inBounds.width * dpr)),
        height: Math.max(1, Math.round(inBounds.height * dpr)),
      });
    }

    if (collected.length > 0) {
      const existing = linkMap.get(href);
      if (existing) {
        existing.push(...collected);
      } else {
        linkMap.set(href, collected);
      }
    }
  }

  return Array.from(linkMap.entries()).map(([href, rects]) => ({ href, rects }));
}
