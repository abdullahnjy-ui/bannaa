'use strict';
// Uploaded images: stored with the project, the model sees only "bannaa-asset:ID", the saved app has the real image.
const test = require('node:test');
const assert = require('node:assert/strict');
const { startServer } = require('./client');

const PNG = 'data:image/png;base64,' + 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=='.repeat(40);

test('uploaded image: model sees a short reference, saved app contains the image, later edits stay small', async () => {
  const prompts = [];
  const s = await startServer({ intMode: { answer: (body) => { const p = body.messages[body.messages.length - 1].content; prompts.push(p);
    return `Name: متجر\nSummary: ok\n<!DOCTYPE html><html lang="ar" dir="rtl"><body><img src="bannaa-asset:logo1" alt="شعار"><h1>v${prompts.length}</h1></body></html>`; } }, extMode: { fail: 'billing' } });
  try {
    const c = s.client(); await c.signup('img@x.test');
    const r = await c.post('/api/build', { project: { id: 'img1' }, request: 'متجر بشعاري. Use the uploaded image with src="bannaa-asset:logo1"', assets: { logo1: PNG, 'BAD ID': PNG, bad2: 'javascript:alert(1)' } });
    const done = r.data.find((e) => e.type === 'done');
    assert.ok(done, JSON.stringify(r.data.filter((e) => e.type === 'error')));
    assert.ok(done.html.includes(PNG), 'the saved app has the real image');
    assert.ok(!done.html.includes('bannaa-asset:'), 'no reference left');
    assert.ok(!prompts[0].includes('base64,'), 'the model never received the image bytes');
    // a later change: the current code is sent with the short reference, not the image
    const r2 = await c.post('/api/build', { project: { id: 'img1' }, request: 'غيّر العنوان' });
    const d2 = r2.data.find((e) => e.type === 'done');
    const last = prompts[prompts.length - 1];
    assert.ok(last.includes('bannaa-asset:logo1') && !last.includes('base64,'), 'edit prompt stays small');
    assert.ok(d2.html.includes(PNG), 'image still in the new version');
    // invalid entries were dropped
    const pr = s.app.store.getProject(s.app.auth.listUsers('img@x.test')[0].id, 'img1');
    assert.deepEqual(Object.keys(pr.assets), ['logo1']);
  } finally { await s.close(); }
});
