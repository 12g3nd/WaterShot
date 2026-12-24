import type { CaptureInitResponse, CaptureTile, Rect } from '../shared/types';

export interface StitchOutput {
  blob: Blob;
  width: number;
  height: number;
}

async function dataUrlToBitmap(dataUrl: string): Promise<ImageBitmap> {
  const res = await fetch(dataUrl);
  const blob = await res.blob();
  return createImageBitmap(blob);
}

/**
 * Composites captured viewport tiles into one stitched PNG blob.
 * Handles HiDPI / devicePixelRatio scaling, inner scrollable containers, and selection crops.
 */
export async function stitchTiles(
  init: CaptureInitResponse,
  tiles: CaptureTile[]
): Promise<StitchOutput> {
  if (tiles.length === 0) {
    throw new Error('No tiles captured');
  }

  const firstBitmap = await dataUrlToBitmap(tiles[0].dataUrl);
  // Derive actual scale from captured bitmap vs CSS viewport (handles browser zoom + DPR accurately)
  const scaleX = firstBitmap.width / Math.max(1, window.innerWidth || init.viewportWidth);
  const scaleY = firstBitmap.height / Math.max(1, window.innerHeight || init.viewportHeight);
  // Fallback to reported DPR if running in background where window.innerWidth is 0
  const dprX = Number.isFinite(scaleX) && scaleX > 0 && window.innerWidth > 0 ? scaleX : init.devicePixelRatio;
  const dprY = Number.isFinite(scaleY) && scaleY > 0 && window.innerHeight > 0 ? scaleY : init.devicePixelRatio;

  // Compute actual pixel scale from tile[0] against viewport when containerRect is absent
  const effectiveScaleX = init.containerRect
    ? dprX
    : firstBitmap.width / Math.max(1, init.viewportWidth);
  const effectiveScaleY = init.containerRect
    ? dprY
    : firstBitmap.height / Math.max(1, init.viewportHeight);

  const cropRect: Rect | null = init.selectionRect;
  const outWidth = Math.max(
    1,
    Math.round((cropRect ? cropRect.width : init.totalWidth) * effectiveScaleX)
  );
  const outHeight = Math.max(
    1,
    Math.round((cropRect ? cropRect.height : init.totalHeight) * effectiveScaleY)
  );

  const canvas =
    typeof OffscreenCanvas !== 'undefined'
      ? new OffscreenCanvas(outWidth, outHeight)
      : (() => {
          const c = document.createElement('canvas');
          c.width = outWidth;
          c.height = outHeight;
          return c;
        })();

  const ctx = canvas.getContext('2d') as
    | OffscreenCanvasRenderingContext2D
    | CanvasRenderingContext2D
    | null;
  if (!ctx) throw new Error('Failed to create 2D canvas context');

  // Fill neutral white backdrop in case of subpixel rounding
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, outWidth, outHeight);

  const cropX = cropRect ? Math.round(cropRect.x * effectiveScaleX) : 0;
  const cropY = cropRect ? Math.round(cropRect.y * effectiveScaleY) : 0;

  for (let i = 0; i < tiles.length; i++) {
    const tile = tiles[i];
    const bmp = i === 0 ? firstBitmap : await dataUrlToBitmap(tile.dataUrl);

    try {
      const srcX = init.containerRect ? Math.round(init.containerRect.x * effectiveScaleX) : 0;
      const srcY = init.containerRect ? Math.round(init.containerRect.y * effectiveScaleY) : 0;
      const srcW = init.containerRect
        ? Math.min(bmp.width - srcX, Math.round(init.containerRect.width * effectiveScaleX))
        : bmp.width;
      const srcH = init.containerRect
        ? Math.min(bmp.height - srcY, Math.round(init.containerRect.height * effectiveScaleY))
        : bmp.height;

      const destX = Math.round(tile.scrollX * effectiveScaleX) - cropX;
      const destY = Math.round(tile.scrollY * effectiveScaleY) - cropY;

      ctx.drawImage(bmp, srcX, srcY, srcW, srcH, destX, destY, srcW, srcH);
    } finally {
      bmp.close();
    }
  }

  const blob =
    canvas instanceof OffscreenCanvas
      ? await canvas.convertToBlob({ type: 'image/png' })
      : await new Promise<Blob>((resolve, reject) => {
          canvas.toBlob(
            (b) => (b ? resolve(b) : reject(new Error('Canvas toBlob failed'))),
            'image/png'
          );
        });

  return { blob, width: outWidth, height: outHeight };
}
