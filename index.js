// Robô de BAIXA DE ENTREGA + COMPROVANTE no SSW.
//
// Agrupado por unidade de destino (unidade receptora do CTRC); para CADA CTRC, nesta ordem:
//   1) 038 Baixa de Entregas → uma baixa
//   2) 398 Escanear Comprovante → uma subida por FOTO (CTRC com várias NFs = várias fotos)
//   3) 040 Capa de Comprovantes → "Gerar meus" (uma capa por baixa, igual à descarga do roboComplementar)
//
// Dois modos:
//   node index.js              → PRODUÇÃO: pega a fila na API Dago (baixas prontas da Dora/Arquivo),
//                                baixa e enquadra as fotos, roda 038/398/040 e devolve CTRC a CTRC.
//                                Disparado pelo escutador (chave "baixa-comprovante") quando há baixa pronta.
//   node index.js baixas.json  → TESTE: lê o arquivo; resultado em resultados/resultado_<data>.json
//                                (re-rodável: só refaz o que deu "erro" ou ficou pendente).

require("dotenv").config();

const fs = require("fs");
const path = require("path");
const { chromium } = require("playwright");

const { setupLogger } = require("./utils/logger");
const { limparAntigos } = require("./utils/limpeza");
const { parseCtrcComDv } = require("./utils/formatters");
const { loginSSW, resetSessaoCompleta, recoverMenuPage } = require("./ssw/session");
const { closeExtraPages } = require("./ssw/helpers");
const { trocarUnidadeMenu } = require("./robots/comum");
const { abrir038, baixarCtrc } = require("./robots/baixa038");
const { abrir398, subirFoto } = require("./robots/comprovante398");
const capaComprovante040 = require("./robots/capaComprovante040");
const api = require("./dagoApi");
const { reportarProgresso } = require("./ssw/sessaoSswApi");
const { enquadrar } = require("./enquadrar");

const HEADLESS = String(process.env.HEADLESS ?? "1").trim() !== "0";
const SLOWMO = Number(process.env.SLOWMO ?? 0);
const CODIGOS_ACEITOS = new Set(["01", "17"]); // 36/68 (devolução) nunca automático: vão pro Arquivo
const RECEBEDOR_PADRAO = process.env.BAIXA_RECEBEDOR_PADRAO ?? "ASSINATURA";
const PARENTESCO_PADRAO = process.env.BAIXA_PARENTESCO_PADRAO ?? "RUBRICA";
const HORA_PADRAO = process.env.BAIXA_HORA_PADRAO ?? "1200";

// ---------------- entrada ----------------

function normalizarData(v) {
  const s = String(v ?? "").trim();
  let m = s.match(/^(\d{2})\/(\d{2})\/(\d{2}|\d{4})$/);
  if (m) return `${m[1]}${m[2]}${m[3].slice(-2)}`;
  m = s.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (m) return `${m[3]}${m[2]}${m[1].slice(-2)}`;
  if (/^\d{6}$/.test(s)) return s;
  throw new Error(`data inválida "${v}" (use dd/mm/aaaa ou ddmmaa)`);
}

function normalizarHora(v) {
  const s = String(v ?? "").replace(":", "").trim() || HORA_PADRAO;
  if (!/^\d{4}$/.test(s)) throw new Error(`hora inválida "${v}" (use hhmm)`);
  return s;
}

function textoCampo(v, padrao) {
  return String(v ?? padrao).trim().toUpperCase().slice(0, 20);
}

function statusDe(etapa) {
  return etapa && typeof etapa === "object" ? etapa.status ?? null : null;
}

// Lê o JSON e valida. Item inválido não para o robô: vai pro resultado como erro.
function carregarItens(arquivo) {
  const bruto = JSON.parse(fs.readFileSync(arquivo, "utf8"));
  const lista = Array.isArray(bruto) ? bruto : bruto.baixas;
  if (!Array.isArray(lista)) throw new Error(`${arquivo}: esperado uma lista (ou { "baixas": [...] }).`);

  return lista.map((raw, i) => normalizarItem(raw, `Linha ${i + 1}`));
}

