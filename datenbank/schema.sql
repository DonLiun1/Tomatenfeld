-- =====================================================================
-- Pomodoro-Tomaten: Datenbank einrichten
-- Vollständiger Stand der Live-Datenbank, abgeglichen am 22.12.2026.
-- Nur für eine NEUE, leere Datenbank. Auf der bestehenden Datenbank ist alles
-- schon eingerichtet: dort nur einzelne Änderungen ausführen, nicht diese Datei.
-- Manche Funktionen stehen mehrmals drin, es gilt immer die letzte Fassung.
-- =====================================================================

-- Profile: ein Eintrag pro registrierter Person (Name + Tomaten)
create table if not exists public.profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  username text not null unique check (char_length(username) between 2 and 20),
  tomatoes numeric(10,1) not null default 0,
  created_at timestamptz not null default now()
);

-- Sessions: jede gestartete Lern-Session
create table if not exists public.sessions (
  id bigint generated always as identity primary key,
  user_id uuid not null references auth.users(id) on delete cascade,
  focus_minutes int not null,
  break_minutes int not null,
  started_at timestamptz not null default now(),
  status text not null default 'running' check (status in ('running','done','aborted')),
  ended_at timestamptz,
  tomatoes_awarded numeric(3,1) not null default 0
);
create index if not exists sessions_user_idx on public.sessions(user_id, started_at desc);

-- Sicherheit: Niemand darf direkt in die Tabellen schreiben.
-- Tomaten gibt es nur über die Funktionen weiter unten, die die Zeit prüfen.
alter table public.profiles enable row level security;
alter table public.sessions enable row level security;

-- Rechte ausdrücklich setzen (funktioniert egal, wie die Häkchen beim
-- Erstellen des Supabase-Projekts gesetzt wurden): nur lesen, nie schreiben.
grant usage on schema public to anon, authenticated;
revoke all on public.profiles, public.sessions from anon, authenticated;
grant select on public.profiles, public.sessions to authenticated;

drop policy if exists "Scoreboard lesen" on public.profiles;
create policy "Scoreboard lesen" on public.profiles
  for select to authenticated using (true);

drop policy if exists "Eigene Sessions lesen" on public.sessions;
create policy "Eigene Sessions lesen" on public.sessions
  for select to authenticated using (user_id = auth.uid());

-- Bei der Registrierung automatisch ein Profil anlegen
create or replace function public.handle_new_user()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  insert into public.profiles (id, username)
  values (
    new.id,
    coalesce(
      nullif(left(trim(new.raw_user_meta_data->>'username'), 20), ''),
      'user_' || left(new.id::text, 8)
    )
  );
  return new;
end $$;

drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created
  after insert on auth.users
  for each row execute function public.handle_new_user();

-- Hilfsfunktion: wann ist die Pause der letzten fertigen Session vorbei?
create or replace function public._break_until(p_user uuid)
returns timestamptz language sql stable security definer set search_path = public as $$
  select max(started_at + make_interval(mins => focus_minutes + break_minutes))
  from public.sessions where user_id = p_user and status = 'done';
$$;

-- Aktueller Zustand: läuft eine Session? Läuft eine Pause?
create or replace function public.get_state()
returns json language plpgsql security definer set search_path = public as $$
declare
  s public.sessions;
begin
  if auth.uid() is null then raise exception 'Nicht eingeloggt'; end if;
  select * into s from public.sessions
    where user_id = auth.uid() and status = 'running'
    order by started_at desc limit 1;
  return json_build_object(
    'server_now', now(),
    'running', case when found then row_to_json(s) else null end,
    'break_until', public._break_until(auth.uid()),
    'break_minutes', (select break_minutes from public.sessions
                      where user_id = auth.uid() and status = 'done'
                      order by ended_at desc limit 1)
  );
end $$;

-- Session starten (25 = 25/5, 50 = 50/10)
create or replace function public.start_session(p_mode int)
returns json language plpgsql security definer set search_path = public as $$
declare
  v_focus int; v_break int; v_until timestamptz;
begin
  if auth.uid() is null then raise exception 'Nicht eingeloggt'; end if;
  if p_mode = 25 then v_focus := 25; v_break := 5;
  elsif p_mode = 50 then v_focus := 50; v_break := 10;
  else raise exception 'Ungültiger Modus'; end if;

  -- verhindert doppelte Starts bei gleichzeitigen Klicks
  perform pg_advisory_xact_lock(hashtext(auth.uid()::text));

  if exists (select 1 from public.sessions where user_id = auth.uid() and status = 'running') then
    raise exception 'Es läuft bereits eine Session';
  end if;

  v_until := public._break_until(auth.uid());
  if v_until is not null and v_until > now() then
    raise exception 'Pause läuft noch. Du kannst erst wieder starten, wenn die Pause vorbei ist.';
  end if;

  insert into public.sessions (user_id, focus_minutes, break_minutes)
  values (auth.uid(), v_focus, v_break);

  return public.get_state();
end $$;

-- Session abschliessen: gibt nur Tomaten, wenn die Zeit wirklich abgelaufen ist
create or replace function public.complete_session()
returns json language plpgsql security definer set search_path = public as $$
declare
  s public.sessions;
  v_award numeric(3,1);
begin
  if auth.uid() is null then raise exception 'Nicht eingeloggt'; end if;
  select * into s from public.sessions
    where user_id = auth.uid() and status = 'running'
    order by started_at desc limit 1
    for update;
  if not found then raise exception 'Keine laufende Session'; end if;

  if now() < s.started_at + make_interval(mins => s.focus_minutes) - interval '3 seconds' then
    raise exception 'Die Session ist noch nicht fertig';
  end if;

  -- 50 Minuten = 1 Tomate, 25 Minuten = halbe Tomate
  v_award := case when s.focus_minutes >= 50 then 1.0 else 0.5 end;

  update public.sessions
    set status = 'done', ended_at = now(), tomatoes_awarded = v_award
    where id = s.id;
  update public.profiles set tomatoes = tomatoes + v_award where id = auth.uid();

  return json_build_object('awarded', v_award, 'state', public.get_state());
