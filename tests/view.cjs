// node tests/view.cjs <tools> [chromium]
const { readFileSync } = require("node:fs"),
  { resolve } = require("node:path"),
  assert = require("node:assert/strict");
const tools = resolve(process.argv[2], "node_modules");
const { chromium } = require(
  process.env.PLAYWRIGHT_MODULE || resolve(tools, "playwright"),
);
async function checkConversation(page, push) {
  const { Chat } = await import("../direct/chat.mjs");
  const requests = [];
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const server = require("node:http").createServer(async (req, res) => {
    const send = obj => res.end(JSON.stringify(obj));
    if (req.url.startsWith("/v1/models")) return send({ data: [{ id: "luna" }] });
    if (req.url.startsWith("/v1/quota")) return send({ limit: 10, spent: 0 });
    let raw = "";
    for await (const chunk of req) raw += chunk;
    requests.push(JSON.parse(raw).messages.map(m => m.content));
    if (requests.length === 1) await gate;
    send({ choices: [{ message: { content: "reply " + requests.length } }] });
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const store = new Map();
  store.update = (key, value) => store.set(key, value);
  const chat = new Chat(store, m => push(structuredClone(m)), false, async () => ({
    base: "http://127.0.0.1:" + server.address().port + "/v1", key: "rl_" + "a".repeat(34),
  }));
  try {
    await page.exposeFunction("relayMessage", m => chat.handle(m));
    await page.evaluate(() => { window.calls.push = window.relayMessage; });
    await push({type:"auth",connected:true,open:false,busy:false});
    await chat.handle({type:"ready"});
    await page.locator("#model").waitFor({state:"visible"});
    await page.fill("#draft","task");
    await page.press("#draft","Enter");
    await page.locator("#stop").waitFor();
    await page.fill("#draft","clarification");
    await page.press("#draft","Enter");
    await page.fill("#draft","unfinished");
    assert.equal(await page.locator("#outbox .edit").innerText(), "clarification");
    assert.equal(await page.evaluate(() => document.body.scrollWidth),315);
    if (process.env.QUEUE_PREVIEW) await page.screenshot({path:process.env.QUEUE_PREVIEW});
    release();
    await page.waitForFunction(() => document.querySelectorAll(".answer").length === 2);
    await page.locator("#model:enabled").waitFor();
    assert.deepEqual(requests, [["task"],["task","reply 1","clarification"]]);
    assert.equal(await page.inputValue("#draft"),"unfinished");
    assert.equal(await page.isVisible("#outbox"),false);
  } finally {
    release();
    chat.dispose();
    server.closeAllConnections();
    server.close();
  }
}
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
      if (file === "" || file === "review")
        return route.fulfill({
          contentType: "text/html",
          body: readFileSync(resolve(media, file === "review" ? "review.html" : "index.html"), "utf8")
            .replaceAll("%SOURCE%", "'self'")
            .replaceAll("%NONCE%", "abC123")
            .replaceAll("%MEDIA%", "https://ui.test"),
        });
      if (file === "markdown-it.min.js")
        return route.fulfill({
          path: resolve(tools, "markdown-it/dist", file),
        });
      if (
        ["view.css", "view.js", "menus.js", "dot.js", "images.js", "changes.js", "review.css", "review.js"].includes(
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
    await page.click("#more");
    await page.click("#rename");
    assert.deepEqual(await page.evaluate(()=>window.calls.pop()), {type:"rename",id:"a"});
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
    const lastSend = () => page.evaluate(() => window.calls.findLast(m => m.type === "send"));
    const finish = async (ok, extra = {}) => {
      const { id, request } = await lastSend();
      await push({ ...state, finished: { id, request, ok }, ...extra });
    };
    assert.equal(await page.inputValue("#draft"), "");
    await page.keyboard.type("draft");
    await push({
      ...state,
      pending: { prompt: "Тест", model: "dot" },
      busy: true,
    });
    await push({ ...state, busy: true, pending: { prompt: "Тест", model: "dot", progress: "Сообщение доставлено Dot." } });
    assert.match(await page.locator("#feed").innerText(), /доставлено/);
    await push({ ...state, busy:true, pending:{ prompt:"Тест",model:"dot",
      connectionStatus:"Восстанавливаю соединение с Relay… Попытка 2 из 3" } });
    assert.match(await page.locator("#feed").innerText(),/Попытка 2 из 3/);
    assert.equal(await page.isEnabled("#stop"),true);
    assert.equal(await page.inputValue("#draft"), "draft");
    await page.fill("#draft", "");
    await page.click("#stop");
    assert.equal(await page.evaluate(() => window.calls.at(-1).type), "stop");
    await finish(false, { error: "Ошибка" });
    assert.equal(await page.inputValue("#draft"), "/relay dot Тест");
    const enter = async text => {
      await page.fill("#draft", text);
      await page.press("#draft", "Enter");
    };
    const pending = { ...state, running:"a", busy:true, pending:{ prompt:"Тест", model:"dot" } };
    await enter("/relay dot Тест");
    const original = await lastSend();
    await push({ ...pending, files:[{name:"test.txt",size:5}] });
    await enter("first");
    await enter("second");
    await enter("third");
    await page.locator("#outbox .remove").nth(1).click();
    await page.locator("#outbox .edit").last().click();
    assert.equal(await page.inputValue("#draft"),"third");
    await page.press("#draft","Shift+Enter");
    await page.keyboard.type("line");
    await page.click("#send");
    await page.keyboard.type("new draft");
    assert.deepEqual(await page.locator("#outbox .edit").allTextContents(), ["first","third\nline"]);
    await push({...state,busy:true});
    assert.deepEqual(await lastSend(),original);
    await finish(true);
    const firstQueued = await lastSend();
    assert.equal(firstQueued.text,"first");
    assert.equal(firstQueued.model,"dot");
    assert.equal(firstQueued.image,undefined);
    assert.equal(await page.inputValue("#draft"),"new draft");
    await push({...state,finished:{id:"a",request:original.request,ok:true}});
    assert.deepEqual(await lastSend(),firstQueued);
    await push(pending);
    await finish(true);
    assert.equal((await lastSend()).text,"third\nline");
    await finish(true);
    assert.equal(await page.inputValue("#draft"),"new draft");
    assert.equal(await page.isVisible("#outbox"),false);
    await enter("stop me");
    await push(pending);
    await enter("clarification");
    await page.fill("#draft","keep me");
    await page.click("#stop");
    await finish(false);
    assert.equal(await page.inputValue("#draft"),"keep me");
    assert.equal((await lastSend()).text,"stop me");
    assert.deepEqual(await page.locator("#outbox .edit").allTextContents(),["stop me","clarification"]);
    await page.locator("#outbox .remove").first().click();
    await page.locator("#outbox .remove").click();
    await enter("background");
    await push(pending);
    await enter("for a");
    await page.fill("#draft","draft a");
    const other = {id:"b",model:"dot",turns:[]};
    await push({...state,current:other,busy:true,running:"a"});
    await page.fill("#draft","draft b");
    await finish(true,{current:other});
    assert.equal(await page.inputValue("#draft"),"draft b");
    assert.equal(await page.isVisible("#outbox"),false);
    await push(state);
    assert.equal(await page.inputValue("#draft"),"draft a");
    assert.equal((await lastSend()).text,"background");
    assert.equal(await page.locator("#outbox .edit").innerText(),"for a");
    await page.locator("#outbox .remove").click();
    await page.fill("#draft","");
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
    await page.fill("#draft","После картинки");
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
    await finish(true,art);
    assert.equal(await page.inputValue("#draft"),"После картинки");
    assert.equal(await page.isVisible("#imagePanel"),false);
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
    const changedFiles = [
      {name:"direct/dot.mjs",plus:67,minus:5,kind:"M"},
      {name:"direct/chat.mjs",plus:60,minus:21,kind:"M"},
      {name:"direct/extension.cjs",plus:3,minus:5,kind:"M"},
      {name:"direct/media/very-long-file-name-new-123456789.js",plus:4,minus:0,kind:"A"},
      {name:"old.md",plus:0,minus:3,kind:"D"},
    ];
    const revision = {turn:"msg_abc",prompt:"Обнови доставку сообщений Dot",answer:"Готово.",title:"Relay · dot",
      changes:{id:"hash",plus:134,minus:34,count:5,rows:changedFiles.slice(0,3)}};
    await page.setViewportSize({width:540,height:730});
    await push({...state,current:{id:"a", model:"dot",turns:[revision]}});
    assert.equal(await page.locator(".changeFile").count(),3);
    if(process.env.CHANGE_PREVIEW) await page.screenshot({path:process.env.CHANGE_PREVIEW+".png"});
    await page.click(".moreFiles");
    assert.deepEqual(await page.evaluate(()=>window.calls.pop()),{type:"rows",id:"a",turn:"msg_abc"});
    await push({type:"rows",id:"a",turn:"msg_abc",rows:changedFiles});
    assert.equal(await page.locator(".changeFile").count(),5);
    await page.setViewportSize({width:280,height:700});
    assert.ok(await page.locator(".changes").evaluate(el=>el.scrollHeight<=el.clientHeight+1));
    if(process.env.CHANGE_PREVIEW) await page.screenshot({path:process.env.CHANGE_PREVIEW+"-small.png"});
    assert.equal(await page.evaluate(()=>document.querySelector("#feed").scrollWidth <= document.querySelector("#feed").clientWidth),true);
    await page.locator(".changeFile").last().click();
    assert.deepEqual(await page.evaluate(()=>window.calls.pop()),{type:"review",id:"a",turn:"msg_abc",index:4});
    await page.click(".user .rewind");
    assert.deepEqual(await page.evaluate(()=>window.calls.pop()),{type:"rewind",id:"a",turn:"msg_abc"});
    await push({type:"rewound",id:"a",text:revision.prompt,model:"dot"});
    await push(state);
    assert.equal(await page.inputValue("#draft"),revision.prompt);
    await page.setViewportSize({width:315,height:610});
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
    await checkConversation(page, push);
    await page.setViewportSize({width:980,height:590});
    await page.goto("https://ui.test/review");
    await push({type:"summary",files:changedFiles,prompt:revision.prompt,plus:134,minus:34});
    await page.waitForFunction(()=>window.calls.some(m=>m.type==="diff"));
    for (let i=0;i<5;i++) await push({type:"diff",index:i,hunks:[
      {oldStart:10,oldLines:3,newStart:10,newLines:4,
       lines:[" function deliver() {","-  send();","+  await send();","+  return true;"," }"]},
    ]});
    assert.equal(await page.locator(".add").count(),10);
    assert.equal(await page.locator(".del .code").first().innerText(),"  send();");
    assert.equal(await page.locator(".add .number").nth(1).innerText(),"11");
    if(process.env.CHANGE_PREVIEW) await page.screenshot({path:process.env.CHANGE_PREVIEW+"-review.png"});
    await page.click("#fold");
    assert.equal(await page.locator("details[open]").count(),0);
    await page.locator("nav button").nth(2).click();
    assert.equal(await page.locator("details[open]").count(),1);
    await push({type:"diff",index:2,hunks:[{oldStart:1,newStart:1,lines:["+<img src=x onerror=alert(1)>"]}]});
    assert.equal(await page.locator("img").count(),0);
    assert.deepEqual(err, []);
    console.log(
      "Passed webview, markdown, double Enter, queue, cancellation, chat drafts, CSP",
    );
  } finally {
    await browser.close();
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
