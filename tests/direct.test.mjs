import { prices } from "../direct/pricing.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir, homedir } from "node:os";
import { join } from "node:path";
import { Chat, parse, messages } from "../direct/chat.mjs";

test("explicit route, no silent fallback, bounded history", () => {
  const models = ["auto", "dot", "gpt-6-luna"];
  assert.deepEqual(parse("/relay gpt-6-luna Тест\n2", "dot", models), {
    model: "gpt-6-luna",
    prompt: "Тест\n2",
  });
  assert.throws(() => parse("/relay gpt-unknown вопрос", "auto", models));
  assert.throws(() => parse("/relay dot", "auto", models));
  assert.throws(() => parse("sk-" + "a".repeat(34), "auto", models));
  assert.equal(
    messages(Array(23).fill({ prompt: "p", answer: "a" }), "q", false).length,
    41,
  );
  assert.equal(
    messages([{ prompt: "p", answer: "a".repeat(32000) }], "q", true).length,
    1,
  );
  assert.throws(() => messages([], "ю".repeat(16000), true));
});
test(
  "direct requests, receipts, chat isolation, failure and cancellation",
  { timeout: 12000 },
  async (t) => {
    const home = mkdtempSync(join(tmpdir(), "relay-direct-test-"));
    const before = [process.env.USERPROFILE, process.env.HOME];
    process.env.USERPROFILE = process.env.HOME = home;
    assert.equal(homedir(), home);
    const store = new Map(),
      posts = [],
      calls = [];
    store.update = (k, v) => store.set(k, structuredClone(v));
    const key = "rl_" + "a".repeat(42);
    let mode = "",
      seen;
    const server = createServer(async (req, res) => {
      assert.equal(req.headers.authorization, "Bearer " + key);
      calls.push(req.url);
      const send = (o) => res.end(JSON.stringify(o));
      if (req.url === "/v1/models?view=tariffs")
        return send({
          data: [
            { id: "luna", reasoning_efforts:["low","high"] },
            { id: "dot", dot: true },
            { id: "off", available: false },
          ],
          profiles: { "relay-auto": "auto" },
        });
      if (req.url === "/v1/quota")
        return send({
          spent: 1,
          remaining: 99,
          limit: 100,
          remaining_percent: 99,
        });
      if (req.url === "/v1/quota?view=summary")
        return send({
          limit: 100,
          spent: 1,
          remaining: 99,
          remaining_percent: 99,
          last: { model: "luna", code: 200, spent: 3 },
        });
      assert.equal(req.url, "/v1/chat/completions");
      let raw = "";
      for await (const chunk of req) raw += chunk;
      posts.push({ body: JSON.parse(raw), headers: req.headers });
      if (mode === "fail") {
        res.writeHead(502);
        res.end();
        return;
      }
      if (mode === "wait") {
        seen();
        return;
      }
      send({ choices: [{ message: { content: "ответ" } }] });
    });
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    t.after(() => {
      server.closeAllConnections();
      server.close();
      [process.env.USERPROFILE, process.env.HOME] = before;
      rmSync(home, { recursive: true, force: true });
    });
    const dir = join(home, ".config/opencode");
    mkdirSync(dir, { recursive: true });
    mkdirSync(join(home, ".local/share/opencode"), { recursive: true });
    writeFileSync(
      join(dir, "relay-quota.json"),
      JSON.stringify({
        auth: "opencode-v1",
        baseURL: "http://127.0.0.1:" + server.address().port + "/v1",
      }),
    );
    const auth = join(home, ".local/share/opencode/auth.json");
    writeFileSync(auth, JSON.stringify({ relay: { key } }));
    let last;
    const chat = new Chat(store, (m) => {
      assert.ok(!JSON.stringify(m).includes(key));
      if (m.type === "state") last = structuredClone(m);
    });
    const send = (text) =>
      chat.handle({ id: last.current.id, type: "send", text, model: "auto" });
    await chat.handle({ type: "ready" });
    assert.deepEqual(last.models, ["auto", "luna", "dot"]);
    await send("/relay-models");
    await send("/relay-quota");
    assert.equal(posts.length, 0);
    await Promise.all([send("вопрос"), send("дубликат")]);
    assert.equal(posts.length, 1);
    assert.equal(posts[0].body.model, "relay-auto");
    assert.match(last.current.turns[0].title, /luna · 3/);
    await send("/relay dot дальше");
    assert.equal(posts[1].body.messages.length, 3);
    assert.equal(posts[1].headers["x-relay-chat"], last.current.id);
    assert.match(posts[1].headers["x-relay-turn"], /^msg_/);
    const id = last.current.id;
    await chat.handle({ type: "new" });
    await chat.handle({type:"effort",id:last.current.id,model:"luna",value:"high"});
    assert.equal(last.efforts.luna,"high");
    await send("/relay luna отдельно");
    assert.equal(posts[2].body.reasoning_effort,"high");
    assert.equal(posts[1].body.reasoning_effort,undefined);
    assert.equal(posts[2].body.messages.length, 1);
    await chat.handle({ type: "select", id });
    assert.equal(last.current.turns.length, 2);
    const other = new Chat(store, () => {});
    await other.handle({ type: "ready" });
    assert.equal(other.chats[0].id, id);
    await chat.handle({ type: "close", id });
    assert.notEqual(last.current.id, id);
    assert.equal(last.chats.find((t) => t.id === id).tab, undefined);
    await chat.handle({ type: "select", id });
    assert.equal(last.current.turns.length, 2);
    assert.ok(last.chats.every((t) => t.tab));
    await chat.handle({ type: "closeOthers" });
    assert.equal(last.chats.filter((t) => t.tab).length, 1);
    assert.equal(last.chats.length, 2);
    await chat.handle({ type: "select", id: last.chats[1].id });
    await chat.handle({ type: "select", id });
    mode = "fail";
    await send("сбой");
    assert.match(last.error, /502/);
    assert.equal(posts.length, 4);
    mode = "wait";
    const started = new Promise((resolve) => (seen = resolve));
    const req = send("стоп");
    await started;
    await chat.handle({ type: "stop" });
    await req;
    assert.match(last.error, /отменён/);
    const timeout = AbortSignal.timeout;
    AbortSignal.timeout = (ms) => timeout(ms === 905000 ? 50 : ms);
    try {
      await send("таймаут");
    } finally {
      AbortSignal.timeout = timeout;
    }
    assert.match(last.error, /время ожидания/);
    assert.equal(posts.length, 6);
    assert.equal(last.current.turns.length, 2);
    await chat.handle({ type: "delete", id });
    assert.equal(last.chats.length, 1);
    writeFileSync(auth, JSON.stringify({ relay: { key: "bad" } }));
    await send("сбой");
    assert.match(last.error, /ключ/);
    assert.equal(posts.length, 6);
  },
);