end $$;

-- Session abbrechen: keine Tomate, aber auch keine Pause
create or replace function public.abort_session()
returns json language plpgsql security definer set search_path = public as $$
begin
  if auth.uid() is null then raise exception 'Nicht eingeloggt'; end if;
  update public.sessions set status = 'aborted', ended_at = now()
    where user_id = auth.uid() and status = 'running';
  return public.get_state();
end $$;

-- Nur eingeloggte Personen dürfen die Funktionen benutzen
revoke all on function public._break_until(uuid) from public, anon, authenticated;
revoke all on function public.handle_new_user() from public, anon, authenticated;
revoke all on function public.get_state() from public, anon;
revoke all on function public.start_session(int) from public, anon;
revoke all on function public.complete_session() from public, anon;
revoke all on function public.abort_session() from public, anon;
grant execute on function public.get_state() to authenticated;
grant execute on function public.start_session(int) to authenticated;
grant execute on function public.complete_session() to authenticated;
grant execute on function public.abort_session() to authenticated;

-- Wer ist gerade in einer Session oder in der Pause? (nur Name, Phase und Endzeit)
drop function if exists public.active_focusers();
create function public.active_focusers()
returns table (username text, phase text, ends_at timestamptz)
language sql stable security definer set search_path = public as $$
  select username, phase, ends_at from (
    select distinct on (s.user_id)
      p.username,
      case when now() < s.started_at + make_interval(mins => s.focus_minutes) then 'focus' else 'pause' end as phase,
      case when now() < s.started_at + make_interval(mins => s.focus_minutes)
           then s.started_at + make_interval(mins => s.focus_minutes)
           else s.started_at + make_interval(mins => s.focus_minutes + s.break_minutes) end as ends_at,
      s.started_at
    from public.sessions s
    join public.profiles p on p.id = s.user_id
    where s.status in ('running', 'done')
      and s.started_at + make_interval(mins => s.focus_minutes + s.break_minutes) > now()
    order by s.user_id, s.started_at desc
  ) x
  order by phase, started_at;
$$;
revoke all on function public.active_focusers() from public, anon;
grant execute on function public.active_focusers() to authenticated;

-- Modus während einer laufenden Session wechseln (25/5 <-> 50/10).
-- Die bereits gelaufene Zeit bleibt erhalten. Ist die neue Länge schon
-- überschritten, endet die Fokuszeit jetzt (die Pause beginnt ab jetzt).
create or replace function public.switch_session(p_mode int)
returns json language plpgsql security definer set search_path = public as $$
declare
  s public.sessions;
  v_focus int; v_break int;
begin
  if auth.uid() is null then raise exception 'Nicht eingeloggt'; end if;
  if p_mode = 25 then v_focus := 25; v_break := 5;
  elsif p_mode = 50 then v_focus := 50; v_break := 10;
  else raise exception 'Ungültiger Modus'; end if;

  perform pg_advisory_xact_lock(hashtext(auth.uid()::text));
  select * into s from public.sessions
    where user_id = auth.uid() and status = 'running'
    order by started_at desc limit 1
    for update;
  if not found then raise exception 'Keine laufende Session'; end if;

  update public.sessions
    set focus_minutes = v_focus,
        break_minutes = v_break,
        started_at = greatest(s.started_at, now() - make_interval(mins => v_focus))
    where id = s.id;

  return public.get_state();
end $$;
revoke all on function public.switch_session(int) from public, anon;
grant execute on function public.switch_session(int) to authenticated;

-- Scoreboard für einen Zeitraum: 'day' (heute), 'week' (diese Woche ab Montag), sonst gesamt.
-- Zeitzone Zürich. Tages-/Wochenwertung zählt nur Tomaten aus Sessions.
create or replace function public.scoreboard(p_period text)
returns table (id uuid, username text, tomatoes numeric, total numeric)
language sql stable security definer set search_path = public as $$
  with since as (
    select case p_period
      when 'day'  then date_trunc('day',  now() at time zone 'Europe/Zurich') at time zone 'Europe/Zurich'
      when 'week' then date_trunc('week', now() at time zone 'Europe/Zurich') at time zone 'Europe/Zurich'
      else null end as t
  )
  select p.id, p.username,
    case when (select t from since) is null then p.tomatoes
         else coalesce((select sum(s.tomatoes_awarded) from public.sessions s
                        where s.user_id = p.id and s.status = 'done'
                          and s.ended_at >= (select t from since)), 0) end as tomatoes,
    p.tomatoes as total
  from public.profiles p
  order by 3 desc, p.username;
$$;
revoke all on function public.scoreboard(text) from public, anon;
grant execute on function public.scoreboard(text) to authenticated;

-- Eigenen Namen ändern (2–20 Zeichen, muss frei sein)
create or replace function public.rename_user(p_name text)
returns text language plpgsql security definer set search_path = public as $$
declare v text := left(trim(p_name), 20);
begin
  if auth.uid() is null then raise exception 'Nicht angemeldet'; end if;
  if v is null or char_length(v) < 2 then raise exception 'Name zu kurz (mind. 2 Zeichen)'; end if;
  if exists (select 1 from public.profiles where lower(username) = lower(v) and id <> auth.uid()) then
    raise exception 'Dieser Name ist schon vergeben';
  end if;
  update public.profiles set username = v where id = auth.uid();
  return v;