// Mesmo formato p/ o arquivo e p/ a API (BaixaParaRoboDTO). Inválido vira _invalido (não para o robô).
function normalizarItem(raw, rotulo) {
  {
    const item = {
      id: raw.id ?? null, // id da baixa na API (modo API)
      ctrc: raw.ctrc,
      unidade: String(raw.unidade ?? "").trim().toUpperCase(),
      data: raw.data,
      hora: raw.hora ?? HORA_PADRAO,
      codigo: String(raw.codigo ?? "01").padStart(2, "0"),
      recebedor: textoCampo(raw.recebedor, RECEBEDOR_PADRAO),
      parentesco: textoCampo(raw.parentesco, PARENTESCO_PADRAO),
      baixa: raw.baixa ?? null,
      capa: raw.capa ?? null,
      fotos: (raw.fotos ?? []).map((f) => (typeof f === "string" ? { arquivo: f } : { ...f })),
      _invalido: null,
    };

    try {
      item._ctrc = parseCtrcComDv(item.ctrc, "");
      if (!item._ctrc.sigla) throw new Error(`CTRC "${item.ctrc}" sem sigla (use ex. CCM143231-1)`);
      if (!/^[A-Z]{3}$/.test(item.unidade)) throw new Error(`unidade inválida "${raw.unidade}" (sigla de 3 letras, ex. FEC)`);
      if (!CODIGOS_ACEITOS.has(item.codigo)) throw new Error(`código ${item.codigo} não é automático (só 01 e 17)`);
      // Data só é obrigatória quando o robô vai fazer a 038 (CTRC já entregue = só fotos).
      if (statusDe(item.baixa) !== "ok") item.data = normalizarData(item.data);
      item.hora = normalizarHora(item.hora);
      if (item.fotos.length === 0) throw new Error("sem fotos");
    } catch (e) {
      item._invalido = `${rotulo}: ${e.message}`;
    }
    return item;
  }
}

// ---------------- saída ----------------

function agoraIso() {
  return new Date().toISOString();
}

function salvarResultado(arquivoSaida, itens) {
  const limpo = itens.map(({ _ctrc, _invalido, ...resto }) => resto);
  fs.writeFileSync(arquivoSaida, JSON.stringify({ geradoEm: agoraIso(), baixas: limpo }, null, 2), "utf8");
}

function marcar(alvo, campo, status, mensagem) {
  alvo[campo] = { status, mensagem, quando: agoraIso() };
}

// ---------------- execução ----------------

async function prepararUnidade(context, unidade) {
  await closeExtraPages(context, [await recoverMenuPage(context)]);
  await trocarUnidadeMenu(context, unidade);
}

async function recuperar(context) {
  try {
    await resetSessaoCompleta(context);
  } catch (e) {
    console.error("⚠️ Falha ao recuperar a sessão SSW:", e?.message || e);
  }
}

