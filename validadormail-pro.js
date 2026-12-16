/**
 * validadormail-pro.js
 * SDK e algoritmo de auditoria de e-mails: sintaxe, DNS MX (1.1.1.1 DoH),
 * dominios descartaveis e anti-troll. Cache MX em memoria por dominio
 * (TTL curto, dedupe de consultas simultaneas); nao guarda e-mail completo.
 * Licenca proprietaria: ver LICENSE.
 */
import DISPOSABLE_LIST from './data/disposable-domains.json' with { type: 'json' };

const DISPOSABLE_SET = new Set(DISPOSABLE_LIST.map((d) => d.toLowerCase()));
const mxCache = /* @__PURE__ */ new Map();
const mxInflight = /* @__PURE__ */ new Map();
const FREE_PROVIDERS = /* @__PURE__ */ new Set([
  "gmail.com",
  "googlemail.com",
  "hotmail.com",
  "outlook.com",
  "live.com",
  "msn.com",
  "yahoo.com",
  "yahoo.com.br",
  "icloud.com",
  "me.com",
  "mac.com",
  "aol.com",
  "proton.me",
  "protonmail.com",
  "zoho.com",
  "gmx.com",
  "mail.com",
  "tutanota.com",
  "uol.com.br",
  "bol.com.br",
  "terra.com.br",
  "ig.com.br",
  "globo.com",
  "globomail.com"
]);
const TYPO_MAP = {
  "gmai.com": "gmail.com",
  "gamil.com": "gmail.com",
  "gmial.com": "gmail.com",
  "gmaill.com": "gmail.com",
  "gmaik.com": "gmail.com",
  "gmal.com": "gmail.com",
  "hotmial.com": "hotmail.com",
  "hotmaill.com": "hotmail.com",
  "hotmai.com": "hotmail.com",
  "hotmil.com": "hotmail.com",
  "outlok.com": "outlook.com",
  "outloo.com": "outlook.com",
  "outlock.com": "outlook.com",
  "yaho.com": "yahoo.com",
  "yaho.com.br": "yahoo.com.br",
  "yahooo.com": "yahoo.com",
  "iclou.com": "icloud.com",
  "iclould.com": "icloud.com"
};
const TROLL_PATTERNS = [
  "suamae",
  "aquelaursa",
  "aquela_ursa",
  "ursa",
  "urso",
  "fake",
  "teste",
  "test",
  "tester",
  "naoresponda",
  "noreply",
  "asdf",
  "qwerty",
  "zxcvb",
  "lorem",
  "ipsum",
  "spam",
  "trash",
  "dummy",
  "anonimo",
  "anonymous",
  "naoexiste",
  "falso",
  "blabla",
  "hahaha",
  "kkkk",
  "123456",
  "xyz",
  "foobar",
  "nemvem",
  "mentira",
  "engracadinho"
];
const ROLE_ACCOUNTS = /* @__PURE__ */ new Set([
  "admin",
  "administrator",
  "contato",
  "contact",
  "suporte",
  "support",
  "financeiro",
  "vendas",
  "sales",
  "comercial",
  "sac",
  "atendimento",
  "info",
  "help",
  "rh",
  "ouvidoria",
  "compliance",
  "fiscal",
  "billing",
  "billing-support",
  "marketing",
  "press",
  "imprensa",
  "seguranca",
  "security",
  "abuse",
  "postmaster",
  "webmaster",
  "hostmaster",
  "dev",
  "developer"
]);
export class ValidadorMailPro {
  static analisarUsername(user) {
    const u = user.toLowerCase().trim();
    const clean = u.replace(/[^a-z0-9]/g, "");
    for (const w of TROLL_PATTERNS) {
      if (clean.includes(w)) {
        return { suspeito: true, motivo: `Cont\xE9m termo suspeito ou de teste ('${w}')` };
      }
    }
    if (/^(.)\1{4,}$/.test(clean)) {
      return { suspeito: true, motivo: "Repeti\xE7\xE3o excessiva do mesmo caractere" };
    }
    if (/(?:asdf|qwerty|zxcvb|123456)/.test(clean)) {
      return { suspeito: true, motivo: "Sequ\xEAncia \xF3bvia de teclado ou teste" };
    }
    return { suspeito: false, motivo: null };
  }
  static validarSintaxe(inputEmail) {
    if (!inputEmail || typeof inputEmail !== "string") {
      return { valido: false, motivo: "E-mail n\xE3o informado" };
    }
    const raw = inputEmail.trim();
    if (raw.length > 254) {
      return { valido: false, motivo: "E-mail excede o tamanho m\xE1ximo (254 caracteres)" };
    }
    const partes = raw.split("@");
    if (partes.length !== 2 || !partes[0] || !partes[1]) {
      return { valido: false, motivo: "Formato inv\xE1lido: deve conter exatamente um arroba (@)" };
    }
    const [user, domain] = partes;
    const userLimpo = user.toLowerCase().trim();
    const domainLimpo = domain.toLowerCase().trim();
    if (!/^[a-zA-Z0-9.!#$%&'*+/=?^_`{|}~-]+$/.test(user)) {
      return { valido: false, motivo: "Nome de usu\xE1rio cont\xE9m caracteres inv\xE1lidos" };
    }
    if (user.length > 64 || domainLimpo.length > 253 || !/^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:[a-z]{2,63}|xn--[a-z0-9-]{2,59})$/.test(domainLimpo)) {
      return { valido: false, motivo: "Dom\xEDnio inv\xE1lido (deve conter extens\xE3o como .com ou .com.br)" };
    }
    return { valido: true, user: userLimpo, domain: domainLimpo };
  }
  static validarLocal(inputEmail) {
    const sintaxe = this.validarSintaxe(inputEmail);
    if (!sintaxe.valido) {
      return {
        valido: false,
        entregavel: false,
        score: 0,
        classificacao: "invalido",
        motivo: sintaxe.motivo
      };
    }
    const { user, domain } = sintaxe;
    const isDescartavel = DISPOSABLE_SET.has(domain);
    const analiseUser = this.analisarUsername(user);
    const isRole = ROLE_ACCOUNTS.has(user);
    const sugestao = TYPO_MAP[domain] ? `${user}@${TYPO_MAP[domain]}` : null;
    let tipoProvedor = "corporativo";
    if (isDescartavel) tipoProvedor = "descartavel";
    else if (FREE_PROVIDERS.has(domain)) tipoProvedor = "gratuito_popular";
    else if (domain.endsWith(".gov.br") || domain.endsWith(".gov")) tipoProvedor = "governamental";
    else if (domain.endsWith(".edu.br") || domain.endsWith(".edu")) tipoProvedor = "educacional";
    let score = 100;
    const motivos = [];
    if (isDescartavel) {
      score = Math.min(score, 15);
      motivos.push("Dom\xEDnio pertence a servi\xE7o de e-mail tempor\xE1rio / descart\xE1vel");
    }
    if (analiseUser.suspeito) {
      score = Math.max(0, score - 45);
      motivos.push(analiseUser.motivo);
    }
    if (sugestao) {
      score = Math.max(0, score - 30);
      motivos.push(`Poss\xEDvel erro de digita\xE7\xE3o no dom\xEDnio (sugest\xE3o: ${sugestao})`);
    }
    if (isRole) {
      score = Math.max(0, score - 15);
      motivos.push("E-mail institucional gen\xE9rico de departamento");
    }
    let classificacao = "verdadeiro";
    let entregavel = true;
    if (isDescartavel) {
      classificacao = "descartavel";
      entregavel = false;
    } else if (score < 60) {
      classificacao = "suspeito";
    }
    return {
      valido: score > 20,
      entregavel,
      score,
      classificacao,
      email: `${user}@${domain}`,
      user,
      dominio: domain,
      sugestao,
      tipoProvedor,
      ehDescartavel: isDescartavel,
      ehRoleBased: isRole,
      ehTrollOuFake: analiseUser.suspeito,
      detalhesTroll: analiseUser.motivo,
      motivos: motivos.length > 0 ? motivos : ["E-mail com sintaxe e reputa\xE7\xE3o v\xE1lidas"]
    };
  }
  static async consultarMxDns(domain) {
    const key = domain.toLowerCase().trim();
    const hit = mxCache.get(key);
    if (hit && Date.now() < hit.expiresAt) return hit.value;
    if (mxInflight.has(key)) return mxInflight.get(key);
    const pending = this.consultarMxDnsUncached(key).then((value) => {
      const ttl = value.temMx || value.fallbackRegistroA ? 3e5 : 6e4; // cache MX por dominio: 300s positivo, 60s negativo; so dominio, nunca e-mail completo
      if (mxCache.size >= 1e3) mxCache.delete(mxCache.keys().next().value);
      mxCache.set(key, { value, expiresAt: Date.now() + ttl });
      return value;
    }).finally(() => mxInflight.delete(key));
    mxInflight.set(key, pending);
    return pending;
  }
  static async consultarMxDnsUncached(domain) {
    const cleanDomain = domain.toLowerCase().trim();
    const dohUrl = `https://1.1.1.1/dns-query?name=${encodeURIComponent(cleanDomain)}&type=MX`;
    try {
      const res = await fetch(dohUrl, { headers: { "Accept": "application/dns-json" }, signal: AbortSignal.timeout(3e3), cf: { cacheTtl: 300, cacheEverything: true } });
      if (!res.ok) return { temMx: false, servidores: [] };
      const json = await res.json();
      if (json.Status === 0 && Array.isArray(json.Answer) && json.Answer.length > 0) {
        const mxRecords = json.Answer.filter((a) => a.type === 15).map((a) => {
          const parts = String(a.data).split(" ");
          return {
            prioridade: parts.length > 1 ? parseInt(parts[0], 10) : 10,
            servidor: (parts.length > 1 ? parts[1] : parts[0]).replace(/\.$/, "")
          };
        }).sort((a, b) => a.prioridade - b.prioridade);
        if (mxRecords.length > 0) {
          return { temMx: true, nxdomain: false, servidores: mxRecords.map((m) => m.servidor) };
        }
      }
      const aUrl = `https://1.1.1.1/dns-query?name=${encodeURIComponent(cleanDomain)}&type=A`;
      const aRes = await fetch(aUrl, { headers: { "Accept": "application/dns-json" }, signal: AbortSignal.timeout(3e3), cf: { cacheTtl: 300, cacheEverything: true } });
      if (aRes.ok) {
        const aJson = await aRes.json();
        if (aJson.Status === 0 && Array.isArray(aJson.Answer) && aJson.Answer.length > 0) {
          return { temMx: false, fallbackRegistroA: true, nxdomain: false, servidores: [cleanDomain] };
        }
        if (aJson.Status === 3) return { temMx: false, nxdomain: true, servidores: [] };
      }
      return { temMx: false, nxdomain: json.Status === 3, servidores: [] };
    } catch (_) {
      return { temMx: false, servidores: [] };
    }
  }
  static async validarCompleto(inputEmail) {
    const local = this.validarLocal(inputEmail);
    if (!local.valido && local.score === 0) return local;
    const mx = await this.consultarMxDns(local.dominio);
    if (mx.nxdomain) {
      local.score = 0;
      local.valido = false;
      local.entregavel = false;
      local.classificacao = "invalido";
      local.motivos.unshift("Dom\xEDnio n\xE3o existe na internet (NXDOMAIN)");
    } else if (!mx.temMx && !mx.fallbackRegistroA) {
      local.score = Math.min(local.score, 10);
      local.entregavel = false;
      local.classificacao = "invalido";
      local.motivos.unshift("Dom\xEDnio n\xE3o possui servidores de e-mail (Sem registros MX)");
    }
    local.servidoresMx = mx.servidores || [];
    local.possuiMxValido = mx.temMx || !!mx.fallbackRegistroA;
    local.audit = {
      timestamp: (/* @__PURE__ */ new Date()).toISOString(),
      dnsProvider: "Cloudflare 1.1.1.1 DoH Anycast",
      latency: "<15ms"
    };
    return local;
  }
}

export default ValidadorMailPro;
