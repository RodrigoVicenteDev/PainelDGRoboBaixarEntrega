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

  console.log("1) Abrindo login SSW (login direto, sem sessão compartilhada)...");
  await page.goto(LOGIN_URL, { waitUntil: "domcontentloaded" });

  console.log("2) Preenchendo login SSW...");
  await page.locator('input[id="1"]').fill(SITE_DOMINIO);
  await page.locator('input[id="2"]').fill(SITE_CPF);
  await page.locator('input[id="3"]').fill(SITE_USER);
  await page.locator('input[id="4"]').fill(SITE_PASS);

  console.log("3) Clicando entrar...");
  await page.locator('a[id="5"]').click();
  await page.waitForLoadState("domcontentloaded").catch(() => {});
  await page.waitForLoadState("networkidle", { timeout: 10000 }).catch(() => {});

  const erroLogin = await page.locator("div#errormsglabel").innerText().catch(() => "");
  if (erroLogin && !page.url().includes("/bin/menu01")) {
    throw new Error(`Login SSW falhou: ${erroLogin.replace(/\s+/g, " ").trim()}`);
  }

  const menuFrame = await waitForFrameWithSelector(page, 'input[name="f3"]', 15000);
  if (!page.url().includes("/bin/menu01") || !menuFrame) {
    debugFrames(page, "(login sem menu)");
    // Sempre salva (não só com DEBUG): é o print que mostra se o SSW pediu captcha/SMS.
    await page.screenshot({ path: "debug/falha_login_ssw_sem_menu.png", fullPage: true }).catch(() => {});
    throw new Error(`Login SSW não abriu o menu (captcha/SMS? ver debug/falha_login_ssw_sem_menu.png). URL atual: ${page.url()}`);
  }

  await page.locator("text=Aguarde").first().waitFor({ state: "hidden", timeout: 30000 }).catch(() => {});
  console.log("4) Logado no SSW (login direto). URL:", page.url());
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