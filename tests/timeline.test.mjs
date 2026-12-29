import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import { createServer } from "node:http";
import { once } from "node:events";
import { Timeline } from "../direct/timeline.mjs";
import { Chat } from "../direct/chat.mjs";
import { collect } from "../direct/dot.mjs";
import { setupHistory } from "../direct/history.mjs";

async function project(t) {
  const temp = await fs.mkdtemp(path.join(tmpdir(), "relay-history-"));
  const root = path.join(temp, "project"), storage = path.join(temp, "storage");
  await fs.mkdir(root);
  t.after(() => fs.rm(temp, { recursive: true, force: true }));
  const file = name => path.join(root, name);
  const write = async (name, data) => {
    await fs.mkdir(path.dirname(file(name)), { recursive: true });
    await fs.writeFile(file(name), data);
  };
  const read = name => fs.readFile(file(name), "utf8");
  const history = new Timeline(root, storage, "test");
  const change = async (turn, action) => {
    const start = await history.scan();
    await action();
    return { turn, changes: await history.finish(start, turn) };
  };
  return { root, storage, history, file, write, read, change };
}

test("immutable diffs, mixed line endings, new, moved, removed and binary files, independent of Git", async t => {
  const { root, storage, history, file, write, read, change } = await project(t);
  const bytes = Buffer.from([0,255,1,2]);
  await write(".git/index", "user index");
  await write(".env", "private");
  await write("файл.txt", "a\r\nb\r\n");
  await write("bin", bytes);
  await write("old", "abc");
  const one = await change("one", async () => {
    await write("файл.txt", "a\r\nz\r\ny\r\n");
    await fs.unlink(file("bin"));
    await fs.rename(file("old"), file("renamed"));
    await write("new/sub/n", "hello\nworld");
    await write(".env", "changed");
  });
  assert.equal(one.changes.count, 5);
  assert.deepEqual([one.changes.plus, one.changes.minus], [5, 2]);
  assert.equal(one.changes.rows.length, 3);
  const two = await change("two", async () => {
    await write("файл.txt", "more");
    await write("bin", "new");
    await fs.unlink(file("new/sub/n"));
  });
  await history.prune([{ turns: [one, two] }]);
  const reopened = new Timeline(root, storage, "test");
  const { files } = await reopened.record(one);
  const patch = await reopened.diff(files.find(f => f.name === "файл.txt"));
  assert.deepEqual(patch.hunks[0].lines.map(l => l.trimEnd()), [" a","-b","+z","+y"]);
  assert.match(files.find(f => f.name === "bin").reason, /Двоичный/);
  await write("unrelated", "mine");
  await reopened.restore(await reopened.plan([one,two]), async () => {});
  assert.equal(await read("файл.txt"), "a\r\nb\r\n");
  assert.equal(await read("old"), "abc");
  assert.deepEqual(await fs.readFile(file("bin")), bytes);
  assert.equal(await read("unrelated"), "mine");
  assert.equal(await read(".git/index"), "user index");
  assert.equal(await read(".env"), "changed");
  for (const name of ["new", "renamed"]) await assert.rejects(fs.stat(file(name)), {code:"ENOENT"});
  await assert.rejects(new Timeline(root,storage,"another").record(one));
});

test("refuses conflicts, dirty editors, links and damaged snapshots before writing any file", async t => {
  const { file, write, read, history, change, root, storage } = await project(t);
  await write("a","old");
  await write("sub/b","start");
  const one = await change("one",async () => {
    await write("a","new");
    await write("sub/b","edited");
  });
  const plan = await history.plan([one]);
  const dirty = new Timeline(root, storage, "test", () => true, f => f === file("sub/b"));
  await assert.rejects(dirty.restore(plan, async () => {}), /Сохраните/);
  await write("sub/b","manual");
  await assert.rejects(history.restore(plan, async () => {}), /после запроса/);
  const two = await change("two", () => write("sub/b","last"));
  await assert.rejects(history.plan([one,two]), /Между запросами/);
  await fs.rename(file("sub"),file("elsewhere"));
  await fs.symlink(file("elsewhere"),file("sub"),"junction");
  await assert.rejects(history.restore(plan, async () => {}), /Ссылки/);
  await fs.unlink(file("sub"));
  await fs.rename(file("elsewhere"),file("sub"));
  await write("sub/b","edited");
  await fs.writeFile(history.blob(plan.files[1].before.hash),"damage");
  await assert.rejects(history.restore(plan, async () => {}), /Повреждена/);
  assert.equal(await read("a"), "new");
  assert.equal(await read("sub/b"), "edited");
});

