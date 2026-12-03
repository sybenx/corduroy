// "You": a joined rider's own sheet. Picture, name, color, who sees your
// photos, and adding a watch file. Opened from your avatar in the top bar or
// your chip in the rider strip.
import { useEffect, useRef, useState } from 'preact/hooks';
import { api, HttpError, type Rider } from '../api';
import { afterGroupChange, reloadDay, refreshTripsSoon } from '../live';
import { setToken } from '../auth';
import { focusOn } from '../map/map';
import { riderNow } from '../replay';
import { avatarOf, state, toast, update } from '../store';
import { Avatar, useEscape, useStore } from './common';
import { IconClose, IconPin } from './icons';
import { PushOffer } from './Join';

// The server's default palette, used until the group's own list comes with
// GET /api/group (see CONTRACT-REQUESTS.md).
const DEFAULT_PALETTE = [
  '#e6194b', '#3cb44b', '#ffe119', '#4363d8', '#f58231', '#911eb4',
  '#42d4f4', '#f032e6', '#bfef45', '#fabed4', '#469990', '#9a6324',
];

/** Shrink a picked photo before sending: quicker on cell, and HEIC becomes JPEG. */
async function shrink(file: File, max = 1024): Promise<Blob> {
  try {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.decoding = 'async';
    img.src = url;
    await img.decode();
    URL.revokeObjectURL(url);
    const k = Math.min(1, max / Math.max(img.naturalWidth, img.naturalHeight));
    const c = document.createElement('canvas');
    c.width = Math.round(img.naturalWidth * k);
    c.height = Math.round(img.naturalHeight * k);
    c.getContext('2d')!.drawImage(img, 0, 0, c.width, c.height);
    const blob = await new Promise<Blob | null>((r) => c.toBlob(r, 'image/jpeg', 0.86));
    return blob ?? file;
  } catch {
    return file; // the server takes JPEG, PNG and WebP as they are
  }
}

function riderError(e: unknown): string {
  if (e instanceof HttpError) {
    if (e.code === 'name_taken') return 'Someone in the group already has that name. Try another.';
    if (e.code === 'color_taken') return 'Someone just took that color. Pick another.';
    if (e.code === 'too_large') return 'That picture is too big. Try another one.';
    if (e.code === 'invalid') return e.serverMessage && /color/i.test(e.serverMessage) ? 'Pick one of the group colors.' : "That didn't work. Check the name and try again.";
    if (e.status === 401) return 'This device needs to join again.';
    if (e.status >= 500) return 'Something went wrong on the server. Try again in a moment.';
  }
  return "Can't reach the map right now. Check the connection and try again.";
}

export function fitResultText(r: { points: number; duplicate: boolean; start: number; end: number }): string {
  if (r.duplicate) return 'That file was already added.';
  if (r.points <= 0) return 'Nothing in that file was at a resort.';
  const mins = Math.max(1, Math.round((r.end - r.start) / 60_000));
  if (mins < 90) return `Added ${mins} minutes of riding from your watch.`;
  const h = Math.round(mins / 60);
  return `Added ${h} hours of riding from your watch.`;
}

function fitError(e: unknown): string {
  if (e instanceof HttpError) {
    if (e.code === 'too_large') return 'That file is too big for one go.';
    if (e.code === 'invalid' || e.status === 422) return "That isn't a watch file Corduroy can read. Pick the .fit file from the watch.";
    if (e.status === 401) return 'This device needs to join again.';
    if (e.status >= 500) return 'Something went wrong on the server. Try again in a moment.';
  }
  return "Can't reach the map right now. Check the connection and try again.";
}

function saveRider(r: Rider) {
  state.riders.set(r.id, r);
  if (state.me) state.me = { ...state.me, rider: r };
  update({});
}