end $$;
revoke all on function public.rename_user(text) from public, anon;
grant execute on function public.rename_user(text) to authenticated;

-- Scoreboard rechnet alles aus den Einträgen; Einträge in der Zukunft zählen erst, wenn sie vorbei sind.
create or replace function public.scoreboard(p_period text)
returns table (id uuid, username text, tomatoes numeric, total numeric)
language sql stable security definer set search_path = public as $$
  with since as (
    select case p_period
      when 'day'  then date_trunc('day',  now() at time zone 'Europe/Zurich') at time zone 'Europe/Zurich'
      when 'week' then date_trunc('week', now() at time zone 'Europe/Zurich') at time zone 'Europe/Zurich'
      else '-infinity'::timestamptz end as t
  )
  select p.id, p.username,
    coalesce((select sum(s.tomatoes_awarded) from public.sessions s
              where s.user_id = p.id and s.status = 'done' and s.ended_at <= now()
                and s.ended_at >= (select t from since)), 0) as tomatoes,
    coalesce((select sum(s.tomatoes_awarded) from public.sessions s
              where s.user_id = p.id and s.status = 'done' and s.ended_at <= now()), 0) as total
  from public.profiles p
  order by 3 desc, p.username;
$$;

-- "Gerade dabei" zeigt nur Sessions, die schon begonnen haben
create or replace function public.active_focusers()
returns table (username text, phase text, ends_at timestamptz)
language sql stable security definer set search_path = public as $$
  select username, phase, ends_at from (
    select distinct on (s.user_id)
      p.username,
      case when now() < s.started_at + make_interval(mins => s.focus_minutes) then 'focus' else 'pause' end as phase,
      case when now() < s.started_at + make_interval(mins => s.focus_minutes)
           then s.started_at + make_interval(mins => s.focus_minutes)
           else s.started_at + make_interval(mins => s.focus_minutes + s.break_minutes) end as ends_at,
      s.started_at
    from public.sessions s
    join public.profiles p on p.id = s.user_id
    where s.status in ('running', 'done')
      and s.started_at <= now()
      and s.started_at + make_interval(mins => s.focus_minutes + s.break_minutes) > now()
    order by s.user_id, s.started_at desc
  ) x
  order by phase, started_at;
$$;

-- Feedback-Kasten: Nachrichten landen in public.feedback (nur im Supabase-Dashboard lesbar)
create table if not exists public.feedback (
  id bigint generated always as identity primary key,
  user_id uuid references auth.users(id) on delete set null,
  username text,
  message text not null check (char_length(message) between 1 and 1000),
  created_at timestamptz not null default now()
);
alter table public.feedback enable row level security;
revoke all on public.feedback from anon, authenticated;

create or replace function public.send_feedback(p_text text)
returns void language plpgsql security definer set search_path = public as $$
declare v text := left(trim(p_text), 1000);
begin
  if auth.uid() is null then raise exception 'Nicht angemeldet'; end if;
  if v is null or v = '' then raise exception 'Bitte etwas hineinschreiben'; end if;
  if (select count(*) from public.feedback where user_id = auth.uid() and created_at > now() - interval '1 hour') >= 10 then
    raise exception 'Zu viel Feedback auf einmal, versuch es später nochmals';
  end if;
  insert into public.feedback (user_id, username, message)
  values (auth.uid(), (select username from public.profiles where id = auth.uid()), v);
end $$;
revoke all on function public.send_feedback(text) from public, anon;
grant execute on function public.send_feedback(text) to authenticated;

-- Abstimmung: Teams ja/nein (bis So 13.12.2026, 24 Uhr Zürich)
create table if not exists public.poll_votes (
  user_id uuid primary key references auth.users(id) on delete cascade,
  yes boolean not null,
  updated_at timestamptz not null default now()
);
alter table public.poll_votes enable row level security;
revoke all on public.poll_votes from anon, authenticated;

create or replace function public.poll_vote(p_yes boolean)
returns void language plpgsql security definer set search_path = public as $$
begin
  if auth.uid() is null then raise exception 'Nicht angemeldet'; end if;
  if now() >= timestamptz '2026-12-14 00:00 Europe/Zurich' then raise exception 'Die Abstimmung ist beendet'; end if;
  insert into public.poll_votes (user_id, yes) values (auth.uid(), p_yes)
  on conflict (user_id) do update set yes = excluded.yes, updated_at = now();
end $$;

create or replace function public.poll_state()
returns json language sql stable security definer set search_path = public as $$
  select json_build_object(
    'yes', (select count(*) from public.poll_votes where yes),
    'no',  (select count(*) from public.poll_votes where not yes),
    'mine', (select yes from public.poll_votes where user_id = auth.uid()),
    'closed', now() >= timestamptz '2026-12-14 00:00 Europe/Zurich');
$$;
revoke all on function public.poll_vote(boolean) from public, anon;
revoke all on function public.poll_state() from public, anon;
grant execute on function public.poll_vote(boolean) to authenticated;
grant execute on function public.poll_state() to authenticated;

-- =====================================================================
-- 9.12.: Pause beenden, Party (gemeinsam starten)
-- =====================================================================

-- Pause vorzeitig beenden: Timer stoppt, kein Ton. Die Pause-Regel bleibt:
-- eine neue Session geht erst nach der normalen Pausenzeit.
alter table public.sessions add column if not exists break_ended_at timestamptz;

create or replace function public.get_state()
returns json language plpgsql security definer set search_path = public as $$
declare
  s public.sessions;
  l public.sessions;