// Um CTRC por vez, igual à descarga do roboComplementar: 038 → 398 (fotos) → 040.
// A capa sai mesmo se alguma foto falhar (a baixa já existe; a foto é retentada depois).
async function processarCtrc(context, unidade, it, salvar) {
  // ---- 1) 038: baixa ----
  const st = statusDe(it.baixa);
  let baixouAgora = false; // 038 feita NESTA rodada → a 040 roda sempre (uma baixa, uma capa)
  if (st !== "ok" && st !== "indefinido") {
    try {
      await prepararUnidade(context, unidade);
      const dig = await abrir038(context, unidade);
      const r = await baixarCtrc(context, dig, { ...it, ctrc: it._ctrc });
      marcar(it, "baixa", r.status, r.mensagem);
      baixouAgora = r.status === "ok";
      console.log(`${r.status === "ok" ? "✅" : "❌"} 038 ${it.ctrc}: ${r.mensagem}`);
    } catch (e) {
      marcar(it, "baixa", "erro", `Robô: ${e.message}`);
      console.error(`❌ 038 ${it.ctrc}:`, e?.stack || e);
      await recuperar(context);
    }
    salvar();
  }

  if (statusDe(it.baixa) !== "ok") return; // sem baixa: não sobe foto nem gera capa

  // ---- 2) 398: uma subida por foto ----
  let tela398 = null;
  for (const foto of it.fotos) {
    if (["ok", "indefinido"].includes(foto.status)) continue;
    try {
      if (!tela398) {
        await prepararUnidade(context, unidade);
        tela398 = await abrir398(context, unidade);
      }
      const r = await subirFoto(context, tela398, it._ctrc, foto.arquivo);
      Object.assign(foto, { status: r.status, mensagem: r.mensagem, quando: agoraIso() });
      console.log(`${r.status === "ok" ? "✅" : "❌"} 398 ${it.ctrc} ${path.basename(foto.arquivo)}: ${r.mensagem}`);
      if (r.status !== "ok") tela398 = null;
      // CTRC não baixado no SSW: a 398 recusa todas as fotos dele (~1 min cada). Marca as que faltam e segue.
      if (r.status === "erro" && /ainda n[aã]o entregue|op[cç][aã]o 38/i.test(r.mensagem || "")) {
        for (const resto of it.fotos) {
          if (resto !== foto && !["ok", "indefinido"].includes(resto.status))
            Object.assign(resto, { status: "erro", mensagem: r.mensagem, quando: agoraIso() });
        }
        console.log(`⏭️  398 ${it.ctrc}: CTRC não baixado no SSW — pulando as outras fotos.`);
        salvar();
        break;
      }
    } catch (e) {
      Object.assign(foto, { status: "erro", mensagem: `Robô: ${e.message}`, quando: agoraIso() });
      console.error(`❌ 398 ${it.ctrc} ${foto.arquivo}:`, e?.stack || e);
      tela398 = null;
      await recuperar(context);
    }
    salvar();
  }

  // ---- 3) 040: capa "Gerar meus" desta baixa, NA MESMA UNIDADE da baixa ----
  // Uma baixa, uma capa: se a 038 saiu nesta rodada a 040 roda sempre (não confia no "capa ok"
  // que o back mandar). Período = hoje a hoje; sem capa gerada ou unidade diferente = erro.
  if (statusDe(it.capa) === "ok" && !baixouAgora) return;
  try {
    await prepararUnidade(context, unidade);
    await capaComprovante040.executar({
      context,
      menuPage: await recoverMenuPage(context),
      unidade,
      periodoSoHoje: true,
      exigirCapa: true,
    });
    marcar(it, "capa", "ok", `Capa gerada em ${unidade}.`);
    console.log(`✅ 040 ${it.ctrc}: capa gerada em ${unidade}.`);
  } catch (e) {
    marcar(it, "capa", "erro", `Robô: ${e.message}`);
    console.error(`❌ 040 ${it.ctrc}:`, e?.stack || e);
    await recuperar(context);
  }
  salvar();
}

async function processarUnidade(context, unidade, itens, salvar) {
  console.log("======================================");
  console.log(`🏢 Unidade ${unidade}: ${itens.length} CTRC(s)`);
  console.log("======================================");

  for (const it of itens) {
    console.log(`—— ${it.ctrc} (${it.fotos.length} foto(s)) ——`);
    await processarCtrc(context, unidade, it, salvar);
  }
}

// ---------------- navegador SSW ----------------

async function abrirSsw() {
  const browser = await chromium.launch({ headless: HEADLESS, slowMo: SLOWMO });
  const context = await browser.newContext({ acceptDownloads: true, viewport: { width: 1366, height: 768 } });

  // Alertas nativos (window.alert) do SSW: registra o texto e aceita.
  context.__alertas = [];
  context.on("page", (p) =>
    p.on("dialog", async (d) => {
      const texto = String(d.message() ?? "").trim();
      console.log(`💬 Alerta do SSW (${d.type()}): ${texto}`);
      context.__alertas.push({ texto, quando: Date.now() });
      await d.accept().catch(() => {});
    })
  );
  await loginSSW(await context.newPage());
  return { browser, context };
}

function agruparPorUnidade(itens) {
  const porUnidade = new Map();
  for (const it of itens.filter((x) => !x._invalido)) {
    if (!porUnidade.has(it.unidade)) porUnidade.set(it.unidade, []);
    porUnidade.get(it.unidade).push(it);
  }
  return porUnidade;
}

