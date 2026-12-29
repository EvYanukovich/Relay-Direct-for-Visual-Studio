const vscode = require("vscode");
const { randomBytes } = require("node:crypto");
const { readFileSync } = require("node:fs");
const path = require("node:path");

exports.activate = async function (context) {
  const { Chat } = await import("./chat.mjs");
  const { Accounts, SECRET, verify } = await import("./auth.mjs");
  const { reason, scope } = await import("../relay/relay.mjs");
  const log = vscode.window.createOutputChannel("Relay Direct", { log: true });
  context.subscriptions.push(log);
  const monitored = link => ({ ...link, report: line => log.info(line) });
  const accounts = new Accounts(context.secrets, account =>
    verify({ ...monitored(account), transport: chat.transport }));
  let authBusy = false, editing = false, authError = "", active = null, pendingSync = false, syncing = false;
  const media = vscode.Uri.joinPath(context.extensionUri, "media");
  let view;
  const bar = vscode.window.createStatusBarItem(
    "relayDirect.dot",
    vscode.StatusBarAlignment.Right,
    110,
  );
  bar.command = "relayDirect.nextDot";
  bar.name = "Relay · сообщения Dot";
  bar.tooltip = "Открыть первое непрочитанное сообщение Dot";
  const enabled = () =>
    vscode.workspace
      .getConfiguration("relayDirect")
      .get("dotNotifications", true);
  function post(msg) {
    if (msg.type === "state" || msg.type === "reset") {
      const n = msg.inbox?.count || 0;
      if (n) {
        bar.text = "$(bell-dot) Dot · " + n;
        bar.show();
      } else bar.hide();
      if (view)
        view.badge = n
          ? { value: n, tooltip: "Непрочитанные сообщения Dot" }
          : undefined;
    }
    if (msg.type === "state") authState();
    if (pendingSync && !authBusy && !syncing && msg.type === "state" && !msg.busy) {
      pendingSync = false;
      queueMicrotask(() => void syncAuth());
    }
    return view?.webview.postMessage(msg);
  }
  const chat = new Chat(context.workspaceState, post, true, async () => monitored(await accounts.connection()));
  chat.notifications = enabled();
  function authState() {
    post({ type:"auth", connected:!!active, base:active?.base || "", open:editing || !active,
      busy:!!(authBusy || syncing || chat.busy), error:authError });
  }
  async function syncAuth() {
    if (authBusy || syncing) { pendingSync = true; return; }
    if (chat.busy) { pendingSync = true; chat.abort?.abort(); return; }
    syncing = true;
    const before = active;
    try {
      const account = await accounts.get();
      const id = account && scope(account);
      active = account ? {base:account.base,id} : null;
      if (before?.id !== active?.id || !active) chat.resetConnection();
      if (!active) editing = true;
      authError = "";
      authState();
      if (active) {
        await chat.handle({type:"refresh"});
        if (/Relay HTTP (401|403)\b/.test(chat.error)) { editing = true; authError = chat.error; }
      }
    } catch {
      active = null; editing = true; chat.resetConnection();
      authError = "Не удалось открыть защищённое хранилище Cursor.";
      authState();
    } finally {
      syncing = false;
      authState();
      if (pendingSync && !chat.busy && !authBusy) { pendingSync = false; queueMicrotask(() => void syncAuth()); }
    }
  }
  async function authMessage(msg) {
    if (msg.type === "ready") {
      authState();
      if (!authBusy) await syncAuth();
      return true;
    }
    if (!["authOpen","authCancel","authConnect","authLogout"].includes(msg.type)) return false;
    if (authBusy || syncing || chat.busy) { authState(); return true; }
    authError = "";
    if (msg.type === "authOpen") { editing = true; authState(); return true; }
    if (msg.type === "authCancel") { editing = !active; authState(); return true; }
    authBusy = true; editing = true; authState();
    try {
      if (msg.type === "authConnect") {
        await accounts.connect(msg.address,msg.key);
        editing = false;
      } else {
        const answer = await vscode.window.showWarningMessage("Выйти из Relay на этом компьютере?", {modal:true}, "Выйти");
        if (answer !== "Выйти") { editing = false; return true; }
        await accounts.signOut();
        editing = true;
      }
      authBusy = false; pendingSync = false;
      await syncAuth();
    } catch (e) { authError = reason(e); }
    finally { authBusy = false; authState(); }
    return true;
  }
  const { setupWorkspace } = await import("./workspace.mjs");
  const handleWorkspace = setupWorkspace(vscode, chat);
  const { setupHistory } = await import("./history.mjs");
  setupHistory(vscode, context, chat);
  const opened = "relayDirect.opened";
  const provider = {
    resolveWebviewView(current) {
      view = current;
      if (!context.workspaceState.get(opened))
        void context.workspaceState.update(opened, true);
      const web = current.webview;
      web.options = { enableScripts: true, localResourceRoots: [media] };
      const subscription = web.onDidReceiveMessage(async (msg) => {
        if (current !== view || !msg || typeof msg.type !== "string") return;
        if (await authMessage(msg)) return;
        if (authBusy || editing || !active) return;
        if (msg.type === "integrations") return chat.integrations.menu();
        if (await handleWorkspace(msg)) return;
        if (msg.type === "delete") {
          const choice = await vscode.window.showWarningMessage(
            "Удалить этот диалог из локальной истории Relay?",
            { modal: true },
            "Удалить",
          );
          if (choice !== "Удалить" || current !== view) return;
        }
        await chat.handle(msg);
      });
      const visible = current.onDidChangeVisibility(() => {
        if (!current.visible || !active || editing || authBusy || chat.busy) return;
        if (chat.models.length && Date.now() - chat.refreshedAt < 60000) chat.state();
        else void chat.handle({ type: "refresh" });
      });
      current.onDidDispose(() => {
        subscription.dispose();
        visible.dispose();
        if (current === view) view = null;
      });
      const nonce = randomBytes(24).toString("base64");
      web.html = readFileSync(
        path.join(__dirname, "media", "index.html"),
        "utf8",
      )
        .replaceAll("%NONCE%", nonce)
        .replaceAll("%SOURCE%", web.cspSource)
        .replaceAll("%MEDIA%", web.asWebviewUri(media).toString());
    },
  };
  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider("relayDirect.chat", provider, {
      webviewOptions: { retainContextWhenHidden: true },
    }),
    vscode.commands.registerCommand("relayDirect.open", async () => {
      await vscode.commands.executeCommand("relayDirect.chat.focus");
      if (active && !editing) post({ type: "focus" });
    }),
    vscode.commands.registerCommand("relayDirect.integrations", async () => {
      await vscode.commands.executeCommand("relayDirect.chat.focus");
      if (active && !editing) return chat.integrations.menu();
    }),
    bar,
    context.secrets.onDidChange((e) => {
      if (e.key !== SECRET || authBusy) return;
      editing = false;
      void syncAuth();
    }),
    vscode.commands.registerCommand("relayDirect.configure", async () => {
      await vscode.commands.executeCommand("relayDirect.chat.focus");
      await authMessage({ type: "authOpen" });
    }),
    vscode.commands.registerCommand("relayDirect.signOut", async () => {
      if (active) await authMessage({ type: "authLogout" });
    }),
    vscode.commands.registerCommand("relayDirect.nextDot", async () => {
      await vscode.commands.executeCommand("relayDirect.chat.focus");
      if (active && !editing && !authBusy) await chat.handle({ type: "jump" });
    }),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (!e.affectsConfiguration("relayDirect.dotNotifications")) return;
      chat.notifications = enabled();
      chat.state();
    }),
    { dispose: () => chat.dispose() },
  );
  if (context.workspaceState.get(opened) && enabled())
    void syncAuth();
};
