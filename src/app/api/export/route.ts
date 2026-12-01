import { NextResponse } from 'next/server';
import puppeteer from 'puppeteer';
import puppeteerCore from 'puppeteer-core';
import chromium from '@sparticuz/chromium';
// @ts-ignore - la libreria espone un export CommonJS
import HTMLToDOCX from 'html-to-docx';
import TurndownService from 'turndown';

export const runtime = 'nodejs';
export const maxDuration = 30;

const MAX_CONTENT_LENGTH = 3_000_000;

function htmlToPlainText(html: string): string {
  return html
    .replace(/<\s*br\s*\/?\s*>/gi, '\n')
    .replace(/<\/\s*(p|div|h[1-6]|li|tr|section|article)\s*>/gi, '\n')
    .replace(/<[^>]*>/g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&#(\d+);/g, (_, code: string) => {
      const point = Number(code);
      return point > 0 && point <= 0x10ffff ? String.fromCodePoint(point) : '';
    })
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function toExactArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer as ArrayBuffer;
}

export async function POST(req: Request) {
  let browser: Awaited<ReturnType<typeof puppeteer.launch>> | null = null;

  try {
    const contentLength = Number(req.headers.get('content-length') || 0);
    if (contentLength > 4_000_000) {
      return NextResponse.json(
        { error: 'Il documento è troppo grande per essere esportato.' },
        { status: 413 }
      );
    }

    const payload: unknown = await req.json();
    if (!payload || typeof payload !== 'object') {
      return NextResponse.json({ error: 'Richiesta non valida.' }, { status: 400 });
    }

    const { content, title, format, pageLayout } = payload as {
      content?: unknown;
      title?: unknown;
      format?: unknown;
      pageLayout?: unknown;
    };

    const layout = pageLayout && typeof pageLayout === 'object'
      ? pageLayout as Record<string, unknown>
      : {};
    const rawMargins = layout.margins && typeof layout.margins === 'object'
      ? layout.margins as Record<string, unknown>
      : {};
    const safeMillimeters = (value: unknown, fallback: number, min: number, max: number) => {
      const parsed = typeof value === 'number' ? value : Number(value);
      return Number.isFinite(parsed) ? Math.min(max, Math.max(min, parsed)) : fallback;
    };
    const pageWidthMm = safeMillimeters(layout.widthMm, 210, 100, 450);
    const pageHeightMm = safeMillimeters(layout.heightMm, 297, 100, 450);
    const pageMarginsMm = {
      top: safeMillimeters(rawMargins.topMm, 4, 0, 40),
      right: safeMillimeters(rawMargins.rightMm, 4, 0, 40),
      bottom: safeMillimeters(rawMargins.bottomMm, 4, 0, 40),
      left: safeMillimeters(rawMargins.leftMm, 4, 0, 40),
    };

    if (typeof content !== 'string' || content.length > MAX_CONTENT_LENGTH) {
      return NextResponse.json(
        { error: 'Contenuto mancante o troppo grande.' },
        { status: typeof content === 'string' ? 413 : 400 }
      );
    }

    if (!['pdf', 'word', 'html', 'md', 'txt'].includes(String(format))) {
      return NextResponse.json({ error: 'Formato di esportazione non supportato.' }, { status: 400 });
    }

    const documentTitle =
      typeof title === 'string' && title.trim() ? title.trim().slice(0, 120) : 'Documento';
    const extension = format === 'word' ? 'docx' : String(format);
    const filename = 'document.' + extension;

    const headers = {
      'Content-Disposition': `attachment; filename="${filename}"`,
      'X-Content-Type-Options': 'nosniff',
    };

    // Translate manual Tiptap page-break blocks to export-compatible markup.
    const exportContent = content.replace(
      /<div\b(?=[^>]*data-page-break=["']true["'])[^>]*>\s*<\/div>/gi,
      '<div class="page-break" style="page-break-after: always;"></div>'
    );

    if (format === 'pdf') {
      const imageSources = Array.from(exportContent.matchAll(/<img\\b[^>]*\\bsrc\\s*=\\s*(["'])(.*?)\\1/gi), (match) => match[2]);
      const unembeddedImage = imageSources.find((src) => !/^data:image\\/(?:png|jpe?g|gif|webp|svg\\+xml);/i.test(src));
      if (unembeddedImage) {
        return NextResponse.json(
          { error: 'Una o più immagini non sono state incorporate nel PDF. Ricaricale dal dispositivo o usa Stampa dal browser.' },
          { status: 422 }
        );
      }
    }

    if (format === 'html') {
      const entities: Record<string, string> = {
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
      };
      const escapedTitle = documentTitle.replace(/[&<>"]/g, (char) => entities[char]);
      const htmlFile = `<!doctype html><html lang="it"><head><meta charset="utf-8"><title>${escapedTitle}</title><style>body{font-family:Calibri,Arial,sans-serif;line-height:1.55}.page-break{break-before:page;page-break-before:always;height:0}</style></head><body>${exportContent}</body></html>`;
      return new NextResponse(htmlFile, {
        headers: { ...headers, 'Content-Type': 'text/html; charset=utf-8' },
      });
    }

    if (format === 'md') {
      const markdown = new TurndownService({ headingStyle: 'atx', bulletListMarker: '-' }).turndown(exportContent);
      return new NextResponse(markdown, {
        headers: { ...headers, 'Content-Type': 'text/markdown; charset=utf-8' },
      });
    }

    if (format === 'txt') {
      return new NextResponse(htmlToPlainText(exportContent), {
        headers: { ...headers, 'Content-Type': 'text/plain; charset=utf-8' },
      });
    }

    if (format === 'word') {
      const fileBuffer = await HTMLToDOCX(exportContent, null, {
        orientation: 'portrait',
        pageSize: { width: 11906, height: 16838 },
        margins: { top: 1134, right: 1134, bottom: 1134, left: 1134 },
        font: 'Calibri',
        fontSize: 22,
        lang: 'it-IT',
      });

      return new NextResponse(toExactArrayBuffer(new Uint8Array(fileBuffer)), {
        headers: {
          ...headers,
          'Content-Type': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        },
      });
    }

    // Vercel Serverless non dispone necessariamente del browser scaricato da Puppeteer.
    // In produzione usiamo il binario Chromium compilato per ambienti serverless;
    // in sviluppo manteniamo il browser installato da Puppeteer per il sistema locale.
    if (process.env.VERCEL) {
      browser = await puppeteerCore.launch({
        args: chromium.args,
        executablePath: await chromium.executablePath(),
        defaultViewport: { width: 1280, height: 720 },
        headless: 'shell',
      });
    } else {
      browser = await puppeteer.launch({
        args: ['--no-sandbox', '--disable-setuid-sandbox'],
        headless: true,
      });
    }
    const page = await browser.newPage();
    // Il contenuto è fornito dall'utente: non eseguire script né inviare dati a host esterni.
    await page.setJavaScriptEnabled(false);
    await page.setRequestInterception(true);
    page.on('request', (request) => {
      const url = request.url();
      if (url.startsWith('data:') || url === 'about:blank') {
        void request.continue();
      } else {
        void request.abort();
      }
    });

    const safeTitle = documentTitle.replace(/[&<>"]/g, (char) => {
      const entities: Record<string, string> = {
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
      };
      return entities[char];
    });

    const htmlTemplate = `
      <!DOCTYPE html>
      <html lang="it">
        <head>
          <meta charset="utf-8">
          <meta name="viewport" content="width=device-width, initial-scale=1">
          <title>${safeTitle}</title>
          <style>
            @page { size: ${pageWidthMm}mm ${pageHeightMm}mm; margin: 0; }
            *, *::before, *::after { box-sizing: border-box; }
            html, body { width: 100%; min-height: 0; margin: 0; padding: 0; background: #fff; }
            body { font-family: Calibri, "Segoe UI", Arial, sans-serif; color: #1e293b; font-size: 11pt; line-height: 1.45; overflow-wrap: normal; word-break: normal; }
            .print-document {
              width: ${pageWidthMm}mm; min-height: 0; margin: 0;
              padding: ${pageMarginsMm.top}mm ${pageMarginsMm.right}mm ${pageMarginsMm.bottom}mm ${pageMarginsMm.left}mm;
              box-sizing: border-box;
            }
            h1, h2, h3, h4 { color: #0f172a; break-after: avoid; page-break-after: avoid; break-inside: avoid; }
            p { orphans: 3; widows: 3; }
            ul, ol { padding-left: 1.5rem; }
            li { break-inside: avoid; page-break-inside: avoid; }
            table { display: table !important; border-collapse: collapse; width: 100%; max-width: 100%; table-layout: auto; margin: 0; break-inside: auto; }
            thead { display: table-header-group; }
            tfoot { display: table-footer-group; }
            tbody { display: table-row-group !important; max-height: none !important; overflow: visible !important; }
            tr { display: table-row !important; break-inside: avoid; page-break-inside: avoid; }
            th, td { display: table-cell !important; border: 1px solid #cbd5e1; padding: 6px 8px; vertical-align: top; max-height: none !important; overflow: visible !important; word-break: normal; overflow-wrap: anywhere; }
            img { display: block; max-width: 100% !important; max-height: calc(${pageHeightMm - pageMarginsMm.top - pageMarginsMm.bottom}mm) !important; height: auto !important; width: auto; object-fit: contain; break-inside: avoid; page-break-inside: avoid; }
            .page-break { display: block; height: 0; break-before: page; page-break-before: always; }
          </style>
        </head>
        <body>
          <main class="print-document">${exportContent}</main>
        </body>
      </html>
    `;

    await page.setContent(htmlTemplate, { waitUntil: 'load', timeout: 20_000 });
    const pdfBuffer = await page.pdf({
      width: `${pageWidthMm}mm`,
      height: `${pageHeightMm}mm`,
      printBackground: true,
      preferCSSPageSize: true,
      margin: { top: '0mm', bottom: '0mm', left: '0mm', right: '0mm' },
    });

    return new NextResponse(toExactArrayBuffer(pdfBuffer), {
      headers: { ...headers, 'Content-Type': 'application/pdf' },
    });
  } catch (error) {
    console.error('Export API Error:', error);
    return NextResponse.json(
      { error: "Errore durante l'esportazione del documento." },
      { status: 500 }
    );
  } finally {
    if (browser) {
      try {
        await browser.close();
      } catch (closeError) {
        console.error('Errore durante la chiusura del browser di esportazione.');
      }
    }
  }
}