function resumo(itens) {
  const n = (f) => itens.filter(f).length;
  const fotos = itens.flatMap((it) => it.fotos);
  console.log("======================================");
  console.log(`Baixas: ${n((i) => statusDe(i.baixa) === "ok")} ok · ${n((i) => statusDe(i.baixa) === "erro")} erro · ${n((i) => statusDe(i.baixa) === "indefinido")} indefinido`);
  console.log(`Fotos:  ${fotos.filter((f) => f.status === "ok").length} ok · ${fotos.filter((f) => f.status === "erro").length} erro · ${fotos.filter((f) => f.status === "indefinido").length} indefinido · ${fotos.filter((f) => !f.status).length} não enviadas`);
  console.log(`Capas:  ${n((i) => statusDe(i.capa) === "ok")} ok · ${n((i) => statusDe(i.capa) === "erro")} erro`);
  console.log("======================================");
  return itens.every((i) => statusDe(i.baixa) === "ok") &&
    fotos.every((f) => f.status === "ok") &&
    itens.every((i) => statusDe(i.capa) === "ok");
}

// ---------------- modo ARQUIVO (teste): node index.js baixas.json ----------------

async function rodarArquivo(arquivoEntrada) {
  fs.mkdirSync("resultados", { recursive: true });
  const arquivoSaida = path.resolve("resultados", `resultado_${agoraIso().replace(/[:.]/g, "-").slice(0, 19)}.json`);
  console.log("Entrada:", arquivoEntrada, "| Saída:", arquivoSaida);

  const itens = carregarItens(arquivoEntrada);
  const salvar = () => salvarResultado(arquivoSaida, itens);
  for (const it of itens.filter((x) => x._invalido)) {
    marcar(it, "baixa", "erro", it._invalido);
    console.error(`❌ ${it._invalido}`);
  }
  salvar();

  const porUnidade = agruparPorUnidade(itens);
  if (porUnidade.size > 0) {
    const { browser, context } = await abrirSsw();
    try {
      for (const [unidade, lista] of porUnidade) {
        try { await processarUnidade(context, unidade, lista, salvar); }
        catch (e) { console.error(`❌ Unidade ${unidade} interrompida:`, e?.stack || e); await recuperar(context); }
      }
    } finally {
      await browser.close().catch(() => {});
    }
  }
  salvar();
  console.log("Resultado:", arquivoSaida);
  return resumo(itens);
}

// ---------------- modo API (produção): node index.js ----------------
// Pega a fila no PainelDG, baixa as fotos, enquadra, faz 038/398/040 e devolve CTRC a CTRC.
// Repete até a fila esvaziar (o back dispara o robô pelo escutador quando há baixa pronta).
// Fotos baixadas ficam em tmp/ só durante a rodada (baixa, usa e apaga).

const PASTA_TMP = path.resolve("tmp");
const MAX_RODADAS = 20;

function resultadoParaApi(it) {
  return {
    baixa: it.baixa ? { status: it.baixa.status, mensagem: it.baixa.mensagem ?? null } : null,
    capa: it.capa ? { status: it.capa.status, mensagem: it.capa.mensagem ?? null } : null,
    fotos: it.fotos.filter((f) => f.id && f.status).map((f) => ({ id: f.id, status: f.status, mensagem: f.mensagem ?? null })),
  };
}

async function prepararFotos(it) {
  for (const f of it.fotos) {
    if (["ok", "indefinido"].includes(f.status)) continue;
    // A API devolve a versão editada pelo Arquivo quando existe (girada/recortada à mão).
    f.original = await api.baixarFoto(f.fotoId, PASTA_TMP);
    if (f.editada) {
      f.arquivo = f.original;
      console.log(`   foto ${f.fotoId}: editada pelo Arquivo (sem enquadramento automático)`);
      continue;
    }
    let enquadrada = null;
    try { enquadrada = await enquadrar(f.original, f.enquadramento); }
    catch (e) { console.log(`   enquadrar: erro (${e.message}); usando a original.`); }
    f.arquivo = enquadrada ?? f.original;
    console.log(`   foto ${f.fotoId}: ${enquadrada ? "enquadrada" : "original"}`);
  }
}

// Barra de progresso no DAGO (botão "Enviar fila" do Arquivo / disparo automático do back).
// Nome da execução tem que bater com RobosSswController.ExecucaoBaixa / EtapasBaixa.
const EXECUCAO = "baixa-comprovante";
const ETAPA = "Baixas";
const progresso = (status, mensagem) => reportarProgresso(EXECUCAO, ETAPA, status, mensagem, [ETAPA]);

