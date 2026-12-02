const fs = require("fs");
const {
  sleep,
  debugFrames,
  debugScreenshot,
  debugContextPages,
  waitForFrameWithSelector,
  findFrameWithSelector,
} = require("./helpers");

// SSW pôs reCAPTCHA no login (22/11/2026): o robô passou a usar a sessão compartilhada
// capturada por uma pessoa pelo DAGO (ver sessaoSswApi.js).
// 02/12/2026: o SSW troca o reCAPTCHA por SMS que LIBERA O IP. Com o IP do servidor liberado,
// SSW_LOGIN_DIRETO=1 no .env volta ao login com usuário/senha (SITE_*), como antes do captcha.
// Sem a env (ou 0) = sessão compartilhada. O login direto não mexe na sessão dos outros robôs.
const { entrarComSessaoSsw } = require("./sessaoSswApi");

const LOGIN_URL = "https://tms.ssw.inf.br/bin/ssw0422";
const LOGIN_DIRETO = String(process.env.SSW_LOGIN_DIRETO ?? "0").trim() === "1";

async function loginDireto(page) {
  const { SITE_DOMINIO, SITE_CPF, SITE_USER, SITE_PASS } = process.env;
  if (!SITE_DOMINIO || !SITE_CPF || !SITE_USER || !SITE_PASS) {
    throw new Error("SSW_LOGIN_DIRETO=1 mas faltam no .env: SITE_DOMINIO, SITE_CPF, SITE_USER, SITE_PASS");
  }

  try {
    console.log("1) Abrindo login SSW (login direto, sem sessão compartilhada)...");
    const resp = await page.goto(LOGIN_URL, { waitUntil: "domcontentloaded" });
    const ipVisto = await page.locator("#cablnk").innerText({ timeout: 5000 }).catch(() => "?");
    console.log(`   HTTP ${resp ? resp.status() : "?"} · SSW vê o ${ipVisto.replace(/\s+/g, " ").trim()}`);

    // Login do SSW (ssw0422, versão 23/11/26): f1 domínio, f2 CPF, f3 usuário, f4 senha,
    // f5 = código SMS (escondido até o SSW pedir), ► = a#6 (antes era a#5), #recap = reCAPTCHA.
    console.log("2) Preenchendo login SSW...");
    await page.locator('input[id="1"]').fill(SITE_DOMINIO, { timeout: 15000 });
    await page.locator('input[id="2"]').fill(SITE_CPF);
    await page.locator('input[id="3"]').fill(SITE_USER);
    await page.locator('input[id="4"]').fill(SITE_PASS);

    console.log("3) Clicando entrar...");
    await page.locator('a[id="6"]').click();

    // Depois do ►: ou vai p/ o menu, ou o SSW pede SMS / reCAPTCHA / mostra erro na mesma tela.
    for (let i = 0; i < 40; i++) {
      if (page.url().includes("/bin/menu01") && (await findFrameWithSelector(page, 'input[name="f3"]'))) break;

      const erro = (await page.locator("#errormsglabel").innerText().catch(() => "")).replace(/\s+/g, " ").trim();
      if (erro && (await page.locator("#errormsg").isVisible().catch(() => false)))
        throw new Error(`Login SSW falhou: ${erro}`);
      if (await page.locator('input[id="5"]').isVisible().catch(() => false))
        throw new Error("SSW pediu o CÓDIGO POR SMS: o IP do servidor não está liberado (fazer o login com SMS pelo túnel).");
      if ((await page.locator("#recap iframe").count().catch(() => 0)) > 0)
        throw new Error("SSW pediu reCAPTCHA: o IP do servidor não está liberado.");

      await page.waitForTimeout(500);
    }

    const menuFrame = await waitForFrameWithSelector(page, 'input[name="f3"]', 5000);
    if (!page.url().includes("/bin/menu01") || !menuFrame)
      throw new Error(`Login SSW não abriu o menu. URL atual: ${page.url()}`);

    await page.locator("text=Aguarde").first().waitFor({ state: "hidden", timeout: 30000 }).catch(() => {});
    console.log("4) Logado no SSW (login direto). URL:", page.url());
  } catch (e) {
    // Sempre salva (não só com DEBUG): print + HTML mostram o que o SSW pôs na tela.
    fs.mkdirSync("debug", { recursive: true });
    await page.screenshot({ path: "debug/falha_login_ssw.png", fullPage: true }).catch(() => {});
    fs.writeFileSync("debug/falha_login_ssw.html", await page.content().catch(() => ""), "utf8");
    console.error("   Print e HTML da tela: debug/falha_login_ssw.png / .html");
    throw e;
  }
}

