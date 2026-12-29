import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { Accounts, normalize, SECRET } from "../direct/auth.mjs";
import { Chat } from "../direct/chat.mjs";
const key="rl_"+"a".repeat(42), bad="rl_"+"b".repeat(42);
test("validate addresses, normalize /v1, block unsafe inputs",()=>{
  assert.equal(normalize(" https://example.test/ ",key).base,"https://example.test/v1");
  assert.equal(normalize("https://example.test/v1/",key).base,"https://example.test/v1");
  assert.equal(normalize("https://example.test/proxy",key).base,"https://example.test/proxy/v1");
  for(const a of ["http://example.test","https://u:p@example.test","https://example.test?x=1","https://example.test/#q","not a URL"])
    assert.throws(()=>normalize(a,key));
  assert.throws(()=>normalize("https://example.test","fake"));
});
test("verify via GET only, store after success, restore, failed switch, logout, direct chat",async t=>{
  const data=new Map(), calls=[], seen=[];
  const secrets={get:async k=>data.get(k),store:async(k,v)=>data.set(k,v),delete:async k=>data.delete(k)};
  const server=createServer(async(req,res)=>{
    calls.push([req.method,req.url,req.headers.authorization===("Bearer "+key)]);
    res.setHeader("content-type","application/json");
    if(req.headers.authorization!==("Bearer "+key)){res.statusCode=401;return res.end("{}");}
    if(req.url.startsWith("/v1/models"))return res.end(JSON.stringify({data:[{id:"gpt-6-luna"}]}));
    if(req.url.startsWith("/v1/quota"))return res.end(JSON.stringify({limit:100,spent:0,remaining:100,remaining_percent:100}));
    if(req.url==="/v1/chat/completions"){let body="";for await(const chunk of req)body+=chunk;seen.push(JSON.parse(body));return res.end(JSON.stringify({choices:[{message:{content:"OK"}}]}));}
    res.statusCode=404;res.end("{}");
  });
  await new Promise(r=>server.listen(0,"127.0.0.1",r));
  t.after(()=>{server.closeAllConnections();server.close();});
  const base="http://127.0.0.1:"+server.address().port;
  const a=new Accounts(secrets);
  assert.equal(await a.get(),null);
  await assert.rejects(a.connect(base,bad),/401/);
  assert.equal(data.size,0);
  assert.deepEqual(await a.connect(base,key),{base:base+"/v1"});
  assert(calls.every(c=>c[0]==="GET"));
  assert.equal(data.size,1);
  assert.deepEqual(await new Accounts(secrets).connection(),{base:base+"/v1",key});
  const save=data.get(SECRET);
  await assert.rejects(a.connect(base,bad),/401/);
  assert.equal(data.get(SECRET),save);
  const history=new Map();history.update=async(k,v)=>history.set(k,v);
  const posts=[];
  const chat=new Chat(history,m=>posts.push(m),false,()=>a.connection());
  await chat.handle({type:"ready"});
  assert.deepEqual(chat.models,["gpt-6-luna"]);
  await chat.handle({type:"send",id:chat.chats[0].id,text:"Reply only OK",model:"gpt-6-luna"});
  assert.equal(seen.length,1);
  assert.equal(chat.chats[0].turns[0].answer,"OK");
  assert(!JSON.stringify(posts).includes(key));
  await a.signOut(); chat.resetConnection();
  assert.equal(data.size,0); assert.equal(chat.chats.length,0); assert.equal(chat.models.length,0);
  await assert.rejects(a.connection(),/Подключитесь/);
  chat.dispose();
});
