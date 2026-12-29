import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { mkdtemp, mkdir, writeFile, rm, symlink } from "node:fs/promises";
import { resolve, dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { tmpdir } from "node:os";
const load = (name) =>
  process.env.VSIX_DIR
    ? import(pathToFileURL(resolve(process.env.VSIX_DIR, name + ".mjs")))
    : import("../direct/" + name + ".mjs");
const { Chat } = await load("chat");
const { integrations } = await load("integrations");
const { discover } = await load("catalog");
const { servers, connect } = await load("mcp");
const agent = { definitions: [], invoke: () => 42 },
  signal = new AbortController().signal;
async function setup(t) {
  const temp = await mkdtemp(join(tmpdir(), "relay-cursor-"));
  const root = join(temp, "project"),
    home = join(temp, "profile");
  await mkdir(root);
  await mkdir(home);
  const put = async (name, text, base = root) => {
    let path = join(base, name);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, text);
  };
  const picks = [],
    events = [],
    prompts = [],
    errors = [],
    store = new Map();
  store.update = async (k, v) => store.set(k, v);
  const chat = {
    key: "account",
    chats: [{ id: "a" }],
    state() {},
    emit: (m) => events.push(m),
    store,
  };
  const v = {
    window: {
      activeTextEditor: {
        document: {
          uri: { scheme: "file", fsPath: join(root, "src", "index.ts") },
        },
      },
      showWarningMessage: async (title, opts, action) => {
        prompts.push([title, opts]);
        return v.refuse ? "" : action;
      },
      showErrorMessage: (m) => errors.push(m),
      showInformationMessage: () => {},
    },
  };
  v.window.showQuickPick = async (items) => {
    const key = picks.shift();
    return items.find((x) => x.label.includes(key));
  };
  const hub = integrations(
    v,
    chat,
    () => (v.untrusted ? false : { uri: { fsPath: root } }),
    home,
  );
  t.after(async () => {
    hub.reset();
    await rm(temp, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 120,
    });
  });
  const prepare = (prompt = "question") =>
    hub.prepare(agent, prompt, [], (m) => events.push(m), signal);
  return {
    root,
    home,
    put,
    v,
    chat,
    hub,
    events,
    picks,
    errors,
    prompts,
    prepare,
  };
}
test("consent, project priority, scoped rules, manual/automatic skills, context for Dot, refresh and isolation", async (t) => {
  const { root, home, put, v, chat, hub, picks, prepare, events, errors } =
    await setup(t);
  await put(
    ".cursor/rules/global.mdc",
    "---\nalwaysApply: true\n---\nGlobal rule",
  );
  await put(
    ".cursor/rules/types.mdc",
    '---\nglobs: "src/**/*.{js,ts}"\n---\nTypeScript rule',
  );
  await put(".cursor/rules/test.mdc", "---\nglobs: **/*.py\n---\nPython rule");
  await put(".cursor/rules/manual.mdc", "Manual rule");
  await put(".cursor/rules/key.mdc", "rl_" + "x".repeat(34));
  await put(
    ".cursor/skills/moon/SKILL.md",
    "---\nname: moon\ndescription: moon tool\n---\nProject moon",
  );
  await put(".cursor/skills/moon/SKILL.md", "Global moon", home);
  await put(
    ".cursor/skills-cursor/private/SKILL.md",
    "---\ndisable-model-invocation: true\n---\nPrivate skill",
    home,
  );
  await put(".agents/skills/extra/SKILL.md", "Extra skill");
  await put("AGENTS.md", "Agents rule");
  await put("outside/SKILL.md", "External file", home);
  await symlink(
    join(home, "outside"),
    join(root, ".cursor/skills/external"),
    "junction",
  );
  const { items } = await discover(root, home);
  assert.ok(
    items.some((i) => i.id === "@test" && i.patterns.includes("**/*.py")),
  );
  assert.ok(!items.some((i) => i.body.includes("External") || i.id === "@key"));
  assert.equal(await prepare(), undefined);
  picks.push("Включить правила");
  await hub.menu();
  assert.deepEqual(errors, []);
  picks.push("Выбрать навык", "/moon");
  await hub.menu();
  assert.equal(events.at(-1).text, "/moon");
  const a = await prepare();
  for (const dot of [false, true]) {
    const s = a.context("question", dot);
    for (const part of [
      "Global rule",
      "Agents rule",
      "TypeScript rule",
      "moon tool",
      "question",
    ])
      assert.ok(s.includes(part), part);
    assert.doesNotMatch(
      s,
      /Private skill|Manual rule|Project moon|Python rule|rl_x/,
    );
  }
  assert.throws(() => a.context("x".repeat(31990), true));
  assert.equal(
    await a.agent.invoke("cursor_instruction", { id: "/moon" }, signal),
    "Project moon",
  );
  assert.match(
    await a.agent.invoke("cursor_instruction", { id: "/private" }, signal),
    /declined/,
  );
  assert.equal(await a.agent.invoke("read", {}, signal), 42);
  await put("AGENTS.md", "Updated rule");
  const s = (await prepare("/private @manual")).context("test", true);
  assert.match(s, /Updated rule/);
  assert.match(s, /Private skill/);
  assert.match(s, /Manual rule/);
  chat.key = "other";
  assert.equal(await prepare(), undefined);
  chat.key = "account";
  v.untrusted = true;
  assert.equal(await prepare(), undefined);
});
function reply(m) {
  if (!m.id && m.id !== 0) return;
  const result =
    m.method === "initialize"
      ? {
          protocolVersion: m.params.protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name: "fixture", version: "1" },
        }
      : m.method === "tools/list"
        ? {
            tools: [
              {
                name: "echo",
                description: "Echo fixture",
                inputSchema: {
                  type: "object",
                  properties: { text: { type: "string" } },
                },
              },
            ],
          }
        : { content: [{ type: "text", text: m.params.arguments.text }] };
  return { jsonrpc: "2.0", id: m.id, result };
}
test("stdio real MCP process, invocation confirmation, no raw config, invalidation", async (t) => {
  const { put, v, hub, picks, prepare, errors, prompts } = await setup(t);
  const code =
    "const reply=" +
    reply.toString() +
    ";require('node:readline').createInterface({input:process.stdin}).on('line',s=>{const r=reply(JSON.parse(s));if(r)console.log(JSON.stringify(r))})";
  const config = {
    mcpServers: {
      local: {
        command: process.execPath,
        args: ["-e", code],
        env: { TEST_VALUE: "sensitive-demo-value" },
      },
    },
  };
  await put(".cursor/mcp.json", "// comment\n" + JSON.stringify(config));
  v.refuse = true;
  picks.push("MCP · local");
  await hub.menu();
  assert.equal(hub.status().mcp, 0);
  v.refuse = false;
  picks.push("MCP · local");
  await hub.menu();
  assert.deepEqual(errors, []);
  assert.equal(hub.status().mcp, 1);
  const a = await prepare(),
    id = "local/echo",
    call = (text) =>
      a.agent.invoke(
        "cursor_mcp_call",
        { id, argumentsJson: JSON.stringify({ text }) },
        signal,
      );
  assert.match(a.context("ask", true), /local\/echo/);
  assert.doesNotMatch(
    JSON.stringify([a.context("ask", false), a.agent.definitions, prompts]),
    /sensitive-demo-value/,
  );
  assert.match(
    await a.agent.invoke("cursor_mcp_describe", { id }, signal),
    /inputSchema/,
  );
  assert.equal(await call("hello"), "hello");
  v.refuse = true;
  assert.match(await call("no"), /declined/);
  v.refuse = false;
  assert.match(await call("sensitive-demo-value"), /declined/);
  await put(".cursor/mcp.json", '{"mcpServers":{}}');
  assert.match(await call("now"), /declined/);
  assert.equal(hub.status().mcp, 0);
});
for (const type of ["http", "sse"])
  test(
    "MCP " + type + " loopback, headers, config precedence, disabled",
    async (t) => {
      const { root, home, put } = await setup(t);
      const hits = [];
      let stream;
      const server = createServer(async (req, res) => {
        hits.push(req.headers["x-fixture"]);
        if (req.method === "GET" && type === "sse") {
          stream = res;
          res.writeHead(200, { "Content-Type": "text/event-stream" });
          res.write("event: endpoint\ndata: /message\n\n");
          return;
        }
        if (req.method !== "POST") {
          res.writeHead(405);
          res.end();
          return;
        }
        let body = "";
        for await (const chunk of req) body += chunk;
        const r = reply(JSON.parse(body));
        if (stream || !r) {
          res.writeHead(202);
          res.end();
          if (r)
            stream.write("event: message\ndata: " + JSON.stringify(r) + "\n\n");
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(r));
      });
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      t.after(() => {
        server.closeAllConnections();
        server.close();
      });
      await put(
        ".cursor/mcp.json",
        '{"mcpServers":{"remote":{"disabled":true}}}',
        home,
      );
      await put(
        ".cursor/mcp.json",
        JSON.stringify({
          mcpServers: {
            remote: {
              url: "http://127.0.0.1:" + server.address().port + "/" + type,
              type,
              headers: { "X-Fixture": "demo-header" },
            },
            off: { disabled: true },
          },
        }),
      );
      const { entries } = await servers(root, home);
      const opts = {
        root,
        home,
        approve: () => true,
        valid: () => true,
        closed() {},
      };
      assert.equal(await connect(entries.get("off"), opts), undefined);
      const link = await connect(entries.get("remote"), opts);
      try {
        assert.equal(
          await link.call("echo", { text: "test" }, signal, () => true),
          "test",
        );
        assert.ok(hits.length >= 4 && hits.every((h) => h === "demo-header"));
      } finally {
        await link.close();
      }
    },
  );
