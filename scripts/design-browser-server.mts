import { createServer } from 'vite';
import { fileURLToPath } from 'node:url';
import { rm } from 'node:fs/promises';
import { PDFDocument } from 'pdf-lib';
import { createHash } from 'node:crypto';
import { adminOrderView, marketplaceOrderView } from '../src/lib/marketplace/order-readers';
import { syntheticMarketplaceOrder, syntheticPurchasedEdition, syntheticCheckoutQuote } from '../tests/fixtures/marketplace-orders';
import { purchasedEditionView } from '../src/lib/marketplace/purchases';
import { pdfErrorResponse } from '../src/lib/pdf/download';

// Controlled bytes for download characterization, not a production render.
const pdf = await PDFDocument.create();
const pdfPage = pdf.addPage([297 * 72 / 25.4, 210 * 72 / 25.4]);
pdfPage.drawText('Batch 0 controlled PDF transfer fixture', { x: 36, y: 540, size: 14 });
const pdfBytes = Buffer.from(await pdf.save());
const pdfSha256 = createHash('sha256').update(pdfBytes).digest('hex');
const reading = await PDFDocument.create();
for (let index = 0; index < 8; index++) reading.addPage([74 * 72 / 25.4, 105 * 72 / 25.4]).drawText(`Reading page ${index + 1}`, { x: 12, y: 240, size: 12 });
const readingBytes = Buffer.from(await reading.save());
const recovered = new Set<string>();
let purchaseMode: string | null = null;

