// node tests/view.cjs <tools> [chromium]
const { readFileSync } = require("node:fs"),
  { resolve } = require("node:path"),
  assert = require("node:assert/strict");
const tools = resolve(process.argv[2], "node_modules");
const { chromium } = require(
  process.env.PLAYWRIGHT_MODULE || resolve(tools, "playwright"),
);
(async () => {
  const browser = await chromium.launch({ executablePath: process.argv[3] });
  try {
    const page = await browser.newPage({
      viewport: { width: 315, height: 610 },
    });
    const err = [];
    page.on("pageerror", (e) => err.push(e.message));
    page.setDefaultTimeout(2500);
    const media = resolve(__dirname, "../direct/media");
    await page.addInitScript(() => {
      window.calls = [];
      window.acquireVsCodeApi = () => ({
        postMessage: (m) => window.calls.push(m),
      });
    });
    await page.route("**/*", (route) => {
      const file = new URL(route.request().url()).pathname.slice(1);
      if (file === "")
        return route.fulfill({
          contentType: "text/html",
          body: readFileSync(resolve(media, "index.html"), "utf8")
            .replaceAll("%SOURCE%", "'self'")
            .replaceAll("%NONCE%", "abC123")
            .replaceAll("%MEDIA%", "https://ui.test"),
        });
      if (file === "markdown-it.min.js")
        return route.fulfill({
          path: resolve(tools, "markdown-it/dist", file),
        });
      if (
        ["view.css", "view.js", "menus.js", "dot.js", "images.js"].includes(
          file,
        )
      )
        return route.fulfill({ path: resolve(media, file) });
      err.push(file);
      return route.abort();
    });
    await page.goto("https://ui.test/");
    const state = {
      type: "state",
      current: { id: "a", model: "auto", turns: [] },
      chats: [{ id: "a", title: "Новый чат" }],
      models: ["auto", "dot"],
      balance: "Relay · остаток 100",
      error: "",
      info: "",
    };
    const push = (m) =>
      page.evaluate(
        (m) => window.dispatchEvent(new MessageEvent("message", { data: m })),
        m,
      );
    await push({type:"auth", connected:false, open:true, busy:false});
    await page.locator("#authAddress").fill("https://example.test");
    await page.locator("#authKey").fill("rl_"+ "x".repeat(42));
    assert.equal(await page.locator("#authKey").getAttribute("type"),"password");
    await page.locator("#authReveal").click();
    assert.equal(await page.locator("#authKey").getAttribute("type"),"text");
    await page.locator("#authConnect").click();
    assert.equal(await page.locator("#authKey").inputValue(),"");
    assert.equal(await page.evaluate(()=>window.calls.at(-1).type),"authConnect");
    await push({type:"auth", connected:false,open:true,busy:false,error:"Relay HTTP 401"});
    assert.equal(await page.locator("#authError").innerText(),"Relay HTTP 401");
    await push({type:"auth", connected:true,open:false,busy:false,base:"https://example.test/v1"});
    assert.equal(await page.locator("#authPanel").isVisible(),false);
    await page.evaluate(()=>window.calls.splice(1));
    state.models = ["eco", "auto", "max", "gpt-6-luna", "gpt-6.3-astra", "dot"];
    state.prices = (await import("../direct/pricing.mjs")).prices({
      profiles: ["eco", "auto", "max"].map((m) => [m, m]),
      routes: [
        {
          id: "gpt-6-luna", reasoning_efforts:["low","medium","high","xhigh","max"],
          policy: { enabled: true },
          price: {
            base: { input: 0.058785, output: 0.293924, cached: 0.005878 },
          },
        },
        {
          id: "gpt-6.3-astra",
          policy: { enabled: true },
          price: {
            base: { input: 1.62843, output: 8.14215, cached: 0.081421 },
          },
        },
        { id: "dot", dot: true, price: { base: { input: 0, output: 0 } } },
      ],
    });
    await page.evaluate(() => {
      for (const [k, v] of Object.entries({
        "font-size": "13px",
        "font-family": "Arial",
        foreground: "#eee",
        "button-background": "#445b76",
        "button-foreground": "white",
        "input-background": "#202020",
        "sideBar-background": "#141414",
      }))
        document.documentElement.style.setProperty("--vscode-" + k, v);
    });
    state.chats[0].tab = 2;
    state.chats.push(
      { id: "b", title: "Продолжение проекта", tab: 1 },
      { id: "c", title: "Старый чат" },
    );
    await push({...state, integrations:{rules:true,mcp:2}});
    await page.click("#integrations");
    assert.equal(await page.evaluate(()=>window.calls.pop().type),"integrations");
    assert.match(await page.locator("#integrations").getAttribute("title"),/MCP 2/);
    await page.locator("#draft").fill("Test");
    await push({type:"insert",id:"a",text:"/moon"});
    assert.equal(await page.locator("#draft").inputValue(),"/moon Test");
    await page.locator("#draft").fill("");
    await push(state);
    assert.equal(await page.locator(".empty strong").innerText(), "Relay");
    assert.equal(
      await page.locator(".empty p").innerText(),
      "Начните новый чат",
    );
    assert.equal(await page.locator(".tab").count(), 2);
    await page.click("#history");
    assert.equal(await page.locator("#historyMenu button").count(), 3);
    await page.keyboard.press("Escape");
    await page.click("#model");
    assert.deepEqual(
      await page.locator("#modelMenu .price").allTextContents(),
      ["$", "$$", "$$$", "$", "$$$", "0 кр."],
    );
    const luna = page
      .locator("#modelMenu button")
      .filter({ hasText: "gpt-6-luna" });
    await luna.locator(".price").hover();
    assert.match(await page.locator("#tip").innerText(), /58,79.*293,92/);
    if (process.env.PREVIEW)
      await page.screenshot({ path: process.env.PREVIEW });
    assert.equal(await page.isVisible("#effort"),false);
    await luna.click();
    assert.equal(await page.isVisible("#effort"),true);
    await page.locator('#effort button[aria-label="High"]').click();
    assert.deepEqual(await page.evaluate(()=>window.calls.pop()),{type:"effort",model:"gpt-6-luna",id:"a",value:"high"});
    state.efforts={"gpt-6-luna":"high"};
    await push(state);
    assert.equal(await page.locator("#effortValue").innerText(),"High");
    if(process.env.EFFORT_PREVIEW)await page.screenshot({path:process.env.EFFORT_PREVIEW});
    assert.equal(await page.locator("#modelName").innerText(), "gpt-6-luna");
    await page.hover("#cost");
    assert.ok(await page.locator("#tip").isVisible());
    await page.click("#model");
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Enter");
    assert.equal(await page.locator("#modelName").innerText(), "gpt-6.3-astra");
    await page.setViewportSize({ width: 224, height: 445 });
    await page.click("#model");
    assert.equal(await page.evaluate(() => document.body.scrollWidth), 224);
    await page.keyboard.press("Escape");
    await page.setViewportSize({ width: 315, height: 610 });
    await page.fill("#draft", "/relay dot Тест");
    await page.keyboard.press("Enter");
    await page.keyboard.press("Enter");
    assert.deepEqual(
      await page.evaluate(() => window.calls.map((m) => m.type)),
      ["ready", "send"],
    );
    await push({
      ...state,
      pending: { prompt: "Тест", model: "dot" },
      busy: true,
    });
    await push({ ...state, busy: true, pending: { prompt: "Тест", model: "dot", progress: "Сообщение доставлено Dot." } });
    assert.match(await page.locator("#feed").innerText(), /доставлено/);
    await page.click("#stop");
    assert.equal(await page.evaluate(() => window.calls.at(-1).type), "stop");
    await push({ ...state, error: "Ошибка" });
    assert.equal(await page.inputValue("#draft"), "/relay dot Тест");
    await push({ type: "clear" });
    const restored = { prompt: "Тест", interrupted: true };
    await push({ ...state, current: { ...state.current, turns: [restored] } });
    assert.match(await page.locator("#feed").innerText(), /Автоповтора нет/);
    await push({ ...state, current: { ...state.current, turns: [
      { prompt: "Тест", delivery: { id: "msg_1" }, title: "Dot", answer: "Поздний ответ" },
    ] } });
    assert.match(await page.locator("#note-msg_1").innerText(), /Поздний ответ/);
    state.current.turns.push({
      prompt: "Тест",
      title: "Relay · dot",
      answer:
        "**Привет**\n\n<img src='https://invalid.test/x'>\n\n~~~js\nalert(1)\n~~~",
    });
    await push(state);
    assert.equal(await page.locator("pre code").innerText(), "alert(1)\n");
    assert.equal(await page.locator("img").count(), 0);
    assert.equal(await page.locator(".markdown strong").innerText(), "Привет");
    assert.equal(await page.evaluate(() => document.body.scrollWidth), 315);
    const first = { id: "note1", chat: "b", title: "Продолжение проекта" };
    const inbox = { count: 2, first };
    await push({ ...state, inbox, channel: "live" });
    await page.click("#nextDot");
    assert.equal(await page.evaluate(() => window.calls.at(-1).type), "jump");
    const notes = [
      { id: "note1", at: 1, created: 1700000000, text: "первое" },
      { id: "note2", at: 1, created: 1700000001, text: "второе" },
    ];
    const current = {
      id: "b",
      model: "dot",
      turns: [
        { prompt: "Тест", answer: "строка\n".repeat(90), title: "Relay · dot" },
      ],
      notes,
    };
    await push({ ...state, current, inbox, jump: first });
    await page.evaluate(
      () =>
        new Promise((r) =>
          requestAnimationFrame(() => requestAnimationFrame(r)),
        ),
    );
    assert.equal(await page.evaluate(() => window.calls.at(-1).type), "read");
    assert.equal(await page.evaluate(() => window.calls.at(-1).note), "note1");
    assert.ok(
      Math.abs(
        (await page.evaluate(
          () =>
            document.querySelector("#note-note1").getBoundingClientRect().top -
            document.querySelector("#feed").getBoundingClientRect().top,
        )) - 10,
      ) < 2,
    );
    await push({
      ...state,
      current,
      inbox: { count: 1, first: { ...first, id: "note2" } },
    });
    await page.click("#dismissDot");
    assert.equal(await page.evaluate(() => window.calls.at(-1).note), "note2");
    await page.evaluate(() => {
      const dt = new DataTransfer();
      dt.items.add(new File(["test"], "demo.txt", { type: "text/plain" }));
      document.dispatchEvent(
        new DragEvent("drop", {
          dataTransfer: dt,
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    await page.waitForFunction(() => window.calls.at(-1).type === "attach");
    assert.equal(
      await page.evaluate(() => window.calls.at(-1).files[0].name),
      "demo.txt",
    );
    await push({
      ...state,
      current,
      files: [{ name: "demo.txt", size: 4 }],
      permission: "auto",
    });
    assert.equal(await page.locator("#permission").innerText(), "Auto");
    await page.click(".file");
    assert.equal(await page.evaluate(() => window.calls.at(-1).type), "remove");
    assert.equal(await page.locator("#imageMode").isVisible(), false);
    const art = {
      ...state,
      images: true,
      hasFolder: true,
      current: { ...current, notes: [], turns: [] },
    };
    await push(art);
    await page.click("#imageMode");
    await page.fill("#draft", "Обложка");
    await page.selectOption("#image-quality", "high");
    await page.fill("#image-output", "images/a b.png");
    if (process.env.PREVIEW)
      await page.screenshot({ path: process.env.PREVIEW + ".images.png" });
    await page.click("#send");
    assert.deepEqual(await page.evaluate(() => window.calls.at(-1).image), {
      quality: "high",
      output: "images/a b.png",
      source: "",
    });
    await push({
      ...art,
      busy: true,
      pending: {
        direct: true,
        prompt: "Обложка",
        model: "Codex · PNG",
        actions: [],
      },
    });
    await push({ type: "clear", id: "b" });
    art.current.turns.push({
      prompt: "Обложка",
      title: "Codex",
      answer: "OK",
      actions: [
        {
          status: "ok",
          name: "relay_image_generate",
          image: { id: "art", path: "images/a b.png" },
        },
      ],
    });
    await push(art);
    assert.equal(await page.locator("#model").evaluate((b) => b.value), "dot");
    await page.waitForFunction(() => window.calls.at(-1).type === "preview");
    await push({
      type: "preview",
      id: "b",
      image: "art",
      url: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
    });
    await page.waitForFunction(
      () => document.querySelector("img.preview")?.naturalWidth === 1,
    );
    await page.click(".modify");
    assert.equal(
      await page.locator("#image-source").inputValue(),
      "images/a b.png",
    );
    assert.equal(await page.locator("#image-output").inputValue(), "");
    await page.click("#imageExit");
    assert.equal(await page.locator("#model").isVisible(), true);
    await page.locator("#authSettings").click();
    assert.equal(await page.evaluate(()=>window.calls.at(-1).type),"authOpen");
    await push({type:"auth",connected:true,open:true,busy:false,base:"https://example.test/v1"});
    assert.equal(await page.locator("#authCancel").isVisible(),true);
    assert.equal(await page.locator("#authLogout").isVisible(),true);
    await page.locator("#authLogout").click();
    assert.equal(await page.evaluate(()=>window.calls.at(-1).type),"authLogout");
    await push({type:"reset"});
    await push({type:"auth",connected:false,open:true,busy:false});
    assert.equal(await page.locator("#authKey").inputValue(),"");
    assert.equal(await page.locator("#authLogout").isVisible(),false);
    assert.deepEqual(err, []);
    console.log(
      "Passed webview, markdown, double Enter, cancellation, draft, CSP",
    );
  } finally {
    await browser.close();
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
