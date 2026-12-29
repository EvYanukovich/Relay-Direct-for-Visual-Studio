import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { createServer as tcpServer } from "node:net";
import { RelayTransport } from "../direct/transport.mjs";
import { Chat } from "../direct/chat.mjs";
import { request, scope } from "../relay/relay.mjs";

const key = "rl_" + "a".repeat(34);
const post = (link, signal = AbortSignal.timeout(6000)) =>
  request(link, "/chat/completions", signal, { model: "luna", prompt: "Тест" });

test("temporarily refused connection recovers in the same turn and reuses the connection", async t => {
  const sockets = [], posts = [], states = [], log = [];
  const server = createServer(async (req,res) => {
    sockets.push(req.socket);
    const send = obj => res.end(JSON.stringify(obj));
    if (req.url.startsWith("/v1/models")) return send({data:[{id:"luna"}]});
    if (req.url.startsWith("/v1/quota")) return send({limit:1,spent:0});
    let raw = "";
    for await (const chunk of req) raw += chunk;
    posts.push({ body:JSON.parse(raw), turn:req.headers["x-relay-turn"] });
    send({choices:[{message:{content:"ok"}}]});
  });
  server.listen(0,"127.0.0.1");
  await once(server,"listening");
  const port = server.address().port;
  const store = new Map();
  store.update = (k,v) => store.set(k,v);
  const link = { base:"http://127.0.0.1:"+port+"/v1", key, report:m=>log.push(m) };
  const chat = new Chat(store, m => {
    states.push(structuredClone(m));
    if (m.pending?.connectionStatus && !server.listening) server.listen(port,"127.0.0.1");
  },false,async()=>link);
  t.after(()=>{ chat.dispose(); server.closeAllConnections(); server.close(); });
  await chat.handle({type:"ready"});
  const id = chat.chats[0].id;
  server.closeAllConnections();
  await new Promise(resolve=>server.close(resolve));
  chat.transport.close();
  sockets.length = 0;
  await chat.handle({type:"send",id,model:"luna",text:"Привет"});
  const retry = states.find(s => s.pending?.connectionStatus);
  assert.match(retry.pending.connectionStatus,/Попытка 2 из 3/);
  assert.equal(posts.length,1);
  assert.equal(posts[0].turn,retry.pending.turn);
  assert.equal(posts[0].body.messages.at(-1).content,"Привет");
  assert.equal(chat.chats[0].turns.length,1);
  assert.ok(states.at(-1).finished.ok);
  assert.equal(sockets.length,3);
  assert.equal(new Set(sockets).size,1);
  assert.ok(log.some(s=>s.includes("открытое соединение")));
  assert.doesNotMatch(log.join(" "),/Привет|rl_/);
});

test("TLS stalls and resets retry before sending, then stop after three handshakes",async t=>{
  let attempts = 0, submitted = 0;
  const statuses = [], sockets = new Set();
  const server = tcpServer(socket=>{
    attempts++;
    sockets.add(socket);
    socket.on("error",()=>{});
    socket.on("close",()=>sockets.delete(socket));
    if (attempts > 1) socket.once("data",()=>socket.destroy());
  });
  server.listen(0,"127.0.0.1");
  await once(server,"listening");
  const transport = new RelayTransport(150);
  t.after(()=>{transport.close(); for (const s of sockets) s.destroy(); server.close();});
  const link = {base:"https://127.0.0.1:"+server.address().port+"/v1",key,transport,
    onRetry:m=>statuses.push(m),onSend:()=>submitted++};
  await assert.rejects(post(link),e=>e.beforeSend && /не отправлены/.test(e.message));
  assert.equal(attempts,3);
  assert.equal(submitted,0);
  assert.equal(statuses.length,2);
  assert.match(statuses[1],/3 из 3/);
});

test("first Dot handshake failure clears the recovery placeholder and does not report delivery",async t=>{
  const server = tcpServer(socket=>socket.destroy());
  server.listen(0,"127.0.0.1");
  await once(server,"listening");
  const link = {base:"https://127.0.0.1:"+server.address().port+"/v1",key};
  const store = new Map(), states = [];
  store.update = (k,v) => store.set(k,structuredClone(v));
  const chat = new Chat(store,m=>states.push(structuredClone(m)),true,async()=>link);
  t.after(()=>{ chat.dispose(); server.close(); });
  chat.key = "relay.direct." + scope(link);
  chat.models = ["dot"];
  chat.catalog = {routes:[{id:"dot",dot:true}],profiles:[]};
  chat.chats = [{id:"test",model:"dot",turns:[]}];
  await chat.handle({type:"send",id:"test",model:"dot",text:"hello"});
  assert.equal(store.get(chat.key)[0].turns.length,0);
  assert.equal(states.at(-1).finished.ok,false);
  assert.match(chat.error,/не отправлены/);
  assert.equal(chat.chats[0].turns.length,0);
});

test("stop during reconnect cancels the next handshake",async t=>{
  const server = tcpServer(socket=>socket.destroy());
  server.listen(0,"127.0.0.1");
  await once(server,"listening");
  const transport = new RelayTransport(), abort = new AbortController();
  let retries = 0;
  t.after(()=>{ transport.close(); server.close(); });
  const link = {base:"https://127.0.0.1:"+server.address().port+"/v1",key,transport,
    onRetry:()=>{ retries++; abort.abort(); }};
  await assert.rejects(post(link,abort.signal), { name:"AbortError" });
  assert.equal(retries,1);
});

test("lost response on an open socket does not replay a model or image request",async t=>{
  let posts = 0, retries = 0;
  const sockets = [];
  const server = createServer(async (req,res)=>{
    sockets.push(req.socket);
    if (req.method === "GET") return res.end("{}");
    for await (const _ of req) {}
    posts++;
    res.destroy();
  });
  server.listen(0,"127.0.0.1");
  await once(server,"listening");
  const transport = new RelayTransport();
  t.after(()=>{transport.close();server.closeAllConnections();server.close();});
  const link = {base:"http://127.0.0.1:"+server.address().port+"/v1",key,transport,onRetry:()=>retries++};
  for (const path of ["/chat/completions","/images/generations","/images/edits"]) {
    const signal = AbortSignal.timeout(5000);
    await request(link,"/quota",signal);
    await assert.rejects(request(link,path,signal,{prompt:"abc"}),/Перед повтором/);
    assert.equal(sockets.at(-2),sockets.at(-1));
  }
  assert.equal(posts,3);
  assert.equal(retries,0);
});
