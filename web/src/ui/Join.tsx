// Join on the web: group code, then a name and color (or "that's me" for
// someone who joined on another device). The token is kept on this device.
import { useState } from 'preact/hooks';
import { api, HttpError, uuid, type JoinScreen } from '../api';
import { setToken } from '../auth';
import { state, toast, update } from '../store';
import { enablePush, isHomeScreenApp, isIphone, pushSupported } from '../push';
import { Avatar, useEscape, useStore } from './common';
import { IconBell, IconClose } from './icons';

// Made once and kept; remembered in memory too, so a storage failure never
// turns a retry into a second device (and a second rider).
let device: string | null = null;
function deviceId(): string {
  if (device) return device;
  try {
    device = localStorage.getItem('corduroy.device');
    if (!device) { device = uuid(); localStorage.setItem('corduroy.device', device); }
  } catch {
    device = device ?? uuid();
  }
  return device;
}

function errorText(e: unknown): string {
  if (e instanceof HttpError) {
    if (e.code === 'bad_code') return "That code didn't work. Check it with your group.";
    if (e.code === 'name_taken') return 'Someone already has that name. Try another, or pick yourself below.';
    if (e.code === 'color_taken') return 'That color was just taken. Pick another.';
    if (e.code === 'rate_limited') return `Too many tries. Wait ${e.retryAfter ? Math.ceil(e.retryAfter / 60) + ' min' : 'a minute'} and try again.`;
    if (e.status >= 500) return 'Something went wrong on the server. Try again in a moment.';
  }
  return "Can't reach the map right now. Check the connection.";
}

export function PushOffer({ compact }: { compact?: boolean }) {
  const [res, setRes] = useState<string | null>(null);
  if (!pushSupported()) {
    if (isIphone() && !isHomeScreenApp()) {
      return <p class="hint">To get chat alerts on iPhone, add this page to your Home Screen (Share, then Add to Home Screen) and open it from there.</p>;
    }
    return null;
  }
  if (res === 'on') return <p class="hint ok">Chat alerts are on. They wait until you stop riding.</p>;
  return (
    <div class={compact ? '' : 'push-offer'}>
      <button class="btn" onClick={async () => {
        const r = await enablePush();
        setRes(r);
        if (r === 'blocked') toast('Alerts are blocked in this browser\'s settings.');
        else if (r === 'failed') toast("Alerts aren't available here.");
      }}>
        <IconBell size={18} /> Get chat alerts
      </button>
      {!compact && <p class="hint">They wait until you stop riding, so nobody buzzes you mid-run.</p>}
    </div>
  );
}

