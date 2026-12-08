import { createClient } from 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/+esm';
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
}
function msg(id, text, ok = false) {
  $(id).textContent = text || '';
  $(id).classList.toggle('ok', ok);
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
function playAlarm(rounds = 2) {
  try {
    unlockAudio();
    const ctx = audioCtx;
    for (let r = 0; r < rounds; r++) {
      [0, 0.3, 0.6].forEach((t) => {
        const at = ctx.currentTime + r * 1.5 + t;
        const o = ctx.createOscillator(); const g = ctx.createGain();
        o.frequency.value = 880; o.connect(g); g.connect(ctx.destination);
        g.gain.setValueAtTime(0.3, at);
        g.gain.exponentialRampToValueAtTime(0.001, at + 0.25);
        o.start(at); o.stop(at + 0.25);
      });
    }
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
    if (wait > 0) {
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
    if (/Database error saving new user/i.test(t)) t = 'Dieser Name ist schon vergeben. Bitte wähle einen anderen.';
    else if (/Invalid login credentials/i.test(t)) t = 'E-Mail oder Passwort falsch.';
    else if (/already registered/i.test(t)) t = 'Mit dieser E-Mail gibt es schon ein Konto.';
    msg('auth-msg', t);
  } finally {
    $('auth-submit').disabled = false;
  }
};

$('logout').onclick = () => sb.auth.signOut();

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
  const { error } = await sb.rpc('rename_user', { p_name: name });
  if (error) { alert(error.message); return; }
  loadBoard();
};

sb.auth.onAuthStateChange((_event, session) => {
  const newUser = session?.user ?? null;
  if (newUser?.id === user?.id) return;
  user = newUser;
  if (user) {
    show('app');
    setTimeout(refreshAll, 0); // ausserhalb des Auth-Callbacks laden
  } else {
    show('auth');
    clearInterval(ticker);
    state = null;
  }
});

// ---------- Scoreboard ----------
async function loadBoard() {
  const period = localStorage.getItem('boardPeriod') || 'all';
  const { data, error } = await sb.rpc('scoreboard', { p_period: period });
  if (error) return;
  // Wer gerade lernt oder Pause macht
  const status = {};
  const fr = await sb.rpc('active_focusers');
  (fr.data || []).forEach((f) => { status[f.username] = f; });
  // kleine Anzeige: wie viele lernen / machen Pause
  const act = fr.data || [];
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
    name.textContent = p ? p.username : '–';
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
  data.forEach((p, i) => {
    if (p.id === user?.id) $('me').textContent = `${p.username} · ${fmtTomatoes(p.total)}`;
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
    name.append(rank, document.createTextNode(p.username));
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
  } else if (breakUntil > now()) {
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
  if (!(document.hidden && blinker)) document.title = run || isBreak ? `${fmt(remaining)} · ${phase} · Pomodoro` : 'Pomodoro · by UZH Psychology Students';

  const busy = !!run || isBreak;
  $('start').disabled = busy;
  $('start').textContent = run ? 'Läuft …' : isBreak ? 'Pause – bald geht’s weiter' : 'Pomodoro starten';
  $('abort').classList.toggle('hidden', !run);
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
    applyState(res.state);
    loadBoard();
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
  try { applyState(await rpc('start_session', { p_mode: selectedMode() })); loadBoard(); }
  catch (e) { msg('app-msg', errText(e)); $('start').disabled = false; }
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
if (!session) show('auth');
