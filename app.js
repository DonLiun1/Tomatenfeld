// supabase-js 2.120.0 liegt als supabase.js im Repo (kein CDN mehr)
const { createClient } = window.supabase;
import { SUPABASE_URL, SUPABASE_KEY } from './config.js';

const sb = createClient(SUPABASE_URL, SUPABASE_KEY);
const $ = (id) => document.getElementById(id);
const RING = 2 * Math.PI * 88;

let user = null;
let state = null;          // Antwort von get_state()
let clockOffset = 0;       // Serverzeit minus lokale Zeit (ms)
let ticker = null;
let completing = false;
let registerMode = false;
let party = null;          // Party-Code, wenn man in einer Party ist
let partyPoll = null;
let messagesLoaded = false;
let groups = [];           // eigene Lerngruppen (RPC my_groups)
let boardGroupShown = null; // für welche Gruppe das Scoreboard zuletzt geladen wurde
let boardSeq = 0;

// ---------- Hilfsfunktionen ----------
const now = () => Date.now() + clockOffset;
const fmt = (ms) => {
  const s = Math.max(0, Math.ceil(ms / 1000));
  return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
};
const fmtTomatoes = (n) => {
  const v = Number(n);
  return (Number.isInteger(v) ? v : v.toFixed(1).replace('.', ',')) + ' 🍅';
};
const errText = (e) => (e && (e.message || e.error_description)) || String(e);
function show(view) {
  $('auth-view').classList.toggle('hidden', view !== 'auth');
  $('app-view').classList.toggle('hidden', view !== 'app');
  $('userbox').classList.toggle('hidden', view !== 'app');
  ['delete-account', 'delete-sep', 'pv-delete-row'].forEach((id) => $(id).classList.toggle('hidden', view !== 'app'));
}
function msg(id, text, ok = false) {
  $(id).textContent = text || '';
  $(id).classList.toggle('ok', ok);
}
// Namen: nur Buchstaben (auch ä, é, ...), Leerzeichen/Bindestrich nur zwischen Buchstaben.
// Gleiche Regel prüft die Datenbank (Trigger check_username) bei neuen Namen und Namensänderungen.
const NAME_RULE = 'Der Name darf nur Buchstaben enthalten (keine Zahlen, Emojis oder Sonderzeichen; Leerzeichen und Bindestrich zwischen Wörtern sind ok).';
function nameProblem(name) {
  if (name.length < 2) return 'Der Name muss mindestens 2 Zeichen lang sein.';
  if (name.length > 20) return 'Der Name darf höchstens 20 Zeichen lang sein.';
  if (!/^\p{L}+([ -]\p{L}+)*$/u.test(name)) return NAME_RULE;
  return '';
}
// Ton: der AudioContext wird beim Klick auf "Starten" freigeschaltet,
// sonst blockiert der Browser später den Ton.
let audioCtx = null;
function unlockAudio() {
  try {
    audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
    if (audioCtx.state === 'suspended') audioCtx.resume();
  } catch { /* kein Ton möglich */ }
}
// Alarmtöne: 'std' = bisheriger Piep, weitere aus dem Wochenshop
function beep(ctx, f, at, len, type, vol) {
  const o = ctx.createOscillator(); const g = ctx.createGain();
  o.type = type; o.frequency.value = f; o.connect(g); g.connect(ctx.destination);
  g.gain.setValueAtTime(vol, at);
  g.gain.exponentialRampToValueAtTime(0.001, at + len);
  o.start(at); o.stop(at + len);
}
const TONES = {
  std: { name: 'Piep (Standard)', play: (ctx, t) => [0, 0.3, 0.6].forEach((x) => beep(ctx, 880, t + x, 0.25, 'sine', 0.3)) },
  arcade: { name: 'Level geschafft', play: (ctx, t) => [523, 659, 784, 1047, 784, 1047].forEach((f, i) => beep(ctx, f, t + i * 0.09, 0.12, 'square', 0.08)) },
};
let myTone = (() => { try { return localStorage.getItem('alarmTone') || 'std'; } catch { return 'std'; } })();
function playAlarm(rounds = 2, tone = myTone) {
  try {
    unlockAudio();
    const ctx = audioCtx;
    const t = TONES[tone] || TONES.std;
    for (let r = 0; r < rounds; r++) t.play(ctx, ctx.currentTime + r * 1.5);
  } catch { /* kein Ton möglich */ }
}
function notify(title, body, quiet = false) {
  if ('Notification' in window && Notification.permission === 'granted') {
    try {
      const n = new Notification(title, { body, requireInteraction: !quiet, silent: quiet, tag: 'tomatenfeld' });
      n.onclick = () => { window.focus(); n.close(); };
    } catch { /* egal */ }
  }
  // Tab-Titel blinken lassen, bis man zurückkommt
  let on = false;
  clearInterval(blinker);
  blinker = setInterval(() => {
    if (!document.hidden) { clearInterval(blinker); render(); return; }
    on = !on; document.title = on ? title : '⏰ ' + body;
  }, 1000);
}
let blinker = null;
function updateNotifyHint() {
  const hint = $('notify-hint');
  if (!hint) return;
  const ok = !('Notification' in window) || Notification.permission === 'granted';
  hint.classList.toggle('hidden', ok);
  $('notify-btn').classList.toggle('hidden', !('Notification' in window) || Notification.permission === 'denied');
  $('notify-denied').classList.toggle('hidden', !('Notification' in window) || Notification.permission !== 'denied');
}
// Wecker genau auf das Ende stellen (zusätzlich zum Sekunden-Takt)
let alarmTimer = null;
function scheduleAlarm() {
  clearTimeout(alarmTimer);
  if (!state) return;
  const run = state.running;
  if (run) {
    const end = new Date(run.started_at).getTime() + run.focus_minutes * 60000;
    alarmTimer = setTimeout(render, Math.max(0, end - now()) + 200);
  } else if (state.break_until) {
    const end = new Date(state.break_until).getTime();
    const wait = end - now();
    if (wait > 0 && state.break_ended) {
      alarmTimer = setTimeout(render, wait + 200); // nur Start-Knopf wieder freigeben, kein Ton
    } else if (wait > 0) {
      alarmTimer = setTimeout(() => {
        // Ton am Pausenende: gleich wie am Ende der Session
        playAlarm(2);
        notify('☕ Pause vorbei!', 'Du kannst die nächste Session starten.');
        render();
      }, wait + 200);
    }
  }
}
function selectedMode() {
  return Number(document.querySelector('input[name=mode]:checked').value);
}

