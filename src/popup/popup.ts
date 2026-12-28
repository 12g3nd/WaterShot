import type { CaptureMode, QuickAction } from '../shared/types';

const statusEl = document.getElementById('status') as HTMLDivElement;

function showError(message: string): void {
  statusEl.textContent = message;
  statusEl.classList.remove('hidden');
}

const buttons = document.querySelectorAll<HTMLButtonElement>('button[data-mode]');

// Exactly one action is current. It stays put while the cursor crosses the divider or padding, and
// hovering also moves focus so Enter always runs the framed action.
function setCurrent(btn: HTMLButtonElement): void {
  buttons.forEach((b) => b.classList.toggle('current', b === btn));
}

buttons.forEach((btn) => {
  btn.addEventListener('focus', () => setCurrent(btn));
  btn.addEventListener('pointerenter', () => {
    setCurrent(btn);
    btn.focus({ preventScroll: true });
  });
  btn.addEventListener('click', async () => {
    const mode = (btn.dataset.mode as CaptureMode) || 'full';
    const quickAction = (btn.dataset.action as QuickAction) || 'result';

    statusEl.classList.add('hidden');
    btn.disabled = true;

    try {
      // Fire message to background; for selection mode close popup immediately so user can drag
      const promise = browser.runtime.sendMessage({
        type: 'watershot:start-capture',
        mode,
        quickAction,
      }) as Promise<{ ok?: boolean; error?: string }>;

      if (mode === 'selection') {
        window.close();
        return;
      }

      const res = await promise;
      if (res && !res.ok) {
        showError(res.error || 'Capture failed on this page.');
        btn.disabled = false;
      } else {
        window.close();
      }
    } catch (err) {
      showError(err instanceof Error ? err.message : 'Unable to capture this page.');
      btn.disabled = false;
    }
  });
});

buttons[0].focus();