async function loginSSW(page) {
  // Mesmo nome de antes para não mexer nos robôs.
  if (LOGIN_DIRETO) await loginDireto(page);
  else await entrarComSessaoSsw(page);

  debugFrames(page, "(após login)");
  debugContextPages(page.context(), "(após login)");
  await debugScreenshot(page, "01_pos_login.png");
}

async function typeMenuOption(page, value) {
  const selector = 'input[name="f3"]';

  const menuFrame = await waitForFrameWithSelector(
    page,
    selector,
    30000
  );

  if (!menuFrame) {
    throw new Error("Campo Opção (f3) não encontrado.");
  }

  const opcao = menuFrame.locator(selector).first();

  await opcao.waitFor({
    state: "visible",
    timeout: 30000,
  });

  for (let attempt = 1; attempt <= 2; attempt++) {
    await opcao.scrollIntoViewIfNeeded().catch(() => {});
    await opcao.click({ force: true }).catch(() => {});
    await opcao.focus().catch(() => {});
    await opcao.press("Control+A").catch(() => {});
    await opcao.press("Backspace").catch(() => {});
    await opcao.type(String(value), { delay: 120 }).catch(() => {});

    let v = await opcao.inputValue().catch(() => "");

    if (v !== String(value)) {
      await opcao.fill(String(value)).catch(() => {});
      v = await opcao.inputValue().catch(() => "");
    }

    if (v === String(value)) {
      await opcao.dispatchEvent("change").catch(() => {});
      await opcao.press("Tab").catch(() => {});
      await opcao.blur().catch(() => {});
      return;
    }

    await sleep(400);
  }

  throw new Error(
    `Não consegui digitar ${value} no campo Opção.`
  );
}

async function findMenuPage(context) {
  const pages = context
    .pages()
    .filter((p) => !p.isClosed());

  for (const p of pages) {
    try {
      if (!p.url().includes("/bin/menu01")) {
        continue;
      }

      const fr = await findFrameWithSelector(
        p,
        'input[name="f3"]'
      );

      if (fr) {
        return p;
      }
    } catch {}
  }

  return null;
}

async function resetSessaoCompleta(context) {
  console.log("🔄 Reset completo da sessão SSW: fechando tudo e refazendo login...");

  for (const p of context.pages()) {
    await p.close().catch(() => {});
  }

  const newPage = await context.newPage();

  await loginSSW(newPage);

  const menu = await findMenuPage(context);

  if (!menu) {
    throw new Error("Reset completo falhou: menu não encontrado após relogin.");
  }

  console.log("✅ Sessão SSW recuperada com relogin completo.");

  return menu;
}

async function recoverMenuPage(context) {
  const existing = await findMenuPage(context);

  if (existing) {
    return existing;
  }

  console.log("🔄 Reabrindo sessão/menu...");

  const newPage = await context.newPage();

  await loginSSW(newPage);

  const menu = await findMenuPage(context);

  if (menu) {
    return menu;
  }

  throw new Error(
    "Não consegui recuperar a página do menu."
  );
}

module.exports = {
  loginSSW,
  typeMenuOption,
  findMenuPage,
  recoverMenuPage,
  resetSessaoCompleta,
};