// ---------- Login / Registrierung ----------
function setRegister(on) {
  registerMode = on;
  $('tab-login').classList.toggle('active', !on);
  $('tab-register').classList.toggle('active', on);
  $('username-row').classList.toggle('hidden', !on);
  $('username').required = on;
  $('auth-submit').textContent = on ? 'Konto erstellen' : 'Anmelden';
  $('password').autocomplete = on ? 'new-password' : 'current-password';
  msg('auth-msg', '');
}
$('tab-login').onclick = () => setRegister(false);
$('tab-register').onclick = () => setRegister(true);

$('auth-form').onsubmit = async (e) => {
  e.preventDefault();
  const email = $('email').value.trim();
  const password = $('password').value;
  $('auth-submit').disabled = true;
  msg('auth-msg', '');
  try {
    if (registerMode) {
      const username = $('username').value.trim();
      const np = nameProblem(username);
      if (np) { msg('auth-msg', np); return; }
      const { data, error } = await sb.auth.signUp({ email, password, options: { data: { username } } });
      if (error) throw error;
      if (!data.session) {
        msg('auth-msg', 'Fast geschafft! Bestätige deine E-Mail und melde dich dann an.', true);
        setTimeout(() => setRegister(false), 50);
      }
    } else {
      const { error } = await sb.auth.signInWithPassword({ email, password });
      if (error) throw error;
    }
  } catch (err) {
    let t = errText(err);
    if (/Database error saving new user/i.test(t)) t = 'Dieser Name ist schon vergeben oder nicht erlaubt. Bitte wähle einen anderen.';
    else if (/Invalid login credentials/i.test(t)) t = 'E-Mail oder Passwort falsch.';
    else if (/already registered/i.test(t)) t = 'Mit dieser E-Mail gibt es schon ein Konto.';
    msg('auth-msg', t);
  } finally {
    $('auth-submit').disabled = false;
  }
};

$('logout').onclick = () => {
  if (isGuest() && !confirm('Als Gast abmelden? Ohne Konto gehen deine Tomaten dabei verloren.')) return;
  sb.auth.signOut();
};

// ---------- Konto löschen ----------
async function deleteAccount() {
  if (!user) return;
  if (!confirm('Konto wirklich löschen?\n\nDein Name, deine E-Mail, alle Tomaten, Sessions, Abstimmungen und dein Feedback werden sofort und endgültig gelöscht. Das kann man nicht rückgängig machen.')) return;
  const { error } = await sb.rpc('delete_my_account');
  if (error) { alert('Löschen hat nicht geklappt: ' + errText(error)); return; }
  $('privacy-modal').classList.add('hidden');
  await sb.auth.signOut({ scope: 'local' });
  setTimeout(() => msg('auth-msg', 'Dein Konto wurde gelöscht.', true), 300);
}
$('delete-account').onclick = deleteAccount;
$('delete-account-2').onclick = deleteAccount;


