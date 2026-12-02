const {
  fill,
  getTargetWithSelector,
  openAfterAction,
  closeExtraPages,
  debugScreenshot,
  findFrameWithSelector,
  sleep,
} = require("../ssw/helpers");

const { typeMenuOption, recoverMenuPage } = require("../ssw/session");

// Data de hoje no fuso do Brasil (o servidor roda em UTC: depois das 21h o new Date() local já seria amanhã).
function hojeDDMMAA() {
  const partes = new Intl.DateTimeFormat("pt-BR", {
    timeZone: "America/Sao_Paulo",
    day: "2-digit",
    month: "2-digit",
    year: "2-digit",
  }).formatToParts(new Date());

  const v = (t) => partes.find((p) => p.type === t).value;

  return `${v("day")}${v("month")}${v("year")}`;
}

// Clica o OK de um aviso do SSW, se aparecer. Devolve o texto do aviso (ou null se não houve).
async function clicarOkSeAparecer(context, pageHint, label = "aviso") {
  const deadline = Date.now() + 5000;

  while (Date.now() < deadline) {
    const pages = context.pages().filter((p) => !p.isClosed());

    for (const p of pages) {
      try {
        const ok = p.locator('a.dialog:has-text("OK"), a[id="0"]').first();

        if (await ok.isVisible().catch(() => false)) {
          const texto = await p.locator("div#errormsglabel").innerText().catch(() => "");
          console.log(`${label}: ${texto.replace(/\s+/g, " ").trim()}`);
          await ok.click({ force: true }).catch(() => {});
          await sleep(500);
          return texto.replace(/\s+/g, " ").trim() || "aviso";
        }

        const fr = await findFrameWithSelector(p, 'a.dialog:has-text("OK"), a[id="0"]');

        if (fr) {
          const okFrame = fr.locator('a.dialog:has-text("OK"), a[id="0"]').first();

          if (await okFrame.isVisible().catch(() => false)) {
            const texto = await fr.locator("div#errormsglabel").innerText().catch(() => "");
            console.log(`${label}: ${texto.replace(/\s+/g, " ").trim()}`);
            await okFrame.click({ force: true }).catch(() => {});
            await sleep(500);
            return texto.replace(/\s+/g, " ").trim() || "aviso";
          }
        }
      } catch {}
    }

    if (pageHint && !pageHint.isClosed()) {
      try {
        const ok = pageHint.locator('a.dialog:has-text("OK"), a[id="0"]').first();

        if (await ok.isVisible().catch(() => false)) {
          const texto = await pageHint.locator("div#errormsglabel").innerText().catch(() => "");
          console.log(`${label}: ${texto.replace(/\s+/g, " ").trim()}`);
          await ok.click({ force: true }).catch(() => {});
          await sleep(500);
          return texto.replace(/\s+/g, " ").trim() || "aviso";
        }
      } catch {}
    }

    await sleep(250);
  }

  return null;
}

async function salvarHtmlDebug(page, nome) {
  try {
    const html = await page.content();
    const fs = require("fs");
    const path = require("path");

    const debugDir = path.resolve(__dirname, "../debug");
    if (!fs.existsSync(debugDir)) {
      fs.mkdirSync(debugDir, { recursive: true });
    }

    const filePath = path.join(debugDir, nome);
    fs.writeFileSync(filePath, html, "utf8");

    console.log(`📄 html salvo: ${filePath}`);
  } catch (err) {
    console.log(`⚠️ Não consegui salvar HTML debug ${nome}: ${err.message}`);
  }
}

// Só elementos que existem na tela da 040 (o Menu Principal também tem input f2 = Unidade:
// usar "f2" aqui fazia o robô achar que o menu já era a 040 e digitar a data na Unidade —
// a 040 ficava com o período padrão de ONTEM e não pegava a baixa do dia. 02/12/2026.
const SELETOR_TELA_040 = 'a:has-text("Gerar meus")';

async function openOption040(menuPage, context) {
  console.log("Pós-processamento 040) Abrindo opção 040...");

  await debugScreenshot(menuPage, "debug_antes_040.png");
  await salvarHtmlDebug(menuPage, "debug_antes_040.html");

  const page040 = await openAfterAction({
    context,
    currentPage: menuPage,
    selector: SELETOR_TELA_040,
    label: "opção 040",
    action: async () => {
      await typeMenuOption(menuPage, "40");
      await sleep(1000);
      await debugScreenshot(menuPage, "debug_pos_digitou_040.png");
      await salvarHtmlDebug(menuPage, "debug_pos_digitou_040.html");
    },
  });

  await sleep(2000);

  await debugScreenshot(page040, "pos_040_tela_inicial.png");
  await salvarHtmlDebug(page040, "pos_040_tela_inicial.html");

  return page040;
}

async function valorDoCampo(target, seletor) {
  return target
    .locator(seletor)
    .first()
    .evaluate((el) => el.value ?? "")
    .catch(() => "");
}

