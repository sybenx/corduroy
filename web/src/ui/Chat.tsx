// Group chat over the map. Anyone can read; joined riders can write. In
// replay it shows the chat as it was at the slider's time.
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { goLive, loadOlderMessages, sendMessage } from '../live';
import { isLive, markChatRead, serverNow, state, update, viewT, type ChatItem } from '../store';
import { dayName, localDate } from '../time';
import { Avatar, useEscape, useStore } from './common';
import { fmt } from './format';
import { IconClose, IconSend } from './icons';

export function unreadCount(): number {
  const me = state.me?.rider.id;
  // Someone opening the map for the first time only sees the last few hours as new.
  const since = Math.max(state.chatReadT, serverNow() - 6 * 3600_000);
  let n = 0;
  for (const m of state.messages.values()) if (m.t > since && m.rider_id !== me) n++;
  return n;
}

function Bubble({ m, mine, first }: { m: ChatItem; mine: boolean; first: boolean }) {
  const r = state.riders.get(m.rider_id);
  return (
    <div class={`msg${mine ? ' mine' : ''}${first ? ' first' : ''}`}>
      {!mine && <div class="msg-av">{first && r ? <Avatar r={r} size={28} /> : null}</div>}
      <div class="msg-body">
        {first && !mine && <div class="msg-name" style={{ color: r?.color }}>{r?.name ?? 'Someone'}</div>}
        <div class="msg-text">{m.text}</div>
        <div class="msg-meta">
          {m.failed ? (
            <button class="link warn" onClick={() => sendMessage(m.text, m)}>Not sent. Tap to try again</button>
          ) : m.pending ? 'Sending' : fmt.clock(m.t)}
        </div>
      </div>
    </div>
  );
}

export function Chat() {
  const s = useStore();
  const open = s.panel === 'chat';
  const list = useRef<HTMLDivElement>(null);
  const [text, setText] = useState('');
  const [loadingOlder, setLoadingOlder] = useState(false);
  const atBottom = useRef(true);
  useEscape(() => update({ panel: null }), open);

  const live = isLive() && s.date === s.today;
  const T = live ? Infinity : viewT();
  const all = [...s.messages.values()].sort((a, b) => a.t - b.t);
  const shown = all.filter((m) => m.t <= T || m.pending);
  const hiddenLater = all.length - shown.length;

  useEffect(() => { if (open) markChatRead(); }, [open, all.length]);
  useLayoutEffect(() => {
    const el = list.current;
    if (el && atBottom.current) el.scrollTop = el.scrollHeight;
  });

  if (!open) return null;
  const tz = s.trip?.resort.timezone ?? 'UTC';
  const me = s.me?.rider.id;
  const submit = (e: Event) => {
    e.preventDefault();
    if (!text.trim()) return;
    void sendMessage(text);
    setText('');
    atBottom.current = true;
  };
  let lastDay = '';
  let lastRider = '';
  let lastT = 0;
  return (
    <section class="chat glass" aria-label="Chat">
      <header class="chat-head">
        <h2>Chat</h2>
        <button class="icon-btn" aria-label="Close chat" onClick={() => update({ panel: null })}><IconClose size={18} /></button>
      </header>
      <div class="chat-list" ref={list} onScroll={(e) => {
        const el = e.currentTarget as HTMLDivElement;
        atBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
      }}>
        {s.olderMessages && (
          <button class="link older" disabled={loadingOlder} onClick={async () => { setLoadingOlder(true); atBottom.current = false; await loadOlderMessages(); setLoadingOlder(false); }}>
            {loadingOlder ? 'Loading' : 'Show earlier messages'}
          </button>
        )}
        {!shown.length && <p class="chat-empty">{s.me ? 'No messages yet. Say hi.' : 'No messages yet.'}</p>}
        {shown.map((m) => {
          const day = localDate(m.t, tz);
          const sep = day !== lastDay;
          const first = sep || m.rider_id !== lastRider || m.t - lastT > 5 * 60_000;
          lastDay = day; lastRider = m.rider_id; lastT = m.t;
          return (
            <div key={m.id}>
              {sep && <div class="chat-day">{dayName(day, s.today, 'long')}</div>}
              <Bubble m={m} mine={m.rider_id === me} first={first} />
            </div>
          );
        })}
        {hiddenLater > 0 && (
          <div class="chat-later">
            {hiddenLater === 1 ? '1 later message' : `${hiddenLater} later messages`} after {fmt.clock(T)}.{' '}
            <button class="link" onClick={goLive}>Go live</button>
          </div>
        )}
      </div>
      {s.me ? (
        <form class="composer" onSubmit={submit}>
          <textarea
            rows={1}
            value={text}
            placeholder="Message"
            aria-label="Message"
            maxLength={2000}
            onInput={(e) => setText((e.currentTarget as HTMLTextAreaElement).value)}
            onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) submit(e); }}
          />
          <button class="send" type="submit" disabled={!text.trim()} aria-label="Send"><IconSend size={18} /></button>
        </form>
      ) : (
        <div class="composer composer-join">
          <button class="btn primary" onClick={() => update({ panel: 'join' })}>Join to chat</button>
        </div>
      )}
    </section>
  );
}
