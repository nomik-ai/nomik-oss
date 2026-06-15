// Pre-React boot loader — EXTERNALIZED (was an inline <script> in index.html).
//
// Lives in public/ so Vite copies it verbatim to dist/boot.js and it is served
// same-origin. index.html references it as `<script src="/boot.js">`, which the
// strict Content-Security-Policy (`script-src 'self'`, emitted by
// frontend-entrypoint.sh) permits WITHOUT 'unsafe-inline' / a nonce / a hash.
// Keeping this out-of-line is what lets the CSP forbid all inline script — the
// single biggest XSS lever — with no escape hatch.
//
// Two jobs, both pre-mount UX only:
//   1. Drop the .loading-spinner once React has mounted (the `loaded` class on
//      <body> hides it via the rule in index.html's <style>).
//   2. Show a human-readable message if the main bundle fails to load at all.

// Mark as loaded when React takes over.
window.addEventListener('load', function () {
  setTimeout(function () {
    document.body.classList.add('loaded');
  }, 100);
});

// Error handling for failed script loading.
window.addEventListener('error', function (e) {
  console.error('Failed to load Nomik:', e);
  var el = document.querySelector('.loading-text');
  if (el) el.textContent = 'Failed to load application. Please refresh the page.';
});

// Service worker functionality disabled in development mode.
