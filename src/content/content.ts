import type { CaptureMode, Rect } from '../shared/types';
import { ScrollCaptureSession } from './scroll-engine';
import { selectRegionOverlay } from './selection-overlay';

declare global {
  interface Window {
    __watershotLoaded?: boolean;
  }
}

if (!window.__watershotLoaded) {
  window.__watershotLoaded = true;
  const session = new ScrollCaptureSession();

  browser.runtime.onMessage.addListener((msg: unknown) => {
    const message = msg as { type: string; mode?: CaptureMode; selectionRect?: Rect | null };
    switch (message.type) {
      case 'watershot:ping':
        return Promise.resolve({ ok: true });

      case 'watershot:select-region':
        return selectRegionOverlay().then((rect) => ({ ok: true, rect }));

      case 'watershot:init-capture':
        return session.init(message.mode ?? 'full', message.selectionRect ?? null);

      case 'watershot:scroll-next':
        return session.scrollNext();

      case 'watershot:finish-capture':
        return session.finish();

      case 'watershot:abort-capture':
        session.restore();
        return Promise.resolve({ ok: true });

      default:
        return undefined;
    }
  });
}
