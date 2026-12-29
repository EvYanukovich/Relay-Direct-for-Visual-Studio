import http from "node:http";
import https from "node:https";
import { Readable } from "node:stream";

// Each extension instance owns its sockets. Neither the global fetch dispatcher
// nor connections used by other Cursor extensions are modified.
export class RelayTransport {
  constructor(connectTimeout = 20000) {
    this.connectTimeout = connectTimeout;
    const options = { keepAlive: true, keepAliveMsecs: 10000, maxFreeSockets: 2, timeout: 45000 };
    this.http = new http.Agent(options);
    this.https = new https.Agent(options);
  }
  close() {
    this.http.destroy();
    this.https.destroy();
  }
  open(url, { method, headers, signal, body }, onSend) {
    return new Promise((resolve, reject) => {
      signal?.throwIfAborted();
      const secure = url.startsWith("https:");
      const client = secure ? https : http;
      const agent = secure ? this.https : this.http;
      const fields = { ...headers, "Accept-Encoding": "identity" };
      if (body) fields["Content-Length"] = Buffer.byteLength(body);
      let submitted = false;
      const req = client.request(url, { method, headers: fields, signal, agent, rejectUnauthorized: true }, res => {
        clearTimeout(timer);
        const status = res.statusCode;
        resolve({ status, ok: status >= 200 && status < 300, body: Readable.toWeb(res) });
      });
      const timer = setTimeout(() => {
        req.destroy(Object.assign(new Error("Relay connect timeout"), { code: "ETIMEDOUT" }));
      }, body ? this.connectTimeout : Math.min(this.connectTimeout, 12000));
      timer.unref();
      req.once("error", cause => {
        clearTimeout(timer);
        // Never infer that a POST is safe to replay from an error code or
        // bytesWritten. A reused socket may already have carried many requests.
        const error = new Error("Relay transport error", { cause });
        error.beforeSend = !submitted;
        reject(error);
      });
      req.once("socket", socket => {
        const send = () => {
          if (submitted || req.destroyed || signal?.aborted) return;
          clearTimeout(timer);
          // The remaining time belongs to the turn's AbortSignal. The
          // agent's idle timeout only applies between requests.
          socket.setTimeout(0);
          socket.setKeepAlive(true, 10000);
          // Handing the request to Node is the point of no return. No writes
          // or flushHeaders are allowed before TCP and TLS are established.
          submitted = true;
          try { req.end(body); }
          catch (e) { req.destroy(e); return; }
          try { onSend?.(req.reusedSocket); }
          catch { /* The request is already in flight. */ }
        };
        if (req.reusedSocket || (!socket.connecting && (!secure || socket.authorized))) send();
        else socket.once(secure ? "secureConnect" : "connect", send);
      });
    });
  }
}