begin
  if auth.uid() is null then raise exception 'Nicht eingeloggt'; end if;
  select * into s from public.sessions
    where user_id = auth.uid() and status = 'running'
    order by started_at desc limit 1;
  select * into l from public.sessions
    where user_id = auth.uid() and status = 'done' and focus_minutes > 0
    order by ended_at desc limit 1;
  return json_build_object(
    'server_now', now(),
    'running', case when s.id is not null then row_to_json(s) else null end,
    'break_until', public._break_until(auth.uid()),
    'break_minutes', l.break_minutes,
    'break_ended', l.break_ended_at is not null
  );
end $$;

create or replace function public.end_break()
returns json language plpgsql security definer set search_path = public as $$
begin
  if auth.uid() is null then raise exception 'Nicht eingeloggt'; end if;
  update public.sessions set break_ended_at = now()
    where id = (select id from public.sessions
                where user_id = auth.uid() and status = 'done' and focus_minutes > 0
                order by ended_at desc limit 1)
      and break_ended_at is null;
  return public.get_state();
end $$;
revoke all on function public.end_break() from public, anon;
grant execute on function public.end_break() to authenticated;

-- Wer die Pause beendet hat, erscheint nicht mehr als "in der Pause"
create or replace function public.active_focusers()
returns table (username text, phase text, ends_at timestamptz)
language sql stable security definer set search_path = public as $$
  select username, phase, ends_at from (
    select distinct on (s.user_id)
      p.username,
      case when now() < s.started_at + make_interval(mins => s.focus_minutes) then 'focus' else 'pause' end as phase,
      case when now() < s.started_at + make_interval(mins => s.focus_minutes)
           then s.started_at + make_interval(mins => s.focus_minutes)
           else s.started_at + make_interval(mins => s.focus_minutes + s.break_minutes) end as ends_at,
      s.started_at, s.break_ended_at
    from public.sessions s
    join public.profiles p on p.id = s.user_id
    where s.status in ('running', 'done')
      and s.started_at <= now()
      and s.started_at + make_interval(mins => s.focus_minutes + s.break_minutes) > now()
    order by s.user_id, s.started_at desc
  ) x
  where not (phase = 'pause' and break_ended_at is not null)
  order by phase, started_at;
$$;

-- Party: zusammen lernen, alle starten gleichzeitig
create table if not exists public.parties (
  id bigint generated always as identity primary key,
  code text not null unique,
  created_at timestamptz not null default now()
);
create table if not exists public.party_members (
  user_id uuid primary key references auth.users(id) on delete cascade,
  party_id bigint not null references public.parties(id) on delete cascade,
  joined_at timestamptz not null default now(),
  last_seen timestamptz not null default now()
);
alter table public.parties enable row level security;
alter table public.party_members enable row level security;
revoke all on public.parties, public.party_members from anon, authenticated;

-- Zustand der eigenen Party (+ eigener Timer-Zustand). Zählt gleichzeitig als "bin noch da".
create or replace function public.party_state()
returns json language plpgsql security definer set search_path = public as $$
declare
  v_party bigint;
begin
  if auth.uid() is null then raise exception 'Nicht eingeloggt'; end if;
  update public.party_members set last_seen = now() where user_id = auth.uid()
    returning party_id into v_party;
  if v_party is null then
    return json_build_object('code', null, 'state', public.get_state());
  end if;
  return json_build_object(
    'code', (select code from public.parties where id = v_party),
    'state', public.get_state(),
    'members', (
      select json_agg(json_build_object(
        'username', p.username,
        'me', m.user_id = auth.uid(),
        'away', m.last_seen < now() - interval '3 minutes',
        'phase', case when r.id is not null then 'focus'
                      when d.until > now() and d.break_ended_at is null then 'pause'
                      else 'ready' end,
        'ends_at', case when r.id is not null then r.started_at + make_interval(mins => r.focus_minutes)
                        when d.until > now() and d.break_ended_at is null then d.until end
      ) order by m.joined_at)
      from public.party_members m
      join public.profiles p on p.id = m.user_id
      left join lateral (select * from public.sessions s
                         where s.user_id = m.user_id and s.status = 'running'
                         order by s.started_at desc limit 1) r on true
      left join lateral (select s.started_at + make_interval(mins => s.focus_minutes + s.break_minutes) as until,
                                s.break_ended_at
                         from public.sessions s
                         where s.user_id = m.user_id and s.status = 'done' and s.focus_minutes > 0
                         order by s.ended_at desc limit 1) d on true
      where m.party_id = v_party
    )
  );
end $$;

create or replace function public.party_create()
returns json language plpgsql security definer set search_path = public as $$
declare
  v_code text; v_id bigint;
begin
  if auth.uid() is null then raise exception 'Nicht eingeloggt'; end if;
  perform public.party_leave();
  loop
    v_code := (select string_agg(substr('ABCDEFGHJKLMNPQRSTUVWXYZ23456789', 1 + floor(random() * 32)::int, 1), '')
               from generate_series(1, 4));
    exit when not exists (select 1 from public.parties where code = v_code);
  end loop;
  insert into public.parties (code) values (v_code) returning id into v_id;
  insert into public.party_members (user_id, party_id) values (auth.uid(), v_id);
  return public.party_state();
end $$;

create or replace function public.party_join(p_code text)
returns json language plpgsql security definer set search_path = public as $$
declare
  v_id bigint;
begin
  if auth.uid() is null then raise exception 'Nicht eingeloggt'; end if;
  select id into v_id from public.parties where code = upper(trim(p_code));
  if v_id is null then raise exception 'Diesen Party-Code gibt es nicht.'; end if;
  if (select count(*) from public.party_members where party_id = v_id and user_id <> auth.uid()) >= 10 then
    raise exception 'Die Party ist voll (max. 10 Personen).';
  end if;
  perform public.party_leave();
  insert into public.party_members (user_id, party_id) values (auth.uid(), v_id);
  return public.party_state();
end $$;

create or replace function public.party_leave()
returns json language plpgsql security definer set search_path = public as $$
declare
  v_party bigint;
