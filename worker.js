/**
 * worker.js
 * Cloudflare Worker para ValidadorMail Pro API (clepta3.workers.dev)
 * Auditoria de e-mails: sintaxe RFC 5322, DNS MX (1.1.1.1), descartaveis, anti-troll.
 *
 * Sem chave obrigatoria e sem elevacao por chave: qualquer x-api-key /
 * Authorization (qualquer prefixo antigo) e ignorado
 * para cota. Limite publico unico antiabuso por IP (hash) em memoria do
 * isolate: 60/min, lote ate 5, corpo ate 16 KB. Somente consulta (GET/POST de
 * validacao); escrita/metodos fora disso retornam 405 com Allow.
 * Respostas com e-mail levam Cache-Control: no-store e X-RateLimit-*.
 * Licenca proprietaria: ver LICENSE.
 * @see https://github.com/clepta2/validadormail-pro
 */
import { ValidadorMailPro } from './validadormail-pro.js';

const RATE_LIMIT = 60;
const RATE_WINDOW_MS = 60000;
const MAX_BATCH = 5;
const MAX_BODY_BYTES = 16384;

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Access-Control-Expose-Headers': 'X-RateLimit-Limit, X-RateLimit-Remaining, X-RateLimit-Reset, Retry-After',
  'Access-Control-Max-Age': '600'
};
const NO_STORE = { 'Cache-Control': 'no-store' };

const ipBuckets = new Map();
function checkRateLimit(bucket, limit = RATE_LIMIT, windowMs = RATE_WINDOW_MS, cost = 1) {
  const now = Date.now();
  let entry = ipBuckets.get(bucket);
  if (!entry || now > entry.resetAt) {
    if (ipBuckets.size >= 10000) {
      for (const [k, v] of ipBuckets) if (now > v.resetAt) ipBuckets.delete(k);
      while (ipBuckets.size >= 10000) ipBuckets.delete(ipBuckets.keys().next().value);
    }
    entry = { count: cost, resetAt: now + windowMs };
    ipBuckets.set(bucket, entry);
    return { ok: cost <= limit, limit, remaining: Math.max(0, limit - cost), resetAt: entry.resetAt };
  }
  entry.count += cost;
  if (entry.count > limit) return { ok: false, limit, remaining: 0, resetAt: entry.resetAt };
  return { ok: true, limit, remaining: limit - entry.count, resetAt: entry.resetAt };
}

async function bucketForIp(request, suffix) {
  const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
  if (globalThis.crypto?.subtle) {
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(ip));
    const hex = [...new Uint8Array(digest).slice(0, 8)].map((b) => b.toString(16).padStart(2, '0')).join('');
    return hex + suffix;
  }
  // Fallback (Node 18 sem crypto global): hash simples so p/ chave do bucket.
  let h1 = 0x811c9dc5, h2 = 0x01000193;
  for (let i = 0; i < ip.length; i++) { h1 = Math.imul(h1 ^ ip.charCodeAt(i), 0x01000193); h2 = Math.imul(h2 ^ ip.charCodeAt(i), 0x85ebca6b); }
  return (h1 >>> 0).toString(16).padStart(8, '0') + (h2 >>> 0).toString(16).padStart(8, '0') + suffix;
}

function rateHeaders(rl) {
  if (!rl) return {};
  return {
    'X-RateLimit-Limit': String(rl.limit),
    'X-RateLimit-Remaining': String(rl.remaining),
    'X-RateLimit-Reset': String(Math.ceil(rl.resetAt / 1000))
  };
}

function jsonResponse(body, status = 200, extraHeaders = {}, rl = null) {
  return new Response(JSON.stringify(body, null, 2), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', ...CORS_HEADERS, ...NO_STORE, ...rateHeaders(rl), ...extraHeaders }
  });
}

function tooMany(rl) {
  const retry = Math.max(1, Math.ceil((rl.resetAt - Date.now()) / 1000));
  return jsonResponse(
    { ok: false, error: 'Limite temporario de requisicoes excedido. Aguarde o periodo indicado em Retry-After.', retryAfterSeconds: retry },
    429, { 'Retry-After': String(retry) }, rl
  );
}

