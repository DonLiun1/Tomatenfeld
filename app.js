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
function beep() {
  try {
    const ctx = new (window.AudioContext || window.webkitAudioContext)();
    [0, 0.35, 0.7].forEach((t) => {
      const o = ctx.createOscillator(); const g = ctx.createGain();
      o.frequency.value = 880; o.connect(g); g.connect(ctx.destination);
      g.gain.setValueAtTime(0.25, ctx.currentTime + t);
      g.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + t + 0.3);
      o.start(ctx.currentTime + t); o.stop(ctx.currentTime + t + 0.3);
    });
  } catch { /* kein Ton möglich */ }
  if ('Notification' in window && Notification.permission === 'granted') {
    new Notification('🍅 Fertig!', { body: 'Zeit für eine Pause.' });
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
  const { data, error } = await sb.from('profiles')
    .select('id, username, tomatoes')
    .order('tomatoes', { ascending: false })
    .order('username');
  if (error) return;
  const board = $('board');
  board.innerHTML = '';
  data.forEach((p, i) => {
    const li = document.createElement('li');
    if (p.id === user?.id) { li.classList.add('me'); $('me').textContent = `${p.username} · ${fmtTomatoes(p.tomatoes)}`; }
    const name = document.createElement('span');
    const rank = document.createElement('span');
    rank.className = 'rank';
    rank.textContent = `${i + 1}.`;
    name.append(rank, document.createTextNode(p.username));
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
  document.title = run || isBreak ? `${fmt(remaining)} · ${phase} · Tomatenfeld` : 'Tomatenfeld · Pomodoro mit Freunden';

  const busy = !!run || isBreak;
  $('start').disabled = busy;
  $('start').textContent = run ? 'Läuft …' : isBreak ? 'Pause – bald geht’s weiter' : 'Pomodoro starten';
  $('abort').classList.toggle('hidden', !run);
  $('mode-picker').classList.toggle('locked', busy);
}

async function finish() {
  if (completing) return;
  completing = true;
  try {
    const res = await rpc('complete_session');
    beep();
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
  if ('Notification' in window && Notification.permission === 'default') Notification.requestPermission();
  $('start').disabled = true;
  try { applyState(await rpc('start_session', { p_mode: selectedMode() })); }
  catch (e) { msg('app-msg', errText(e)); $('start').disabled = false; }
};

$('abort').onclick = async () => {
  if (!confirm('Session wirklich abbrechen? Du bekommst dafür keine Tomate.')) return;
  try { applyState(await rpc('abort_session')); msg('app-msg', 'Session abgebrochen.'); }
  catch (e) { msg('app-msg', errText(e)); }
};

document.querySelectorAll('input[name=mode]').forEach((r) => (r.onchange = render));

// Scoreboard alle 30 Sekunden aktualisieren
setInterval(() => { if (user) loadBoard(); }, 30000);
// Wenn man zum Tab zurückkehrt: Zustand neu laden
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && user) refreshAll();
});

// Start
const { data: { session } } = await sb.auth.getSession();
if (!session) show('auth');