// ---------- Wochenshop ----------
// Bezahlt wird mit Gesamttomaten minus bisherige Ausgaben; der Gesamtscore im Scoreboard bleibt gleich.
const SHOP_1 = Date.parse('2026-12-16T23:00:00Z');     // erster Wochenshop: bis Mi 16.12. 24 Uhr Zürich
const SHOP_UNTIL = Date.parse('2026-12-31T23:00:00Z'); // Silvester-Shop: bis Do 31.12. 24 Uhr Zürich
const SHOP = [
  { item: 'tone_arcade', kind: 'tone', val: 'arcade', name: 'Level geschafft', desc: 'Retro-Videospiel-Klingelton', price: 30, until: SHOP_1 },
  { item: 'emoji_snowman', kind: 'emoji', val: '⛄', name: 'Schneemann', desc: 'Steht hinter deinem Namen im Scoreboard', price: 30, until: SHOP_1 },
  { item: 'emoji_disco', kind: 'emoji', val: '🪩', name: 'Diskokugel', desc: 'Funkelt hinter deinem Namen im Scoreboard', price: 30, until: SHOP_UNTIL },
];
// Emoji anzeigen. Die Diskokugel ist ein Bild, weil ältere Geräte das Emoji 🪩 nicht kennen.
function setEmoji(el, val) {
  if (val !== '🪩') { el.textContent = val; return; }
  const i = document.createElement('img');
  i.src = 'diskokugel.svg'; i.alt = 'Diskokugel'; i.className = 'disco';
  el.replaceChildren(i);
}
let shop = null;           // Antwort von shop_state()
function setShop(st) {
  shop = st;
  if (st && st.tone) {
    myTone = st.tone;
    try { localStorage.setItem('alarmTone', st.tone); } catch { /* egal */ }
  }
  renderShop();
  renderProfile();
}
async function loadShop() {
  if (!user || isGuest()) { shop = null; renderShop(); return; }
  const { data, error } = await sb.rpc('shop_state');
  if (!error) setShop(data);
}
const owns = (item) => !!shop && (shop.owned || []).includes(item);
function playBtn(tone) {
  const b = document.createElement('button');
  b.type = 'button'; b.className = 'play'; b.textContent = '▶';
  b.title = 'Probehören'; b.setAttribute('aria-label', 'Probehören');
  b.onclick = () => playAlarm(1, tone);
  return b;
}
function renderShop() {
  const box = $('shop-items');
  if (!box) return;
  const open = Date.now() < SHOP_UNTIL;
  $('shop-bal').textContent = shop ? fmtTomatoes(shop.balance) : '–';
  box.innerHTML = '';
  // nur das aktuelle Angebot; Gekauftes aus früheren Shops steht in „Mein Profil“
  SHOP.filter((it) => it.until === SHOP_UNTIL).forEach((it) => {
    const row = document.createElement('div');
    row.className = 'shop-item' + (owns(it.item) ? ' owned' : '');
    if (it.kind === 'tone') row.append(playBtn(it.val));
    else { const e = document.createElement('span'); e.className = 'shop-emoji'; setEmoji(e, it.val); row.append(e); }
    const txt = document.createElement('div'); txt.className = 'shop-txt';
    const b = document.createElement('b'); b.textContent = it.name;
    const d = document.createElement('small'); d.textContent = it.desc;
    txt.append(b, d);
    const buy = document.createElement('button');
    buy.type = 'button'; buy.className = 'shop-buy';
    if (owns(it.item)) { buy.textContent = 'Gekauft ✓'; buy.disabled = true; buy.classList.add('done'); }
    else {
      buy.textContent = `🍅 ${it.price}`;
      buy.disabled = !open || !shop;
      buy.onclick = () => buyItem(it);
    }
    row.append(txt, buy);
    box.append(row);
  });
  if (!user) msg('shop-msg', 'Melde dich an, um im Shop einzukaufen.');
  else if (isGuest()) msg('shop-msg', 'Erstelle zuerst ein Konto, um im Shop einzukaufen.');
  else if (!open) msg('shop-msg', 'Der Shop ist geschlossen.');
}
async function buyItem(it) {
  if (!shop) return;
  if (Number(shop.balance) < it.price) {
    msg('shop-msg', `Dafür brauchst du ${it.price} Tomaten. Dir fehlen noch ${fmtTomatoes(it.price - Number(shop.balance))}.`);
    return;
  }
  if (!confirm(`„${it.name}“ für ${it.price} Tomaten kaufen?\n\nDein Gesamtscore im Scoreboard bleibt gleich.`)) return;
  const { data, error } = await sb.rpc('shop_buy', { p_item: it.item });
  if (error) { msg('shop-msg', errText(error)); return; }
  setShop(data);
  msg('shop-msg', it.kind === 'tone' ? `🎉 „${it.name}“ gehört dir und ist jetzt dein Alarmton.` : `🎉 „${it.name}“ gehört dir und steht jetzt hinter deinem Namen.`, true);
  if (it.kind === 'tone') playAlarm(1, it.val);
  loadBoard();
}
function renderProfile() {
  const tb = $('pf-tones'), eb = $('pf-emojis');
  if (!tb || !shop) return;
  tb.innerHTML = '';
  const tones = ['std', ...SHOP.filter((i) => i.kind === 'tone' && owns(i.item)).map((i) => i.val)];
  tones.forEach((t) => {
    const row = document.createElement('div');
    row.className = 'shop-item' + (shop.tone === t ? ' active' : '');
    const txt = document.createElement('div'); txt.className = 'shop-txt';
    const b = document.createElement('b'); b.textContent = (TONES[t] || TONES.std).name;
    txt.append(b);
    const use = document.createElement('button');
    use.type = 'button'; use.className = 'shop-buy' + (shop.tone === t ? ' done' : ' alt');
    use.textContent = shop.tone === t ? 'Aktiv' : 'Benutzen';
    use.disabled = shop.tone === t;
    use.onclick = () => useItems(t, shop.emoji || '');
    row.append(playBtn(t), txt, use);
    tb.append(row);
  });
  eb.innerHTML = '';
  const ems = ['', ...SHOP.filter((i) => i.kind === 'emoji' && owns(i.item)).map((i) => i.val)];
  ems.forEach((e) => {
    const c = document.createElement('button');
    c.type = 'button';
    c.className = 'pf-emoji' + ((shop.emoji || '') === e ? ' active' : '');
    setEmoji(c, e || 'Keins');
    c.onclick = () => useItems(shop.tone || 'std', e);
    eb.append(c);
  });
}
async function useItems(tone, emoji) {
  const { data, error } = await sb.rpc('shop_use', { p_tone: tone, p_emoji: emoji });
  if (error) { msg('pf-msg', errText(error)); return; }
  setShop(data);
  msg('pf-msg', 'Gespeichert ✓', true);
  loadBoard();
}
function openModal(id) {
  const m = $(id);
  m.classList.remove('hidden');
  m.onclick = (e) => { if (e.target === m) m.classList.add('hidden'); };
}
$('shop-open').onclick = () => { msg('shop-msg', ''); renderShop(); openModal('shop-modal'); loadShop(); };
$('shop-close').onclick = () => $('shop-modal').classList.add('hidden');
$('profile-open').onclick = () => { msg('pf-msg', ''); renderProfile(); openModal('profile-modal'); loadShop(); };
$('profile-close').onclick = () => $('profile-modal').classList.add('hidden');

// ---------- Gast-Modus ----------
const isGuest = () => !!user?.is_anonymous;
function updateGuestUI() {
  const g = isGuest();
  $('rename').classList.toggle('hidden', g);
  $('profile-open').classList.toggle('hidden', g);
  $('signup-open').classList.toggle('hidden', !g);
  $('logout').textContent = g ? 'Gast beenden' : 'Abmelden';
  $('poll').classList.toggle('hidden', g);
  renderGroups();
  if (g) $('me').textContent = '👤 Gast';
}
function openSignup(afterTomato) {
  $('su-title').textContent = afterTomato ? '🍅 Super, deine Tomate ist verdient!' : '🍅 Konto erstellen';
  msg('su-msg', '');
  $('signup-modal').classList.remove('hidden');
  setTimeout(() => $('su-name').focus(), 50);
}
$('signup-open').onclick = () => openSignup(false);
$('su-later').onclick = () => $('signup-modal').classList.add('hidden');
$('guest').onclick = async () => {
  $('guest').disabled = true;
  msg('auth-msg', '');
  const { error } = await sb.auth.signInAnonymously();
  $('guest').disabled = false;
  if (error) msg('auth-msg', errText(error));
};
$('signup-form').onsubmit = async (e) => {
  e.preventDefault();
  const name = $('su-name').value.trim();
  const email = $('su-email').value.trim();
  const password = $('su-password').value;
  const np = nameProblem(name);
  if (np) { msg('su-msg', np); return; }
  $('su-submit').disabled = true;
  msg('su-msg', '');
  try {
    const { error: e0 } = await sb.rpc('rename_user', { p_name: name });
    if (e0) throw e0;
    const { data: d1, error: e1 } = await sb.auth.updateUser({ email });
    if (e1) throw e1;
    const { error: e2 } = await sb.auth.updateUser({ password });
    if (e2) throw e2;
    user = d1.user;
    const { data: fresh } = await sb.auth.getUser();
    if (fresh?.user) user = fresh.user;
    if (isGuest()) {
      msg('su-msg', 'Fast geschafft! Bestätige deine E-Mail, dann ist dein Konto fertig.', true);
      return;
    }
    $('signup-modal').classList.add('hidden');
    updateGuestUI();
    msg('app-msg', '✅ Konto erstellt! Deine Tomaten sind gespeichert.', true);
    loadBoard();
    loadPoll();
  } catch (err) {
    let t = errText(err);
    if (/already|registered|exists/i.test(t)) t = 'Mit dieser E-Mail gibt es schon ein Konto. Melde dich als Gast ab und dann mit deinem Konto an.';
    msg('su-msg', t);
  } finally {
    $('su-submit').disabled = false;
  }
};