async function readJsonCapped(request, maxBytes = MAX_BODY_BYTES) {
  const declared = Number(request.headers.get('Content-Length') || 0);
  if (declared > maxBytes) return { error: 413 };
  if (!request.body) return { value: null };
  const reader = request.body.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) { await reader.cancel().catch(() => {}); return { error: 413 }; }
    chunks.push(value);
  }
  if (total === 0) return { value: null };
  const buf = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) { buf.set(chunk, offset); offset += chunk.byteLength; }
  try { return { value: JSON.parse(new TextDecoder().decode(buf)) }; } catch (_) { return { value: null }; }
}

var __headersInlineDefault = {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const pathname = url.pathname.replace(/\/$/, '');
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: { ...CORS_HEADERS, ...NO_STORE } });
    }
    const isHealth = pathname === '/health' || pathname === '/status' || pathname === '' || pathname === '/demo' || pathname === '/index.html';
    const isBatch = pathname === '/api/email/lote' || pathname === '/api/validar-email/lote' || pathname === '/api/validar-lote';
    const isValidate = pathname === '/api/validar-email' || pathname === '/api/email/validar' || pathname === '/api/validar' || pathname === '/api/email';

    // Limite publico unico: chave (falsa ou nao) nunca eleva cota nem lote.
    const bucket = await bucketForIp(request, isHealth ? ':health' : ':api');
    let rl = checkRateLimit(bucket, RATE_LIMIT, RATE_WINDOW_MS, 1);
    if (!rl.ok) return tooMany(rl);

    if (request.method !== 'GET' && request.method !== 'POST') {
      return jsonResponse({ ok: false, error: 'Metodo nao permitido.' }, 405, { Allow: 'GET, POST, OPTIONS' }, rl);
    }
    if (url.search.length > 1024) {
      return jsonResponse({ ok: false, error: 'Query string excede o tamanho maximo.' }, 414, {}, rl);
    }
    if (url.searchParams.has('api_key') || url.searchParams.has('key')) {
      return jsonResponse({ ok: false, error: 'Chave nao e aceita na query string.' }, 400, {}, rl);
    }

    let bodyJson = null;
    if (request.method === 'POST') {
      const parsed = await readJsonCapped(request);
      if (parsed.error) return jsonResponse({ ok: false, error: 'Corpo excede o tamanho maximo (16 KB).' }, 413, {}, rl);
      bodyJson = parsed.value;
    }
    // Custo do lote: 1 ja cobrado + (itens-1), teto MAX_BATCH.
    if (isBatch && bodyJson && Array.isArray(bodyJson.emails) && bodyJson.emails.length > 1) {
      rl = checkRateLimit(bucket, RATE_LIMIT, RATE_WINDOW_MS, Math.min(bodyJson.emails.length, MAX_BATCH) - 1);
      if (!rl.ok) return tooMany(rl);
    }

    if (pathname === '/health' || pathname === '/status') {
      return jsonResponse({ ok: true }, 200, {}, rl);
    }
    if (pathname === '' || pathname === '/demo' || pathname === '/index.html') {
      const wantsJson = url.searchParams.get('format') === 'json' || request.headers.get('Accept')?.includes('application/json');
      if (wantsJson) return jsonResponse({ ok: true }, 200, {}, rl);
      return new Response(getHtmlDemo(), {
        status: 200,
        headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'public, max-age=300', ...rateHeaders(rl), 'Access-Control-Expose-Headers': CORS_HEADERS['Access-Control-Expose-Headers'] }
      });
    }
    if (isBatch) {
      if (request.method !== 'POST') {
        return jsonResponse({ ok: false, error: 'Use POST com um array "emails".' }, 405, { Allow: 'POST, OPTIONS' }, rl);
      }
      const lista = bodyJson && Array.isArray(bodyJson.emails) ? bodyJson.emails : null;
      if (!lista || lista.length === 0) {
        return jsonResponse({ ok: false, error: 'Envie um array nao vazio "emails" no corpo JSON.' }, 400, {}, rl);
      }
      if (lista.length > MAX_BATCH) {
        return jsonResponse({ ok: false, error: `O lote aceita ate ${MAX_BATCH} e-mails por requisicao.`, maxItems: MAX_BATCH }, 413, {}, rl);
      }
      if (lista.some((item) => typeof item !== 'string' || item.length > 254)) {
        return jsonResponse({ ok: false, error: 'Cada item do lote deve ser um e-mail de ate 254 caracteres.' }, 400, {}, rl);
      }
      const resultados = await Promise.all(lista.map(async (item) => {
        const res = await ValidadorMailPro.validarCompleto(item);
        return { emailInformado: item, ok: res.valido, ...res };
      }));
      return jsonResponse({
        ok: true,
        totalSolicitado: lista.length,
        totalValidos: resultados.filter((item) => item.valido).length,
        totalInvalidos: resultados.filter((item) => !item.valido).length,
        resultados
      }, 200, {}, rl);
    }
    if (isValidate) {
      let emailInput = url.searchParams.get('email') || url.searchParams.get('valor') || '';
      if (!emailInput && bodyJson) {
        emailInput = typeof bodyJson.email === 'string' ? bodyJson.email : typeof bodyJson.valor === 'string' ? bodyJson.valor : '';
      }
      if (!emailInput) {
        return jsonResponse({ ok: false, valido: false, error: 'Informe o e-mail via parametro ?email=contato@exemplo.com ou no corpo JSON {"email": "..."}' }, 400, {}, rl);
      }
      if (emailInput.length > 254) {
        return jsonResponse({ ok: false, valido: false, error: 'E-mail excede o tamanho maximo (254 caracteres).' }, 400, {}, rl);
      }
      const res = await ValidadorMailPro.validarCompleto(emailInput);
      return jsonResponse({ ok: res.valido, ...res, audit: { timestamp: new Date().toISOString() } }, 200, {}, rl);
    }
    return jsonResponse({ ok: false, error: 'Endpoint nao encontrado. Use /api/validar-email' }, 404, {}, rl);
  }
};