begin
  if auth.uid() is null then raise exception 'Nicht eingeloggt'; end if;
  delete from public.party_members where user_id = auth.uid() returning party_id into v_party;
  if v_party is not null and not exists (select 1 from public.party_members where party_id = v_party) then
    delete from public.parties where id = v_party;
  end if;
  return json_build_object('code', null);
end $$;

-- Startet für alle Party-Mitglieder gleichzeitig, die bereit und noch da sind
-- (keine laufende Session, keine Pause-Sperre, in den letzten 3 Minuten online).
create or replace function public.party_start(p_mode int)
returns json language plpgsql security definer set search_path = public as $$
declare
  v_party bigint; v_focus int; v_break int; v_now timestamptz := now();
  v_started text[] := '{}'; v_skipped text[] := '{}';
  m record;
begin
  if auth.uid() is null then raise exception 'Nicht eingeloggt'; end if;
  if p_mode = 25 then v_focus := 25; v_break := 5;
  elsif p_mode = 50 then v_focus := 50; v_break := 10;
  else raise exception 'Ungültiger Modus'; end if;
  select party_id into v_party from public.party_members where user_id = auth.uid();
  if v_party is null then raise exception 'Du bist in keiner Party.'; end if;
  update public.party_members set last_seen = now() where user_id = auth.uid();

  for m in select pm.user_id, pr.username, pm.last_seen
           from public.party_members pm join public.profiles pr on pr.id = pm.user_id
           where pm.party_id = v_party order by pm.user_id loop
    perform pg_advisory_xact_lock(hashtext(m.user_id::text));
    if m.last_seen < now() - interval '3 minutes'
       or exists (select 1 from public.sessions where user_id = m.user_id and status = 'running')
       or coalesce(public._break_until(m.user_id) > now(), false) then
      v_skipped := v_skipped || m.username;
    else
      insert into public.sessions (user_id, focus_minutes, break_minutes, started_at)
      values (m.user_id, v_focus, v_break, v_now);
      v_started := v_started || m.username;
    end if;
  end loop;

  return json_build_object('started', v_started, 'skipped', v_skipped, 'state', public.get_state());
end $$;

revoke all on function public.party_state() from public, anon;
revoke all on function public.party_create() from public, anon;
revoke all on function public.party_join(text) from public, anon;
revoke all on function public.party_leave() from public, anon;
revoke all on function public.party_start(int) from public, anon;
grant execute on function public.party_state() to authenticated;
grant execute on function public.party_create() to authenticated;
grant execute on function public.party_join(text) to authenticated;
grant execute on function public.party_leave() to authenticated;
grant execute on function public.party_start(int) to authenticated;

-- =====================================================================
-- Persönliche Nachrichten (erscheinen nur bei einer Person, oben auf der Seite)
-- Neue Nachricht: insert into public.user_messages (user_id, text)
--   select id, 'Text' from public.profiles where username = 'Name';
-- =====================================================================
create table if not exists public.user_messages (
  id bigint generated always as identity primary key,
  user_id uuid not null references auth.users(id) on delete cascade,
  text text not null,
  created_at timestamptz not null default now(),
  dismissed_at timestamptz
);
alter table public.user_messages enable row level security;
revoke all on public.user_messages from anon, authenticated;

create or replace function public.my_messages()
returns json language sql stable security definer set search_path = public as $$
  select coalesce(json_agg(json_build_object('id', id, 'text', text) order by created_at), '[]'::json)
  from public.user_messages where user_id = auth.uid() and dismissed_at is null;
$$;

create or replace function public.dismiss_message(p_id bigint)
returns void language sql security definer set search_path = public as $$
  update public.user_messages set dismissed_at = now()
  where id = p_id and user_id = auth.uid() and dismissed_at is null;
$$;
revoke all on function public.my_messages() from public, anon;
revoke all on function public.dismiss_message(bigint) from public, anon;
grant execute on function public.my_messages() to authenticated;
grant execute on function public.dismiss_message(bigint) to authenticated;

-- =====================================================================
-- 9.12.: Gast-Modus (anonyme Anmeldung). Gäste erscheinen nicht im
-- Scoreboard / "lernen gerade" und dürfen nicht abstimmen, bis sie ein Konto erstellen.
-- =====================================================================
create or replace function public._is_guest(p_user uuid)
returns boolean language sql stable security definer set search_path = public, auth as $$
  select coalesce((select u.is_anonymous from auth.users u where u.id = p_user), false);
$$;
revoke all on function public._is_guest(uuid) from public, anon, authenticated;

create or replace function public.scoreboard(p_period text)
returns table (id uuid, username text, tomatoes numeric, total numeric)
language sql stable security definer set search_path = public as $$
  with since as (
    select case p_period
      when 'day'  then date_trunc('day',  now() at time zone 'Europe/Zurich') at time zone 'Europe/Zurich'
      when 'week' then date_trunc('week', now() at time zone 'Europe/Zurich') at time zone 'Europe/Zurich'
      else '-infinity'::timestamptz end as t
  )
  select p.id, p.username,
    coalesce((select sum(s.tomatoes_awarded) from public.sessions s
              where s.user_id = p.id and s.status = 'done' and s.ended_at <= now()
                and s.ended_at >= (select t from since)), 0) as tomatoes,
    coalesce((select sum(s.tomatoes_awarded) from public.sessions s
              where s.user_id = p.id and s.status = 'done' and s.ended_at <= now()), 0) as total
  from public.profiles p
  where not public._is_guest(p.id)
  order by 3 desc, p.username;
$$;

