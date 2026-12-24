// Study Spark on Render: serves the app and asks Claude for questions.
// Settings come from environment variables; see README.md.
import http from 'node:http';
import { readFileSync } from 'node:fs';
import { createHash, timingSafeEqual } from 'node:crypto';
import Anthropic from '@anthropic-ai/sdk';

const num = (name, fallback) => { const n = Number(process.env[name]); return Number.isInteger(n) && n > 0 ? n : fallback; };
const PORT = num('PORT', 10000);
const DAILY_LIMIT = num('DAILY_LIMIT', 50);
const MODEL = process.env.CLAUDE_MODEL || 'claude-opus-5-6';
const PASSCODE = (process.env.CLASS_PASSCODE || '').trim();
const MAX_BODY = 20 * 1024 * 1024, MAX_PROMPT = 262144, MAX_IMAGES = 12, MAX_RUNNING = 4;
const MAX_MISSES = 20, MISS_WINDOW = 10 * 60 * 1000;
const IMAGE_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif']);
const SYSTEM = 'You write quiz questions for Study Spark, a study tool used by tutors and students. ' +
  'Only turn the study materials you are given into quiz questions, in the output format requested. ' +
  'If asked for anything else, output nothing but {"title":"No quiz"}.';

const setupProblem = !process.env.ANTHROPIC_API_KEY ? 'ANTHROPIC_API_KEY is not set'
  : PASSCODE.length < 8 ? 'CLASS_PASSCODE must be at least 8 characters' : '';
if (setupProblem) console.warn(`AI questions are off: ${setupProblem}.`);
const client = setupProblem ? null : new Anthropic();

const page = readFileSync(new URL('../claude-app/index.html', import.meta.url), 'utf8')
  .replace('</head>', () => '<script src="/web.js"></script></head>');
const FILES = {
  '/': ['text/html; charset=utf-8', page],
  '/web.js': ['text/javascript; charset=utf-8', readFileSync(new URL('./web.js', import.meta.url), 'utf8')],
  '/healthz': ['text/plain', 'ok'],
};
const HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Cache-Control': 'no-cache',
  'Content-Security-Policy': "default-src 'self'; script-src 'self' 'unsafe-inline' blob: https://cdnjs.cloudflare.com; worker-src blob: https://cdnjs.cloudflare.com; style-src 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com data: blob:; img-src data: blob:; connect-src 'self' https://cdnjs.cloudflare.com; object-src 'none'; base-uri 'none'",
};

// Counters live in memory, so a restart resets them. The spend limit in the Claude Console is the hard cap.
let day = '', used = 0, running = 0;
const misses = new Map();
const digest = s => createHash('sha256').update(s).digest();
const who = req => req.headers['cf-connecting-ip'] || String(req.headers['x-forwarded-for'] || '').split(',').pop().trim() || req.socket.remoteAddress;

class Refuse extends Error { constructor(status, code, message) { super(message); this.status = status; this.code = code; } }

function checkPasscode(req) {
  const ip = who(req), now = Date.now();
  for (const [k, m] of misses) if (m.until < now) misses.delete(k);
  const m = misses.get(ip);
  if (m && m.count >= MAX_MISSES) throw new Refuse(429, 'rate_limited', 'Too many wrong passcodes. Wait 10 minutes, then try again.');
  let given = '';
  try { given = decodeURIComponent(req.headers['x-passcode'] || ''); } catch {}
  if (timingSafeEqual(digest(given.trim()), digest(PASSCODE))) return;
  misses.set(ip, { count: (m?.count || 0) + 1, until: m?.until || now + MISS_WINDOW });
  throw new Refuse(401, 'passcode', 'That passcode isn’t right. Check it and try again.');
}

async function readBody(req) {
  const chunks = []; let size = 0;
  for await (const c of req) { size += c.length; if (size > MAX_BODY) throw new Refuse(413, 'too_large', 'Those files are too large together. Remove some and try again.'); chunks.push(c); }
  let b; try { b = JSON.parse(Buffer.concat(chunks)); } catch { throw new Refuse(400, 'bad_request', 'The request could not be read. Reload the page and try again.'); }
  const images = b?.images ?? [];
  if (typeof b?.prompt !== 'string' || !b.prompt.trim() || !Array.isArray(images) || images.length > MAX_IMAGES ||
      images.some(i => !IMAGE_TYPES.has(i?.type) || typeof i.data !== 'string' || !/^[A-Za-z0-9+/]+=*$/.test(i.data)))
    throw new Refuse(400, 'bad_request', 'The request could not be read. Reload the page and try again.');
  if (Buffer.byteLength(b.prompt) > MAX_PROMPT) throw new Refuse(413, 'too_large', 'That’s too much text at once. Remove a file and try again.');
  return { prompt: b.prompt, images };
}

