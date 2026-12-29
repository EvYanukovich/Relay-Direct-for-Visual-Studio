import test from "node:test";
import assert from "node:assert/strict";
import { tmpdir, homedir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import fs from "node:fs/promises";
import { Chat } from "../direct/chat.mjs";
import { setupWorkspace } from "../direct/workspace.mjs";

test(
  "direct Codex PNG, edit, preview, agent tools, Dot, denied and failed requests",
  { timeout: 12000 },
  async (t) => {
    const root = await fs.mkdtemp(join(tmpdir(), "relay-image-test-"));
    const before = [process.env.USERPROFILE, process.env.HOME];
    process.env.USERPROFILE = process.env.HOME = root;
    assert.equal(homedir(), root);
    const key = "rl_" + "a".repeat(38),
      png =
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
    let permitted = true,
      accept = true,
      mode = "ok",
      preview,
      last;
    const calls = [],
      images = [];
    const server = createServer(async (req, res) => {
      assert.equal(req.headers.authorization, "Bearer " + key);
      const send = (o) => res.end(JSON.stringify(o));
      if (req.url.startsWith("/v1/models"))
        return send({ data: [{ id: "luna" }, { id: "dot", dot: true }] });
      if (req.url === "/v1/quota") return send({ spent: 0, limit: 10 });
      if (req.url === "/v1/quota?view=summary")
        return send({ images: permitted, spent: 0, limit: 10 });
      let s = "";
      for await (const chunk of req) s += chunk;
      const body = JSON.parse(s);
      if (req.url.startsWith("/v1/images/")) {
        images.push({ path: req.url, body });
        assert.match(req.headers["x-opencode-session"], /^ses_cursor_/);
        if (mode === "403") {
          res.writeHead(403);
          res.end();
          return;
        }
        return send({ data: [{ b64_json: mode === "bad" ? "abcd" : png }] });
      }
      assert.equal(req.url, "/v1/chat/completions");
      calls.push(body);
      const edit = body.model === "dot";
      if (edit) assert.equal(req.headers["x-relay-client"], "opencode-1.7");
      if (body.messages.at(-1).role === "tool" || !permitted)
        return send({ choices: [{ message: { content: "ОК" } }] });
      const args = edit
        ? { prompt: "Test edit", sources: ["attachment:1"], output: "dot.png" }
        : { prompt: "Test create", output: "agent.png" };
      return send({
        choices: [
          {
            message: {
              tool_calls: [
                {
                  id: "call_img",
                  type: "function",
                  function: {
                    name: edit ? "relay_image_edit" : "relay_image_generate",
                    arguments: JSON.stringify(args),
                  },
                },
              ],
            },
          },
        ],
      });
    });
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    t.after(async () => {
      server.closeAllConnections();
      server.close();
      [process.env.USERPROFILE, process.env.HOME] = before;
      await fs.rm(root, { recursive: true, force: true });
    });
    for (const d of [".config/opencode", ".local/share/opencode"])
      await fs.mkdir(join(root, d), { recursive: true });
    await fs.writeFile(
      join(root, ".config/opencode/relay-quota.json"),
      JSON.stringify({
        auth: "opencode-v1",
        baseURL: "http://127.0.0.1:" + server.address().port + "/v1",
      }),
    );
    await fs.writeFile(
      join(root, ".local/share/opencode/auth.json"),
      JSON.stringify({ relay: { key } }),
    );
    const store = new Map();
    store.update = (k, v) => store.set(k, structuredClone(v));
    const chat = new Chat(store, (m) => {
      if (m.type === "state") last = structuredClone(m);
      if (m.type === "preview") preview = m;
    });
    const folder = { uri: { fsPath: root, scheme: "file" }, name: "test" };
    const workspace = setupWorkspace(
      {
        workspace: {
          isTrusted: true,
          workspaceFolders: [folder],
          onDidChangeWorkspaceFolders() {},
        },
        window: {
          showWarningMessage: async (t, d, a) => (accept ? a : undefined),
        },
      },
      chat,
    );
    await chat.handle({ type: "ready" });
    const id = last.current.id;
    const send = (image, model = "luna") =>
      chat.handle({ id, type: "send", text: "A landscape", model, image });
    assert.equal(last.images, true);
    assert.equal(last.hasFolder, true);
    await send({ quality: "high", output: "images/demo.png" });
    assert.equal(last.error, "");
    assert.equal(calls.length, 0);
    assert.deepEqual(images[0], {
      path: "/v1/images/generations",
      body: { prompt: "A landscape", quality: "high" },
    });
    const art = last.current.turns[0].actions[0].image;
    await workspace({ type: "preview", id, image: art.id });
    assert.equal(preview.url, "data:image/png;base64," + png);
    assert.ok(!JSON.stringify([...store]).includes(png));
    await send({ output: "images/demo.png" });
    assert.match(last.error, /уже существует/);
    await send({ output: "../escape.png" });
    assert.match(last.error, /относительный/);
    accept = false;
    await send({});
    assert.match(last.error, /отменена/);
    assert.equal(images.length, 1);
    accept = true;
    await send({ source: art.path, output: "edit.png" });
    assert.equal(images[1].path, "/v1/images/edits");
    assert.equal(images[1].body.images[0], preview.url);
    assert.equal(await fs.readFile(join(root, art.path), "base64"), png);
    await send(undefined);
    assert.ok(
      calls[0].tools.some((t) => t.function.name === "relay_image_generate"),
    );
    assert.ok(
      calls[0].tools.some((t) => t.function.name === "relay_image_edit"),
    );
    assert.equal(images.at(-1).path, "/v1/images/generations");
    await workspace({
      type: "attach",
      id,
      files: [{ name: "source.png", data: png }],
    });
    await send(undefined, "dot");
    assert.equal(last.error, "");
    assert.equal(images.at(-1).body.images[0], preview.url);
    assert.equal(await fs.readFile(join(root, "dot.png"), "base64"), png);
    const n = images.length;
    mode = "bad";
    await send({ output: "bad.png" });
    await assert.rejects(fs.stat(join(root, "bad.png")));
    assert.match(last.error, /PNG/);
    mode = "403";
    await send({ output: "denied.png" });
    assert.match(last.error, /403/);
    assert.equal(images.length, n + 2);
    permitted = false;
    await chat.handle({ type: "refresh" });
    assert.equal(last.images, false);
    await send({});
    assert.match(last.error, /нет доступа/);
    await send(undefined);
    assert.ok(
      !calls.at(-1).tools.some((t) => t.function.name.includes("relay_image")),
    );
    assert.equal(images.length, n + 2);
  },
);