test("editor-exposed MCP tools only, no unrelated LM tools", async (t) => {
  const { root, home, v } = await setup(t);
  v.LanguageModelToolMCPSource = class {};
  v.CancellationTokenSource = class {
    dispose() {}
  };
  v.lm = {
    tools: [
      { name: "other" },
      { name: "editor", source: new v.LanguageModelToolMCPSource() },
    ],
    invokeTool: async (name) => ({ content: [{ value: name }] }),
  };
  const { entries } = await servers(root, home, v);
  const link = await connect([...entries.values()][0], {
    root,
    home,
    v,
    approve: () => true,
    valid: () => true,
    closed() {},
  });
  assert.deepEqual([...link.tools.keys()], ["editor"]);
  assert.equal(await link.call("editor", {}, signal, () => true), "editor");
  await link.close();
});
test("Relay and Dot requests receive project context while chat history stays clean", async (t) => {
  const { put, root, home, v } = await setup(t);
  await put("AGENTS.md", "Project guidance");
  await put(".cursor/skills/review/SKILL.md", "Review guidance");
  const posts = [];
  const server = createServer(async (req, res) => {
    const send = (data) => res.end(JSON.stringify(data));
    if (req.url.startsWith("/v1/models"))
      return send({ data: [{ id: "luna" }, { id: "dot", dot: true }] });
    if (req.url.startsWith("/v1/quota"))
      return send({ limit: 10, remaining: 9, spent: 1, remaining_percent: 90 });
    let raw = "";
    for await (const chunk of req) raw += chunk;
    posts.push(JSON.parse(raw));
    send({ choices: [{ message: { content: "done" } }] });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const store = new Map();
  store.update = async (k, v) => store.set(k, structuredClone(v));
  const chat = new Chat(
    store,
    () => {},
    false,
    async () => ({
      base: "http://127.0.0.1:" + server.address().port + "/v1",
      key: "rl_" + "a".repeat(42),
    }),
  );
  chat.tools = () => agent;
  chat.integrations = integrations(
    v,
    chat,
    () => ({ uri: { fsPath: root } }),
    home,
  );
  await chat.handle({ type: "ready" });
  assert.deepEqual(chat.models, ["luna", "dot"], chat.error);
  store.set(chat.key + ".integrations." + root, { rules: true, skills: true });
  for (const model of chat.models) {
    await chat.handle({
      type: "send",
      id: chat.chats[0].id,
      model,
      text: "/review hello",
    });
    assert.equal(chat.error, "");
    const content = posts.at(-1).messages.at(-1).content;
    assert.match(content, /Review guidance/);
    assert.match(content, /Project guidance/);
    assert.equal(chat.chats[0].turns.at(-1).prompt, "/review hello");
    assert.doesNotMatch(JSON.stringify(chat.chats), /Project guidance/);
  }
  assert.equal(posts.length, 2);
  chat.dispose();
});
