import * as esbuild from 'esbuild';
import fs from 'node:fs';
import path from 'node:path';

const distDir = path.resolve('dist');
fs.rmSync(distDir, { recursive: true, force: true });
fs.mkdirSync(distDir, { recursive: true });

const copyRecursive = (src, dest) => {
  if (!fs.existsSync(src)) return;
  const stat = fs.statSync(src);
  if (stat.isDirectory()) {
    fs.mkdirSync(dest, { recursive: true });
    for (const entry of fs.readdirSync(src)) {
      copyRecursive(path.join(src, entry), path.join(dest, entry));
    }
  } else {
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(src, dest);
  }
};

// Copy static public assets (manifest, icons, bundled tessdata)
copyRecursive(path.resolve('public'), distDir);

// Copy popup and result HTML/CSS
for (const file of [
  ['src/popup/popup.html', 'popup.html'],
  ['src/popup/popup.css', 'popup.css'],
  ['src/result/result.html', 'result.html'],
  ['src/result/result.css', 'result.css'],
]) {
  fs.copyFileSync(path.resolve(file[0]), path.join(distDir, file[1]));
}

// Bundle local Tesseract.js worker & WASM core for 100% offline CSP-safe OCR
const tessVendorDir = path.join(distDir, 'vendor', 'tesseract');
fs.mkdirSync(tessVendorDir, { recursive: true });

const tesseractWorker = path.resolve('node_modules/tesseract.js/dist/worker.min.js');
if (fs.existsSync(tesseractWorker)) {
  fs.copyFileSync(tesseractWorker, path.join(tessVendorDir, 'worker.min.js'));
}

const coreDir = path.resolve('node_modules/tesseract.js-core');
if (fs.existsSync(coreDir)) {
  for (const file of fs.readdirSync(coreDir)) {
    if (
      file.startsWith('tesseract-core-lstm') ||
      file.startsWith('tesseract-core-simd-lstm')
    ) {
      fs.copyFileSync(path.join(coreDir, file), path.join(tessVendorDir, file));
    }
  }
}

// Build extension entrypoints
const commonConfig = {
  bundle: true,
  sourcemap: false,
  target: ['firefox121'],
  logLevel: 'info',
};

await Promise.all([
  esbuild.build({
    ...commonConfig,
    entryPoints: ['src/background/background.ts'],
    outfile: path.join(distDir, 'background.js'),
    format: 'esm',
  }),
  esbuild.build({
    ...commonConfig,
    entryPoints: ['src/content/content.ts'],
    outfile: path.join(distDir, 'content.js'),
    format: 'iife',
  }),
  esbuild.build({
    ...commonConfig,
    entryPoints: ['src/popup/popup.ts'],
    outfile: path.join(distDir, 'popup.js'),
    format: 'esm',
  }),
  esbuild.build({
    ...commonConfig,
    entryPoints: ['src/result/result.ts'],
    outfile: path.join(distDir, 'result.js'),
    format: 'esm',
  }),
]);

console.log('WaterShot build complete -> dist/');