// Abstimmung: Teams ja/nein
async function loadPoll() {
  const { data, error } = await sb.rpc('poll_state');
  if (error || !data) return;
  document.querySelectorAll('#poll button').forEach((b) => {
    b.classList.toggle('active', data.mine !== null && String(Number(data.mine)) === b.dataset.v);
    b.disabled = data.closed;
  });
  $('poll-result').textContent = data.mine !== null || data.closed
    ? `${data.yes} Ja · ${data.no} Nein` + (data.closed ? ' · Abstimmung beendet' : '')
    : 'Stimm ab, dann siehst du das Ergebnis.';
}
document.querySelectorAll('#poll button').forEach((b) => (b.onclick = async () => {
  const { error } = await sb.rpc('poll_vote', { p_yes: b.dataset.v === '1' });
  if (error) { $('poll-result').textContent = '⚠️ ' + error.message; return; }
  loadPoll();
}));

$('fb-send').onclick = async () => {
  const text = $('fb-text').value.trim();
  if (!text) return;
  $('fb-send').disabled = true;
  const { error } = await sb.rpc('send_feedback', { p_text: text });
  $('fb-send').disabled = false;
  if (error) { $('fb-msg').textContent = '⚠️ ' + error.message; return; }
  $('fb-text').value = '';
  $('fb-msg').textContent = '✅ Danke! Dein Feedback ist angekommen.';
};

$('rename').onclick = async () => {
  const cur = ($('me').textContent || '').split(' · ')[0];
  const name = prompt('Neuer Name (2–20 Zeichen):', cur);
  if (name === null || name.trim() === cur) return;
  const np = nameProblem(name.trim());
  if (np) { alert(np); return; }
  const { error } = await sb.rpc('rename_user', { p_name: name });
  if (error) { alert(error.message); return; }
  loadBoard();
};

sb.auth.onAuthStateChange((_event, session) => {
  const newUser = session?.user ?? null;
  if (newUser?.id === user?.id) { user = newUser || user; if (user) updateGuestUI(); return; }
  user = newUser;
  if (user) {
    show('app');
    updateGuestUI();
    setTimeout(refreshAll, 0); // ausserhalb des Auth-Callbacks laden
  } else {
    show('auth');
    clearInterval(ticker);
    clearInterval(partyPoll);
    party = null;
    messagesLoaded = false;
    $('messages').innerHTML = '';
    state = null;
  }
});

// ---------- Persönliche Nachrichten ----------
async function loadMessages() {
  const box = $('messages');
  const { data, error } = await sb.rpc('my_messages');
  if (error || !data) return;
  box.innerHTML = '';
  data.forEach((m) => {
    const card = document.createElement('section');
    card.className = 'card note';
    const h = document.createElement('h2'); h.textContent = '✉️ Nachricht für dich';
    const p = document.createElement('p'); p.className = 'note-text'; p.textContent = m.text;
    const ta = document.createElement('textarea'); ta.rows = 2; ta.maxLength = 900; ta.placeholder = 'Antworten …';
    const send = document.createElement('button'); send.className = 'primary'; send.textContent = 'Antwort senden';
    const close = document.createElement('button'); close.className = 'link'; close.textContent = 'Schliessen';
    const info = document.createElement('span'); info.className = 'note-msg';
    const row = document.createElement('div'); row.className = 'note-actions';
    row.append(send, close, info);
    card.append(h, p, ta, row);
    box.append(card);
    send.onclick = async () => {
      const text = ta.value.trim();
      if (!text) { ta.focus(); return; }
      send.disabled = true;
      const { error: e } = await sb.rpc('send_feedback', { p_text: `↩️ Antwort auf Nachricht: ${text}` });
      if (e) { send.disabled = false; info.textContent = '⚠️ ' + e.message; return; }
      await sb.rpc('dismiss_message', { p_id: m.id });
      card.innerHTML = '';
      const ok = document.createElement('p'); ok.className = 'note-text'; ok.textContent = '✅ Danke! Deine Antwort ist angekommen.';
      card.append(ok);
      setTimeout(() => card.remove(), 4000);
    };
    close.onclick = async () => { await sb.rpc('dismiss_message', { p_id: m.id }); card.remove(); };
  });
}

// ---------- Party: zusammen lernen ----------
function renderParty(data) {
  party = data.code || null;
  $('party-out').classList.toggle('hidden', !!party);
  $('party-in').classList.toggle('hidden', !party);
  const ul = $('party-members');
  ul.innerHTML = '';
  if (party) {
    $('party-name').textContent = party;
    (data.members || []).forEach((m) => {
      const li = document.createElement('li');
      if (m.away) li.classList.add('away');
      const n = document.createElement('span');
      n.textContent = m.username + (m.me ? ' (du)' : '');
      const s = document.createElement('span');
      const mins = m.ends_at ? Math.max(1, Math.ceil((new Date(m.ends_at).getTime() - now()) / 60000)) : 0;
      s.textContent = m.away ? '💤 nicht da' : m.phase === 'focus' ? `🍅 ${mins} Min` : m.phase === 'pause' ? `☕ ${mins} Min` : '✅ bereit';
      li.append(n, s);
      ul.append(li);
    });
  }
  // Wenn jemand anderes für alle gestartet hat: eigenen Timer übernehmen
  const st = data.state;
  if (st && state && new Date(st.server_now) >= new Date(state.server_now)
      && (st.running?.id ?? null) !== (state.running?.id ?? null)) {
    const startedByOther = st.running && !state.running;
    applyState(st);
    loadBoard();
    if (startedByOther) {
      msg('app-msg', 'Die Party hat eine Session gestartet. Los geht’s! 🍅', true);
      notify('👥 Party-Session gestartet', 'Deine Session läuft jetzt.', true);
    }
  }
  clearInterval(partyPoll);
  if (party) partyPoll = setInterval(loadParty, 10000); // alle 10 s, nur solange man in einer Party ist
  render();
}
async function loadParty() {
  if (!user) return;
  const { data, error } = await sb.rpc('party_state');
  if (!error && data) renderParty(data);
}
async function partyAction(name, args) {
  unlockAudio();
  msg('party-msg', '');
  const { data, error } = await sb.rpc(name, args);
  if (error) { msg('party-msg', error.message); return; }
  if (name === 'party_leave') { renderParty({ code: null }); return; }
  renderParty(data);
}
$('party-create').onclick = () => partyAction('party_create');
$('party-join').onclick = () => {
  const code = $('party-code').value.trim();
  if (code) partyAction('party_join', { p_code: code });
};
$('party-code').onkeydown = (e) => { if (e.key === 'Enter') $('party-join').click(); };
$('party-leave').onclick = () => partyAction('party_leave');

