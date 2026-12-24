// Gives the Study Spark page, outside Claude, the two things it normally gets from Claude:
// question writing (through this site's server) and file downloads.
{
const KEY = 'study-spark-passcode';
const store = { get() { try { return localStorage.getItem(KEY) || ''; } catch { return ''; } }, set(v) { try { v ? localStorage.setItem(KEY, v) : localStorage.removeItem(KEY); } catch {} } };
let passcode = store.get();
const fail = (code, say) => Object.assign(new Error(say || code), { code, say });

function askPasscode(signal) {
  return new Promise((ok, no) => {
    const d = document.createElement('dialog');
    d.setAttribute('aria-labelledby', 'pass-h');
    d.innerHTML = `<form style="width:min(440px,100%);background:var(--cream);color:var(--dark);border-radius:28px;padding:28px;display:grid;gap:16px">
      <h2 id="pass-h">Enter the class passcode</h2><p>Ask your tutor if you don’t have it. This browser will remember it.</p>
      <label>Passcode<input id="pass" type="password" autocomplete="off" required style="background:#fff;color:var(--dark)"></label>
      <div class="row"><button class="go">Continue</button><button type="button" style="border-color:var(--dark)">Cancel</button></div></form>`;
    let value = '';
    d.querySelector('form').onsubmit = e => { e.preventDefault(); value = d.querySelector('input').value.trim(); if (value) d.close(); };
    d.querySelector('button[type=button]').onclick = () => d.close();
    const stop = () => d.close();
    signal?.addEventListener('abort', stop);
    d.onclose = () => { signal?.removeEventListener('abort', stop); d.remove(); value ? ok(value) : no(fail('cancelled')); };
    document.body.append(d); d.showModal(); d.querySelector('input').focus();
  });
}

async function shrink(blob) { // smaller photos upload faster and cost less
  let bmp; try { bmp = await createImageBitmap(blob); } catch { throw fail('image_rejected'); }
  const k = Math.min(1, 1568 / Math.max(bmp.width, bmp.height)), c = document.createElement('canvas');
  c.width = Math.max(1, Math.round(bmp.width * k)); c.height = Math.max(1, Math.round(bmp.height * k));
  const g = c.getContext('2d'); g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height); g.drawImage(bmp, 0, 0, c.width, c.height); bmp.close();
  return { type: 'image/jpeg', data: c.toDataURL('image/jpeg', .85).split(',')[1] };
}

async function sample(prompt, { onText, signal, images = [] } = {}) {
  try {
    if (!passcode) passcode = await askPasscode(signal);
    const pics = []; for (const b of images) pics.push(await shrink(b));
    const r = await fetch('/api/questions', { method: 'POST', signal, headers: { 'Content-Type': 'application/json', 'X-Passcode': encodeURIComponent(passcode) }, body: JSON.stringify({ prompt, images: pics }) });
    if (!r.ok) {
      const e = await r.json().catch(() => ({}));
      if (r.status === 401) { passcode = ''; store.set(''); }
      throw fail(e.error || 'upstream_error', e.message);
    }
    store.set(passcode);
    const reader = r.body.pipeThrough(new TextDecoderStream()).getReader();
    let buf = '', text = '', end = null;
    for (;;) {
      const { value, done } = await reader.read(); if (done) break;
      buf += value; const lines = buf.split('\n'); buf = lines.pop();
      for (const l of lines) {
        const m = JSON.parse(l);
        if (m.text) { text += m.text; onText?.({ text, delta: m.text }); }
        if (m.error) throw fail(m.error, m.message);
        if (m.done) end = m;
      }
    }
    if (!end) throw fail('upstream_error', 'The connection dropped. Try again.');
    return { text, truncated: end.truncated };
  } catch (e) {
    if (signal?.aborted) throw fail('cancelled');
    throw e.code && typeof e.code === 'string' ? e : fail('upstream_error', 'The site couldn’t be reached. Check your connection and try again.');
  }
}
sample.limits = async () => ({ maxPromptBytes: 262144, images: { maxCount: 12 } });

const downloads = { async save({ filename, data }) {
  const a = document.createElement('a'), url = URL.createObjectURL(new Blob([data], { type: 'text/csv;charset=utf-8' }));
  a.href = url; a.download = filename; document.body.append(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(url), 5000);
  return { status: 'saved' };
} };
window.claude = { use: async name => ({ sample, downloads })[name] ?? null };
}
