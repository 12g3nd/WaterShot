import { saveCapture } from '../shared/storage';
import type {
  CaptureInitResponse,
  CaptureMode,
  CaptureTile,
  FinishCaptureResponse,
  QuickAction,
  Rect,
  ScrollStepResponse,
  StoredCapture,
} from '../shared/types';
import { stitchTiles } from './stitcher';

let captureInProgress = false;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function setBadge(text: string, color = '#0284c7'): Promise<void> {
  try {
    await browser.action.setBadgeBackgroundColor({ color });
    await browser.action.setBadgeText({ text });
  } catch {
    // Ignore badge errors
  }
}

async function ensureContentScript(tabId: number): Promise<void> {
  try {
    const res = (await browser.tabs.sendMessage(tabId, { type: 'watershot:ping' })) as
      | { ok?: boolean }
      | undefined;
    if (res?.ok) return;
  } catch {
    // Not injected yet
  }
  await browser.scripting.executeScript({
    target: { tabId },
    files: ['content.js'],
  });
}

async function runCapture(mode: CaptureMode, quickAction: QuickAction = 'result'): Promise<void> {
  if (captureInProgress) return;
  captureInProgress = true;

  const [tab] = await browser.tabs.query({ active: true, currentWindow: true });
  if (!tab?.id || !tab.windowId) {
    captureInProgress = false;
    throw new Error('No active tab found');
  }

  const tabId = tab.id;
  const windowId = tab.windowId;

  try {
    await ensureContentScript(tabId);

    let selectionRect: Rect | null = null;
    if (mode === 'selection') {
      const sel = (await browser.tabs.sendMessage(tabId, {
        type: 'watershot:select-region',
      })) as { ok: boolean; rect: Rect | null };
      if (!sel?.rect) {
        return; // User canceled selection
      }
      selectionRect = sel.rect;
    }

    await setBadge('...');
    const init = (await browser.tabs.sendMessage(tabId, {
      type: 'watershot:init-capture',
      mode,
      selectionRect,
    })) as CaptureInitResponse;

    const tiles: CaptureTile[] = [];
    const maxTiles = 60;

    for (let stepIdx = 0; stepIdx < maxTiles; stepIdx++) {
      const step = (await browser.tabs.sendMessage(tabId, {
        type: 'watershot:scroll-next',
      })) as ScrollStepResponse;

      if (step.done && stepIdx > 0) {
        break;
      }

      if (mode === 'full') {
        await setBadge(`${Math.min(99, step.progress)}%`);
      }

      const dataUrl = await browser.tabs.captureVisibleTab(windowId, { format: 'png' });
      tiles.push({
        dataUrl,
        scrollX: step.scrollX,
        scrollY: step.scrollY,
        rowIndex: step.rowIndex,
        colIndex: step.colIndex,
      });

      if (step.done) break;
      await sleep(60);
    }

    await setBadge('DOM');
    const finished = (await browser.tabs.sendMessage(tabId, {
      type: 'watershot:finish-capture',
    })) as FinishCaptureResponse;

    await setBadge('...');
    const stitched = await stitchTiles(init, tiles);

    const captureId = `ws_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const record: StoredCapture = {
      id: captureId,
      metadata: {
        url: init.url,
        title: init.title,
        capturedAt: new Date().toISOString(),
        mode,
        devicePixelRatio: init.devicePixelRatio,
        width: stitched.width,
        height: stitched.height,
      },
      imageBlob: stitched.blob,
      domWords: finished.words,
      domLinks: finished.links,
      autoAction: quickAction === 'quick-pdf' ? 'pdf' : quickAction === 'quick-ocr' ? 'ocr' : undefined,
    };

    await saveCapture(record);

    const resultUrl = browser.runtime.getURL(`result.html?id=${encodeURIComponent(captureId)}`);
    await browser.tabs.create({ url: resultUrl });
  } catch (err) {
    console.error('[WaterShot] Capture error:', err);
    try {
      await browser.tabs.sendMessage(tabId, { type: 'watershot:abort-capture' });
    } catch {
      // Ignore cleanup error
    }
    throw err;
  } finally {
    await setBadge('');
    captureInProgress = false;
  }
}

// Context menus
browser.runtime.onInstalled.addListener(() => {
  browser.contextMenus.removeAll().then(() => {
    browser.contextMenus.create({
      id: 'ws-root',
      title: 'WaterShot',
      contexts: ['page', 'selection', 'image'],
    });
    browser.contextMenus.create({
      id: 'ws-full',
      parentId: 'ws-root',
      title: 'Capture Full Page',
      contexts: ['page', 'selection', 'image'],
    });
    browser.contextMenus.create({
      id: 'ws-visible',
      parentId: 'ws-root',
      title: 'Capture Visible Area',
      contexts: ['page', 'selection', 'image'],
    });
    browser.contextMenus.create({
      id: 'ws-selection',
      parentId: 'ws-root',
      title: 'Capture Selected Region',
      contexts: ['page', 'selection', 'image'],
    });
    browser.contextMenus.create({
      id: 'ws-sep',
      parentId: 'ws-root',
      type: 'separator',
      contexts: ['page', 'selection', 'image'],
    });
    browser.contextMenus.create({
      id: 'ws-quick-pdf',
      parentId: 'ws-root',
      title: 'Full Page → Agent PDF',
      contexts: ['page', 'selection', 'image'],
    });
    browser.contextMenus.create({
      id: 'ws-quick-ocr',
      parentId: 'ws-root',
      title: 'Selected Region → Local OCR',
      contexts: ['page', 'selection', 'image'],
    });
  });
});

browser.contextMenus.onClicked.addListener((info) => {
  switch (info.menuItemId) {
    case 'ws-full':
      void runCapture('full', 'result');
      break;
    case 'ws-visible':
      void runCapture('visible', 'result');
      break;
    case 'ws-selection':
      void runCapture('selection', 'result');
      break;
    case 'ws-quick-pdf':
      void runCapture('full', 'quick-pdf');
      break;
    case 'ws-quick-ocr':
      void runCapture('selection', 'quick-ocr');
      break;
  }
});

// Keyboard shortcuts
browser.commands.onCommand.addListener((command) => {
  if (command === 'capture-full-page') void runCapture('full', 'result');
  else if (command === 'capture-visible') void runCapture('visible', 'result');
  else if (command === 'capture-selection') void runCapture('selection', 'result');
});

// Popup runtime messages
browser.runtime.onMessage.addListener((msg: unknown) => {
  const message = msg as { type?: string; mode?: CaptureMode; quickAction?: QuickAction };
  if (message.type === 'watershot:start-capture') {
    return runCapture(message.mode ?? 'full', message.quickAction ?? 'result')
      .then(() => ({ ok: true }))
      .catch((err: unknown) => ({
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      }));
  }
  return undefined;
});