// ---------- Wochenstatistik ----------
let weekOffset = 0;
const fmtDur = (min) => {
  if (!min) return '';
  const h = Math.floor(min / 60), m = min % 60;
  return h ? `${h} h${m ? ' ' + m : ''}` : `${m} Min`;
};
async function loadWeek() {
  if (!user) return;
  const monday = new Date();
  monday.setHours(0, 0, 0, 0);
  monday.setDate(monday.getDate() - ((monday.getDay() + 6) % 7) + weekOffset * 7);
  const next = new Date(monday); next.setDate(monday.getDate() + 7);
  const { data, error } = await sb.from('sessions')
    .select('focus_minutes, ended_at, tomatoes_awarded')
    .eq('user_id', user.id).eq('status', 'done')
    .gte('ended_at', monday.toISOString()).lt('ended_at', next.toISOString());
  if (error) return;
  const mins = [0, 0, 0, 0, 0, 0, 0], tom = [0, 0, 0, 0, 0, 0, 0];
  data.forEach((s) => {
    const d = (new Date(s.ended_at).getDay() + 6) % 7;
    mins[d] += s.focus_minutes; tom[d] += Number(s.tomatoes_awarded);
  });
  const max = Math.max(1, ...tom);
  const days = ['Mo', 'Di', 'Mi', 'Do', 'Fr', 'Sa', 'So'];
  const todayIdx = weekOffset === 0 ? (new Date().getDay() + 6) % 7 : -1;
  const bars = $('wk-bars');
  bars.innerHTML = '';
  days.forEach((name, i) => {
    const b = document.createElement('div');
    b.className = 'bar' + (tom[i] ? '' : ' zero') + (i === todayIdx ? ' today' : '');
    const day = new Date(monday); day.setDate(monday.getDate() + i);
    b.title = `${name} ${day.getDate()}.${day.getMonth() + 1}.: ${fmtDur(mins[i]) || '0 Min'} gelernt, ${fmtTomatoes(tom[i])}`;
    const v = document.createElement('div'); v.className = 'val'; v.textContent = tom[i] ? fmtTomatoes(tom[i]) : '';
    const f = document.createElement('div'); f.className = 'fill'; f.style.height = `${(tom[i] / max) * 120}px`;
    const l = document.createElement('div'); l.className = 'day'; l.textContent = name;
    b.append(v, f, l);
    bars.append(b);
  });
  const last = new Date(next); last.setDate(next.getDate() - 1);
  $('wk-label').textContent = weekOffset === 0 ? 'Diese Woche' : weekOffset === -1 ? 'Letzte Woche'
    : `${monday.getDate()}.${monday.getMonth() + 1}. – ${last.getDate()}.${last.getMonth() + 1}.`;
  $('wk-next').disabled = weekOffset >= 0;
  const totalMin = mins.reduce((a, b) => a + b, 0), totalTom = tom.reduce((a, b) => a + b, 0);
  $('wk-total').textContent = totalMin || totalTom
    ? `Gesamt: ${fmtTomatoes(totalTom)} · ${fmtDur(totalMin) || '0 Min'} gelernt`
    : 'In dieser Woche noch keine fertige Session.';
}
$('wk-prev').onclick = () => { weekOffset -= 1; loadWeek(); };
$('wk-next').onclick = () => { if (weekOffset < 0) { weekOffset += 1; loadWeek(); } };

// ---------- Scoreboard ----------
// Name im Scoreboard (Namensrahmen am 11.12. wieder entfernt)
// Flamme 🔥 (on fire): mind. 4 Tomaten an jedem der letzten 3 Tage (RPC fire_streaks), Zahl = Tage in Folge
let fire = {};
let emojis = {};           // Emoji aus dem Wochenshop hinter dem Namen (RPC name_emojis)
function framedName(username, total, id) {
  const s = document.createElement('span');
  s.className = 'uname';
  s.textContent = username;
  if (emojis[id]) {
    const e = document.createElement('span');
    e.className = 'nemoji';
    setEmoji(e, emojis[id]);
    e.title = 'Aus dem Shop';
    s.append(' ', e);
  }
  const days = fire[id];
  if (!days) return s;
  const w = document.createElement('span');
  w.className = 'onfire';
  const f = document.createElement('span');
  f.className = 'flame';
  f.textContent = `🔥${days}`;
  f.title = `On fire: ${days} Tage in Folge mit mindestens 4 Tomaten`;
  w.append(s, f);
  return w;
}

