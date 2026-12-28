<div align="center">
  <img src="public/icons/icon-128.png" alt="WaterShot Logo" width="84" height="84" />
  <h1>WaterShot</h1>
  <p><strong>Full-page webpage screenshots, local OCR (offline for English), and agent-readable searchable PDFs for Firefox.</strong></p>

  <p>
    <img src="https://img.shields.io/badge/Firefox-Manifest%20V3-0284C7?style=flat-square" alt="Firefox MV3" />
    <img src="https://img.shields.io/badge/OCR-Local%20Tesseract%20WASM-0F172A?style=flat-square" alt="Local OCR" />
    <img src="https://img.shields.io/badge/PDF-Agent--Readable%20%2B%20Links-10B981?style=flat-square" alt="Agent-Readable PDF" />
  </p>
</div>

---

## Features

- **Flexible Capture** — Full Page (with SPA scroll-container detection and sticky/fixed element handling), Visible Area, and Drag-to-Select Region.
- **Agent-Readable PDFs** — Paginated **Letter / A4** (or Single Page) PDFs with an invisible reading-order text layer (`3 Tr`), source URL/title/timestamp metadata, and direct clickable links—built for both humans and AI agents (Claude, Codex, Antigravity, `pypdf`, `pdftotext`).
- **Local OCR** — Runs on your machine with a bundled Tesseract.js WASM worker and core, so captures are never uploaded. English works fully offline with its bundled model (`eng.traineddata.gz`); Spanish, French, and German download their language data from the jsDelivr CDN on first use. Export extracted text as `.txt` or agent-ready `.md` frontmatter, or inspect instant live **DOM Text**.
- **Result Tab Editing** — Crop and Redact (**Black Box** or **Blur**). Redactions strip overlapping text and links from the invisible PDF layer so sensitive data never leaks.

## Shortcuts

| Action | Shortcut (Windows/Linux) | Shortcut (macOS) |
| :--- | :--- | :--- |
| Capture Full Page | `Alt+Shift+1` | `Cmd+Shift+1` |
| Capture Visible Area | `Alt+Shift+2` | `Cmd+Shift+2` |
| Capture Selected Region | `Alt+Shift+3` | `Cmd+Shift+3` |

## Development & Build

```bash
npm install
npm run typecheck
npm test
npm run build   # Outputs unpacked MV3 extension to dist/
npm run pack    # Packages web-ext-artifacts/watershot-1.0.0.zip
```

### Install in Firefox

- **Temporary (Dev)**: Open `about:debugging#/runtime/this-firefox` → **Load Temporary Add-on…** → select `dist/manifest.json`.
- **Permanent (Firefox Release)**: Self-sign as unlisted via Mozilla AMO:
  ```bash
  npx web-ext sign --channel=unlisted --source-dir dist --artifacts-dir web-ext-artifacts \
    --api-key "$AMO_JWT_ISSUER" --api-secret "$AMO_JWT_SECRET"
  ```
  Then open the generated `.xpi` in Firefox.
