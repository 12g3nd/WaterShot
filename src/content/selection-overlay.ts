import type { Rect } from '../shared/types';

/**
 * Interactive drag-to-select region overlay injected on demand.
 * Returns the selected viewport-relative CSS rectangle, or null if canceled (Escape).
 */
export function selectRegionOverlay(): Promise<Rect | null> {
  return new Promise((resolve) => {
    const existing = document.getElementById('__watershot_selection_root');
    if (existing) existing.remove();

    const host = document.createElement('div');
    host.id = '__watershot_selection_root';
    Object.assign(host.style, {
      position: 'fixed',
      inset: '0',
      zIndex: '2147483647',
      cursor: 'crosshair',
      background: 'rgba(15, 23, 42, 0.28)',
      userSelect: 'none',
    });

    const box = document.createElement('div');
    Object.assign(box.style, {
      position: 'fixed',
      border: '2px solid #38bdf8',
      background: 'rgba(56, 189, 248, 0.14)',
      boxShadow: '0 0 0 9999px rgba(15, 23, 42, 0.35)',
      display: 'none',
      pointerEvents: 'none',
    });

    const hint = document.createElement('div');
    hint.textContent = 'Drag to select a region, or press Esc to cancel';
    Object.assign(hint.style, {
      position: 'fixed',
      top: '16px',
      left: '50%',
      transform: 'translateX(-50%)',
      background: '#0f172a',
      color: '#f8fafc',
      padding: '8px 14px',
      borderRadius: '8px',
      fontFamily: 'system-ui, -apple-system, sans-serif',
      fontSize: '13px',
      fontWeight: '500',
      boxShadow: '0 8px 24px rgba(0,0,0,0.35)',
      border: '1px solid rgba(148,163,184,0.25)',
      pointerEvents: 'none',
    });

    const badge = document.createElement('div');
    Object.assign(badge.style, {
      position: 'fixed',
      background: '#0284c7',
      color: '#ffffff',
      padding: '3px 8px',
      borderRadius: '4px',
      fontFamily: 'ui-monospace, SFMono-Regular, monospace',
      fontSize: '12px',
      display: 'none',
      pointerEvents: 'none',
    });

    host.appendChild(box);
    host.appendChild(hint);
    host.appendChild(badge);
    document.documentElement.appendChild(host);

    let startX = 0;
    let startY = 0;
    let dragging = false;

    const cleanup = () => {
      window.removeEventListener('keydown', onKeyDown, true);
      host.remove();
    };

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        cleanup();
        resolve(null);
      }
    };

    const onMouseDown = (e: MouseEvent) => {
      if (e.button !== 0) return;
      e.preventDefault();
      dragging = true;
      startX = e.clientX;
      startY = e.clientY;
      box.style.display = 'block';
      badge.style.display = 'block';
      host.style.background = 'transparent';
      updateBox(e.clientX, e.clientY);
    };

    const updateBox = (curX: number, curY: number) => {
      const x = Math.min(startX, curX);
      const y = Math.min(startY, curY);
      const w = Math.abs(curX - startX);
      const h = Math.abs(curY - startY);
      box.style.left = `${x}px`;
      box.style.top = `${y}px`;
      box.style.width = `${w}px`;
      box.style.height = `${h}px`;
      badge.textContent = `${Math.round(w)} × ${Math.round(h)}`;
      badge.style.left = `${Math.min(window.innerWidth - 96, x + 6)}px`;
      badge.style.top = `${Math.max(8, y - 26)}px`;
    };

    const onMouseMove = (e: MouseEvent) => {
      if (!dragging) return;
      e.preventDefault();
      updateBox(e.clientX, e.clientY);
    };

    const onMouseUp = (e: MouseEvent) => {
      if (!dragging) return;
      dragging = false;
      const x = Math.min(startX, e.clientX);
      const y = Math.min(startY, e.clientY);
      const width = Math.abs(e.clientX - startX);
      const height = Math.abs(e.clientY - startY);
      cleanup();

      if (width < 8 || height < 8) {
        resolve(null);
      } else {
        // Wait two animation frames so overlay is fully painted away before captureVisibleTab
        requestAnimationFrame(() => requestAnimationFrame(() => resolve({ x, y, width, height })));
      }
    };

    window.addEventListener('keydown', onKeyDown, true);
    host.addEventListener('mousedown', onMouseDown);
    window.addEventListener('mousemove', onMouseMove);
    window.addEventListener('mouseup', onMouseUp, { once: true });
  });
}