// Live-Zähler oben: gemeinsam gelernte Stunden seit dem Start (50/10 = 1 h, 25/5 = 0,5 h)
async function loadHours() {
  const { data, error } = await sb.rpc('total_hours');
  if (error || data == null) return;
  const el = $('hours-total');
  const target = Math.floor(Number(data));
  const start = Number(el.dataset.v || 0);
  el.dataset.v = String(target);
  el.classList.remove('hidden');
  const t0 = performance.now();
  const dur = start ? 800 : 1500;
  const step = (t) => {
    const k = Math.min(1, (t - t0) / dur);
    const v = Math.round(start + (target - start) * (1 - Math.pow(1 - k, 3)));
    el.innerHTML = `⏱️ Gesamte Lernzeit von allen: <b>${v.toLocaleString('de-CH')} h</b>`;
    if (k < 1) requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
}

// ---------- Lerngruppen: eigenes Scoreboard nur mit den Mitgliedern ----------
function curGroup() { return groups.find((g) => String(g.id) === localStorage.getItem('boardGroup')) || null; }
function renderGroups() {
  const bar = $('groups-bar');
  bar.innerHTML = '';
  const show = !!user && !isGuest();
  bar.classList.toggle('hidden', !show);
  const g = show ? curGroup() : null;
  const mk = (label, active, onclick, cls = '') => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = (active ? 'active ' : '') + cls;
    b.textContent = label;
    b.onclick = onclick;
    bar.append(b);
  };
  if (show) {
    mk('🌍 Alle', !g, () => { localStorage.removeItem('boardGroup'); renderGroups(); loadBoard(); });
    groups.forEach((x) => mk('👥 ' + x.name, g?.id === x.id, () => {
      localStorage.setItem('boardGroup', String(x.id)); renderGroups(); loadBoard();
    }));
    mk(groups.length ? '＋' : '＋ Lerngruppe', false, openGroupModal, 'add');
    bar.lastChild.title = 'Lerngruppe gründen oder beitreten';
  }
  $('group-info').classList.toggle('hidden', !g);
  $('prize').classList.toggle('hidden', !!g);
  if (g) {
    $('gi-name').textContent = g.name;
    const since = g.created_at ? new Date(g.created_at).toLocaleDateString('de-CH', { timeZone: 'Europe/Zurich' }) : '';
    $('gi-count').textContent = (g.members === 1 ? '1 Mitglied' : `${g.members} Mitglieder`)
      + (since ? ` · Tomaten seit Gründung am ${since}` : '');
    $('gi-code').textContent = g.code;
  }
}
async function loadGroups() {
  if (!user || isGuest()) { groups = []; renderGroups(); return; }
  const { data, error } = await sb.rpc('my_groups');
  if (error) return;
  groups = data || [];
  renderGroups();
  // Beim Laden kam das Scoreboard evtl. vor der Gruppenliste: dann für die gewählte Gruppe neu laden
  if ((curGroup()?.id ?? null) !== boardGroupShown) loadBoard();
}
function openGroupModal() {
  msg('group-msg', '');
  $('group-name').value = '';
  $('group-code').value = '';
  openModal('group-modal');
}
async function groupAction(name, args) {
  msg('group-msg', '');
  const { data, error } = await sb.rpc(name, args);
  if (error) { msg('group-msg', errText(error)); return; }
  localStorage.setItem('boardGroup', String(data));
  await loadGroups();
  loadBoard();
  $('group-modal').classList.add('hidden');
}
$('group-close').onclick = () => $('group-modal').classList.add('hidden');
$('group-create').onclick = () => {
  const n = $('group-name').value.trim();
  if (n.length < 2) { msg('group-msg', 'Gib der Gruppe einen Namen (mind. 2 Zeichen).'); return; }
  groupAction('group_create', { p_name: n });
};
$('group-name').onkeydown = (e) => { if (e.key === 'Enter') $('group-create').click(); };
$('group-join').onclick = () => {
  const c = $('group-code').value.trim();
  if (c) groupAction('group_join', { p_code: c });
};
$('group-code').onkeydown = (e) => { if (e.key === 'Enter') $('group-join').click(); };
$('gi-copy').onclick = async () => {
  const g = curGroup();
  if (!g) return;
  try { await navigator.clipboard.writeText(g.code); $('gi-copy').textContent = 'Kopiert ✓'; }
  catch { prompt('Code zum Kopieren:', g.code); }
  setTimeout(() => { $('gi-copy').textContent = 'Code kopieren'; }, 2000);
};
$('gi-leave').onclick = async () => {
  const g = curGroup();
  if (!g || !confirm(`Lerngruppe „${g.name}“ verlassen? Mit dem Code kannst du später wieder beitreten.`)) return;
  const { error } = await sb.rpc('group_leave', { p_group: g.id });
  if (error) { alert(errText(error)); return; }
  localStorage.removeItem('boardGroup');
  await loadGroups();
  loadBoard();
};

