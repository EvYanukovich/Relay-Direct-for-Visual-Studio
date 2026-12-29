import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { Chat } from "../direct/chat.mjs";
const { WebSocketServer } = createRequire(import.meta.url)(process.env.RELAY_WS_TEST || "ws");

async function until(predicate) {
  for (let i = 0; i < 400; i++) {
    if (predicate()) return;
    await delay(10);
  }
  assert.fail("Timed out: " + predicate);
}

async function fixture(t, notify = true) {
  const key = "rl_" + "a".repeat(42);
  const store = new Map(), posts = [], replay = [];
  store.update = async (k, v) => store.set(k, structuredClone(v));
  const server = createServer(async (req, res) => {
    const json = data => res.end(JSON.stringify(data));
    if (req.url.startsWith("/v1/models")) return json({ data: [{ id: "dot", dot: true }] });
    if (req.url.startsWith("/v1/quota")) return json({ limit: 1, spent: 0 });
    assert.equal(req.url, "/v1/chat/completions");
    let data = "";
    for await (const chunk of req) data += chunk;
    const chat = req.headers["x-relay-chat"], turn = req.headers["x-relay-turn"];
    posts.push({
      body: JSON.parse(data),
      job: { type: "job", chat, turn, job_id: "chatcmpl-" + posts.length, status: "completed", text: "late" },
      drop: () => res.destroy(),
      reply: content => json({ choices: [{ message: { content } }] }),
    });
  });
  const ws = new WebSocketServer({ server, path: "/v1/dots/ws" });
  let socket, chat, state;
  ws.on("connection", s => s.once("message", data => {
    assert.deepEqual(JSON.parse(data), { type: "auth", key });
    socket = s;
    s.send(JSON.stringify({ type: "ready", jobs: replay }));
  }));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    chat?.dispose();
    for (const s of ws.clients) s.terminate();
    ws.close();
    server.closeAllConnections();
    server.close();
  });
  const link = { base: "http://127.0.0.1:" + server.address().port + "/v1", key };
  async function restart() {
    chat?.dispose();
    chat = new Chat(store, m => {
      assert(!JSON.stringify(m).includes(key));
      if (m.type === "state") state = structuredClone(m);
    }, true, async () => link);
    chat.notifications = notify;
    await chat.handle({ type: "ready" });
    await until(() => chat.channel === "live");
  }
  await restart();
  return {
    restart, replay, posts, key,
    get state() { return state; },
    get saved() { return store.get(chat.key); },
    disconnect: () => socket.terminate(),
    event: e => socket.send(JSON.stringify(e)),
    handle: (type, options = {}) => chat.handle({ type, id: state.current.id, ...options }),
    async send(text) {
      const count = posts.length;
      const done = chat.handle({ type: "send", text, id: state.current.id, model: "dot" });
      await until(() => posts.length > count);
      return { ...posts.at(-1), done };
    },
  };
}

test("Dot progress, tool steps, WS before HTTP and duplicate replay", async t => {
  const f = await fixture(t);
  const { job, reply, done } = await f.send("first");
  assert.equal(f.saved[0].turns[0].turn, job.turn);
  for (const [status, fields, expected] of [
    ["queued", { waiting: true }, /очереди/],
    ["delivered", {}, /доставлено/],
    ["running", { reconnecting: true }, /прервалась/],
    ["running", { text: "working", notice: "notice" }, /notice.*восстановлена.*working/],
  ]) {
    f.event({ ...job, status, ...fields });
    await until(() => expected.test(f.state.pending?.progress));
  }
  f.event({ ...job, action: true, text: "tool" });
  f.event(job);
  await until(() => f.saved[0].turns[0].answer === "late");
  assert.equal(f.state.current.turns.length, 0);
  assert.equal(f.state.inbox.count, 0);
  reply("normal");
  await done;
  f.replay.push(job, job);
  await f.restart();
  const next = await f.send("second");
  f.event(next.job);
  await until(() => f.saved[0].turns[1].answer === "late");
  next.drop();
  await next.done;
  assert.equal(f.state.finished.ok, true);
  assert.equal(f.state.finished.pause, false);
  assert.deepEqual(f.state.current.turns.map(t => t.answer), ["normal", "late"]);
  assert.equal(f.state.inbox.count, 1);
  assert.equal(f.posts.length, 2);
});

test("lost HTTP, closed tab, restart and WS replay recover only the original question", async t => {
  const f = await fixture(t);
  const a = await f.send("lost");
  a.drop();
  await a.done;
  assert.equal(f.state.finished.ok, false);
  assert.ok(f.state.current.turns[0].interrupted);
  const b = await f.send("next");
  assert.equal(b.body.messages.length, 1);
  b.reply("OK");
  await b.done;
  await f.handle("close");
  const current = f.state.current.id;
  await f.restart();
  const { job } = a;
  f.replay.push({ ...job, chat: current }, { ...job, turn: b.job.turn },
    { ...job, action: true }, { ...job, status: "expired" },
    { ...job, status: "failed", text: "fail " + f.key, notice: "notice" }, job);
  f.disconnect();
  await until(() => f.state.inbox.count === 1);
  assert.equal(f.state.current.id, current);
  await f.handle("jump");
  assert.equal(f.state.current.id, job.chat);
  assert.match(f.state.current.turns[0].answer, /notice.*не смог.*fail \[скрыто\]/s);
  assert.equal(f.state.current.turns[1].answer, "OK");
  await f.handle("read", { note: f.state.jump.id });
  await f.restart();
  const c = await f.send("continue");
  assert.match(c.body.messages[1].content, /fail/);
  c.reply("done");
  await c.done;
  assert.equal(f.state.inbox.count, 0);
  assert.equal(f.posts.length, 3);
});

test("muted notifications still allow recovery, explicit stop discards it", async t => {
  const f = await fixture(t, false);
  const a = await f.send("stop");
  await f.handle("stop");
  await a.done;
  f.event(a.job);
  const b = await f.send("recover");
  b.drop();
  await b.done;
  f.event(b.job);
  await until(() => f.state.current.turns[0]?.answer === "late");
  assert.deepEqual(f.state.current.turns.map(t => t.prompt), ["recover"]);
  assert.equal(f.state.inbox.count, 0);
  assert.equal(f.posts.length, 2);
});