create or replace function public.active_focusers()
returns table (username text, phase text, ends_at timestamptz)
language sql stable security definer set search_path = public as $$
  select username, phase, ends_at from (
    select distinct on (s.user_id)
      p.username,
      case when now() < s.started_at + make_interval(mins => s.focus_minutes) then 'focus' else 'pause' end as phase,
      case when now() < s.started_at + make_interval(mins => s.focus_minutes)
           then s.started_at + make_interval(mins => s.focus_minutes)
           else s.started_at + make_interval(mins => s.focus_minutes + s.break_minutes) end as ends_at,
      s.started_at, s.break_ended_at
    from public.sessions s
    join public.profiles p on p.id = s.user_id
    where s.status in ('running', 'done')
      and s.started_at <= now()
      and s.started_at + make_interval(mins => s.focus_minutes + s.break_minutes) > now()
      and not public._is_guest(s.user_id)
    order by s.user_id, s.started_at desc
  ) x
  where not (phase = 'pause' and break_ended_at is not null)
  order by phase, started_at;
$$;

create or replace function public.poll_vote(p_yes boolean)
returns void language plpgsql security definer set search_path = public as $$
begin
  if auth.uid() is null then raise exception 'Nicht angemeldet'; end if;
  if public._is_guest(auth.uid()) then raise exception 'Erstelle zuerst ein Konto, um abzustimmen.'; end if;
  if now() >= timestamptz '2026-12-14 00:00 Europe/Zurich' then raise exception 'Die Abstimmung ist beendet'; end if;
  insert into public.poll_votes (user_id, yes) values (auth.uid(), p_yes)
  on conflict (user_id) do update set yes = excluded.yes, updated_at = now();
end $$;

-- Live-Zähler oben (10.12.): gemeinsam gelernte Stunden seit dem Start (Mo 7.12.2026). 50/10 = 1 h, 25/5 = 0,5 h (Pause zählt mit)
create or replace function public.total_hours()
returns numeric language sql stable security definer set search_path = public as $$
  select coalesce(sum((focus_minutes + break_minutes) / 60.0), 0)
  from public.sessions
  where status = 'done' and focus_minutes > 0 and ended_at <= now()
    and started_at >= ('2026-12-07'::timestamp at time zone 'Europe/Zurich');
$$;
grant execute on function public.total_hours() to anon, authenticated;
-- =====================================================================
-- 12.12.2026: Wochenshop. Guthaben = Gesamttomaten minus Ausgaben.
-- Der Gesamtscore im Scoreboard bleibt unverändert.
-- Erster Shop bis Mi 16.12.2026 24 Uhr: Retro-Klingelton + Schneemann-Emoji, je 30 Tomaten.
-- Silvester-Shop bis Do 31.12.2026 24 Uhr: Diskokugel-Emoji, 30 Tomaten.
-- =====================================================================
create table if not exists public.shop_purchases (
  user_id uuid not null references auth.users(id) on delete cascade,
  item text not null,
  price numeric not null,
  created_at timestamptz not null default now(),
  primary key (user_id, item)
);
alter table public.shop_purchases enable row level security;
revoke all on public.shop_purchases from anon, authenticated;

alter table public.profiles add column if not exists alarm_tone text not null default 'std';
alter table public.profiles add column if not exists name_emoji text;

-- Angebote: hier neue Artikel für den nächsten Shop ergänzen
create or replace function public._shop_items()
returns table (item text, kind text, val text, price numeric, until timestamptz)
language sql stable as $$
  values
    ('tone_arcade',   'tone',  'arcade', 30::numeric, timestamptz '2026-12-17 00:00 Europe/Zurich'),
    ('emoji_snowman', 'emoji', '⛄',      30::numeric, timestamptz '2026-12-17 00:00 Europe/Zurich'),
    ('emoji_disco',   'emoji', '🪩',      30::numeric, timestamptz '2027-01-01 00:00 Europe/Zurich');
$$;
revoke all on function public._shop_items() from public, anon, authenticated;

create or replace function public._spent(p_user uuid)
returns numeric language sql stable security definer set search_path = public as $$
  select coalesce(sum(price), 0) from public.shop_purchases where user_id = p_user;
$$;
revoke all on function public._spent(uuid) from public, anon, authenticated;

create or replace function public.shop_state()
returns json language sql stable security definer set search_path = public as $$
  select json_build_object(
    'balance', coalesce((select sum(s.tomatoes_awarded) from public.sessions s
                         where s.user_id = auth.uid() and s.status = 'done' and s.ended_at <= now()), 0)
               - public._spent(auth.uid()),
    'owned', coalesce((select json_agg(i.item) from public.shop_purchases i where i.user_id = auth.uid()), '[]'::json),
    'tone', (select alarm_tone from public.profiles where id = auth.uid()),
    'emoji', (select name_emoji from public.profiles where id = auth.uid()),
    'guest', public._is_guest(auth.uid()),
    'server_now', now()
  );
$$;
revoke all on function public.shop_state() from public, anon;
grant execute on function public.shop_state() to authenticated;

create or replace function public.shop_buy(p_item text)
returns json language plpgsql security definer set search_path = public as $$
declare it record; bal numeric;
begin
  if auth.uid() is null then raise exception 'Nicht angemeldet'; end if;
  if public._is_guest(auth.uid()) then raise exception 'Erstelle zuerst ein Konto, um im Shop einzukaufen.'; end if;
  select * into it from public._shop_items() where item = p_item;
  if not found then raise exception 'Diesen Artikel gibt es nicht'; end if;
  if now() >= it.until then raise exception 'Dieses Angebot ist abgelaufen'; end if;
  perform 1 from public.profiles where id = auth.uid() for update;  -- gegen Doppelkäufe
  if exists (select 1 from public.shop_purchases where user_id = auth.uid() and item = p_item) then
    raise exception 'Das hast du schon gekauft';
  end if;
  bal := coalesce((select sum(s.tomatoes_awarded) from public.sessions s
                   where s.user_id = auth.uid() and s.status = 'done' and s.ended_at <= now()), 0)
         - public._spent(auth.uid());
  if bal < it.price then raise exception 'Zu wenig Tomaten: du hast % und brauchst %', bal, it.price; end if;
  insert into public.shop_purchases (user_id, item, price) values (auth.uid(), p_item, it.price);
  update public.profiles set
    alarm_tone = case when it.kind = 'tone' then it.val else alarm_tone end,
    name_emoji = case when it.kind = 'emoji' then it.val else name_emoji end
  where id = auth.uid();
  return public.shop_state();