async function loadBoard() {
  loadHours();
  const period = localStorage.getItem('boardPeriod') || 'all';
  const grp = user && !isGuest() ? curGroup() : null;
  boardGroupShown = grp?.id ?? null;
  const seq = ++boardSeq; // nur die zuletzt gestartete Abfrage darf das Scoreboard zeichnen
  const [{ data, error }, fs, em] = await Promise.all([
    grp ? sb.rpc('group_scoreboard', { p_group: grp.id, p_period: period })
        : sb.rpc('scoreboard', { p_period: period }),
    sb.rpc('fire_streaks'),
    sb.rpc('name_emojis'),
  ]);
  if (seq !== boardSeq) return;
  if (error) {
    if (grp) { localStorage.removeItem('boardGroup'); loadGroups().then(loadBoard); } // nicht mehr in der Gruppe
    return;
  }
  fire = {};
  (fs.data || []).forEach((f) => { fire[f.id] = f.days; });
  emojis = {};
  (em.data || []).forEach((e) => { emojis[e.id] = e.emoji; });
  // Wer gerade lernt oder Pause macht
  const status = {};
  const fr = await sb.rpc('active_focusers');
  if (seq !== boardSeq) return;
  (fr.data || []).forEach((f) => { status[f.username] = f; });
  // kleine Anzeige: wie viele lernen / machen Pause
  const inBoard = new Set(data.map((p) => p.username));
  const act = (fr.data || []).filter((f) => !grp || inBoard.has(f.username));
  const nFocus = act.filter((f) => f.phase !== 'pause').length;
  const nPause = act.length - nFocus;
  const parts = [];
  if (nFocus) parts.push(`🍅 ${nFocus} ${nFocus === 1 ? 'lernt' : 'lernen'} gerade`);
  if (nPause) parts.push(`☕ ${nPause} in der Pause`);
  $('activity').textContent = parts.join(' · ');
  $('activity').classList.toggle('hidden', parts.length === 0);
  const badge = (username) => {
    const f = status[username];
    if (!f) return null;
    const pause = f.phase === 'pause';
    const mins = Math.max(1, Math.ceil((new Date(f.ends_at).getTime() - now()) / 60000));
    const b = document.createElement('span');
    b.className = 'status' + (pause ? ' pause' : '');
    b.textContent = `${pause ? '☕' : '🍅'} ${mins} Min`;
    b.title = pause ? `Pause, noch ${mins} Min` : `Lernt gerade, noch ${mins} Min`;
    return b;
  };
  const board = $('board');
  board.innerHTML = '';
  // Podest für die Top 3 (Reihenfolge links→rechts: 2., 1., 3.)
  const podium = $('podium');
  podium.innerHTML = '';
  const medals = ['🥇', '🥈', '🥉'];
  const places = ['gold', 'silver', 'bronze'];
  [1, 0, 2].forEach((i) => {
    const p = data[i];
    const col = document.createElement('div');
    col.className = `step ${places[i]}` + (p ? '' : ' empty') + (p && p.id === user?.id ? ' me' : '');
    const who = document.createElement('div');
    who.className = 'who';
    const medal = document.createElement('div');
    medal.className = 'medal';
    medal.textContent = p ? (i === 0 ? '👑' : medals[i]) : '';
    const name = document.createElement('div');
    name.className = 'pname';
    if (p) name.append(framedName(p.username, p.total, p.id)); else name.textContent = '–';
    const pb = p && badge(p.username);
    const score = document.createElement('div');
    score.className = 'pscore';
    score.textContent = p ? fmtTomatoes(p.tomatoes) : '';
    who.append(medal, name, score);
    if (pb) who.append(pb);
    const block = document.createElement('div');
    block.className = 'block';
    const rank = document.createElement('div');
    rank.className = 'prank';
    rank.textContent = String(i + 1);
    block.append(rank);
    col.append(who, block);
    podium.append(col);
  });
  const TOP = 10; // nur die Top 10 anzeigen, eigener Rang darunter
  const meIdx = data.findIndex((p) => p.id === user?.id);
  // eigener Rang: "Platz 7 von 34"
  if (meIdx >= 0) $('myrank').innerHTML = `Dein Rang: <b>Platz ${meIdx + 1}</b> von ${data.length}`;
  $('myrank').classList.toggle('hidden', meIdx < 0);
  data.forEach((p, i) => {
    if (p.id === user?.id) {
      $('me').textContent = '';
      $('me').append(framedName(p.username, p.total, p.id), ` · ${fmtTomatoes(p.total)}`);
    }
    if (i < 3) return; // die ersten drei stehen auf dem Podest
    if (i >= TOP && i !== meIdx) return;
    if (i >= TOP && i === meIdx) {
      const gap = document.createElement('li');
      gap.className = 'gap';
      gap.textContent = '···';
      board.append(gap);
    }
    const li = document.createElement('li');
    if (p.id === user?.id) li.classList.add('me');
    const name = document.createElement('span');
    const rank = document.createElement('span');
    rank.className = 'rank';
    rank.textContent = `${i + 1}.`;
    name.append(rank, framedName(p.username, p.total, p.id));
    const lb = badge(p.username);
    if (lb) name.append(lb);
    const score = document.createElement('span');
    score.className = 'score';
    score.textContent = fmtTomatoes(p.tomatoes);
    li.append(name, score);
    board.append(li);
  });
}

// ---------- Timer ----------
function applyState(s) {
  state = s;
  clockOffset = new Date(s.server_now).getTime() - Date.now();
  if (s.running) {
    const v = s.running.focus_minutes === 50 ? '50' : '25';
    document.querySelector(`input[name=mode][value="${v}"]`).checked = true;
  }
  scheduleAlarm();
  render();
}

async function rpc(name, args) {
  const { data, error } = await sb.rpc(name, args);
  if (error) throw error;
  return data;
}

async function refreshAll() {
  try { applyState(await rpc('get_state')); } catch (e) { msg('app-msg', errText(e)); }
  loadBoard();
  loadPoll();
  loadParty();
  loadGroups();
  loadWeek();
  loadShop();
  if (!messagesLoaded) { messagesLoaded = true; loadMessages(); }
  clearInterval(ticker);
  ticker = setInterval(render, 500);
}

function render() {
  if (!state) return;
  const ring = $('ring');
  const run = state.running;
  const breakUntil = state.break_until ? new Date(state.break_until).getTime() : 0;
  let phase, remaining, total, isBreak = false;

  if (run) {
    const start = new Date(run.started_at).getTime();
    total = run.focus_minutes * 60000;
    remaining = start + total - now();
    phase = 'Fokus';
    if (remaining <= 0) finish();
  } else if (breakUntil > now() && !state.break_ended) {
    remaining = breakUntil - now();
    total = (state.break_minutes || 5) * 60000;
    phase = 'Pause ☕';
    isBreak = true;
  } else {
    total = selectedMode() * 60000;
    remaining = total;
    phase = 'Bereit';
  }

  $('phase').textContent = phase;
  $('time').textContent = fmt(remaining);
  ring.classList.toggle('break', isBreak);
  ring.style.strokeDashoffset = String(RING * (1 - Math.max(0, remaining) / total));
  if (!(document.hidden && blinker)) document.title = run || isBreak ? `${fmt(remaining)} · ${phase} · Pomodoro` : 'Pomodoro · Liun et al.';

  const busy = !!run || isBreak;
  const locked = !busy && breakUntil > now(); // Pause beendet, aber Pause-Regel läuft noch
  const hhmm = new Date(breakUntil - clockOffset).toLocaleTimeString('de-CH', { hour: '2-digit', minute: '2-digit' });
  $('start').disabled = busy || locked;
  $('start').textContent = run ? 'Läuft …' : isBreak ? 'Pause – bald geht’s weiter'
    : locked ? `Nächste Session ab ${hhmm}` : party ? 'Pomodoro für alle starten' : 'Pomodoro starten';
  $('abort').classList.toggle('hidden', !run);
  $('end-break').classList.toggle('hidden', !isBreak);
  $('break-tip').classList.toggle('hidden', !isBreak);
  // Nach der Pause die alte Meldung „Jetzt Pause“ ersetzen
  if (!busy && $('app-msg').textContent.includes('Jetzt Pause')) msg('app-msg', 'Pause vorbei! Bereit für die nächste Runde.', true);
  $('mode-picker').classList.toggle('locked', isBreak); // während der Session darf man wechseln
}

