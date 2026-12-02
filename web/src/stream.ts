// Live stream client. Without a token: EventSource. With a token: fetch
// streaming so the Authorization header can be sent. Reconnects with backoff;
// every reconnect gets a fresh snapshot from the server.
import type { StreamEvent } from './api';
import { withGroup } from './api';
import { getToken } from './auth';

export type StreamStatus = 'connecting' | 'live' | 'retrying';

export interface StreamHandlers {
  onEvent: (e: StreamEvent) => void;
  onStatus: (s: StreamStatus) => void;
}

const TYPES: StreamEvent['type'][] = ['snapshot', 'ping', 'event', 'media', 'media_removed', 'message', 'rider', 'day_updated'];
// The server sends a keepalive every 20 s; silence this long means a dead line.
const SILENCE_MS = 50_000;

export class LiveStream {
  private es: EventSource | null = null;
  private abort: AbortController | null = null;
  private retryTimer: number | null = null;
  private silenceTimer: number | null = null;
  private attempt = 0;
  private stopped = false;
  private tokenRejected = false;

  constructor(private h: StreamHandlers) {
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible' && this.retryTimer !== null) this.reconnectNow();
    });
    window.addEventListener('online', () => this.reconnectNow());
  }

  start() {
    this.stopped = false;
    this.connect();
  }

  stop() {
    this.stopped = true;
    this.teardown();
  }

  /** Drop the current connection and open a new one (e.g. after the token changed). */
  reconnectNow() {
    if (this.stopped) return;
    this.tokenRejected = false;
    this.attempt = 0;
    this.teardown();
    this.connect();
  }

  private teardown() {
    if (this.retryTimer !== null) { clearTimeout(this.retryTimer); this.retryTimer = null; }
    if (this.silenceTimer !== null) { clearTimeout(this.silenceTimer); this.silenceTimer = null; }
    this.es?.close();
    this.es = null;
    this.abort?.abort();
    this.abort = null;
  }

  private scheduleRetry() {
    if (this.stopped) return;
    this.teardown();
    this.h.onStatus('retrying');
    const base = Math.min(30_000, 1000 * 2 ** this.attempt);
    this.attempt++;
    const delay = base / 2 + Math.random() * (base / 2);
    this.retryTimer = window.setTimeout(() => { this.retryTimer = null; this.connect(); }, delay);
  }

  private dispatch(type: string, data: string) {
    if (!TYPES.includes(type as StreamEvent['type'])) return;
    let ev: StreamEvent;
    try { ev = JSON.parse(data); } catch { return; }
    if (ev.type === 'snapshot') {
      this.attempt = 0;
      this.h.onStatus('live');
    }
    this.h.onEvent(ev);
  }

  private connect() {
    if (this.stopped) return;
    this.h.onStatus(this.attempt === 0 ? 'connecting' : 'retrying');
    const token = this.tokenRejected ? null : getToken();
    const url = withGroup('/api/stream');
    if (!token) {
      const es = new EventSource(url);
      this.es = es;
      for (const t of TYPES) es.addEventListener(t, (m) => this.dispatch(t, (m as MessageEvent).data));
      es.onerror = () => this.scheduleRetry();
      return;
    }
    void this.connectFetch(url, token);
  }

  private armSilence() {
    if (this.silenceTimer !== null) clearTimeout(this.silenceTimer);
    this.silenceTimer = window.setTimeout(() => this.scheduleRetry(), SILENCE_MS);
  }

  private async connectFetch(url: string, token: string) {
    const ctrl = new AbortController();
    this.abort = ctrl;
    try {
      const res = await fetch(url, {
        headers: { Authorization: `Bearer ${token}`, Accept: 'text/event-stream' },
        signal: ctrl.signal,
        cache: 'no-store',
      });
      if (res.status === 401) {
        // Watching works without a token; carry on without it.
        this.tokenRejected = true;
        this.teardown();
        this.connect();
        return;
      }
      if (!res.ok || !res.body) throw new Error('stream ' + res.status);
      this.armSilence();
      const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
      let buf = '';
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        this.armSilence();
        buf += value;
        let idx: number;
        while ((idx = buf.search(/\r?\n\r?\n/)) >= 0) {
          const frame = buf.slice(0, idx);
          buf = buf.slice(idx).replace(/^\r?\n\r?\n/, '');
          let type = 'message';
          const data: string[] = [];
          for (const line of frame.split(/\r?\n/)) {
            if (!line || line.startsWith(':')) continue;
            const c = line.indexOf(':');
            const field = c < 0 ? line : line.slice(0, c);
            const val = c < 0 ? '' : line.slice(c + 1).replace(/^ /, '');
            if (field === 'event') type = val;
            else if (field === 'data') data.push(val);
          }
          if (data.length) this.dispatch(type, data.join('\n'));
        }
      }
      if (this.abort === ctrl) this.scheduleRetry();
    } catch {
      if (this.abort === ctrl) this.scheduleRetry();
    }
  }
}