export function YouSheet() {
  const s = useStore();
  const open = s.panel === 'you' && !!s.me;
  const me = s.me?.rider;
  const [name, setName] = useState('');
  const [taken, setTaken] = useState<Set<string>>(new Set());
  const [palette, setPalette] = useState<string[]>(DEFAULT_PALETTE);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [fitNote, setFitNote] = useState<{ text: string; ok: boolean } | null>(null);
  const [leaving, setLeaving] = useState(false);
  const pic = useRef<HTMLInputElement>(null);
  const fit = useRef<HTMLInputElement>(null);
  const close = () => update({ panel: null });
  useEscape(close, open);

  useEffect(() => {
    if (!open || !me) return;
    setName(me.name); setError(null); setFitNote(null); setLeaving(false);
    // Colors other riders have, and the group's palette when the server sends it.
    api.group().then((g) => {
      setTaken(new Set(g.riders.filter((r) => r.id !== me.id).map((r) => r.color)));
      const pal = (g as { palette?: string[] }).palette;
      if (Array.isArray(pal) && pal.length) setPalette(pal);
    }, () => {
      setTaken(new Set([...state.riders.values()].filter((r) => r.id !== me.id).map((r) => r.color)));
    });
  }, [open, me?.id]);

  if (!open || !me) return null;
  const colors = palette.includes(me.color) ? palette : [me.color, ...palette];

  const change = async (what: string, u: { name?: string; color?: string; media_public?: boolean }) => {
    setBusy(what); setError(null);
    try { saveRider(await api.updateMe(u)); }
    catch (e) { setError(riderError(e)); if (what === 'name') setName(me.name); }
    finally { setBusy(null); }
  };

  const pickPicture = async (file: File | undefined) => {
    if (!file) return;
    setBusy('picture'); setError(null);
    const img = await shrink(file);
    const local = URL.createObjectURL(img);
    const before = state.localAvatar;
    update({ localAvatar: { riderId: me.id, url: local } });
    try {
      saveRider(await api.putAvatar(img));
      if (before) URL.revokeObjectURL(before.url);
    } catch (e) {
      update({ localAvatar: before });
      URL.revokeObjectURL(local);
      setError(riderError(e));
    } finally { setBusy(null); }
  };

  const removePicture = async () => {
    setBusy('picture'); setError(null);
    try {
      await api.deleteAvatar();
      if (state.localAvatar) URL.revokeObjectURL(state.localAvatar.url);
      saveRider({ ...me, avatar_url: null });
      update({ localAvatar: null });
    } catch (e) { setError(riderError(e)); }
    finally { setBusy(null); }
  };

  const addFit = async (file: File | undefined) => {
    if (!file) return;
    setBusy('fit'); setFitNote(null);
    try {
      const r = await api.importFit(file);
      setFitNote({ text: fitResultText(r), ok: r.points > 0 && !r.duplicate });
      if (r.points > 0 && !r.duplicate) { void reloadDay(); refreshTripsSoon(0); }
    } catch (e) {
      setFitNote({ text: fitError(e), ok: false });
    } finally { setBusy(null); if (fit.current) fit.current.value = ''; }
  };

  const leave = async () => {
    setBusy('leave'); setError(null);
    try {
      await api.removeRider(me.id);
      const id = me.id;
      setToken(null);
      update({ me: null, panel: null, localAvatar: null });
      toast('You left the group.');
      void afterGroupChange({ removedRider: id });
    } catch (e) {
      setError(e instanceof HttpError && e.code === 'last_organizer'
        ? "You're the group's only organizer. Make someone else an organizer first."
        : riderError(e));
      setLeaving(false);
    } finally { setBusy(null); }
  };

  if (leaving) {
    return (
      <>
        <div class="scrim" onClick={() => setLeaving(false)} />
        <section class="dialog glass" role="alertdialog" aria-label="Leave the group">
          <header class="dialog-head"><h2>Leave the group?</h2></header>
          <div class="dialog-body">
            <p class="confirm-q">Everything you recorded goes away: your tracks, photos, videos and messages.</p>
            <p>This phone stops sending. You can still watch the map, and join again with the code.</p>
            <button class="btn danger wide" disabled={busy === 'leave'} onClick={leave}>{busy === 'leave' ? 'Leaving' : 'Leave the group'}</button>
            <button class="btn wide" disabled={busy === 'leave'} onClick={() => setLeaving(false)}>Stay</button>
          </div>
        </section>
      </>
    );
  }

  const nameChanged = name.trim() && name.trim() !== me.name;
  const pos = riderNow(me.id).pos;
  return (
    <>
      <div class="scrim" onClick={close} />
      <section class="dialog glass you" role="dialog" aria-label="You">
        <header class="dialog-head">
          <h2>You</h2>
          <button class="icon-btn" aria-label="Close" onClick={close}><IconClose size={18} /></button>
        </header>
        <div class="dialog-body">
          <div class="you-pic">
            <Avatar r={me} size={76} />
            <div class="you-pic-actions">
              <button class="btn" disabled={busy === 'picture'} onClick={() => pic.current?.click()}>
                {busy === 'picture' ? 'Saving' : avatarOf(me) ? 'Change picture' : 'Add a picture'}
              </button>
              {avatarOf(me) && busy !== 'picture' && <button class="link" onClick={removePicture}>Remove picture</button>}
            </div>
            {/* accept image/*: phones offer the camera and the photo library. */}
            <input ref={pic} type="file" accept="image/*" hidden onChange={(e) => void pickPicture((e.currentTarget as HTMLInputElement).files?.[0])} />
          </div>

          <form class="field" onSubmit={(e) => { e.preventDefault(); if (nameChanged) void change('name', { name: name.trim() }); }}>
            <span>Name</span>
            <div class="inline">
              <input value={name} maxLength={32} autoComplete="nickname" onInput={(e) => setName((e.currentTarget as HTMLInputElement).value)} />
              {nameChanged && <button class="btn primary" disabled={busy === 'name'}>{busy === 'name' ? 'Saving' : 'Save'}</button>}
            </div>
          </form>

          <div class="field">
            <span>Color</span>
            <div class="palette">
              {colors.map((c) => {
                const isTaken = taken.has(c);
                return (
                  <button type="button" key={c} class={`swatch${me.color === c ? ' on' : ''}${isTaken ? ' taken' : ''}`}
                    style={{ '--c': c } as never} disabled={isTaken || busy === 'color'} aria-pressed={me.color === c}
                    aria-label={isTaken ? 'Taken' : me.color === c ? 'Your color' : 'Use this color'}
                    onClick={() => me.color !== c && void change('color', { color: c })} />
                );
              })}
            </div>
          </div>

          <label class="toggle">
            <span>Show my photos and videos to people without the code</span>
            <input type="checkbox" role="switch" checked={me.media_public} disabled={busy === 'media'}
              onChange={(e) => void change('media', { media_public: (e.currentTarget as HTMLInputElement).checked })} />
            <i aria-hidden="true" />
          </label>

          {error && <p class="error" role="alert">{error}</p>}

          <div class="field watch">
            <span>Watch</span>
            <button class="btn wide" disabled={busy === 'fit'} onClick={() => fit.current?.click()}>{busy === 'fit' ? 'Adding' : 'Add watch file'}</button>
            <input ref={fit} type="file" accept=".fit,application/vnd.ant.fit,application/octet-stream" hidden onChange={(e) => void addFit((e.currentTarget as HTMLInputElement).files?.[0])} />
            {fitNote ? <p class={`hint${fitNote.ok ? ' ok' : ''}`} role="status">{fitNote.text}</p>
              : <p class="hint">The .fit file from a Garmin watch adds its riding to your day.</p>}
          </div>

          <PushOffer compact />

          {pos && (
            <button class="btn wide" onClick={() => { close(); update({ selected: me.id }); focusOn(pos.lon, pos.lat, 15); }}>
              <IconPin size={18} /> Show me on the map
            </button>
          )}
          {busy === 'color' || busy === 'media' ? <p class="hint">Saving</p> : null}
          {me.organizer && <button class="btn wide" onClick={() => update({ panel: 'group' })}>Group settings</button>}
          <button class="link danger leave-link" onClick={() => { setError(null); setLeaving(true); }}>Leave the group</button>
        </div>
      </section>
    </>
  );
}

export function openYou() {
  if (state.me) update({ panel: 'you' });
  else toast('Join the group first.');
}