async function rodarApi() {
  await api.login();
  let browser = null, context = null;
  const todos = [];

  // Abre o SSW ANTES de pegar a fila: sem sessão válida o robô sai sem tocar nas baixas
  // (elas seguem PRONTA_ROBO, sem gastar tentativa, e o back dispara de novo quando
  // alguém autenticar).
  await progresso("rodando", "Abrindo o SSW");
  try {
    ({ browser, context } = await abrirSsw());
  } catch (e) {
    await progresso("erro", e?.sessaoExpirada
      ? "Sessão do SSW vencida: autentique pelo DAGO que a fila roda sozinha."
      : `Não abriu o SSW: ${e?.message || e}`);
    if (browser) await browser.close().catch(() => {});
    throw e;
  }

  try {
    for (let rodada = 1; rodada <= MAX_RODADAS; rodada++) {
      const lote = await api.proximas(20);
      if (!lote.length) { console.log("Fila vazia."); break; }
      console.log(`📦 Rodada ${rodada}: ${lote.length} baixa(s).`);

      const itens = lote.map((raw) => normalizarItem(raw, `Baixa ${raw.id}`));
      todos.push(...itens);

      // Inválido (não deveria vir do back): devolve como erro p/ ir ao Arquivo.
      for (const it of itens.filter((x) => x._invalido)) {
        marcar(it, "baixa", "erro", it._invalido);
        await api.enviarResultado(it.id, resultadoParaApi(it)).catch((e) => console.error("❌", e.message));
      }

      for (const [unidade, lista] of agruparPorUnidade(itens)) {
        console.log("======================================");
        console.log(`🏢 Unidade ${unidade}: ${lista.length} CTRC(s)`);
        for (const it of lista) {
          console.log(`—— ${it.ctrc} (baixa ${it.id}, ${it.fotos.length} foto(s)) ——`);
          try {
            await prepararFotos(it);
            await processarCtrc(context, unidade, it, () => {});
          } catch (e) {
            console.error(`❌ ${it.ctrc}:`, e?.stack || e);
            if (!it.baixa) marcar(it, "baixa", "erro", `Robô: ${e.message}`);
            await recuperar(context);
          }
          try { await api.enviarResultado(it.id, resultadoParaApi(it)); }
          catch (e) { console.error(`❌ Não consegui devolver o resultado da baixa ${it.id}:`, e.message); }
          await progresso("rodando", `${todos.filter((x) => x.baixa || x.capa).length} de ${todos.length} CTRC(s) processado(s)`);
        }
      }
      fs.rmSync(PASTA_TMP, { recursive: true, force: true });
    }
  } catch (e) {
    await progresso("erro", e?.sessaoExpirada
      ? "Sessão do SSW venceu no meio: autentique pelo DAGO que o resto roda sozinho."
      : `Robô parou: ${e?.message || e}`);
    throw e;
  } finally {
    if (browser) await browser.close().catch(() => {});
    fs.rmSync(PASTA_TMP, { recursive: true, force: true });
  }

  const ok = resumo(todos);
  const baixados = todos.filter((i) => statusDe(i.baixa) === "ok").length;
  const comErro = todos.length - baixados;
  // "ok" na barra = o robô terminou; baixas com erro já voltaram p/ a fila/Arquivo pelo resultado.
  await progresso("ok", todos.length === 0
    ? "Fila vazia."
    : `${baixados} baixada(s) no SSW${comErro ? ` · ${comErro} com erro/indefinida (ver Arquivo)` : ""}.`);
  return ok;
}

async function run() {
  const { LOG_FILE } = setupLogger();
  limparAntigos("logs", 4);
  limparAntigos("debug", 4);
  console.log("🤖 Robô de baixa + comprovante iniciado | HEADLESS:", HEADLESS, "| Log:", LOG_FILE);

  const ok = process.argv[2] ? await rodarArquivo(path.resolve(process.argv[2])) : await rodarApi();
  process.exit(ok ? 0 : 1);
}

run().catch((e) => {
  console.error("❌ Falha geral:", e?.stack || e);
  process.exit(1);
});
