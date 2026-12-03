// Contract tests for the redeploy feature's js-web v4 build (back/spec/redeploy.md).
// String/DOM-shim level pins — no browser. Run: node --test back/test/redeploy-v4.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const file = resolve(dirname(fileURLToPath(import.meta.url)), '../features/redeploy/v4/js-web/index.js');
const src = readFileSync(file, 'utf8');

test('v1–v3 contract intact: element once, required attrs, thru mode, click-time attrs', () => {
  assert.equal(src.match(/customElements\.define\(/g).length, 1);
  assert.ok(/if \(!this\.attr\('src'\) \|\| !this\.attr\('project'\) \|\| !this\.attr\('namespace'\)\) return;/.test(src));
  assert.ok(src.includes('const src = this.attr('), 'src read at click time');
  assert.ok(src.includes("const project = `${this.attr('project')}@${this.attr('namespace')}`"), 'project@namespace built from click-time attrs');
  assert.ok(src.includes("const thru = this.attr('thru')"), 'thru read at click time');
  assert.ok(src.includes('new URLSearchParams({'), 'thru query via URLSearchParams');
  assert.ok(src.includes('timeout_s: String(timeoutS)'));
  assert.ok(/init = \{ method: 'GET', headers \}/.test(src), 'thru mode is a GET');
});

test('v4 body carries BOTH spellings: project "name@ns" + bare repo "name"', () => {
  assert.ok(src.includes('const body = { project, repo: this.attr(\'project\') }'), 'body = {project, repo}');
  assert.ok(src.includes('JSON.stringify(body)'), 'both direct and thru modes stringify the same body');
  assert.ok(!src.includes('JSON.stringify({ project })'), 'no v3 body-only-project leftover');
});

test('v4 label attr: button text + title verb, default "Redeploy"', () => {
  assert.ok(src.includes("text.textContent = this.attr('label') || 'Redeploy';"), 'button label from attr');
  assert.ok(src.includes("btn.title = `${this.attr('label') || 'Redeploy'} ${this.attr('project')}@${this.attr('namespace')}`"), 'title uses label');
  assert.ok(src.includes("const verb = this.attr('label') || 'Redeploy';"), 'success feedback uses label');
});

test('v4 feedback understands trigger-latest responses too (tag, not run.name)', () => {
  assert.ok(src.includes('parsed?.tag ? `: ${parsed.tag}`'), 'flow /trigger-latest {repo, tag, namespaces} shape');
});
