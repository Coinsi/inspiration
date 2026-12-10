const test = require('node:test');
const assert = require('node:assert/strict');
const { matchLanguage, nativeText, offlineCopy, escapeHTML } = require('../src/localization.cjs');

test('native controls, offline copy, and Google completion share the selected catalog', () => {
  assert.equal(matchLanguage('en_US'), 'en');
  assert.equal(matchLanguage('../../en'), undefined);
  assert.equal(nativeText('en-GB', 'saveFile'), 'Save file');
  assert.equal(nativeText('zh', 'saveFile'), '保存文件');
  assert.equal(offlineCopy('en').reconnect, 'Reconnect');
  assert.equal(nativeText('en', 'currentVersion', { version: '1.2.3' }), 'Current version: 1.2.3.');
  assert.equal(escapeHTML('<sign-in>'), '&lt;sign-in&gt;');
});
