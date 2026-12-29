import { catalog, quota, ensure } from "../relay/relay.mjs";
export const SECRET = "relayDirect.account.v1";
export function normalize(address, accessKey) {
  ensure(typeof address === "string" && address.length <= 2048, "Укажите адрес сервера Relay.");
  let u;
  try { u = new URL(address.trim()); } catch { ensure(false, "Укажите полный адрес сервера, начиная с https://."); }
  ensure(!u.username && !u.password && !u.search && !u.hash &&
    (u.protocol === "https:" || (u.protocol === "http:" &&
    ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname))),
    "Требуется HTTPS без логина, пароля, параметров и фрагмента. HTTP допускается только локально.");
  let p = u.pathname.replace(/\/+$/, "");
  if (!p.endsWith("/v1")) p += "/v1";
  u.pathname = p;
  const key = typeof accessKey === "string" ? accessKey.trim() : "";
  ensure(/^rl_[\w-]{12,256}$/.test(key), "Введите действующий персональный ключ Relay (rl_…).");
  return { base: u.href.replace(/\/$/, ""), key };
}
export class Accounts {
  constructor(secrets, check = verify) { this.secrets = secrets; this.check = check; }
  async get() {
    const raw = await this.secrets.get(SECRET);
    if (!raw) return null;
    try { const a=JSON.parse(raw); return normalize(a.base,a.key); } catch { return null; }
  }
  async connection() { const account=await this.get(); ensure(account,"Подключитесь к Relay."); return account; }
  async connect(address,key) {
    const account=normalize(address,key);
    await this.check(account);
    try { await this.secrets.store(SECRET,JSON.stringify(account)); } catch { ensure(false,"Не удалось сохранить ключ в защищённом хранилище Cursor."); }
    return {base:account.base};
  }
  async signOut() { await this.secrets.delete(SECRET); }
}
export async function verify(account,signal=AbortSignal.timeout(30000)) {
  await Promise.all([catalog(account,signal),quota(account,signal,()=>{})]);
}