async function finish() {
  if (completing) return;
  completing = true;
  try {
    const res = await rpc('complete_session');
    playAlarm(2);
    notify('🍅 Fertig!', `Du hast ${fmtTomatoes(res.awarded)} verdient. Zeit für eine Pause.`);
    msg('app-msg', `Super! Du hast ${fmtTomatoes(res.awarded)} verdient. Jetzt Pause.`, true);
    if (isGuest()) openSignup(true);
    applyState(res.state);
    loadBoard();
    loadWeek();
  } catch (e) {
    // z.B. Uhr minimal ungenau: kurz warten und neu versuchen
    setTimeout(async () => {
      try { applyState(await rpc('get_state')); } catch { /* egal */ }
    }, 3000);
  } finally {
    setTimeout(() => { completing = false; }, 3000);
  }
}

$('start').onclick = async () => {
  msg('app-msg', '');
  unlockAudio();
  if ('Notification' in window && Notification.permission === 'default') {
    Notification.requestPermission().then(updateNotifyHint);
  }
  $('start').disabled = true;
  try {
    if (party) {
      const res = await rpc('party_start', { p_mode: selectedMode() });
      applyState(res.state);
      let t = res.started.length ? `Gestartet für: ${res.started.join(', ')}.` : 'Niemand war bereit.';
      if (res.skipped.length) t += ` Nicht gestartet (läuft schon, Pause oder nicht da): ${res.skipped.join(', ')}.`;
      msg('app-msg', t, res.started.length > 0);
      loadParty();
    } else {
      applyState(await rpc('start_session', { p_mode: selectedMode() }));
    }
    loadBoard();
  }
  catch (e) { msg('app-msg', errText(e)); $('start').disabled = false; }
};

$('end-break').onclick = async () => {
  if (!confirm('Lernsession beenden? Deine Tomate bleibt, der Pausen-Timer stoppt und es klingelt nicht mehr. Eine neue Session kannst du erst nach der normalen Pausenzeit starten.')) return;
  try { applyState(await rpc('end_break')); msg('app-msg', 'Lernsession beendet. Gut gemacht! 🍅', true); loadBoard(); loadParty(); }
  catch (e) { msg('app-msg', errText(e)); }
};

$('abort').onclick = async () => {
  if (!confirm('Session wirklich abbrechen? Du bekommst dafür keine Tomate.')) return;
  try { applyState(await rpc('abort_session')); msg('app-msg', 'Session abgebrochen.'); loadBoard(); }
  catch (e) { msg('app-msg', errText(e)); }
};

// Modus wechseln: vor dem Start nur Anzeige, während der Session auf dem Server umstellen (Zeit bleibt)
document.querySelectorAll('input[name=mode]').forEach((r) => (r.onchange = async () => {
  if (state && state.running) {
    const mode = selectedMode();
    try {
      applyState(await rpc('switch_session', { p_mode: mode }));
      msg('app-msg', mode === 50 ? 'Auf 50/10 gewechselt, deine Zeit läuft weiter.' : 'Auf 25/5 gewechselt, deine Zeit läuft weiter.', true);
      loadBoard();
    } catch (e) {
      msg('app-msg', errText(e));
      applyState(await rpc('get_state')); // Auswahl zurücksetzen
    }
  } else {
    render();
  }
}));

// Scoreboard alle 30 Sekunden aktualisieren
// Scoreboard nur nachladen, wenn die Seite sichtbar ist (spart Datenmenge)
setInterval(() => { if (user && !document.hidden) { loadBoard(); } }, 60000);
// Wenn man zum Tab zurückkehrt: Zustand neu laden
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && user) refreshAll();
});

// ---------- Neue Version automatisch laden ----------
// Alle 30 Minuten (nur bei sichtbarer Seite) und beim Zurückkehren zum Tab wird geprüft,
// ob auf Vercel neue Dateien liegen (ETag von index.html, app.js, style.css).
// Neu geladen wird erst, wenn weder Fokus- noch Pausenzeit läuft und niemand gerade tippt.
// Nichts hochzählen nötig: jede neue Version ändert die ETags von selbst.
const VERSION_FILES = ['/', '/app.js', '/style.css'];
let versionBase = null;
let updateReady = false;
let lastVersionCheck = 0;
async function versionStamp() {
  try {
    const tags = await Promise.all(VERSION_FILES.map(async (p) => {
      const r = await fetch(p, { method: 'HEAD', cache: 'no-store' });
      return r.ok ? (r.headers.get('etag') || '') : '';
    }));
    return tags.includes('') ? null : tags.join('|');
  } catch (e) { return null; }
}
function canReloadNow() {
  if (completing) return false;
  if (state) {
    if (state.running) return false;
    const bu = state.break_until ? new Date(state.break_until).getTime() : 0;
    if (bu > now() && !state.break_ended) return false;
  }
  const el = document.activeElement;
  if (el && (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT') && el.value) return false;
  return true;
}
async function checkVersion() {
  if (updateReady || Date.now() - lastVersionCheck < 60000) return;
  lastVersionCheck = Date.now();
  const stamp = await versionStamp();
  if (!stamp) return;
  if (!versionBase) { versionBase = stamp; return; }
  if (stamp !== versionBase) updateReady = true;
}
versionStamp().then((s) => { versionBase = s; lastVersionCheck = Date.now(); });
setInterval(() => { if (!document.hidden) checkVersion(); }, 30 * 60000);
document.addEventListener('visibilitychange', () => { if (!document.hidden) checkVersion(); });
setInterval(() => { if (updateReady && canReloadNow()) location.reload(); }, 5000);


// Benachrichtigungen einschalten / Ton testen
$('notify-btn').onclick = async () => {
  unlockAudio();
  if ('Notification' in window) await Notification.requestPermission();
  updateNotifyHint();
  if (Notification.permission === 'granted') notify('🍅 Test', 'So sieht die Benachrichtigung aus.');
};
$('test-sound').onclick = () => playAlarm(1);

// Scoreboard-Zeitraum: Heute / Woche / Gesamt
function markPeriod() {
  const cur = localStorage.getItem('boardPeriod') || 'all';
  document.querySelectorAll('#period button').forEach((b) => b.classList.toggle('active', b.dataset.p === cur));
}
document.querySelectorAll('#period button').forEach((b) => (b.onclick = () => {
  localStorage.setItem('boardPeriod', b.dataset.p);
  markPeriod();
  loadBoard();
}));
markPeriod();
updateNotifyHint();

// Start
const { data: { session } } = await sb.auth.getSession();
loadHours();
if (!session) show('auth');
