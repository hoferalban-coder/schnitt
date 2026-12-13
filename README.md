# Schnitt

Eigene Video-Schnitt-App für kurze Clips (z. B. Skifahren), läuft im Browser und am iPhone als Web-App auf dem Homescreen. Alles passiert auf dem Gerät, nichts wird hochgeladen.

## Was sie kann
- Mehrere Videos aneinanderhängen, Reihenfolge ändern
- Anfang und Ende kürzen, Clip an einer Stelle teilen (so schneidet man Mitten raus)
- Originalton pro Clip lauter, leiser oder stumm
- Songs, Soundeffekte und den Ton von Bildschirmaufnahmen drüberlegen, mit Startzeit, Ausschnitt, Lautstärke und sanftem Ein-/Ausblenden
- Export **Original-Qualität**: Video wird nur kopiert, kein Qualitätsverlust, sehr schnell. Schnitt-Anfang springt auf das nächste Schlüsselbild davor.
- Export **Neu berechnen**: auf das Bild genau, verschiedene Formate mischbar (z. B. GoPro + Bildschirmaufnahme), am Handy langsam
- Ergebnis teilen bzw. in Fotos sichern

## Technik
- `index.html`, `style.css`, `app.js`: Oberfläche
- `engine.js`: Schnitt-Logik mit ffmpeg.wasm (FFmpeg 5.1 als WebAssembly, `vendor/`)
- `sw.js`, `manifest.webmanifest`, `icons/`: Web-App für den Homescreen, offline nutzbar
- `server.py`: Testserver am PC (`python server.py`, dann http://localhost:8000)

## Grenzen
- Sehr lange 4K-Videos können am iPhone den Speicher sprengen (das fertige Video liegt beim Export im Arbeitsspeicher). Kurze Clips sind kein Problem.
- Beim Neu-Berechnen wird H.264 erzeugt; ein HEVC-Encoder läuft im Browser nicht.
- ffmpeg.wasm-Kern steht unter GPL (enthält x264).