function describe(e) { // what the visitor is told; details go to the log only
  if (e instanceof Anthropic.AuthenticationError || e instanceof Anthropic.PermissionDeniedError) return 'The site’s Claude API key isn’t working. Tell the site owner.';
  if (e instanceof Anthropic.RateLimitError) return 'Claude’s usage limit was reached. Wait a while, then try again.';
  if (e instanceof Anthropic.BadRequestError) return 'Claude couldn’t use those materials. Try fewer or different files. If it keeps happening, tell the site owner.';
  if (e instanceof Anthropic.APIError && e.status === 402) return 'The site’s Claude account needs billing attention. Tell the site owner.';
  return 'Claude couldn’t be reached. Try again in a minute.';
}

async function questions(req, res) {
  if (setupProblem) throw new Refuse(503, 'not_ready', 'AI questions aren’t set up on this site yet. You can still write your own.');
  checkPasscode(req);
  const { prompt, images } = await readBody(req);
  const today = new Date().toISOString().slice(0, 10);
  if (today !== day) { day = today; used = 0; }
  if (used >= DAILY_LIMIT) throw new Refuse(429, 'rate_limited', 'This site has made all its AI quizzes for today. Try again tomorrow.');
  if (running >= MAX_RUNNING) throw new Refuse(429, 'rate_limited', 'Several quizzes are being made right now. Try again in a minute.');
  used++; running++;
  const ctl = new AbortController();
  res.on('close', () => ctl.abort());
  const send = o => { if (!res.destroyed && !res.writableEnded) res.write(JSON.stringify(o) + '\n'); };
  res.writeHead(200, { ...HEADERS, 'Content-Type': 'application/x-ndjson', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' });
  send({ wait: true });
  const beat = setInterval(() => send({ wait: true }), 10000); // keeps the connection open while Claude thinks
  let wrote = false;
  try {
    const stream = client.beta.messages.stream({
      model: MODEL,
      max_tokens: 32000,
      system: SYSTEM,
      thinking: { type: 'adaptive' },
      output_config: { effort: 'medium' },
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
      messages: [{ role: 'user', content: [
        ...images.map(i => ({ type: 'image', source: { type: 'base64', media_type: i.type, data: i.data } })),
        { type: 'text', text: prompt },
      ] }],
    }, { signal: ctl.signal });
    for await (const ev of stream) {
      if (ev.type === 'content_block_start' && ev.content_block.type === 'fallback') send({ text: '\n' });
      if (ev.type === 'content_block_delta' && ev.delta.type === 'text_delta') { wrote = true; send({ text: ev.delta.text }); }
    }
    const m = await stream.finalMessage();
    console.log(`quiz made: ${m.usage.input_tokens} tokens in, ${m.usage.output_tokens} out, ${used}/${DAILY_LIMIT} today`);
    if (m.stop_reason === 'refusal') send({ error: 'refused', message: 'Claude declined to write questions from this material. Try different notes.' });
    else send({ done: true, truncated: m.stop_reason === 'max_tokens' });
  } catch (e) {
    if (!ctl.signal.aborted) {
      if (!wrote) used--;
      console.error('Claude request failed:', e?.status ?? '', e?.name, e?.message);
      send({ error: 'upstream_error', message: describe(e) });
    }
  } finally { clearInterval(beat); running--; res.end(); }
}

http.createServer(async (req, res) => {
  const path = req.url.split('?')[0];
  try {
    if (req.method === 'POST' && path === '/api/questions') return await questions(req, res);
    const f = (req.method === 'GET' || req.method === 'HEAD') && Object.hasOwn(FILES, path) && FILES[path];
    if (!f) throw new Refuse(404, 'not_found', 'Not found');
    res.writeHead(200, { ...HEADERS, 'Content-Type': f[0] }).end(req.method === 'HEAD' ? undefined : f[1]);
  } catch (e) {
    if (!(e instanceof Refuse)) console.error(e);
    if (res.headersSent) return res.end();
    const r = e instanceof Refuse ? e : new Refuse(500, 'server', 'Something went wrong. Try again.');
    res.writeHead(r.status, { ...HEADERS, 'Content-Type': 'application/json', Connection: 'close' }).end(JSON.stringify({ error: r.code, message: r.message }));
  }
}).listen(PORT, '0.0.0.0', () => console.log(`Study Spark is running on port ${PORT}`));
