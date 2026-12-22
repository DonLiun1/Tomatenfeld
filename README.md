# 🍅 Pomodoro (Tomatenfeld)

Lern-Timer mit Scoreboard: 25/5 gibt ½ Tomate, 50/10 gibt 1 Tomate.
Live: https://tomatenfeld.vercel.app

| Datei | Inhalt |
|---|---|
| `index.html`, `style.css`, `app.js` | die Website, ohne Build-Schritt |
| `config.js` | Adresse und öffentlicher Schlüssel der Datenbank |
| `supabase.js` | Supabase-Bibliothek 2.120.0, liegt bewusst hier statt auf einem CDN |
| `woche1-*.jpg` | Bilder im Kasten „Gewinner Woche 1“ |
| `datenbank/schema.sql` | alle Tabellen, Funktionen und Rechte der Datenbank |
| `CLAUDE.md` | Regeln und Hintergrund für die Weiterarbeit mit Claude |

Jeder Commit auf `main` geht über Vercel automatisch live.
Konten, Tomaten und Lernzeiten liegen in Supabase, nicht in diesem Repository.
