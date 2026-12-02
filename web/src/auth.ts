// The rider token. See web/README.md, "How the page gets the token".
//
// 1. URL fragment: open the page as `/#token=<token>`. Read once, stored, then
//    removed from the address bar. This is what the Android app's WebView uses.
// 2. JS call: `window.Corduroy.setToken('<token>')` (for example from
//    WebView.evaluateJavascript) stores it and reconnects with it.
// 3. On the web, joining with the group code stores it (phase 2).
//
// No token is fine: watching needs none.

const KEY = 'corduroy.token';
let memory: string | null = null;
const listeners = new Set<() => void>();

function read(): string | null {
  try { return localStorage.getItem(KEY); } catch { return memory; }
}
function write(t: string | null) {
  memory = t;
  try {
    if (t) localStorage.setItem(KEY, t);
    else localStorage.removeItem(KEY);
  } catch { /* storage blocked: keep it in memory for this visit */ }
}

export function getToken(): string | null {
  return memory ?? read();
}

export function setToken(t: string | null) {
  const v = t && t.trim() ? t.trim() : null;
  if (v === getToken()) return;
  write(v);
  listeners.forEach((f) => f());
}

export function onTokenChange(f: () => void): () => void {
  listeners.add(f);
  return () => listeners.delete(f);
}

/** Pick up a token handed over in the URL fragment, then clean the address bar. */
export function initToken() {
  memory = read();
  const hash = location.hash.replace(/^#/, '');
  if (hash) {
    const params = new URLSearchParams(hash);
    const t = params.get('token');
    if (t !== null) {
      // An empty `#token=` is ignored, not taken as "forget the token".
      if (t.trim()) setToken(t);
      params.delete('token');
      const rest = params.toString();
      history.replaceState(null, '', location.pathname + location.search + (rest ? '#' + rest : ''));
    }
  }
  (window as unknown as { Corduroy: unknown }).Corduroy = {
    setToken,
    clearToken: () => setToken(null),
    hasToken: () => !!getToken(),
  };
}