// A database-free browser fixture. Never starts Next, auth, workers, or providers.
const root = fileURLToPath(new URL('../', import.meta.url));
// This fixture gets its own dependency-optimization cache, and starts from an
// empty one. The default cacheDir is shared with every other Vite consumer in
// this repository, and `optimizeDeps.force` re-optimizes without removing the
// chunks an earlier pass left behind. When two passes are mixed — a run that
// was interrupted, or a cache written before a dependency changed — the browser
// receives react from one pass and a library such as sonner from another, so the
// page loads two React instances and every hook reads a null dispatcher. The
// symptom is a wholesale lane failure with
// "Cannot read properties of null (reading 'useState')", not a flaky assertion.
// Starting from an empty, isolated cache makes the lane independent of whatever
// any other tool left on disk.
const cacheDir = `${root}node_modules/.vite/design-fixture`;
await rm(cacheDir, { recursive: true, force: true });
const server = await createServer({
  root,
  configFile: false,
  cacheDir,
  define: { 'process.env': '{}' },
  resolve: { alias: { '@': `${root}/src` } },
  esbuild: { jsx: 'automatic' },
  optimizeDeps: {
    exclude: ['next/navigation', 'next/dynamic', 'next/link'],
    // Crawl both fixture entries before the first request. `force: true` used to
    // re-bundle without a crawl, so a dependency the crawler would have found
    // (sonner, imported by the fixture entry itself) was discovered from the
    // first page load instead, producing a second optimization pass whose
    // chunks were served beside the first pass's chunks under a different
    // `?v=` hash — two React instances and a null hook dispatcher.
    entries: ['tests/browser-fixtures/design.html', 'tests/browser-fixtures/marketplace.html'],
  },
  server: { host: '127.0.0.1', port: 3200, strictPort: true },
  plugins: [{
    name: 'isolated-next-shell',
    enforce: 'pre',
    resolveId(id) { if (['next/navigation', 'next/dynamic', 'next/link'].includes(id)) return `\0fixture:${id}`; },
    load(id) {
      if (id === '\0fixture:next/navigation') return 'export const useRouter = () => ({ push: () => {}, refresh: () => {} });';
      if (id === '\0fixture:next/dynamic') return 'import { lazy, createElement, Suspense } from "react"; export default (loader) => { const Component = lazy(loader); return props => createElement(Suspense, {fallback: null}, createElement(Component, props)); };';
      if (id === '\0fixture:next/link') return 'import { createElement } from "react"; export default ({children, ...props}) => createElement("a", props, children);';
    },
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        if (req.url?.startsWith('/fixtures/marketplace-order')) {
          const url = new URL(req.url, 'http://127.0.0.1:3200');
          if (req.method !== 'GET' || !['/fixtures/marketplace-order', '/fixtures/marketplace-orders'].includes(url.pathname)) {
            res.statusCode = 405; res.end('Read-only fixture'); return;
          }
          // Project in Node: raw sealed snapshots and crypto stay out of the browser bundle.
          const row = syntheticMarketplaceOrder(url.searchParams.has('digital'));
          res.setHeader('Content-Type', 'application/json'); res.setHeader('Cache-Control', 'private, no-store');
          res.end(JSON.stringify(url.pathname === '/fixtures/marketplace-orders'
            ? { orders: [adminOrderView(row)] } : { order: marketplaceOrderView(row) }));
          return;
        }
        if (req.url?.startsWith('/fixtures/checkout-quote')) {
          const url = new URL(req.url, 'http://127.0.0.1:3200');
          if (req.method !== 'GET' || url.pathname !== '/fixtures/checkout-quote') { res.statusCode = 405; res.end('Read-only fixture'); return; }
          res.setHeader('Content-Type', 'application/json'); res.setHeader('Cache-Control', 'private, no-store');
          res.end(JSON.stringify({ quote: syntheticCheckoutQuote(url.searchParams.has('digital'),
            Date.now() + (url.searchParams.has('expired') ? -1 : 600_000)) }));
          return;
        }
        if (req.url?.startsWith('/fixtures/purchases')) {
          const url = new URL(req.url, 'http://127.0.0.1:3200');
          if (req.method !== 'GET' || url.pathname !== '/fixtures/purchases') { res.statusCode = 405; res.end('Read-only fixture'); return; }
          const mode = url.searchParams.get('case');
          purchaseMode = mode;
          const row = syntheticPurchasedEdition(pdfBytes, mode !== 'print-only');
          if (mode === 'content-hold') row.version.safetyState = { versionId: row.versionId, suspended: true, revision: 1, updatedAt: new Date() };
          if (mode === 'payment-hold') row.settlement.order.paymentHold = true;
          const item = purchasedEditionView(row, row.buyerId);
          res.setHeader('Content-Type', 'application/json'); res.setHeader('Cache-Control', 'private, no-store');
          res.end(JSON.stringify({ items: mode === 'empty' || mode === 'unavailable' ? [] : [item], page: 1, hasNext: false, unavailable: mode === 'unavailable' }));
          return;
        }
        if (req.url?.startsWith('/api/purchases/purchased-moon/downloads?')) {
          const url = new URL(req.url, 'http://127.0.0.1:3200');
          if (!['GET', 'HEAD'].includes(req.method ?? '')) { res.statusCode = 405; res.end('Read-only fixture'); return; }
          const mode = purchaseMode;
          const kind = url.searchParams.get('kind') === 'reading' ? 'reading' : 'print';
          const status = mode === 'error' && !recovered.has('error') ? 503 : mode === 'unauthenticated' ? 401
            : mode === 'missing' ? 404 : mode === 'payment-hold' || mode === 'content-hold' ? 409 : 200;
          if (status !== 200) {
            const error = pdfErrorResponse(new Request(url, { headers: { accept: 'text/html' } }), status,
              status === 401 ? 'Sign in to request this PDF.' : status === 409 ? 'Downloads are temporarily unavailable.' : 'The PDF request could not be started. Please retry.');
            res.statusCode = status; error.headers.forEach((value, name) => res.setHeader(name, value));
            if (req.method === 'HEAD') res.end(); else void error.text().then(body => res.end(body));
            return;
          }
          const content = kind === 'reading' ? readingBytes : pdfBytes;
          res.setHeader('Cache-Control', 'private, no-store'); res.setHeader('Content-Type', 'application/pdf');
          res.setHeader('Content-Length', content.length); res.setHeader('X-Content-Type-Options', 'nosniff');
          res.setHeader('Content-Disposition', `attachment; filename="purchased-moon-${kind}.pdf"`);
          res.end(req.method === 'HEAD' ? undefined : content);
          return;
        }
        const download = req.url?.match(/^\/api\/submissions\/download-fixture-([a-z-]+)\/downloads\?/);
        if (download) {
          const url = new URL(req.url!, 'http://127.0.0.1:3200');
          const mode = download[1];
          // Closed alphabets only: decoded query values never reach the markup.
          const kind = url.searchParams.get('kind') === 'reading' ? 'reading' : 'print';
          const disposition = url.searchParams.get('disposition') === 'inline' ? 'inline' : 'attachment';
          const content = kind === 'reading' ? readingBytes : pdfBytes;
          const status = mode === 'missing' ? 404 : mode === 'unauthenticated' ? 401 : mode === 'error' && !recovered.has(mode) ? 503 : 200;
          res.setHeader('Cache-Control', 'private, no-store');
          if (status !== 200) {
            res.statusCode = status;
            res.setHeader('Content-Type', 'text/html; charset=utf-8');
            const message = status === 404 ? 'The stored PDF is missing.' : status === 401 ? 'Sign in to request this PDF.' : 'The PDF request could not be started. Please retry.';
            const retry = `${url.pathname}?${new URLSearchParams({ kind, disposition })}`;
            res.end(`<!doctype html><html lang="en"><title>PDF unavailable</title><main><h1>PDF unavailable</h1><p role="alert">${message}</p><a href="${retry}">Retry PDF request</a><a href="/tests/browser-fixtures/design.html?pdfCase=${mode}">Back to fixture</a></main></html>`);
            return;
          }
          res.setHeader('Content-Type', 'application/pdf');
          res.setHeader('Content-Length', content.length);
          res.setHeader('Content-Disposition', `${disposition}; filename="controlled-pdf-download-${kind === 'reading' ? 'reading-74x105mm' : 'print-sheet-a4-fold'}.pdf"`);
          if (mode === 'slow' || mode === 'interrupted') {
            res.write(content.subarray(0, 128));
            const timer = setTimeout(() => mode === 'interrupted' ? res.destroy() : res.end(content.subarray(128)), mode === 'slow' ? 2000 : 100);
            res.on('close', () => clearTimeout(timer));
          } else res.end(content);
          return;
        }
        if (req.url === '/fixtures/recover') { recovered.add('error'); res.end('Recovered fixture only'); return; }
        if (req.url === '/fixtures/reset') { recovered.clear(); res.end('Reset fixture only'); return; }
        if (req.url === '/fixtures/download-manifest') {
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ print: { bytes: pdfBytes.length, sha256: pdfSha256 }, reading: { bytes: readingBytes.length, sha256: createHash('sha256').update(readingBytes).digest('hex') } }));
          return;
        }
        if (req.url?.startsWith('/fixtures/baseline.pdf')) {
          const url = new URL(req.url, 'http://127.0.0.1:3200');
          const mode = url.searchParams.get('mode');
          if (mode === 'error') { res.statusCode = 503; res.end('Injected storage failure'); return; }
          res.setHeader('Content-Type', 'application/pdf');
          res.setHeader('Content-Disposition', 'attachment; filename="batch0-print.pdf"');
          res.setHeader('Content-Length', pdfBytes.length);
          res.setHeader('X-Fixture-SHA256', pdfSha256);
          res.setHeader('Cache-Control', 'no-store');
          if (mode === 'slow' || mode === 'interrupted') {
            res.write(pdfBytes.subarray(0, 128));
            const timer = setTimeout(() => {
              if (mode === 'interrupted') res.destroy();
              else res.end(pdfBytes.subarray(128));
            }, mode === 'slow' ? 2000 : 100);
            res.on('close', () => clearTimeout(timer));
          } else res.end(pdfBytes);
          return;
        }
        if (req.url === '/fixtures/baseline-manifest') {
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ bytes: pdfBytes.length, sha256: pdfSha256, pages: 1, widthMm: 297, heightMm: 210 }));
          return;
        }
        if (req.url?.startsWith('/api/')) { res.statusCode = 503; res.end('Fixture API must be mocked'); return; }
        next();
      });
    },
  }],
});
await server.listen();
console.log('Isolated design fixture: http://127.0.0.1:3200/tests/browser-fixtures/design.html');