export function Join() {
  const s = useStore();
  const open = s.panel === 'join';
  const [code, setCode] = useState('');
  const [screen, setScreen] = useState<JoinScreen | null>(null);
  const [mode, setMode] = useState<'new' | 'existing'>('new');
  const [name, setName] = useState('');
  const [color, setColor] = useState<string | null>(null);
  const [pick, setPick] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const close = () => update({ panel: null });
  useEscape(close, open);
  if (!open) return null;

  const checkCode = async (e: Event) => {
    e.preventDefault();
    if (!code.trim()) return;
    setBusy(true); setError(null);
    try {
      const js = await api.joinScreen(code.trim());
      setScreen(js);
      setMode(js.group.riders.length ? 'new' : 'new');
      setColor(js.palette.find((p) => !p.taken_by)?.color ?? null);
    } catch (err) {
      setError(errorText(err));
    } finally { setBusy(false); }
  };

  const join = async (e: Event) => {
    e.preventDefault();
    if (!screen) return;
    setBusy(true); setError(null);
    try {
      const base = { code: code.trim(), platform: 'web' as const, device_id: deviceId(), device_name: 'Web browser' };
      const res = mode === 'new'
        ? await api.join({ ...base, name: name.trim(), color: color! })
        : await api.join({ ...base, rider_id: pick! });
      setToken(res.token);
      state.riders.set(res.rider.id, res.rider);
      update({ me: { rider: res.rider, device_id: res.device_id, platform: 'web', group: res.group, group_code: res.group_code } });
      setDone(res.rider.name);
    } catch (err) {
      setError(errorText(err));
      if (err instanceof HttpError && err.code === 'color_taken') {
        try { setScreen(await api.joinScreen(code.trim())); } catch { /* keep the old list */ }
      }
    } finally { setBusy(false); }
  };

  const canJoin = mode === 'new' ? !!name.trim() && !!color : !!pick;
  return (
    <>
      <div class="scrim" onClick={close} />
      <section class="dialog glass" role="dialog" aria-label="Join">
        <header class="dialog-head">
          <h2>{done ? `You're in, ${done}` : 'Join your group'}</h2>
          <button class="icon-btn" aria-label="Close" onClick={close}><IconClose size={18} /></button>
        </header>
        {done ? (
          <div class="dialog-body">
            <p>You can chat with the group now, and you'll see everyone's photos and videos.</p>
            <PushOffer />
            <button class="btn primary wide" onClick={close}>Done</button>
          </div>
        ) : !screen ? (
          <form class="dialog-body" onSubmit={checkCode}>
            <p>Join to chat with the group from here. You only do this once on this device.</p>
            <label class="field">
              <span>Group code</span>
              <input value={code} onInput={(e) => setCode((e.currentTarget as HTMLInputElement).value)} autoFocus
                autoCapitalize="characters" autoComplete="off" spellcheck={false} enterKeyHint="go" />
            </label>
            {error && <p class="error">{error}</p>}
            <button class="btn primary wide" disabled={busy || !code.trim()}>{busy ? 'Checking' : 'Continue'}</button>
            <a class="link get-app" href="/welcome">Get the app</a>
          </form>
        ) : (
          <form class="dialog-body" onSubmit={join}>
            {screen.group.riders.length > 0 && (
              <div class="seg-toggle" role="tablist">
                <button type="button" role="tab" aria-selected={mode === 'new'} class={mode === 'new' ? 'on' : ''} onClick={() => setMode('new')}>I'm new</button>
                <button type="button" role="tab" aria-selected={mode === 'existing'} class={mode === 'existing' ? 'on' : ''} onClick={() => setMode('existing')}>I've joined before</button>
              </div>
            )}
            {mode === 'new' ? (
              <>
                <label class="field">
                  <span>Your name</span>
                  <input value={name} maxLength={32} onInput={(e) => setName((e.currentTarget as HTMLInputElement).value)} autoFocus autoComplete="nickname" />
                </label>
                <div class="field">
                  <span>Your color</span>
                  <div class="palette">
                    {screen.palette.map((p) => {
                      const takenBy = p.taken_by ? screen.group.riders.find((r) => r.id === p.taken_by) : null;
                      return (
                        <button type="button" key={p.color} class={`swatch${color === p.color ? ' on' : ''}${p.taken_by ? ' taken' : ''}`}
                          style={{ '--c': p.color } as never} disabled={!!p.taken_by} onClick={() => setColor(p.color)}
                          aria-label={p.taken_by ? `Taken by ${takenBy?.name ?? 'someone'}` : 'Pick this color'} aria-pressed={color === p.color} />
                      );
                    })}
                  </div>
                </div>
              </>
            ) : (
              <div class="pick-list">
                {screen.group.riders.map((r) => (
                  <button type="button" key={r.id} class={`pick${pick === r.id ? ' on' : ''}`} onClick={() => setPick(r.id)} aria-pressed={pick === r.id}>
                    <Avatar r={r} size={32} /> <span>{r.name}</span>
                  </button>
                ))}
              </div>
            )}
            {error && <p class="error">{error}</p>}
            <button class="btn primary wide" disabled={busy || !canJoin}>{busy ? 'Joining' : mode === 'new' ? 'Join' : 'That\'s me'}</button>
          </form>
        )}
      </section>
    </>
  );
}
