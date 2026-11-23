const $ = id => document.getElementById(id);
const editor = $('editor'), preset = $('preset');
const presets = {
  command: { schemaVersion: 1, id: 'echo-cli', name: 'Echo CLI', type: 'command', command: 'cat', input: 'stdin', output: 'text', history: 'none' },
  http: { schemaVersion: 1, id: 'local-chat', name: 'Local chat', type: 'http', status: 'draft', url: 'http://127.0.0.1:8000/v1/chat/completions', model: 'local-model' },
  recipe: { schemaVersion: 1, id: 'task-api', name: 'Task API', type: 'recipe', status: 'draft', transport: { kind: 'http', baseUrl: 'http://127.0.0.1:9000' }, request: { method: 'POST', path: '/ask', body: { query: { $eacp: 'prompt' } } }, response: { textPath: '/answer' } },
};
let compiled, kernel, selected = 'command', dirty = false, busy = false, generated = false;
const pretty = value => JSON.stringify(value, null, 2) + '\n';
const byteCount = text => new TextEncoder().encode(text).length;

function badge(label, state = '') {
  $('badge').textContent = label; $('badge').dataset.state = state;
}
function feedback(message, state = '') {
  $('feedback').textContent = message; $('feedback').dataset.state = state;
}
function controls() {
  for (const id of ['compile', 'importBtn', 'preset', 'download']) $(id).disabled = busy;
  editor.readOnly = busy; $('generate').disabled = busy || !compiled || generated;
}
function invalidate() {
  compiled = undefined; generated = false;
  for (const id of ['adapterId', 'driver', 'status', 'hash']) $(id).textContent = '—';
  $('path').textContent = '—';
  badge('待编译'); feedback('');
  $('editState').textContent = dirty ? '已修改 · 尚未编译' : '尚未编译';
  const rows = editor.value.split('\n').length;
  // Bound the decorative gutter even for an unusually large imported document.
  $('lines').textContent = Array.from({ length: Math.min(rows, 5000) }, (_, i) => i + 1).join('\n');
  $('lines').scrollTop = editor.scrollTop;
  $('size').textContent = rows + ' 行 · ' + byteCount(editor.value).toLocaleString() + ' B';
  controls();
}
async function request(path, body) {
  const response = await fetch(path, body === undefined ? {} : {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body,
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || '请求失败：' + response.status);
  return data;
}
async function compile() {
  invalidate(); busy = true; controls(); badge('编译中');
  try {
    compiled = await request('/api/compile', editor.value);
    const m = compiled.manifest;
    $('adapterId').textContent = m.id; $('driver').textContent = m.type; $('status').textContent = m.status;
    $('hash').textContent = compiled.configFingerprint; $('path').textContent = (kernel?.outputRoot ?? '') + '/' + m.id;
    $('editState').textContent = '当前清单已编译'; badge('已编译', 'ok'); feedback('离线编译通过，未运行目标程序。');
  } catch (e) {
    badge('编译失败', 'error'); feedback(e.message, 'error');
  } finally { busy = false; controls(); }
}
async function generate() {
  if (!compiled || busy || generated) return;
  busy = true; controls(); feedback('正在生成包装器…');
  try {
    const result = await request('/api/generate', editor.value);
    $('path').textContent = result.directory; generated = true;
    feedback('已生成包装器。客户端启动配置：\n' + result.directory + '/client.json', 'ok');
  } catch (e) { feedback(e.message, 'error'); }
  finally { busy = false; controls(); }
}
function replace(text, choice, edited) {
  selected = choice; preset.value = choice; editor.value = text; editor.scrollTop = 0;
  dirty = edited; invalidate();
}
function mayReplace() { return !dirty || window.confirm('替换当前清单？未下载的修改将丢失。'); }
editor.addEventListener('input', () => { dirty = true; invalidate(); });
editor.addEventListener('scroll', () => { $('lines').scrollTop = editor.scrollTop; });
preset.addEventListener('change', async () => {
  if (!mayReplace()) { preset.value = selected; return; }
  replace(pretty(presets[preset.value]), preset.value, false); await compile();
});
$('compile').addEventListener('click', compile);
$('generate').addEventListener('click', generate);
$('importBtn').addEventListener('click', () => $('file').click());
$('file').addEventListener('change', async () => {
  const file = $('file').files[0]; $('file').value = '';
  if (!file || !mayReplace()) return;
  if (file.size > 1_048_576) { feedback('无法导入：清单不能超过 1 MiB。', 'error'); return; }
  busy = true; controls();
  try { replace(await file.text(), 'imported', false); await compile(); }
  catch (e) { feedback(e.message, 'error'); }
  finally { busy = false; controls(); }
});
$('download').addEventListener('click', () => {
  const href = URL.createObjectURL(new Blob([editor.value], { type: 'application/json' }));
  const anchor = document.createElement('a'); anchor.href = href; anchor.download = 'adapter.json'; anchor.click();
  setTimeout(() => URL.revokeObjectURL(href), 1000);
});
$('host').textContent = location.host;
replace(pretty(presets.command), 'command', false); busy = true; controls();
try {
  kernel = await request('/api/kernel');
  $('kernel').textContent = '内核 v' + kernel.version;
  $('kernel').title = kernel.files + ' 个文件已校验 · ' + kernel.fingerprint;
  await compile();
} catch (e) {
  $('kernel').textContent = '内核不可用'; feedback(e.message, 'error'); busy = false; controls();
}
