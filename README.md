# Schnitt

Eigene Video-Schnitt-App für kurze Clips (z. B. Skifahren), läuft im Browser und am iPhone als Web-App auf dem Homescreen. Alles passiert auf dem Gerät, nichts wird hochgeladen.

## Was sie kann
- Bedienung wie ein Handy-Schnittprogramm: Vorschau, Zeitleiste mit Vorschaubildern und Abspielkopf, Griffe zum Kürzen, Zoom mit zwei Fingern, Rückgängig/Wiederholen
- Play spielt beim ausgewählten Clip genau den geschnittenen Bereich, sonst das ganze Video; Schleife
- Videos und **Fotos** aneinanderhängen; Fotos mit frei wählbarer Dauer („So lang wie der Ton“). Neues wird am Abspielkopf eingefügt (Clip wird dort geteilt)
- **Übergänge** zwischen Clips: Überblenden, Schwarz, Weiß, Wischen, Schieben, Kreis, Zoom (Dauer einstellbar, auf alle anwendbar)
- **Filter** (S/W, Warm, Kalt, Vintage, Kräftig, Matt), **Effekte** (Zoom rein/raus, Ein-/Ausblenden aus Schwarz), Helligkeit/Kontrast/Sättigung
- Tempo 0,25–4×, Format 9:16 / 16:9 / 1:1 / 4:5
- Originalton pro Clip lauter, leiser oder stumm; Songs, Soundeffekte und Bildschirmaufnahme-Ton drüberlegen, verschieben, kürzen, teilen, sanft ein-/ausblenden
- Export **Original-Qualität**: Video wird nur kopiert, kein Qualitätsverlust, sehr schnell (nur ohne Fotos, Übergänge, Filter, Tempo, Format)
- Export **Neu berechnen**: auf das Bild genau, mit allem; wird stückweise berechnet, damit es auch am iPhone in den Speicher passt
- Ergebnis teilen bzw. in Fotos sichern

## Technik
- `index.html`, `style.css`, `app.js`, `icons.js`: Oberfläche
- `preview.js`: Vorschau-Player (Ebenen für Clips/Fotos, Übergänge und Effekte per CSS), `thumbs.js`: Vorschaubilder
- `engine.js`: Schnitt-Logik mit ffmpeg.wasm (FFmpeg 5.1 als WebAssembly, `vendor/`)
- `sw.js`, `manifest.webmanifest`, `icons/`: Web-App für den Homescreen, offline nutzbar
- `server.py`: Testserver am PC (`python server.py`, dann http://localhost:8000)

## Grenzen
- Sehr lange 4K-Videos können am iPhone den Speicher sprengen (das fertige Video liegt beim Export im Arbeitsspeicher). Kurze Clips sind kein Problem.
- Beim Neu-Berechnen wird H.264 erzeugt; ein HEVC-Encoder läuft im Browser nicht.
- ffmpeg.wasm-Kern steht unter GPL (enthält x264).
