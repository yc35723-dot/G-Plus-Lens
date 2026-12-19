import test from 'node:test';
import assert from 'node:assert/strict';
import { googleFollowupMode, isGoogleAiModePage } from '../shared/lens-query-url.js';

test('recognizes Google Lens and image-search result pages', () => {
  assert.equal(googleFollowupMode('https://www.google.com/search?vsrid=fixture'), 'search');
  assert.equal(googleFollowupMode('https://lens.google.com/search?ep=fixture'), 'search');
});

test('keeps the Lens landing page out of follow-up injection', () => {
  assert.equal(googleFollowupMode('https://lens.google.com/?hl=en'), null);
});

test('marks Google verification pages for manual guidance only', () => {
  assert.equal(googleFollowupMode('https://www.google.com/sorry/index?continue=%2Fsearch'), 'manual');
});

test('rejects insecure and unrelated hosts', () => {
  assert.equal(googleFollowupMode('http://www.google.com/search'), null);
  assert.equal(googleFollowupMode('https://google.com/search'), null);
  assert.equal(googleFollowupMode('https://example.com/search'), null);
});

test('recognizes Google AI Mode pages', () => {
  assert.equal(isGoogleAiModePage('https://www.google.com/ai?hl=zh-TW'), true);
  assert.equal(isGoogleAiModePage('https://www.google.com/ai'), true);
  assert.equal(isGoogleAiModePage('https://www.google.com/search?udm=50&aep=11&sei=fixture'), true);
  assert.equal(isGoogleAiModePage('https://www.google.com/search?q=hello&udm=50'), true);
});

test('keeps non-AI, insecure, and verification pages out of AI Mode', () => {
  assert.equal(isGoogleAiModePage('http://www.google.com/ai'), false);
  assert.equal(isGoogleAiModePage('https://lens.google.com/search?udm=50'), false);
  assert.equal(isGoogleAiModePage('https://www.google.com/search?q=hello'), false);
  assert.equal(isGoogleAiModePage('https://www.google.com/search?udm=51'), false);
  assert.equal(isGoogleAiModePage('https://www.google.com/sorry/index?udm=50'), false);
  assert.equal(isGoogleAiModePage('https://www.google.com/recaptcha/api2/anchor?udm=50'), false);
  assert.equal(isGoogleAiModePage('https://example.com/ai'), false);
  assert.equal(isGoogleAiModePage('not a valid URL'), false);
});