end $$;
revoke all on function public.shop_buy(text) from public, anon;
grant execute on function public.shop_buy(text) to authenticated;

-- Profil: gekauften Ton / gesammeltes Emoji auswählen ('std' bzw. '' = Standard / kein Emoji)
create or replace function public.shop_use(p_tone text, p_emoji text)
returns json language plpgsql security definer set search_path = public as $$
begin
  if auth.uid() is null then raise exception 'Nicht angemeldet'; end if;
  if p_tone <> 'std' and not exists (select 1 from public.shop_purchases b join public._shop_items() i on i.item = b.item
                                      where b.user_id = auth.uid() and i.kind = 'tone' and i.val = p_tone) then
    raise exception 'Diesen Ton hast du nicht';
  end if;
  if coalesce(p_emoji, '') <> '' and not exists (select 1 from public.shop_purchases b join public._shop_items() i on i.item = b.item
                                      where b.user_id = auth.uid() and i.kind = 'emoji' and i.val = p_emoji) then
    raise exception 'Dieses Emoji hast du nicht';
  end if;
  update public.profiles set alarm_tone = p_tone, name_emoji = nullif(p_emoji, '') where id = auth.uid();
  return public.shop_state();
end $$;
revoke all on function public.shop_use(text, text) from public, anon;
grant execute on function public.shop_use(text, text) to authenticated;

-- Emojis hinter den Namen im Scoreboard
create or replace function public.name_emojis()
returns table (id uuid, emoji text)
language sql stable security definer set search_path = public as $$
  select p.id, p.name_emoji from public.profiles p
  where p.name_emoji is not null and not public._is_guest(p.id);
$$;
grant execute on function public.name_emojis() to anon, authenticated;
-- 14.12.2026: Neue Namen und Namensänderungen nur mit Buchstaben
-- (auch ä, é, ...; Leerzeichen/Bindestrich zwischen Wörtern ok).
-- Bestehende Namen (z.B. Emojis) bleiben, solange sie nicht geändert werden.
-- Automatische Gastnamen user_xxxxxxxx bleiben erlaubt.
create or replace function public.check_username()
returns trigger language plpgsql set search_path = public as $$
begin
  if (tg_op = 'INSERT' or new.username is distinct from old.username)
     and new.username !~ '^[[:alpha:]]+([ -][[:alpha:]]+)*$'
     and new.username !~ '^user_[0-9a-f]{8}$' then
    raise exception 'Der Name darf nur Buchstaben enthalten (keine Zahlen, Emojis oder Sonderzeichen; Leerzeichen und Bindestrich zwischen Wörtern sind ok).';
  end if;
  return new;
end $$;
revoke all on function public.check_username() from public, anon, authenticated;

drop trigger if exists check_username on public.profiles;
create trigger check_username
  before insert or update of username on public.profiles
  for each row execute function public.check_username();
