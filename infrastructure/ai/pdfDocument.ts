import { getDocument, GlobalWorkerOptions } from 'pdfjs-dist';
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';

GlobalWorkerOptions.workerSrc = workerUrl;

export interface PdfOptions {
  signal: AbortSignal;
  textLimit: number;
  imageLimit: number;
  focusPage?: number;
  includeFigures?: boolean;
}

/** No remote parsing service. Render scan/diagram pages locally for the vision model. */
export async function extractPdf(bytes: Uint8Array, options: PdfOptions) {
  const { signal, focusPage } = options;
  signal.throwIfAborted();
  const assets = new URL(import.meta.env.DEV ? '/node_modules/pdfjs-dist/' : '/pdfjs/', location.href).href;
  const task = getDocument({
    data: bytes, maxImageSize: 24_000_000, useSystemFonts: true,
    cMapUrl: assets + 'cmaps/', cMapPacked: true, wasmUrl: assets + 'wasm/',
    standardFontDataUrl: assets + 'standard_fonts/',
  });
  const abort = () => { void task.destroy().catch(() => {}); };
  signal.addEventListener('abort', abort, { once: true });
  try {
    const pdf = await task.promise;
    if (focusPage && focusPage > pdf.numPages) throw new Error(`PDF has only ${pdf.numPages} pages.`);
    const start = focusPage || 1;
    const end = Math.min(pdf.numPages, start + (focusPage ? 0 : 59));
    const pages: string[] = [];
    const images: Array<{ page: number; data: string }> = [];
    let remaining = options.textLimit;
    const candidates: number[] = [];
    let hasText = false;
    for (let n = start; n <= end && remaining > 0; n++) {
      signal.throwIfAborted();
      const page = await pdf.getPage(n);
      try {
        const content = await page.getTextContent();
        const text = content.items.map(item => 'str' in item ? item.str + (item.hasEOL ? '\n' : ' ') : '').join('').trim();
        if (text) hasText = true;
        if (!text || focusPage || (text.length < 100 && options.includeFigures)) candidates.push(n);
        pages.push(`[Page ${n}]\n${text.slice(0, remaining) || '[No text layer]'}`);
        remaining -= text.length;
      } finally { page.cleanup(); }
    }
    // Text-only PDFs work even on gateways without image support.
    if (options.includeFigures) {
      for (let n = start; n <= end && candidates.length < options.imageLimit; n++) {
        if (!candidates.includes(n)) candidates.push(n);
      }
    }
    for (const n of candidates.slice(0, options.imageLimit)) {
      signal.throwIfAborted();
      const page = await pdf.getPage(n);
      const canvas = document.createElement('canvas');
      try {
        const size = page.getViewport({ scale: 1 });
        const scale = Math.min(2.5, 1600 / Math.max(size.width, size.height));
        const viewport = page.getViewport({ scale });
        canvas.width = Math.ceil(viewport.width);
        canvas.height = Math.ceil(viewport.height);
        await page.render({ canvas, viewport }).promise;
        const data = canvas.toDataURL('image/jpeg', 0.85).split(',')[1];
        if (data) images.push({ page: n, data });
      } finally {
        canvas.width = canvas.height = 0;
        page.cleanup();
      }
    }
    const partial = remaining < 0 || start !== 1 || pages.length < pdf.numPages;
    const header = `PDF: ${pdf.numPages} pages. ${partial ? 'Partial extraction. ' : ''}Only supplied page images are visible. Ask for a specific page number if needed.`;
    return { text: [header, ...pages].join('\n'), images, hasText };
  } finally {
    signal.removeEventListener('abort', abort);
    await task.destroy();
  }
}
