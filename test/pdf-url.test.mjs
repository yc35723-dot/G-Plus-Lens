import test from 'node:test';
import assert from 'node:assert/strict';
import { isPdfUrl } from '../shared/pdf.js';

test('identifies local and remote PDF URLs, including query strings', () => {
  assert.equal(isPdfUrl('file:///C:/Documents/report.pdf'), true);
  assert.equal(isPdfUrl('https://example.com/report.PDF?download=1'), true);
});

test('does not classify ordinary or malformed URLs as PDFs', () => {
  assert.equal(isPdfUrl('https://example.com/report.html'), false);
  assert.equal(isPdfUrl('not a valid URL'), false);
});
