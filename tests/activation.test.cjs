const test=require("node:test");
const assert=require("node:assert/strict");
const Module=require("node:module");
const {createServer}=require("node:http");
test("extension activation and first-run form, reconnect, sign-out",async t=>{
  const key="rl_"+"a".repeat(42),key2="rl_"+"b".repeat(42),bad="rl_"+"c".repeat(42);
  const known=[key,key2],calls=[],messages=[],store=new Map(),values=new Map();
  const logs = [];
  let provider, listener;
  const disposable=()=>({dispose(){}});
  const commands=new Map();
  const api={
    Uri:{joinPath:()=>({toString:()=>"test"})},StatusBarAlignment:{Right:1},
    window:{createStatusBarItem:()=>({show(){},hide(){},dispose(){}}),
      createOutputChannel:()=>({info:line=>logs.push(line),dispose(){}}),
      registerWebviewViewProvider:(id,p)=>{provider=p;return disposable();},
      showWarningMessage:async()=> "Выйти"},
    workspace:{getConfiguration:()=>({get:()=>false}),onDidChangeWorkspaceFolders:disposable,onDidChangeConfiguration:disposable},
    commands:{registerCommand:(id,f)=>{commands.set(id,f);return disposable();},executeCommand:async()=>{}}
  };
  const old=Module._load;
  Module._load=function(name,...args){return name==="vscode"?api:old.call(this,name,...args)};
  const extension=require("../direct/extension.cjs");
  Module._load=old;
  const secrets={get:async k=>values.get(k),store:async(k,v)=>values.set(k,v),delete:async k=>values.delete(k),onDidChange:disposable};
  const context={extensionUri:{},workspaceState:{get:k=>store.get(k),update:async(k,v)=>store.set(k,v)},secrets,subscriptions:[]};
  const server=createServer(async(req,res)=>{
    const auth=req.headers.authorization;
    calls.push([req.method,req.url,known.some(k=>auth==="Bearer "+k)]);
    res.setHeader("content-type","application/json");
    if(!known.some(k=>auth==="Bearer "+k)){res.statusCode=401;return res.end("{}");}
    if(req.url.startsWith("/v1/models"))return res.end(JSON.stringify({data:[{id:"gpt-6-luna"}]}));
    if(req.url.startsWith("/v1/quota"))return res.end(JSON.stringify({limit:123,remaining:123,spent:0,remaining_percent:100}));
    if(req.url==="/v1/chat/completions")return res.end(JSON.stringify({choices:[{message:{content:"OK"}}]}));
    res.statusCode=404;res.end("{}");
  });
  await new Promise(r=>server.listen(0,"127.0.0.1",r));
  t.after(()=>{for(const d of context.subscriptions)d.dispose();server.closeAllConnections();server.close();});
  const address="http://127.0.0.1:"+server.address().port;
  await extension.activate(context);
  const webview={onDidReceiveMessage:f=>{listener=f;return disposable()},postMessage:m=>messages.push(m),
    asWebviewUri:()=>({toString:()=>"test"}),cspSource:"'self'"};
  provider.resolveWebviewView({webview,onDidChangeVisibility:disposable,onDidDispose:disposable});
  const auth=()=>messages.findLast(m=>m.type==="auth");
  const state=()=>messages.findLast(m=>m.type==="state");
  await listener({type:"ready"});
  assert.equal(auth().open,true);assert.equal(auth().busy,false);assert.equal(calls.length,0);
  await listener({type:"authConnect",address,key:bad});
  assert.match(auth().error,/401/);assert.equal(values.size,0);
  await listener({type:"authConnect",address,key});
  assert.equal(auth().open,false);assert.equal(auth().connected,true);assert.deepEqual(state().models,["gpt-6-luna"]);
  await listener({type:"send",id:state().current.id,text:"Reply only OK",model:"gpt-6-luna"});
  assert.equal(state().current.turns[0].answer,"OK");
  assert.ok(logs.some(line=>line.includes("Запрос к модели")));
  assert.ok(logs.some(line=>line.includes("401")));
  for (const secret of [key,bad,address,"Reply only OK"]) assert.ok(!logs.join("").includes(secret));
  await listener({type:"authOpen"});assert.equal(auth().open,true);
  await listener({type:"authConnect",address,key:bad});
  assert.match(auth().error,/401/);assert.equal(auth().connected,true);
  await listener({type:"authCancel"});assert.equal(auth().open,false);
  await listener({type:"authOpen"});await listener({type:"authConnect",address,key:key2});
  assert.equal(state().current.turns.length,0);
  await listener({type:"authOpen"});await listener({type:"authLogout"});
  assert.equal(auth().connected,false);assert.equal(auth().open,true);assert.equal(values.size,0);
  const before=calls.length;await listener({type:"ready"});assert.equal(calls.length,before);
  assert(!JSON.stringify(messages).includes(key));assert(!JSON.stringify(messages).includes(key2));
});