-- =====================================================================
-- 21.12.: Lerngruppen mit eigenem Scoreboard
-- Eine Lerngruppe hat einen Namen und einen 6-stelligen Code. Wer den Code kennt,
-- kann beitreten. Im Scoreboard kann man zwischen "Alle" und den eigenen Gruppen
-- umschalten; das Gruppen-Scoreboard zeigt nur die Mitglieder der Gruppe.
-- Grenzen: max. 5 Gruppen pro Person, max. 50 Mitglieder pro Gruppe. Gäste: nein.
-- =====================================================================
create table if not exists public.study_groups (
  id bigint generated always as identity primary key,
  code text not null unique,
  name text not null,
  created_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now()
);
create table if not exists public.study_group_members (
  group_id bigint not null references public.study_groups(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  joined_at timestamptz not null default now(),
  primary key (group_id, user_id)
);
create index if not exists study_group_members_user on public.study_group_members(user_id);
alter table public.study_groups enable row level security;
alter table public.study_group_members enable row level security;
revoke all on public.study_groups, public.study_group_members from anon, authenticated;

-- Eigene Gruppen (Name, Code, Anzahl Mitglieder)
create or replace function public.my_groups()
returns table (id bigint, name text, code text, members int)
language sql stable security definer set search_path = public as $$
  select g.id, g.name, g.code,
         (select count(*)::int from public.study_group_members x where x.group_id = g.id)
  from public.study_group_members m
  join public.study_groups g on g.id = m.group_id
  where m.user_id = auth.uid()
  order by m.joined_at;
$$;

create or replace function public._group_checks()
returns void language plpgsql security definer set search_path = public as $$
begin
  if auth.uid() is null then raise exception 'Nicht eingeloggt'; end if;
  if public._is_guest(auth.uid()) then raise exception 'Erstelle zuerst ein Konto, um Lerngruppen zu nutzen.'; end if;
  if (select count(*) from public.study_group_members where user_id = auth.uid()) >= 5 then
    raise exception 'Du bist schon in 5 Lerngruppen. Verlasse zuerst eine.';
  end if;
end $$;
revoke all on function public._group_checks() from public, anon, authenticated;

create or replace function public.group_create(p_name text)
returns bigint language plpgsql security definer set search_path = public as $$
declare
  v_name text := regexp_replace(trim(coalesce(p_name, '')), '\s+', ' ', 'g');
  v_code text; v_id bigint;
begin
  perform public._group_checks();
  if char_length(v_name) < 2 or char_length(v_name) > 30 then
    raise exception 'Der Gruppenname muss 2 bis 30 Zeichen lang sein.';
  end if;
  loop
    v_code := (select string_agg(substr('ABCDEFGHJKLMNPQRSTUVWXYZ23456789', 1 + floor(random() * 32)::int, 1), '')
               from generate_series(1, 6));
    exit when not exists (select 1 from public.study_groups where code = v_code);
  end loop;
  insert into public.study_groups (code, name, created_by) values (v_code, v_name, auth.uid()) returning id into v_id;
  insert into public.study_group_members (group_id, user_id) values (v_id, auth.uid());
  return v_id;
end $$;

create or replace function public.group_join(p_code text)
returns bigint language plpgsql security definer set search_path = public as $$
declare
  v_id bigint;
begin
  if auth.uid() is null then raise exception 'Nicht eingeloggt'; end if;
  select id into v_id from public.study_groups where code = upper(regexp_replace(coalesce(p_code, ''), '\s', '', 'g'));
  if v_id is null then raise exception 'Diesen Gruppen-Code gibt es nicht.'; end if;
  if exists (select 1 from public.study_group_members where group_id = v_id and user_id = auth.uid()) then
    return v_id; -- schon drin
  end if;
  perform public._group_checks();
  if (select count(*) from public.study_group_members where group_id = v_id) >= 50 then
    raise exception 'Diese Lerngruppe ist voll (max. 50 Personen).';
  end if;
  insert into public.study_group_members (group_id, user_id) values (v_id, auth.uid());
  return v_id;
end $$;

create or replace function public.group_leave(p_group bigint)
returns void language plpgsql security definer set search_path = public as $$
begin
  if auth.uid() is null then raise exception 'Nicht eingeloggt'; end if;
  delete from public.study_group_members where group_id = p_group and user_id = auth.uid();
  if not exists (select 1 from public.study_group_members where group_id = p_group) then
    delete from public.study_groups where id = p_group; -- leere Gruppe aufräumen
  end if;
end $$;

-- Scoreboard nur mit den Mitgliedern der Gruppe (gleiche Zahlen wie das normale Scoreboard)
create or replace function public.group_scoreboard(p_group bigint, p_period text)
returns table (id uuid, username text, tomatoes numeric, total numeric)
language plpgsql stable security definer set search_path = public as $$
begin
  if not exists (select 1 from public.study_group_members where group_id = p_group and user_id = auth.uid()) then
    raise exception 'Du bist nicht in dieser Lerngruppe.';
  end if;
  return query
    select s.id, s.username, s.tomatoes, s.total
    from public.scoreboard(p_period) s
    where s.id in (select m.user_id from public.study_group_members m where m.group_id = p_group)
    order by s.tomatoes desc, s.username;
end $$;

revoke all on function public.my_groups(), public.group_create(text), public.group_join(text),
  public.group_leave(bigint), public.group_scoreboard(bigint, text) from public, anon;
grant execute on function public.my_groups(), public.group_create(text), public.group_join(text),
  public.group_leave(bigint), public.group_scoreboard(bigint, text) to authenticated;

-- =====================================================================
-- 11.12.: Flamme. Wer an jedem der letzten 3 Tage (Zürich) mindestens
-- 4 Tomaten hatte, bekommt 🔥N neben dem Namen (N = Tage in Folge).
-- Heute zählt mit, sobald 4 erreicht sind, sonst wird ab gestern gezählt.
-- =====================================================================
create or replace function public.fire_streaks()
returns table(id uuid, days integer)
language sql stable security definer set search_path = public as $$
  with d as (
    select s.user_id, (s.ended_at at time zone 'Europe/Zurich')::date as day
    from public.sessions s
    where s.status = 'done' and s.ended_at <= now()
      and s.ended_at >= now() - interval '60 days'
      and not public._is_guest(s.user_id)
    group by 1, 2
    having sum(s.tomatoes_awarded) >= 4
  ),
  t as (select (now() at time zone 'Europe/Zurich')::date as today),
  anchor as (
    select d.user_id, max(d.day) as last_day
    from d, t where d.day >= t.today - 1
    group by d.user_id
  ),
  g as (
    select d.user_id, d.day, d.day - (row_number() over (partition by d.user_id order by d.day))::int as grp
    from d
  )
  select a.user_id, count(*)::int
  from anchor a
  join g on g.user_id = a.user_id
  where g.grp = (select g2.grp from g g2 where g2.user_id = a.user_id and g2.day = a.last_day)
  group by a.user_id
  having count(*) >= 3;
$$;
grant execute on function public.fire_streaks() to anon, authenticated;

-- =====================================================================
-- Konto löschen (12.12.2026): jeder darf nur das eigene Konto löschen.
create or replace function public.delete_my_account()
returns void
language plpgsql
security definer
set search_path = public, auth
as $$
declare
  uid uuid := auth.uid();
  pids bigint[];
begin
  if uid is null then
    raise exception 'Nicht angemeldet';
  end if;
  select array_agg(party_id) into pids from public.party_members where user_id = uid;
  delete from public.feedback where user_id = uid;
  delete from public.party_members where user_id = uid;
  delete from public.parties p
   where p.id = any(coalesce(pids, '{}'))
     and not exists (select 1 from public.party_members m where m.party_id = p.id);
  -- profiles, sessions, poll_votes, user_messages und Login-Daten fallen per "on delete cascade" mit weg
  delete from auth.users where id = uid;
end;
$$;

revoke all on function public.delete_my_account() from public, anon;
grant execute on function public.delete_my_account() to authenticated;