test("failed history persistence rolls files forward again", async t => {
  const { history, read, write, change, file } = await project(t);
  await write("existing","original");
  await write("removed","present");
  const turn = await change("turn",async () => {
    await write("existing","next");
    await fs.unlink(file("removed"));
    await write("new","test");
  });
  await assert.rejects(history.restore(await history.plan([turn]), async () => { throw Error("database"); }), /database/);
  assert.equal(await read("existing"), "next");
  assert.equal(await read("new"), "test");
  await assert.rejects(fs.stat(file("removed")), { code:"ENOENT" });
});

test("real chat lifecycle: rename, failed turn, restart, rewind, discarded Dot replay, next prompt", async t => {
  const { root, storage, write, read } = await project(t);
  const requests = [], store = new Map(), events = [];
  store.update = (key, value) => store.set(key, structuredClone(value));
  let accept = false;
  const server = createServer(async (req, res) => {
    const send = obj => res.end(JSON.stringify(obj));
    if (req.url.startsWith("/v1/models")) return send({data:[{id:"luna"}]});
    if (req.url.startsWith("/v1/quota")) return send({limit:10,spent:0});
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    requests.push(body);
    const prompt = body.messages.at(-1).content;
    await write("index.txt", prompt);
    if (prompt === "broken") return res.destroy();
    send({ choices:[{message:{content:"reply"}}] });
  });
  server.listen(0,"127.0.0.1");
  await once(server,"listening");
  t.after(() => { server.closeAllConnections();server.close(); });
  const context = { storageUri:{scheme:"file",fsPath:storage}, subscriptions:[] };
  const v = { workspace:{isTrusted:true, workspaceFolders:[{uri:{scheme:"file",fsPath:root}}],
    textDocuments:[],onDidChangeWorkspaceFolders:()=>({})},
    window:{ showWarningMessage:async()=>accept ? "Откатить" : undefined, showInputBox:async()=>"  План  " } };
  let chat;
  const start = async () => {
    chat?.dispose();
    chat = new Chat(store, m=>events.push(structuredClone(m)), true, async()=>({
      key:"rl_"+"a".repeat(34),base:"http://127.0.0.1:"+server.address().port+"/v1",
    }));
    setupHistory(v,context,chat);
    await chat.handle({type:"ready"});
  };
  await start();
  const id = chat.chats[0].id;
  let request = 0;
  const send = text=>chat.handle({ type:"send",id,model:"luna",text,request:++request });
  await send("keep");
  assert.deepEqual(events.at(-1).finished,{ id,request:1,ok:true });
  assert.equal(events.at(-1).busy,false);
  await chat.handle({type:"rename",id});
  assert.deepEqual(events.at(-1).finished,{ id,request:1,ok:true });
  await send("second");
  await send("broken");
  assert.equal(events.at(-1).finished.ok,false);
  assert.equal(events.at(-1).finished.request,3);
  const turn = chat.chats[0].turns[1].turn;
  assert.ok(chat.chats[0].turns[2].failed);
  assert.equal(chat.chats[0].turns[2].changes.count,1);
  await start();
  assert.equal(chat.chats[0].name,"План");
  await chat.handle({type:"rewind",id,turn});
  assert.equal(chat.chats[0].turns.length,3);
  accept = true;
  await chat.handle({type:"rewind",id,turn});
  assert.equal(chat.error,"");
  assert.equal(await read("index.txt"),"keep");
  assert.equal(events.findLast(m=>m.type==="rewound").text,"second");
  await start();
  assert.equal(chat.chats[0].turns.length,1);
  assert.equal(chat.chats[0].name,"План");
  assert.equal(collect(chat.chats,[{type:"notification",chat:id,turn,created:1,
    text:"late",message_id:"chat_"+"a".repeat(24)+"_1"}]),0);
  await send("instead");
  assert.deepEqual(requests.at(-1).messages.map(m=>m.content),["keep","reply","instead"]);
  chat.dispose();
});