test("cached model survives outage, GET retries once, POST never replays", async t => {
  const store = new Map(), logs = [];
  store.update = (k,v) => store.set(k,structuredClone(v));
  let models = 0, posts = 0, mode = "flaky", quota = 0;
  const server = createServer(async (req,res) => {
    const json = obj => res.end(JSON.stringify(obj));
    if (req.url.startsWith("/v1/models")) {
      models++;
      if (models === 1) return res.destroy();
      if (mode === "offline") { res.writeHead(503); return res.end(); }
      if (mode === "denied") { res.writeHead(401); return res.end(); }
      return json({data:[{id:"luna"}],profiles:{"relay-auto":"auto"}});
    }
    if (req.url.startsWith("/v1/quota")) {
      if (++quota === 1) { res.writeHead(502); return res.end(); }
      return json({limit:5,spent:0});
    }
    let raw = "";
    for await (const chunk of req) raw += chunk;
    assert.equal(JSON.parse(raw).model,"relay-auto");
    posts++;
    if (mode === "drop") return res.destroy();
    if (mode === "html") return res.end("<html>private body</html>");
    json({choices:[{message:{content:"ok"}}]});
  });
  await new Promise(resolve => server.listen(0,"127.0.0.1",resolve));
  const link = {base:"http://127.0.0.1:"+server.address().port+"/v1",
    key:"rl_"+"a".repeat(34), report:line => logs.push(line)};
  const chat = new Chat(store,()=>{},false,async()=>link);
  t.after(()=>{ chat.dispose(); server.closeAllConnections(); server.close(); });
  const refresh = () => chat.handle({type:"refresh"});
  const send = () => chat.handle({type:"send",id:chat.chats[0].id,text:"private prompt",model:"auto"});
  await refresh();
  assert.equal(models,2);
  assert.equal(quota,2);
  assert.deepEqual(chat.models,["auto","luna"]);
  mode="offline";
  await send();
  assert.equal(models,2);
  assert.equal(posts,1);
  await refresh();
  assert.equal(models,4);
  assert.match(chat.info,/503.*предыдущий/);
  await send();
  assert.equal(posts,2);
  assert.equal(chat.chats[0].turns.length,2);
  mode="drop";
  await send();
  assert.equal(posts,3);
  assert.match(chat.error,/Запрос к модели.*(UND_ERR_SOCKET|ECONNRESET|соединение|ответ от Relay)/);
  mode="html";
  await send();
  assert.equal(posts,4);
  assert.match(chat.error,/некорректный JSON/);
  assert.doesNotMatch(logs.join(" "),/private|rl_|127\.0\.0\.1/);
  assert.ok(logs.some(line=>line.includes("Повтор GET")));
  mode="denied";
  await refresh();
  assert.equal(models,5);
  assert.match(chat.error,/401/);
  assert.deepEqual(chat.models,[]);
  assert.equal(chat.catalog,undefined);
  mode="flaky";
  await refresh();
  assert.ok(chat.catalog);
  mode="offline";
  link.key="rl_"+"b".repeat(34);
  await refresh();
  assert.equal(chat.catalog,undefined);
  assert.deepEqual(chat.models,[]);
  assert.match(chat.error,/Каталог моделей.*503/);
});

test("tariffs use server units and skip offline or excluded routes for mode ranges", () => {
  const route = (id, v, enabled = true) => ({
    id,
    policy: { enabled },
    price: { base: { input: v, output: v * 5 } },
  });
  const list = prices({
    routes: [
      route("luna", 0.058785),
      route("middle", 1, false),
      route("astra", 1.62843),
      { ...route("dot", 0), dot: true },
      { ...route("offline", 3), available: false },
      { id: "unknown" },
    ],
    profiles: [["auto", "auto"]],
    per: 1000,
  });
  assert.deepEqual(
    list.map((t) => t.badge),
    ["$", "$$", "$$$", "0 кр.", "—", "$$"],
  );
  assert.deepEqual(
    list.at(-1).rates.map((o) => o.id),
    ["luna", "astra"],
  );
  assert.equal(list[0].base.input, 58.785);
  assert.equal(
    prices({ routes: [route("test", 100)], profiles: [], per: 1000000 })[0].base
      .input,
    100,
  );
});