function getHtmlDemo() {
  return `<!DOCTYPE html>
<html lang="pt-BR">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>ValidadorMail Pro \u2014 Auditoria e Valida\xE7\xE3o de E-mails</title>
  <style>
    :root {
      --bg: #090d16;
      --card: #111827;
      --accent: #10b981;
      --text: #f9fafb;
      --text-muted: #94a3b8;
      --border: rgba(255,255,255,0.08);
    }
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      background: var(--bg);
      color: var(--text);
      font-family: system-ui, -apple-system, 'Segoe UI', Roboto, Arial, sans-serif;
      padding: 30px 20px;
      display: flex;
      flex-direction: column;
      align-items: center;
      min-height: 100vh;
    }
    .container { max-width: 820px; width: 100%; }
    .badge {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 6px 14px;
      border-radius: 99px;
      background: rgba(16,185,129,0.12);
      border: 1px solid rgba(16,185,129,0.3);
      color: var(--accent);
      font-size: 12px;
      font-weight: 700;
      margin-bottom: 16px;
    }
    h1 { font-size: 30px; font-weight: 800; margin-bottom: 8px; letter-spacing: -0.5px; }
    p.lead { color: var(--text-muted); font-size: 14.5px; margin-bottom: 24px; line-height: 1.6; }
    .card {
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: 16px;
      padding: 24px;
      margin-bottom: 24px;
      box-shadow: 0 10px 30px rgba(0,0,0,0.4);
    }
    .input-row { display: flex; gap: 10px; margin-bottom: 16px; flex-wrap: wrap; }
    input {
      flex: 1;
      min-width: 240px;
      background: #040711;
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 12px 16px;
      color: #fff;
      font-size: 14px;
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      outline: none;
    }
    input:focus { border-color: var(--accent); }
    button {
      background: var(--accent);
      color: #040711;
      font-weight: 700;
      border: none;
      border-radius: 10px;
      padding: 12px 24px;
      font-size: 14px;
      cursor: pointer;
    }
    .output-box {
      background: #040711;
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 16px;
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      font-size: 13px;
      color: #38bdf8;
      max-height: 380px;
      overflow-y: auto;
      white-space: pre-wrap;
      line-height: 1.5;
    }
    footer { color: var(--text-muted); font-size: 12.5px; margin-top: 20px; text-align: center; }
    footer a { color: var(--accent); text-decoration: none; }
  </style>
</head>
<body>
  <div class="container">
    <div class="badge">\u26A1 Valida\xE7\xE3o RFC 5322 &bull; DNS MX 1.1.1.1 &bull; 10.180+ Descart\xE1veis</div>
    <h1>ValidadorMail Pro \u2014 API Oficial</h1>
    <p class="lead">Auditoria profunda de e-mails em tempo real: checagem de servidores MX no DNS Anycast 1.1.1.1, detec\xE7\xE3o de 10.180+ dom\xEDnios descart\xE1veis e detec\xE7\xE3o de e-mails trolls.</p>
    <div class="card">
      <div class="input-row">
        <input type="text" id="emailInput" placeholder="ex: contato@google.com ou teste@yopmail.com" value="contato@google.com">
        <button onclick="validar()">Auditar E-mail</button>
      </div>
      <div class="output-box" id="resultOutput">Clique em "Auditar E-mail" para testar.</div>
    </div>
    <footer>
      Documenta\xE7\xE3o T\xE9cnica &bull; <a href="https://github.com/clepta2/validadormail-pro" target="_blank">GitHub (clepta2/validadormail-pro)</a>
    </footer>
  </div>
  <script>
    async function validar() {
      const val = document.getElementById('emailInput').value.trim();
      const out = document.getElementById('resultOutput');
      out.innerText = 'Consultando servidores MX e blocklist na borda...';
      try {
        const res = await fetch('/api/validar-email', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: val }) });
        const data = await res.json();
        out.innerText = JSON.stringify(data, null, 2);
      } catch (e) {
        out.innerText = 'Erro: ' + e.message;
      }
    }
  <\/script>
</body>
</html>`;
}

