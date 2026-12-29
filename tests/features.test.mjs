import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { join } from "node:path";
import { tmpdir, homedir } from "node:os";
import { createServer } from "node:http";
import fs from "node:fs/promises";
import { Chat } from "../direct/chat.mjs";
import { workspaceTools, local } from "../direct/tools.mjs";
import { attachment, validate } from "../direct/files.mjs";
import { setupWorkspace } from "../direct/workspace.mjs";
const ws = createRequire(import.meta.url)(process.env.RELAY_WS_TEST || "ws");
const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);
const waitFor = async (ok) => {
  for (let i = 0; i < 180; i++) {
    if (ok()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.fail("Condition not reached: " + ok);
};
function mock(root) {
  const folder = { uri: { fsPath: root, scheme: "file" } };
  const toolApi = {
    workspaceFolders: [folder],
    isTrusted: true,
    textDocuments: [],
    onDidChangeWorkspaceFolders() {},
    async openTextDocument(uri) {
      const text = await fs.readFile(uri.fsPath, "utf8");
      return {
        getText: () => text,
        positionAt: (n) => n,
        save: async () => true,
      };
    },
    async applyEdit(edit) {
      const file = edit.uri.fsPath,
        t = await fs.readFile(file, "utf8");
      await fs.writeFile(
        file,
        t.slice(0, edit.range.start) + edit.value + t.slice(edit.range.end),
      );
      return true;
    },
  };
  return {
    workspace: toolApi,
    window: {},
    Uri: { file: (fsPath) => ({ fsPath }) },
    Range: class {
      constructor(start, end) {
        Object.assign(this, { start, end });
      }
    },
    WorkspaceEdit: class {
      replace(uri, range, value) {
        Object.assign(this, { uri, range, value });
      }
    },
  };
}
test("Manual / Auto, trust, files and command", async (t) => {
  const root = await fs.mkdtemp(join(tmpdir(), "relay-tools-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const api = mock(root),
    chat = { chats: [{ id: "a" }], state() {} };
  let allow = false,
    approvals = 0;
  api.window.showWarningMessage = async (msg, opts, action) => {
    approvals++;
    return allow ? action : null;
  };
  const handle = setupWorkspace(api, chat);
  const call = (tool, name, a) =>
    tool.invoke(name, a, new AbortController().signal);
  const manual = chat.tools(() => {});
  assert.match(
    await call(manual, "write", { filePath: "x", content: "first" }),
    /отклонено/,
  );
  await assert.rejects(fs.stat(join(root, "x")));
  allow = true;
  await handle({ type: "permission", id: "a" });
  assert.equal(chat.permission, "auto");
  const auto = chat.tools(() => {}),
    count = approvals;
  assert.match(
    await call(auto, "write", { filePath: "test/f.txt", content: "test" }),
    /Created/,
  );
  assert.equal(await call(auto, "read", { filePath: "test/f.txt" }), "test");
  assert.match(
    await call(auto, "edit", {
      filePath: "test/f.txt",
      oldString: "test",
      newString: "success",
    }),
    /Edited/,
  );
  assert.equal(await fs.readFile(join(root, "test/f.txt"), "utf8"), "success");
  assert.match(
    await call(auto, "shell", { command: "echo RELAY_TEST" }),
    /RELAY_TEST/,
  );
  assert.equal(approvals, count);
  await fs.writeFile(join(root, "test/f.txt"), "new");
  assert.match(
    await call(auto, "edit", {
      filePath: "test/f.txt",
      oldString: "new",
      newString: "oops",
    }),
    /актуальную/,
  );
  for (const bad of [
    "../out",
    ".git/config",
    ".env.local",
    "a/../../b",
    "token.pem",
  ])
    await assert.rejects(local(root, bad, true));
  await handle({ type: "permission", id: "a" });
  assert.equal(chat.permission, "manual");
  api.workspace.isTrusted = false;
  assert.equal(
    chat.tools(() => {}),
    undefined,
  );
  assert.match(await call(auto, "read", { filePath: "x" }), /доверенной/);
  await assert.rejects(attachment(".env", Buffer.from("abc")));
  const pic = await attachment("pic.png", png);
  assert.throws(() => validate(Array(5).fill(pic)));
});
test(
  "WS replay, jump across chats while busy, no echo into tools, vision and manual actions",
  { timeout: 15000 },
  async (t) => {
    const tmp = await fs.mkdtemp(join(tmpdir(), "relay-loop-"));
    const before = [process.env.USERPROFILE, process.env.HOME];
    process.env.USERPROFILE = process.env.HOME = tmp;
    assert.equal(homedir(), tmp);
    const key = "rl_" + "a".repeat(34),
      posts = [],
      store = new Map();
    store.update = (k, v) => store.set(k, structuredClone(v));
    let socket,
      notes = [],
      wait = false,
      pending,
      connections = 0;
    const server = createServer(async (req, res) => {
      assert.equal(req.headers.authorization, "Bearer " + key);
      const send = (o) => res.end(JSON.stringify(o));
      if (req.url.startsWith("/v1/models"))
        return send({ data: [{ id: "dot", dot: true }, { id: "luna" }] });
      if (req.url.startsWith("/v1/quota")) return send({ limit: 1, spent: 0 });
      assert.equal(req.url, "/v1/chat/completions");
      let data = "";
      for await (const s of req) data += s;
      const body = JSON.parse(data);
      posts.push({ headers: req.headers, body });
      if (wait) await new Promise((r) => (pending = r));
      if (body.messages.at(-1).role === "user" && body.model === "dot")
        return send({
          choices: [
            {
              message: {
                tool_calls: [
                  {
                    id: "call_test",
                    type: "function",
                    function: {
                      name: "read",
                      arguments: JSON.stringify({ filePath: "test.txt" }),
                    },
                  },
                ],
              },
            },
          ],
        });
      send({ choices: [{ message: { content: "ОК" } }] });
    });
    const wss = new ws.WebSocketServer({ server, path: "/v1/dots/ws" });
    wss.on("connection", (s) => {
      s.on("message", (raw) => {
        const msg = JSON.parse(raw);
        if (msg.type === "ping") return s.send('{"type":"pong"}');
        assert.deepEqual(msg, { type: "auth", key });
        socket = s;
        connections++;
        s.send(JSON.stringify({ type: "ready", notifications: notes }));
      });
    });
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    let state;
    const emit = (m) => {
      if (m.type === "state") state = structuredClone(m);
    };
    const chat = new Chat(store, emit, true);
    t.after(async () => {
      chat.dispose();
      for (const s of wss.clients) s.terminate();
      wss.close();
      server.closeAllConnections();
      server.close();
      [process.env.USERPROFILE, process.env.HOME] = before;
      await fs.rm(tmp, { recursive: true, force: true });
    });
    for (const d of [".config/opencode", ".local/share/opencode"])
      await fs.mkdir(join(tmp, d), { recursive: true });
    await fs.writeFile(
      join(tmp, ".config/opencode/relay-quota.json"),
      JSON.stringify({
        auth: "opencode-v1",
        baseURL: "http://127.0.0.1:" + server.address().port + "/v1",
      }),
    );
    await fs.writeFile(
      join(tmp, ".local/share/opencode/auth.json"),
      JSON.stringify({ relay: { key } }),
    );
    await fs.writeFile(join(tmp, "test.txt"), "workspace!");
    await chat.handle({ type: "ready" });
    await waitFor(() => chat.channel === "live");
    const id = state.current.id;
    const attach = setupWorkspace(mock(tmp), chat);
    await attach({
      type: "attach",
      id,
      files: [
        { name: "test.png", data: png.toString("base64") },
        { name: "a.txt", data: Buffer.from("attach!").toString("base64") },
      ],
    });
    assert.equal(state.files.length, 2);
    await chat.handle({ type: "send", id, text: "check", model: "dot" });
    assert.equal(posts.length, 2);
    assert.equal(state.files.length, 0);
    assert.equal(posts[0].headers["x-relay-client"], "opencode-1.7");
    const turn = posts[0].headers["x-relay-turn"];
    assert.equal(posts[1].headers["x-relay-turn"], turn);
    assert.equal(posts[1].body.messages.at(-1).content, "workspace!");
    assert.match(posts[0].body.messages[0].content[0].text, /attach!/);
    assert.match(
      posts[0].body.messages[0].content[1].image_url.url,
      /^data:image\/png/,
    );
    assert.doesNotMatch(JSON.stringify(state), /attach!|workspace!|base64/);
    await chat.handle({ type: "close", id });
    const second = state.current.id;
    wait = true;
    const sending = chat.handle({
      type: "send",
      id: second,
      model: "luna",
      text: "busy",
    });
    await waitFor(() => !!pending);
    const note = (i) => ({
      type: "notification",
      chat: id,
      turn,
      message_id: "chat_" + "a".repeat(24) + "_" + i,
      created: Math.floor(Date.now() / 1000),
      sequence: i,
      text: "push_" + i,
    });
    notes = [note(1), note(2), note(2), { ...note(3), chat: "ses_opencode_3" }];
    for (const n of notes) socket.send(JSON.stringify(n));
    await waitFor(() => state.inbox?.count === 2);
    assert.equal(state.current.id, second);
    await chat.handle({ type: "jump" });
    assert.equal(state.current.id, id);
    assert.ok(state.current.tab);
    assert.equal(state.jump.id, notes[0].message_id);
    assert.equal(state.inbox.count, 2);
    await chat.handle({ type: "read", id, note: state.jump.id });
    assert.equal(state.inbox.count, 1);
    pending();
    await sending;
    wait = false;
    assert.equal(state.current.id, id);
    assert.equal(state.current.turns.length, 1);
    socket.terminate();
    await waitFor(() => connections >= 2 && chat.channel === "live");
    await chat.writes;
    const other = new Chat(store, emit);
    await other.handle({ type: "ready" });
    assert.equal(state.inbox.count, 1);
    assert.equal(state.current.notes.length, 2);
    await other.handle({ type: "dismiss", id, note: notes[1].message_id });
    assert.equal(state.inbox.count, 0);
    await other.handle({ type: "send", id, text: "next", model: "luna" });
    assert.doesNotMatch(
      JSON.stringify(posts.at(-1).body),
      /push_|workspace!|attach!/,
    );
    assert.equal(posts.length, 4);
    other.dispose();
  },
);