// Unidade em que a 040 abriu: rodapé "Domínio: DAG FEC dora 16" (#infodiv).
async function unidadeDaTela(page) {
  const texto = await page.locator("#infodiv").first().innerText().catch(() => "");
  const m = texto.replace(/\s+/g, " ").match(/\b[A-Z]{3}\s+([A-Z]{3})\b/);
  return m ? m[1] : null;
}

// opts.unidade: a 040 tem que estar na MESMA unidade da baixa (senão erro).
// opts.periodoSoHoje: período da baixa = hoje a hoje (só a baixa que o robô acabou de fazer).
// opts.exigirCapa: sem capa gerada (download) = erro, ex. "Nenhum documento selecionado".
async function gerarCapaMeus(context, page040, opts = {}) {
  console.log("Pós-processamento 040) Preenchendo período e clicando Gerar meus...");

  await debugScreenshot(page040, "pos_040_antes_qualquer_acao.png");
  await salvarHtmlDebug(page040, "pos_040_antes_qualquer_acao.html");

  await clicarOkSeAparecer(context, page040, "Aviso pendente antes do 040");

  // A tela certa é a que tem o "Gerar meus"; o período é preenchido NELA (página ou frame).
  const found = await getTargetWithSelector(context, page040, SELETOR_TELA_040, "tela da 040", 60000);
  const pageReal = found.page;
  const tela = found.target;

  if (opts.unidade) {
    const unidade = await unidadeDaTela(pageReal);
    if (unidade !== String(opts.unidade).toUpperCase()) {
      throw new Error(`040 aberta na unidade ${unidade ?? "?"}, mas a baixa é de ${opts.unidade}: capa não gerada.`);
    }
    console.log(`Pós-processamento 040) Unidade da 040 confere: ${unidade}`);
  }

  const hoje = hojeDDMMAA();
  if (opts.periodoSoHoje) await fill(tela, 'input[name="f1"]', hoje);
  await fill(tela, 'input[name="f2"]', hoje);
  await sleep(1000);

  const ini = await valorDoCampo(tela, 'input[name="f1"]');
  const fim = await valorDoCampo(tela, 'input[name="f2"]');
  console.log(`Pós-processamento 040) Período da baixa na tela: ${ini} a ${fim}`);
  if (fim !== hoje || (opts.periodoSoHoje && ini !== hoje)) {
    throw new Error(`040: não consegui pôr o período ${hoje} (ficou ${ini} a ${fim}).`);
  }

  await debugScreenshot(pageReal, "pos_040_data_final_preenchida.png");
  await salvarHtmlDebug(pageReal, "pos_040_data_final_preenchida.html");

  await clicarOkSeAparecer(context, pageReal, "Aviso pendente antes de Gerar meus 040");

  const linkGerarMeus = tela.locator(SELETOR_TELA_040).first();
  await linkGerarMeus.waitFor({ state: "visible", timeout: 30000 });
  await linkGerarMeus.scrollIntoViewIfNeeded().catch(() => {});

  const downloadPromise = pageReal.waitForEvent("download", { timeout: 15000 }).catch(() => null);

  console.log("Pós-processamento 040) Clicando em Gerar meus...");
  await salvarHtmlDebug(pageReal, "pos_040_antes_click_gerar_meus.html");
  await linkGerarMeus.click({ force: true });
  await sleep(2000);
  await salvarHtmlDebug(pageReal, "pos_040_depois_click_gerar_meus.html");

  const download = await downloadPromise;
  if (download) {
    console.log("Pós-processamento 040) Download detectado (capa gerada).");
    await download.delete().catch(() => {});
  }

  const aviso = await clicarOkSeAparecer(context, pageReal, "Retorno Gerar meus 040");
  await sleep(1000);
  await debugScreenshot(pageReal, "pos_040_gerar_meus_final.png");
  await salvarHtmlDebug(pageReal, "pos_040_gerar_meus_final.html");

  if (opts.exigirCapa && !download) {
    throw new Error(`040 não gerou capa${aviso ? `: ${aviso}` : ""}`);
  }

  return pageReal;
}

async function executar({ context, menuPage, unidade, periodoSoHoje = false, exigirCapa = false }) {
  console.log("======================================");
  console.log("🤖 Pós-processamento 040 iniciado");
  console.log("======================================");

  await closeExtraPages(context, [menuPage]);

  const menuAtual = await recoverMenuPage(context);

  await debugScreenshot(menuAtual, "pos_040_menu_recuperado.png");
  await salvarHtmlDebug(menuAtual, "pos_040_menu_recuperado.html");

  const page040 = await openOption040(menuAtual, context);

  try {
    await gerarCapaMeus(context, page040, { unidade, periodoSoHoje, exigirCapa });
  } finally {
    await closeExtraPages(context, [menuAtual]);
  }

  console.log("✅ Pós-processamento 040 finalizado.");

  return {
    ok: true,
  };
}

module.exports = {
  nome: "capaComprovante040",
  executar,
};