// --- headers lote 20261216: nosniff/referrer/reset epoch/Allow em toda resposta ---
var __headersOrigDefault = __headersInlineDefault;
var __headersWrapper = {
  async fetch(request, env, ctx) {
    const res = await __headersOrigDefault.fetch(request, env, ctx);
    const headers = new Headers(res.headers);
    if (!headers.has("X-Content-Type-Options")) headers.set("X-Content-Type-Options", "nosniff");
    if (!headers.has("Referrer-Policy")) headers.set("Referrer-Policy", "strict-origin-when-cross-origin");
    const nowSec = Math.floor(Date.now() / 1000);
    const resetRaw = headers.get("X-RateLimit-Reset");
    if (!resetRaw) {
      const retry = Number(headers.get("Retry-After"));
      const delta = res.status === 429 && Number.isFinite(retry) && retry > 0 ? Math.ceil(retry) : 60;
      headers.set("X-RateLimit-Reset", String(nowSec + delta));
    } else if (/^\d+$/.test(resetRaw.trim())) {
      const n = Number(resetRaw.trim());
      if (n > 1e12) headers.set("X-RateLimit-Reset", String(Math.floor(n / 1000)));
      else if (n > 0 && n < 1e9) headers.set("X-RateLimit-Reset", String(nowSec + Math.ceil(n)));
    } else {
      const parsed = Date.parse(resetRaw);
      headers.set("X-RateLimit-Reset", String(Number.isFinite(parsed) ? Math.floor(parsed / 1000) : nowSec + 60));
    }
    if (headers.has("X-RateLimit-Limit") && !headers.has("X-RateLimit-Remaining")) {
      headers.set("X-RateLimit-Remaining", headers.get("X-RateLimit-Limit"));
    }
    if (res.status === 405 && !headers.has("Allow")) headers.set("Allow", "GET, POST, OPTIONS");
    const expose = new Set((headers.get("Access-Control-Expose-Headers") || "").split(",").map((x) => x.trim()).filter(Boolean));
    ["X-RateLimit-Limit","X-RateLimit-Remaining","X-RateLimit-Reset","X-RateLimit-Scope","Retry-After","Allow"].forEach((h) => expose.add(h));
    headers.set("Access-Control-Expose-Headers", [...expose].join(", "));
    return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
  }
};
if (__headersOrigDefault && typeof __headersOrigDefault.scheduled === "function") {
  __headersWrapper.scheduled = (...args) => __headersOrigDefault.scheduled(...args);
}
export default __headersWrapper;
