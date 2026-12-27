# Pomodoro / Tomatenfeld

Statische Website (HTML, CSS, JavaScript ohne Build) mit Supabase für Login und Datenbank.
Vercel veröffentlicht jeden Commit auf `main` sofort unter https://tomatenfeld.vercel.app.
Dieses Repository ist öffentlich: keine Nutzerdaten, E-Mail-Adressen, Nachrichten an einzelne
Personen oder geheimen Schlüssel committen. Der `sb_publishable_…`-Schlüssel in `config.js` darf öffentlich sein.

## Zusammenarbeit

- Der Auftraggeber schreibt Deutsch und ist kein Entwickler. Einfach erklären, Dinge möglichst selbst erledigen statt Anleitungen zu schicken.
- Texte auf der Website sind Deutsch in Schweizer Schreibweise (ss statt ß).
- Vor jeder Änderung den aktuellen Stand von `main` holen. Kopien ausserhalb von GitHub können veraltet sein.

## Datenbank

- Supabase-Projekt `nwfircsxnjnngfscvxdo`, Region Zürich (eu-central-2), Free Plan.
- `datenbank/schema.sql` ist der vollständige Stand der Live-Datenbank (abgeglichen am 22.12.2026). Es ist für eine neue, leere Datenbank gedacht. Auf der Live-Datenbank nur die einzelne Änderung ausführen und sie danach in `schema.sql` nachtragen, sonst laufen die beiden auseinander.
- Einstellungen, die nicht im SQL stehen: Authentication → E-Mail-Bestätigung aus, „Allow anonymous sign-ins“ an (Gast-Modus), Site URL = Live-Adresse.
- Sicherheit: Tabellen haben RLS und keine Schreibrechte für Nutzer. Geschrieben wird nur über Funktionen (`security definer`), die Zeit und Berechtigung prüfen. Neue Funktionen: `revoke ... from public, anon`, dann gezielt `grant`.
- Eine Änderung auf der Live-Datenbank betrifft sofort echte Nutzer. Vor dem Löschen oder Überschreiben von Daten nachfragen.

### Tomaten von Hand geben

Das Scoreboard zählt nur Zeilen in `sessions` (`status = 'done'`, `ended_at <= now()`). Deshalb beides tun:
1. Zeile in `sessions` einfügen: `focus_minutes 0, break_minutes 0, status 'done', started_at = ended_at = now(), tomatoes_awarded X`
2. `profiles.tomatoes` um X erhöhen

### Nachricht an eine Person

```sql
insert into public.user_messages (user_id, text)
select id, 'Text' from public.profiles where username = 'Name';
```
Sie erscheint oben auf der Seite. Antworten landen in `public.feedback`, wie auch das normale Feedback.

## Regeln, die bewusst so sind

- Nach 25/5 sind 5 Minuten Pause Pflicht, nach 50/10 sind es 10. „Lernsession beenden“ stoppt nur den Timer, die Sperre bleibt.
- Modus während der Fokuszeit wechselbar, in der Pause gesperrt.
- Alarm klingelt 2×, am Ende der Lernzeit und am Ende der Pause.
- Scoreboard: Heute, Woche (ab Montag), Gesamt, Zeitzone Zürich. Podest für Top 3, Liste bis Platz 10, danach nur die eigene Zeile. Kein Knopf für die ganze Rangliste.
- Status (🍅 oder ☕ mit Restzeit) steht direkt neben dem Namen, keine eigene Leiste.
- Flamme 🔥: an den letzten 3 Tagen je mindestens 4 Tomaten.
- Neue Namen nur mit Buchstaben, Leerzeichen und Bindestrich. Geprüft in `nameProblem()` und im Trigger `check_username`. Alte Namen dürfen bleiben.
- Gäste erscheinen nicht im Scoreboard. Abstimmen, Shop und Lerngruppen gehen erst mit Konto.
- Party: 4-stelliger Code, höchstens 10 Personen, gemeinsamer Start.
- Lerngruppen: 6-stelliger Code, höchstens 5 Gruppen pro Person und 50 Mitglieder pro Gruppe, keine Admins.
- Wochenshop: bezahlt wird mit Gesamttomaten minus Ausgaben, der Scoreboard-Wert bleibt. Der erste Shop ist seit 16.12.2026 zu, der Silvester-Shop (Diskokugel, 30 Tomaten) läuft bis 31.12.2026, 24 Uhr. Das Shop-Fenster zeigt nur Artikel mit `until: SHOP_UNTIL`; alte Artikel in `SHOP` stehen lassen, sonst fehlen sie in „Mein Profil“. Neue Artikel in `_shop_items()` (Datenbank) und in `SHOP`/`TONES` in `app.js` eintragen, Banner-Text und den Schlüssel `shopBanner…` anpassen.
- Kasten „Gewinner Woche N“: die Top 3 der Woche dürfen je ein Bild aussuchen, es wird von Hand eingebaut.
- Wieder entfernt und nicht ungefragt zurückbringen: Pomodoro-Rechner, „Warum Pomodoro?“, Namensrahmen mit Legende, Kätzchenfoto, Aufmunterungsbanner.

## Technik, auf die man achten muss

- `supabase.js` bleibt im Repository. Mit einem CDN lud die Seite auf manchen iPads nicht.
- Offene Seiten laden eine neue Version selbst: `app.js` vergleicht die ETags der Dateien in `VERSION_FILES`. Neue wichtige Dateien dort ergänzen.
- Dark Mode ist die Klasse `.dark` auf `<html>`. Neue Elemente mit hellen Farben brauchen eine `html.dark`-Regel in `style.css`.
- Abfragen laufen nur bei sichtbarer Seite, um die 5 GB Datenmenge pro Monat im Free Plan zu schonen.
- Bei neuen Datenarten oder Anbietern die Datenschutzerklärung (`#privacy-modal` in `index.html`) nachführen. `delete_my_account()` muss auch neue Tabellen abdecken, am einfachsten mit `on delete cascade`.
