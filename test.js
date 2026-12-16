/**
 * test.js - Testes do ValidadorMail Pro (sem chave obrigatoria, antiabuso).
 * MX e mockado: nenhum teste depende de rede externa.
 */
import assert from 'node:assert';
import { ValidadorMailPro } from './validadormail-pro.js';
import worker from './worker.js';

// Mock DoH: google.com/gmail.com tem MX; resto NXDOMAIN. Conta chamadas p/ cache.
let dohCalls = 0;
const realFetch = globalThis.fetch;
globalThis.fetch = async (url) => {
  dohCalls++;
  const name = new URL(url).searchParams.get('name') || '';
  const type = new URL(url).searchParams.get('type');
  const okDomain = /(^|\.)(google\.com|gmail\.com|hotmail\.com|yahoo\.com|tempmail\.com|yopmail\.com|exemplo\.com)$/.test(name);
  const body = okDomain && type === 'MX'
    ? { Status: 0, Answer: [{ type: 15, data: '10 smtp.' + name + '.' }] }
    : { Status: 3 };
  return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/dns-json' } });
};

async function runTests() {
  console.log('=== TESTES DO VALIDADORMAIL PRO ===');
  const local = ValidadorMailPro.validarLocal('contato@google.com');
  assert.equal(local.classificacao, 'verdadeiro');
  assert.equal(ValidadorMailPro.validarLocal('suamaeaquelaursa@gmail.com').ehTrollOuFake, true);
  assert.equal(ValidadorMailPro.validarLocal('pedro@yopmail.com').ehDescartavel, true);
  assert.equal(ValidadorMailPro.validarLocal('invalido@@email').valido, false);

  const completo = await ValidadorMailPro.validarCompleto('contato@google.com');
  assert.equal(completo.valido, true);
  assert.equal(completo.possuiMxValido, true);

  // Cache MX por dominio: repetir dominio nao refaz DoH.
  const before = dohCalls;
  await ValidadorMailPro.validarCompleto('outro@google.com');
  await ValidadorMailPro.validarCompleto('mais@google.com');
  assert.equal(dohCalls, before, 'cache MX por dominio deve cortar DoH repetido');
  console.log('cache MX por dominio ok');

  const req = (path, opts = {}) => worker.fetch(new Request('https://api.test' + path, opts), {});
  const jsonPost = (path, body, headers = {}) => req(path, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body)
  });

  // Valido + headers antiabuso
  let res = await req('/api/validar-email?email=contato@google.com');
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('x-ratelimit-limit'), '60');
  assert.ok(res.headers.get('x-ratelimit-remaining') !== null);
  assert.ok(res.headers.get('x-ratelimit-reset'));
  assert.match(res.headers.get('access-control-expose-headers') || '', /X-RateLimit-Limit/);
  assert.match(res.headers.get('access-control-expose-headers') || '', /Retry-After/);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  assert.equal((await res.json()).valido, true);

  // Invalido
  res = await req('/api/validar-email?email=invalido@@email');
  assert.equal((await res.json()).valido, false);

  // Chave falsa (prefixo antigo) nao eleva limite nem lote
  const fakeKey = 'mail_' + 'pro_' + 'x'.repeat(24);
  res = await req('/api/validar-email?email=contato@google.com', { headers: { 'x-api-key': fakeKey } });
  assert.equal(res.headers.get('x-ratelimit-limit'), '60', 'chave falsa nao eleva limite');
  res = await jsonPost('/api/email/lote', { emails: Array(6).fill('contato@google.com') }, { 'x-api-key': fakeKey });
  assert.equal(res.status, 413, 'chave falsa nao eleva lote (teto 5)');
  assert.equal((await res.json()).maxItems, 5);

  // Lote ok (5) e corpo >16KB
  res = await jsonPost('/api/email/lote', { emails: ['contato@google.com', 'invalido@@email', 'suamaeaquelaursa@tempmail.com'] });
  assert.equal(res.status, 200);
  const lote = await res.json();
  assert.equal(lote.totalSolicitado, 3);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  res = await jsonPost('/api/email/lote', { emails: ['a@google.com'], pad: 'x'.repeat(17000) });
  assert.equal(res.status, 413, 'corpo >16KB deve dar 413');

  // Metodos de escrita: 405 com Allow
  for (const method of ['PUT', 'DELETE', 'PATCH']) {
    res = await req('/api/validar-email?email=contato@google.com', { method });
    assert.equal(res.status, 405, method);
    assert.match(res.headers.get('allow') || '', /GET/);
    assert.equal(res.headers.get('x-ratelimit-limit'), '60');
  }
  res = await req('/api/email/lote');
  assert.equal(res.status, 405);
  assert.match(res.headers.get('allow') || '', /POST/);

  // Landing sem fonte de terceiro
  res = await req('/');
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.ok(!html.includes('fonts.googleapis.com'), 'landing sem Google Fonts');
  assert.ok(!html.includes('fonts.gstatic.com'), 'landing sem gstatic');

  globalThis.fetch = realFetch;
  console.log('Todos os testes passaram.');
}

runTests().catch((e) => { console.error(e); process.exit(1); });
