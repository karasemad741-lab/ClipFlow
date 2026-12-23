# ClipFlow — handoff tecnico per assistenti AI

Aggiornato il 23 dicembre 2026. Root Windows: `C:\Users\mekha\Documents\ClipFlow`.
Leggere `SPEC.md`, rispettare gli invarianti sotto e i gate di approvazione.

## Architettura e mappa file

```text
ClipFlow/
├── main.py                         Avvia FastAPI/Uvicorn su 0.0.0.0:8765 (supporta --no-browser, cleanup temporanei all'avvio, shutdown pulito via /api/system/shutdown, QuickEdit disabilitato e filtro polling log).
├── config.py                       Carica .env senza esporre segreti; risolve WorkspacePaths portatile (CLIPFLOW_WORKSPACE_DIR) o dev + percorsi relativi.
├── scripts/
│   ├── build_portable.py           Builder idempotente USB 1-clic (dist/ClipFlow_Portatile/, launcher nativi C# Avvia/Chiudi ClipFlow.exe, Python embeddable, FFmpeg, font).
│   └── build_vercel_public.py      Builder statico Vercel (public/ con index.html web-vercel, static/ e 12 font OFL in api/fonts/files/ + manifest con category; zero segreti/backend/data).
├── api/                            Funzioni serverless Python stateless per Vercel (100% stdlib, zero DB/file su server, zero modifiche a requirements.txt, zero YouTube):
│   ├── _auth.py                    Login Username+Password (`CLIPFLOW_USERNAME`, `CLIPFLOW_PASSWORD`, `SESSION_SECRET` -> HTTP 503 se mancanti, `hmac.compare_digest`), cookie HMAC-SHA256 30 giorni (`HttpOnly; Secure; SameSite=Lax`), same-origin guard (`403`) e parser multipart in memoria.
│   ├── _llm.py                     Client OpenAI-compatible Groq->OpenRouter senza response_format con propagazione HTTP 429 + Retry-After.
│   ├── runtime_info.py             GET /api/runtime-info (pubblico, zero segreti): mode="web-vercel" e feature flags (`youtube: false`, `login_auth: true`).
│   ├── auth.py                     GET stato sessione `{authenticated, auth_required: true, username?}` + POST `{username, password}` (cookie 30gg) o `{action: "logout"}`.
│   ├── transcribe_chunk.py         POST /api/transcribe-chunk (require_auth 401/403, <= 4.2 MB -> 413, inoltro Groq Whisper verbose_json + word/segment timestamps).
│   ├── translate_batch.py          POST /api/translate-batch (require_auth 401/403, <= 25 segmenti, prompt arabo egiziano العامية المصرية senza response_format, mode batch|metadata con tag bilingui AR+IT <= 500 char|sync_ar).
│   └── find_short.py               POST /api/find-short (require_auth 401/403, anti-overlap <= 15%, compattazione <= 12k char, hashtag e YouTube Tags bilingui AR+IT <= 500 char).
├── vercel.json                     Configurazione deploy same-origin Vercel (buildCommand, outputDirectory="public", rewrites /api/* e cache vendor/font).
├── run.bat                         Avvia l'app con finestra console di debug (PYTHONUNBUFFERED=1).
├── start_clipflow_silent.vbs       Avvia l'app silenziosamente via pythonw.exe --no-browser, attende /health=200 (max 15s) e apre una sola scheda.
├── stop_clipflow.vbs               Arresta in modo pulito il server locale ClipFlow sulla porta 8765 senza Task Manager.
├── crea_icona_desktop.bat          Crea il collegamento "ClipFlow" sul Desktop verso start_clipflow_silent.vbs con icona frontend/static/clipflow.ico.
├── backend/
│   ├── api.py                      Route REST, validazione/risposte HTTP e collegamento ai servizi.
│   ├── models.py                   Schemi Pydantic, vincoli e valori ammessi delle API.
│   ├── database.py                 Indice SQLite dei progetti (WAL).
│   ├── project_manager.py          Progetti, project.json, migrazioni e scrittura atomica.
│   ├── file_manager.py             Import video, metadati e integrità del sorgente.
│   └── services/
│       ├── downloader_service.py   Job yt-dlp e download YouTube.
│       ├── audio_service.py       Estrazione/compressione/chunk audio.
│       ├── groq_service.py        Trascrizione Groq, job e modifica esplicita della trascrizione.
│       ├── llm_translation_service.py Traduzione, fallback provider, sync-ar e approvazioni.
│       ├── metadata_service.py    FFmpeg/FFprobe e analisi media.
│       ├── music_service.py       Libreria musica locale (data/Music), validazione FFprobe e stream.
│       ├── cleanup_service.py     Pulizia sicura file temporanei (.tmp/.partial, frame cache <= 12 / >24h) all'avvio e in chiusura.
│       ├── preferences_service.py Persistenza atomica preferenze utente su disco (impostazioni_utente.json: lingua, preset personalizzati, ultima vista).
│       ├── settings_service.py    Persistenza atomica impostazioni progetto (_dati_app/settings.json o legacy settings.json) e ultimo video (last_settings.json).
│       ├── shorts_finder_service.py AI Shorts Finder (Groq/OpenRouter, cooldown 429) + memoria anti-duplicati (shorts_history.json).
│       ├── subtitle_service.py    Cue SRT/VTT/ASS, Word Box Pill (HarfBuzz), Titolo Hook, Trim, upload font, frame cache anteprime e download.
│       └── render_service.py      Auto-detect GPU (NVENC/QSV/AMF + fallback libx264), Preview cachata, Trim, audio ducking, storico MP4 e job con ETA.
├── frontend/
│   ├── templates/index.html        Interfaccia unica trilingue Light/Dark Mode (Arabo RTL default + Italiano LTR + Inglese LTR, 43 ID flow-*, script anti-flash tema in <head>, boot loader e audio review).
│   └── static/
│       ├── clipflow.ico            Icona multi-size (32/64/256px) usata come favicon e icona Desktop Windows.
│       ├── css/style.css           Stili Light + Dark Mode (`[data-theme="dark"]`) RTL/LTR logici, griglia visuale font, gestore template stile, overlay realistici YouTube Shorts & TikTok (`pointer-events: none`) e stage live `<video>+<canvas>`.
│       └── js/
│           ├── vendor/
│           │   ├── mp4box.all.min.js Demuxer MP4 client-side vendored (locale, zero CDN).
│           │   └── mp4-muxer.js      Muxer MP4 fastStart client-side vendored (locale, zero CDN).
│           ├── runtime_adapter.js    Rilevamento modalità runtime ("local-python" default | "web-vercel" via window.CLIPFLOW_MODE o GET /api/runtime-info) + feature flags (`youtube`, `server_render`, `open_folder`, `login_auth`).
│           ├── fs_workspace_store.js Storage cartella reale PC (File System Access API: solo handle in IndexedDB clipflow_fs_handles, mai MP4; font custom `.ttf`/`.otf`/`.woff2`; fallback sicuro non-Chromium).
│           ├── mp4_audio_utils.js    Helper condiviso Livello 1+2 (`window.ClipFlowMp4Audio`): scanner top-level `moov`-in-fondo (<64B I/O), `detachMp4Sample`/`toValidByteView`/`resolveSampleBytesRange` (anti-mutazione `releaseUsedSamples` + lettura diretta a batch da `File`), parser `esds`/`wave`, filtro `tmcd`/vuote, probing `AudioDecoder` Premiere, ADTS 7B + `decodeAudioData` streaming 90s, diagnostica separata `L1|L2|L3` e downmix 5.1/7.1.
│           ├── wasm_media_fallback.js Livello 3 universale lazy (`window.ClipFlowWasmFallback`): single-thread `ffmpeg.wasm` + `WORKERFS` con `classWorkerURL`/`coreURL`/`wasmURL` convertiti in same-origin Blob URL (zero COOP/COEP, zero blocchi cross-origin Worker su CDN, 0 KB su MP4 standard) per `.mkv/.avi/.webm/.wmv/.flv/.mts/.m2ts/.ts/.mxf/.mpg/.3gp` e `AC-3/E-AC-3/DTS/PCM/ALAC/WMA`.
│           ├── browser_audio_extractor.js Estrazione audio 3 livelli ESCLUSIVAMENTE per Groq Whisper (WebCodecs con probing bitrate Windows Media Foundation + fallback WAV streaming <= 3.5 MB -> Livello 2 ADTS streaming -> Livello 3 `ffmpeg.wasm` WORKERFS; `playbackBlob: null`, mai riutilizzato per playback o export).
│           ├── local_renders_store.js Cronologia locale MP4 esportati dal browser (OPFS clipflow_renders/ + fallback IndexedDB).
│           ├── canvas_compositor.js  Motore condiviso 1:1 video + crop continuo + sfondo sfocato 16:9 + sottotitoli + Word Box Pill + 5 Titoli Hook.
│           ├── browser_renderer.js   Motore additivo di rendering MP4 nel browser sempre in Alta Qualità (WebCodecs + scanner `moov`-at-end + passthrough AAC con ASC pulito o Livello 1/2 ADTS stereo 48 kHz 256 kbps + StreamTarget su disco).
│           └── studio_flow.js        Home, Scheda Progetto unificata, Survey 7 passi, Login Username+Password, supporto multi-estensione universale in web-vercel, player video originale in Revisione Testi e Preview AI Shorts, lazy FontFace loading e boot F5 deterministico.
├── fonts/                           12 font OFL statici inclusi (8 bilingui AR+Latino + 4 Latino ad alto impatto) disponibili a ASS/libass e public/api/fonts/.
│   ├── Cairo-Regular.ttf / Cairo-Bold.ttf
│   ├── Tajawal-Bold.ttf / Almarai-ExtraBold.ttf / Alexandria-Bold.ttf / IBMPlexSansArabic-Bold.ttf / ReadexPro-Bold.ttf / Rubik-Bold.ttf
│   └── Montserrat-ExtraBold.ttf / Poppins-Bold.ttf / BebasNeue-Regular.ttf / Anton-Regular.ttf
├── tests/                           Unittest backend e regressioni JS frontend.
├── data/                             Progetti, cache temporanee, log e database locale.
├── CHANGELOG.md                      Cronologia funzionale.
└── docs/PROJECT_STATUS.md            Stato fasi, test e collaudi manuali.
```

Le cartelle di progetto usano il layout pulito `I Miei Progetti/<Nome>/` (`1 - Video Originale/`, `2 - Video Pronti/`, `3 - Testi/` con `.txt`/`.srt` auto-esportati, `_dati_app/` per `project.json`, `settings.json`, `transcripts/`, `audio/`, `render_manifests/`) con piena retrocompatibilità in lettura su `data/Projects/<nome>/`. Tutti i percorsi salvati in SQLite e nei JSON sono 100% relativi (POSIX) con recupero resiliente di eventuali record assoluti legacy.

## Stato attuale — App 100% Portatile USB, UX Cartelle Pulita, Leggerissima & Rendering WebCodecs/FFmpeg

Tutte le funzionalità backend, frontend, packaging portatile e deploy Web/Vercel (branch `web-vercel`) sono implementate e verificate automaticamente. La suite corrente ha **155 test unittest superati** (`134` desktop/backend + `21` serverless/build Vercel), oltre a `compileall`, `node --check` su tutti e 9 i file JS (`runtime_adapter.js`, `fs_workspace_store.js`, `mp4_audio_utils.js`, `wasm_media_fallback.js`, `browser_audio_extractor.js`, `local_renders_store.js`, `canvas_compositor.js`, `browser_renderer.js`, `studio_flow.js`), `tests/test_frontend_sync.js`, `tests/test_web_audio_chunking.js`, controllo DOM 1:1 (`43` ID HTML, `41` ref JS, `0` duplicati, `0` mancanti) e dry-run `scripts/build_vercel_public.py` (`13 static files, 12 font files`).

Funzionalità operative complete:

- **Branch `web-vercel` — Fix Critico `EncodedAudioChunkInit` (`releaseUsedSamples` mutation), Hydration da `File` & Blob Worker `ffmpeg.wasm`:**
  - **Causa radice risolta:** in `MP4Box`, `releaseUsedSamples(id, last.number)` esegue `e.data = null` **in-place** sui riferimenti dei sample restituiti da `onSamples`, azzerando `sample.data` su `N-1` sample subito prima di Livello 1 (`EncodedAudioChunk`) e facendo saltare Livello 2 (ADTS); inoltre Livello 3 (`@ffmpeg/ffmpeg@0.12.10` da CDN) non passava `classWorkerURL` come Blob URL same-origin, venendo bloccato dalla Same-Origin Policy dei Web Worker su Vercel.
  - **Fix applicati (`mp4_audio_utils.js`, `browser_audio_extractor.js`, `browser_renderer.js`, `wasm_media_fallback.js`):**
    - `toValidByteView(raw)` e `detachMp4Sample(s)`: copiano sempre i byte validi (`ArrayBuffer`/`ArrayBufferView` con `byteLength > 0` rispettando `byteOffset`/`byteLength`) su un oggetto staccato **prima** di chiamare `mp4box.releaseUsedSamples(id, last.number + 1)` (sia in `browser_audio_extractor.js` sia su video+audio di `browser_renderer.js`).
    - `resolveSampleBytesRange(fileOrBlob, samples, start, count)`: quando `sample.data` è assente/nullo ma `offset`/`size` sono validi, legge i byte direttamente dal `File` originale unendo intervalli vicini (`<= 64 KB` gap, `<= 4 MB`/slice) sia per Livello 1 (`EncodedAudioChunk`/`EncodedVideoChunk`) sia per Livello 2 (ADTS `decodeAudioData`).
    - Guardia esplicita `data instanceof Uint8Array && data.byteLength > 0` prima di ogni `new EncodedAudioChunk`/`new EncodedVideoChunk` con messaggio diagnostico dettagliato (`typeof`, `offset`, `size`, `number`, `keys`) e report separato **`L1=... | L2=... | L3=...`** in `formatAudioDiagnosticSummary`.
    - `wasm_media_fallback.js`: scarica `814.ffmpeg.js`, `ffmpeg-core.js` e `ffmpeg-core.wasm` in same-origin `Blob` URL passando `classWorkerURL`, `coreURL` e `wasmURL` a `ffmpeg.load(...)` senza toccare header COOP/COEP.
- **Branch `web-vercel` — Fix Audio Adobe Premiere Pro (`mp4a.40.2`) & Supporto Universale Multi-Formato Client-Side (3 Livelli):**
  - **Diagnostica reale risolta:** individuati e risolti 4 bug reali su export Adobe Premiere Pro in Chrome/Edge Windows: (1) `AudioEncoder` Media Foundation rifiutava `16 kHz / 32 kbps` mascherando il fallimento come errore `AudioDecoder` e attivando il vecchio tetto `120 MB` in memoria; (2) `esds` Premiere a 5 byte / lunghezze padded `0x80 0x80 0x80` e `wave->esds` nei `.mov`; (3) file non-Fast-Start con `moov` in fondo che facevano terminare prematuramente il loop `offset < totalSize` prima di leggere `mdat`; (4) tracce `tmcd` (timecode) / vuote e audio multicanale 4ch/5.1.
  - **Livello 1 — Fix nativo WebCodecs + MP4Box (`mp4_audio_utils.js`, `browser_audio_extractor.js`, `browser_renderer.js`):** scanner top-level dei box MP4 (`scanMp4TopLevelBoxes`, legge `<64 B` anche su file da `3+ GB` con `largesize` 64-bit) che alimenta `moov` prima di streammare `mdat`; parsing `esds`/`wave` sicuro su `byteOffset`/`byteLength` + `AudioSpecificConfig` 2 byte sintetizzato (`[0x11, 0x90]` AAC-LC 48k stereo); filtro tracce `tmcd`/vuote; probing ordinato `AudioDecoder.isConfigSupported` (esds -> 2B AAC-LC -> senza description -> HE-AAC `mp4a.40.5` -> multicanale con downmix ITU-R 5.1/7.1); probing bitrate `AudioEncoder` fino a `96/128 kbps @ 44.1/48 kHz` con fallback streaming WAV `<= 3.5 MB`; diagnostica trilingue AR/IT/EN dettagliata.
  - **Livello 2 — Fallback streaming ADTS -> `decodeAudioData` a 0 KB extra (`mp4_audio_utils.js`, `browser_audio_extractor.js`, `browser_renderer.js`):** rimosso il vecchio limite `120 MB` sull'intero file; incapsula in streaming i soli sample AAC in blocchi temporali da `90 s` con header **ADTS 7 byte** puro JS, decodifica blocco-per-blocco con `decodeAudioData()` rilasciando subito la memoria (RAM piatta anche su export Premiere multi-GB, sia per Whisper sia per il mix audio in export MP4).
  - **Livello 3 — Supporto multi-estensione universale con `ffmpeg.wasm` lazy + `WORKERFS` (`wasm_media_fallback.js`, `studio_flow.js`, `index.html`):** zero KB di WASM scaricati su MP4/MOV standard; caricato on-demand (single-thread `@ffmpeg/ffmpeg@0.12.10` + `@ffmpeg/core@0.12.6`, **nessun header globale COOP/COEP** su `vercel.json`, mirror jsDelivr/unpkg + override locale `window.CLIPFLOW_FFMPEG_WASM_BASE` per eventuale self-hosting in `frontend/static/js/vendor/ffmpeg/`) su `.mkv`, `.avi`, `.webm`, `.wmv`, `.flv`, `.mts`, `.m2ts`, `.ts`, `.mxf`, `.mpg`, `.mpeg`, `.3gp` o codec `AC-3`/`E-AC-3`/`DTS`/`PCM`/`ALAC`/`WMA`; monta `File` con `WORKERFS` senza copiare GB in RAM WASM; per Whisper genera chunk `.m4a` `<= 3.5 MB` (`16 kHz` mono `32 kbps`, overlap `1.5 s`, `playbackBlob: null`); per la riproduzione/export esegue remux veloce `-c:v copy -c:a aac -b:a 256k` (o transcode H.264 solo se necessario con avviso/progresso trilingue) salvabile in `1 - Video Originale/`.

- **Branch `web-vercel` — Pacchetto Collaudo Vercel (6 fix & upgrade critici, ZERO YouTube in web-vercel):**
  - **1. Login Username + Password con cookie 30 giorni (`api/_auth.py`, `api/auth.py`, `api/runtime_info.py`, `runtime_adapter.js`, `studio_flow.js`, `style.css`):** riattivata protezione auth via `CLIPFLOW_USERNAME`, `CLIPFLOW_PASSWORD`, `SESSION_SECRET` (`hmac.compare_digest`, HTTP `503` se mancanti), cookie `clipflow_session` HMAC-SHA256 valido **30 giorni** (`HttpOnly; Secure; SameSite=Lax; Path=/`, `CLIPFLOW_ALLOW_INSECURE_COOKIE=1` solo nei test HTTP), protezione `require_auth` (`401`/`403`) su `transcribe_chunk`, `translate_batch`, `find_short`; `GET /api/runtime-info` restituisce `login_auth: true, youtube: false`; UI modale minimal (Light/Dark + `AR|IT|EN`) con mostra/nascondi password, invio con `Enter` e pulsante discreto Logout in topbar.
  - **2. Fix Critico Audio — Zero Compressione nei Timestamp e nell'Export MP4 + Video in Movimento (`browser_audio_extractor.js`, `browser_renderer.js`, `studio_flow.js`):**
    - I chunk AAC mono 32 kbps in `browser_audio_extractor.js` sono usati **esclusivamente** per Groq Whisper (`playbackBlob: null`, `whisperOnly: true`, mai salvati su disco né riutilizzati).
    - **Revisione Testi:** premendo `▶` su qualsiasi segmento riproduce direttamente il `<video>` sorgente originale (`sourceFile` ObjectURL) con audio nativo non compresso e fotogrammi/sottotitoli in movimento, con stop automatico esatto a `segment.end`.
    - **Export MP4 (`browser_renderer.js`):** demux video + audio originale in un unico passaggio chunked `file.slice`; **passthrough AAC diretto** (copia bit-esatta zero ricompressione) quando non c'è musica/ducking e la traccia è AAC, oppure decodifica WebCodecs `AudioDecoder` dai sample originali + mix/ducking + ricodifica stereo 48 kHz **`256 kbps`** (fallback `192 kbps`).
  - **3. Rimozione Selettore Qualità (Export Sempre Bloccato alla Massima Qualità):** rimossi tutti i controlli/card di scelta qualità dal Passo 7; export sempre fissato su massima qualità (`1080p`, `imageSmoothingQuality="high"`, `>= 16 Mbps` @30fps / `>= 24 Mbps` @60fps, H.264 High Profile + `prefer-hardware`, audio originale/256k stereo), con solo badge informativo fisso non modificabile (`.flow-hq-summary`).
  - **4. Player Integrato Video + Audio Originale per AI Shorts (`studio_flow.js`, `style.css`):** controller `ShortPreview` integrato sia al Passo 2 (aperto automaticamente al termine della ricerca AI e su ogni Short) sia nella Scheda Progetto: riproduce `sourceFile` strettamente in `[start_seconds, end_seconds]` con audio originale, Play/Pausa, barra di avanzamento relativa (`00:00 / 00:42`), Loop ON/OFF, Volume/Muto e cleanup completo dei listener al cambio vista.
  - **5. Pacchetto Curato di 12 Font OFL + Caricamento Lazy On-Demand + Upload `.ttf/.otf/.woff2` (`fonts/`, `scripts/build_vercel_public.py`, `fs_workspace_store.js`, `studio_flow.js`):** inclusi 10 nuovi font OFL statici verificati con `fontTools` (`Tajawal-Bold`, `Almarai-ExtraBold`, `Alexandria-Bold`, `IBMPlexSansArabic-Bold`, `ReadexPro-Bold`, `Rubik-Bold`, `Montserrat-ExtraBold`, `Poppins-Bold`, `BebasNeue-Regular`, `Anton-Regular`) oltre a `Cairo-Regular`/`Cairo-Bold`; `public/api/fonts/index.json` espone `name`, `family`, `bold`, `category` (`bilingual`/`latin`); caricamento `FontFace` lazy tramite `IntersectionObserver` + hover/focus/click; upload custom esteso a `.ttf`, `.otf` e `.woff2` in `I Miei Font/`.
  - **6. Fix Completo Dark Mode in Modifica Testi (`style.css`):** sostituiti tutti i colori chiari hardcoded con variabili CSS tematiche (`--f-input-bg`, `--f-input-border`, `--f-seg-active-bg`, `--f-green-text`, `--f-danger-border`) eliminando ogni box bianco o testo a basso contrasto in modalità scura.

- **Branch `web-vercel` — Rifinitura Post-Deploy Vercel (7 blocchi UX, Alta Qualità, Overlay Realistici, Template & Dark/EN):**
  - **1. Accesso diretto senza PIN + sicurezza Same-Origin (`api/_auth.py`, `api/auth.py`, `api/runtime_info.py`, `runtime_adapter.js`, `studio_flow.js`):** disabilitato il PIN di default (`pin_auth: false`, `GET/POST /api/auth` → `{authenticated: true, pin_required: false}`), rimossi modal PIN e tasto logout dalla UI; `is_same_origin_request(headers)` verifica coerenza di `Origin`/`Referer` con `Host`/`X-Forwarded-Host` (con equivalenza `localhost`/`127.0.0.1` e blocco HTTP `403` su cross-origin o `Origin: null`).
  - **2. Cartella locale persistente + ripristino esatto dopo `F5` (`fs_workspace_store.js`, `studio_flow.js`):** ripristino silenzioso su permesso `granted`; su `needs-permission` mostra barra compatta con nome della cartella salvata + bottone 1-clic *"Riconnetti cartella [Nome]"* (e link discreto *"Cambia cartella"*). Stato navigazione salvato in URL hash (`#/project/<id>/<tab>`), `localStorage`, `sessionStorage` e `impostazioni_utente.json` (`last_nav`), ripristinando esattamente progetto/tab/short dopo reload o subito dopo il 1-clic di riconnessione.
  - **3. Rimozione `تحديث العربي` + Dimensione Titolo Fisso (`title_font_size`) + Tag bilingui AR + IT (`backend/models.py`, `subtitle_service.py`, `canvas_compositor.js`, `api/find_short.py`, `api/translate_batch.py`, `shorts_finder_service.py`, `studio_flow.js`):** rimosso il pulsante `sync-ar` (`تحديث العربي`) dalla UI; aggiunto controllo dedicato **`title_font_size` (`28–130 px`, slider + `-`/`+` + badge numerico)** al Passo 4 e Passo 5 con parità 1:1 su Canvas, WebCodecs e ASS; `find_short`, `translate_batch` (`metadata`) e `shorts_finder_service` garantiscono sempre hashtag e YouTube Tags bilingui **Arabo + Italiano** (`<= 500` char, senza `#`), mostrati con pillole visive e contatore `XX / 500`.
  - **4. Export Browser MP4 Sempre in Alta Qualità (`browser_renderer.js`, `canvas_compositor.js`):** risoluzione piena `1080×1920` / `1920×1080` senza downscaling, `imageSmoothingEnabled = true` (`"high"`), bitrate dinamico **`>= 16 Mbps`** a 1080p@30fps (**`24–26 Mbps`** a 1080p@60fps+), H.264 High Profile (`avc1.64002a` / `avc1.640032` con fallback Main/Baseline) + `prefer-hardware`, e audio stereo 48 kHz a **`192–256 kbps`** (lasciando `browser_audio_extractor.js` leggero 32 kbps mono `< 3.5 MB` per Whisper).
  - **5. Gestione Template Stile avanzata (`studio_flow.js`, `fs_workspace_store.js`, `backend/models.py`, `style.css`):** salvataggio inline (zero `window.prompt`), lista visuale con swatch reale (font, colori, size sottotitoli e `title_font_size`), applicazione 1-clic, aggiornamento in-place (`tpl-update`), **Predefinito** con stella (`default_preset_id` ereditato automaticamente dai nuovi progetti) ed eliminazione; persistito in `impostazioni_utente.json` + `localStorage` (include `subtitle_style`, `title_overlay.title_font_size`/preset/duration/margin e `background_fill_mode`).
  - **6. Overlay Realistici YouTube Shorts & TikTok solo in Anteprima (`studio_flow.js`, `style.css`):** sostituite le safe-zone generiche con selettore **`Nessuno` | `YouTube Shorts` | `TikTok`** (`pointer-events: none`, mai esportato nell'MP4), canale predefinito **`Chiesa di San Atanasio BO`** (`@ChiesadiSanAtanasioBO` / `@chiesadisanatanasiobo`) personalizzabile, troncamento 2 righe (`...` / `... altro` / `... more` / `... المزيد`) e contatori live (`100` caratteri per titolo Shorts, `2200` per caption TikTok con nota troncamento).
  - **7. UI Trilingue (`AR | IT | EN`) + Dark Mode (`index.html`, `style.css`, `studio_flow.js`):** aggiunta traduzione completa inglese (`en`, `dir="ltr"`) con parità chiavi 100% su `ar`/`it`/`en`, switch compatto `AR | IT | EN` e toggle Sole/Luna Light/Dark Mode (`[data-theme="dark"]`) con script inline anti-flash in `<head>` e persistenza su disco + `localStorage`.
- **Branch `web-vercel` — Blocco 3 (Deploy same-origin Vercel stateless & integrazione completa `studio_flow.js`):**
  - **API Serverless Python 100% stdlib (`api/`):** `api/_auth.py` (verifica PIN con `hmac.compare_digest`, cookie `clipflow_session` HMAC-SHA256 7 giorni `HttpOnly; Secure; SameSite=Lax; Path=/` con `CLIPFLOW_ALLOW_INSECURE_COOKIE=1` solo per test HTTP locali, parser `multipart/form-data` puro in memoria), `api/_llm.py` (catena Groq → OpenRouter senza `response_format` e propagazione `429` + `Retry-After`), `api/runtime_info.py` (`GET /api/runtime-info` pubblico), `api/auth.py` (`GET`/`POST` login/logout), `api/transcribe_chunk.py` (`POST /api/transcribe-chunk`, limite `4.2 MB` → `413`, Groq Whisper `whisper-large-v3-turbo`), `api/translate_batch.py` (`POST /api/translate-batch`, limite `25` segmenti, prompt arabo egiziano `العامية المصرية` identico al locale, `mode: batch|metadata|sync_ar`) e `api/find_short.py` (`POST /api/find-short`, anti-overlap `<= 15%`, YouTube Tags `<= 500` char). Zero modifiche a `backend/api.py`, `main.py`, `llm_translation_service.py` o `requirements.txt`.
  - **Build statico & configurazione (`scripts/build_vercel_public.py`, `vercel.json`, `.gitignore`):** `public/` aggiunto a `.gitignore`; il builder copia solo `index.html` (iniettando `<script>window.CLIPFLOW_MODE = "web-vercel";</script>` senza toccare `frontend/templates/index.html`), `frontend/static/` e i font `fonts/*.ttf/.otf` in `public/api/fonts/files/` + manifest `public/api/fonts/index.json` (zero `.env`, `data/`, `backend/` o `tests/`). `vercel.json` configura `buildCommand`, `outputDirectory: "public"`, `excludeFiles` sulle Lambda, `rewrites` per i 5 endpoint Python + `/api/fonts` e cache immutable per vendor e font.
  - **Integrazione completa `studio_flow.js` + `style.css` (isolata dietro `ClipFlowRuntime.isWeb()`):**
    - Schermata modale PIN Light Mode bilingue AR/IT prima delle chiamate AI + pulsante discreto `Esci` / `خروج` nella topbar e ri-autenticazione automatica su `401`.
    - Onboarding 1-clic cartella locale PC sulla Home (`"Scegli la cartella sul tuo PC"`, `"Riapri cartella"` su `needs-permission`, avviso bilingue Chrome/Edge in fallback).
    - UI adattata: nasconde barra YouTube (`body.mode-web-vercel`), `Apri cartella`, `Verifica frame FFmpeg`, mix preview server e motore `Rendering su Server (FFmpeg)`.
    - Orchestrazione AI client-side completa: `ClipFlowAudioExtractor.extractAudioChunks` → upload sequenziale a `/api/transcribe-chunk` → `mergeChunkTranscripts` → salvataggio locale `original.json` + `.txt`/`.srt` in `3 - Testi/`; traduzione `0s` passthrough se `"No"` oppure batch da `16` (max `2` worker paralleli + backoff `429`) su `/api/translate-batch` + `sync_ar` + `metadata`; AI Shorts Finder su `/api/find-short` con storico `_dati_app/shorts_history.json`; export WebCodecs in streaming diretto via `ClipFlowFSStore.createRenderWritableStream` → `2 - Video Pronti/` (`StreamTarget`) con fallback `triggerDirectDownload`.
- **Branch `web-vercel` — Blocco 2 (Estrazione audio client-side a bassa RAM & merge trascrizioni):**
  - `frontend/static/js/browser_audio_extractor.js` (`window.ClipFlowAudioExtractor`): demux audio a blocchi da `4 MB` (`file.slice` + `MP4Box`, mai `file.arrayBuffer()` sull'intero video), decodifica incrementale WebCodecs `AudioDecoder` → conversione mono + downsampling `16 kHz` a blocchi (`createMonoResampler`) → ricodifica `AudioEncoder` AAC mono `32 kbps` in chunk `.m4a` (`mp4-muxer.js`) chiusi prima di **`3.5 MB`** (o `9 min`) con ring buffer circolare da **`1.5 s`** di overlap sull'audio originale (~96 KB in RAM).
  - Mux simultaneo della traccia continua leggera `playbackBlob` (timestamp monotoni senza duplicare l'overlap) con salvataggio/lettura diretta in `_dati_app/audio/` tramite `ClipFlowFSStore.saveAudioBlob` / `readAudioBlob` per l'ascolto istantaneo in Revisione Testi; fallback controllato `OfflineAudioContext` limitato a clip brevi/medie (`<= 120 MB` / `<= 12 min`) ed errori bilingui espliciti AR/IT su codec non supportati.
  - `mergeChunkTranscripts(chunkResults, overlapSeconds = 1.5)`: somma `startOffset` su segmenti e parole, deduplica parole e frasi (anche parzialmente sovrapposte o con jitter/punteggiatura araba) nella finestra di overlap mantenendo ordine strettamente monotono e lo schema JSON esatto `{ segments, words, text, language, duration }`.
- **Branch `web-vercel` — Blocco 1 (Fondamenta Web/Vercel same-origin a zero file su server e bassa RAM):**
  - `frontend/static/js/runtime_adapter.js` (`window.ClipFlowRuntime`): default `"local-python"` (zero impatto sul desktop); rileva `"web-vercel"` da `window.CLIPFLOW_MODE` o `GET /api/runtime-info` (fallback silenzioso su 404/errore), esponendo `isWeb()`, `supportsDirectoryPicker()` e `getFeatures()` (`youtube`, `server_render`, `open_folder`, `pin_auth`).
  - `frontend/static/js/fs_workspace_store.js` (`window.ClipFlowFSStore`): File System Access API (`showDirectoryPicker({ mode: "readwrite" })`) salvando in IndexedDB (`clipflow_fs_handles`) **solo** handle leggeri (mai file MP4); struttura identica al desktop (`I Miei Progetti/<Nome>/1 - Video Originale / 2 - Video Pronti / 3 - Testi / _dati_app`, `La Mia Musica/`, `I Miei Font/`, `impostazioni_utente.json`), stato `"needs-permission"` per riapertura 1-clic, `attachSourceVideo` handle-first senza duplicare file giganti, `createRenderWritableStream` in `2 - Video Pronti/`, `writeTextExports` in `3 - Testi/` e fallback bilingue AR/IT per browser senza `showDirectoryPicker`.
  - `frontend/static/js/browser_renderer.js`: lettura input a chunk `file.slice` da `2–4 MB` (`demuxMp4FileInChunks`, mai `file.arrayBuffer()` sull'intero MP4) e output streaming diretto su disco con `Mp4Muxer.StreamTarget` (`fastStart: false`, `chunked: true`, `chunkSize: 4 MB`) quando viene passato `writableStream`, mantenendo `ArrayBufferTarget` (`fastStart: "in-memory"`) come fallback retrocompatibile.

- **App 100% Portatile USB & UX delle Cartelle (`config.py`, `project_manager.py`, `file_manager.py`, `music_service.py`, `subtitle_service.py`, `render_service.py`, `scripts/build_portable.py`):**
  - Variabile d'ambiente opzionale `CLIPFLOW_WORKSPACE_DIR` (o rilevamento automatico da `_Sistema/app/`): cartelle utente leggibili `I Miei Progetti/`, `La Mia Musica/`, `I Miei Font/` e cartella tecnica `_Sistema/` (`dati/`, `ffmpeg/bin/`, `python/`, `app/`), con fallback di lettura trasparente sui vecchi percorsi `data/Projects/`, `data/Music/`, `fonts/`.
  - Layout pulito per ogni nuovo progetto: `1 - Video Originale/` (nomi file leggibili, niente UUID), `2 - Video Pronti/` (MP4 sia Browser WebCodecs sia Server FFmpeg con nomi ordinati per data es. `YYYY-MM-DD_HH-MM_Short_9x16.mp4`), `3 - Testi/` (`.txt` e `.srt` puliti aggiornati automaticamente dopo trascrizione/traduzione/editing) e `_dati_app/` per i file tecnici.
  - Pulsante discreto bilingue **`Apri cartella` / `فتح المجلد`** (`POST /api/projects/{id}/open-folder`, `subfolder: root|renders|texts`, anti-traversal/symlink) nella Scheda Progetto e accanto a `Scarica Video MP4`.
  - **Zero dipendenza dall'account browser & 100% percorsi relativi:** preferenze utente salvate su disco (`GET/PUT /api/preferences` → `impostazioni_utente.json`), render browser WebCodecs salvati direttamente in streaming a chunk da 1 MB in `2 - Video Pronti/` (`POST /api/projects/{id}/renders/save-browser`, senza duplicare grossi MP4 in OPFS/IndexedDB) e recupero resiliente di eventuali percorsi assoluti legacy.
  - **Impatto zero su RAM/Disco/CPU:** `FRAME_CACHE_MAX_ENTRIES = 12`, `cleanup_temporary_files()` all'avvio e in chiusura, spegnimento pulito `POST /api/system/shutdown` (solo localhost `127.0.0.1`/`::1`, HTTP 403 da remoto) con uscita Uvicorn pulita e rilascio esplicito di `ArrayBuffer`/`AudioBuffer`/`Blob`/`ObjectURL` in `browser_renderer.js` e `studio_flow.js`.
  - **Packager USB 1-clic (`scripts/build_portable.py`):** genera `dist/ClipFlow_Portatile/` con launcher nativi C# WinExe (`Avvia ClipFlow.exe` con icona incorporata, zero finestra CMD, e `Chiudi ClipFlow.exe`, compilati con `csc.exe` + fallback `.vbs`), `LEGGIMI.txt` bilingue IT+AR, font inclusi, FFmpeg e Python Windows Embeddable opzionale (`--with-python-embed` / `--no-python-embed`, `--include-env`).

- **Crop Continuo `9:16` (`0%–100%`) + Effetto Sfondo Sfocato `16:9` (parità 1:1 Live + WebCodecs + FFmpeg):**
  - Nuovi campi opzionali retrocompatibili `crop_offset_percent: float | None (0..100)` e `background_fill_mode: "blur" | "black" (default "blur")` su `ProjectSettings`, `VideoRenderRequest` e `VideoRenderJob` (inclusi nella chiave frame cache).
  - Su `9:16` largo: 3 tasti rapidi (`Sinistra` `0%` / `Centro` `50%` / `Destra` `100%`) + slider continuo `dir="ltr"` che muove l'inquadratura in tempo reale (`object-position` sul `<video>`, `sx` esatto in `canvas_compositor.js` e `crop_x` continuo in FFmpeg).
  - Su `16:9` da sorgente verticale/stretto: `Sfondo sfocato` (default: FFmpeg `split` + `gblur=sigma=24` + `eq=brightness=-0.06` + `overlay`; Canvas/WebCodecs scratch `240×135` `blur(7px)` ~15× più veloce + velo `rgba(0,0,0,0.28)` + ombra `shadowBlur: 28` + video nitido centrato) oppure `Bande nere` (`"black"`).
- **Cronologia Locale Render Browser (`local_renders_store.js`) + Qualità & Peso stimato (`MB`):**
  - Salvataggio automatico dei Blob MP4 prodotti nel browser in OPFS (`clipflow_renders/`) con fallback automatico IndexedDB; Scheda Progetto mostra in un'unica cronologia (dal più recente) sia i render `Browser` sia i render `Server` con Play `<video>`, Scarica MP4 ed Elimina persistenti anche dopo `F5`/riavvio.
  - Selettore qualità al Passo 7 (`preview` `2.5 Mbps`, `balanced` `4.0 Mbps`, `high` `6.0 Mbps`) con stima live del peso in MB (`estimateRenderSizeBytes`).
- **Sistema Icone SVG Lucide unificato + rifinitura Light Mode (`studio_flow.js`, `style.css`):**
  - Libreria `ICONS` coerente RTL/LTR su topbar, barra YouTube, Home, Scheda Progetto, pillole dei 7 passi, intestazioni, card con `.flow-icon-badge` e Revisione Testi; allineamento uniforme dei color picker al Passo 4 (`.flow-color-grid`/`.flow-color-field`) e auto-seek iniziale al primo cue parlato (`firstCue.start + 0.2s` o `1.5s`) per evitare il frame `00:00` nero.

- **Motore additivo di Rendering Video nel Browser (`canvas_compositor.js` + `browser_renderer.js` + `vendor/mp4box.all.min.js` + `vendor/mp4-muxer.js`):**
  - `ClipFlowCompositor` condiviso 1:1 tra anteprima live e export MP4 (`computeVideoDrawRect` identico al crop 9:16 `left|center|right` e letterbox 16:9 di FFmpeg, sottotitoli, Word Box Pill e 5 Titoli Hook con clamping difensivo contro `NaN`).
  - `ClipFlowBrowserRenderer`: `canRenderInBrowser()` reale con probe codec H.264 hardware/software + AAC, demux MP4Box + `DataStream`, mix audio `OfflineAudioContext` con loop musica, ducking sincronizzato sui segmenti parlati (`light`/`medium`/`strong`), fade-in/out e `DynamicsCompressorNode` limiter, backpressure su `decodeQueueSize`/`encodeQueueSize` (`<= 8`), chiusura rigorosa `frame.close()` nel `finally`, `AbortSignal` per annullamento e muxer `fastStart: "in-memory"`.
  - Al Passo 7 default automatico su **`Rendering nel Browser (Veloce)`** se supportato, con **`Rendering su Server (FFmpeg)`** sempre selezionabile e **fallback automatico trasparente** in caso di codec/browser non supportato (`err.unsupported`). Il file caricato in sessione (`S.localFile`) evita un doppio fetch.
- **4 Fix strutturali frontend (`studio_flow.js`, `index.html`, `style.css`):**
  1. **Canvas anti-freeze / anti-race:** singleton `CanvasLoop` con un solo `requestAnimationFrame` (`needsRedraw` + `try/catch`), `patchStepControls()` che aggiorna solo i controlli senza mai distruggere `<video>`/`<canvas>`, cache globale `loadedFontsCache` (`Map` + `fontLoadSeq`) e `saveSettings()` con debounce `400ms` + `AbortController` + `saveSeq` senza sovrascrivere lo stato UI locale.
  2. **Ascolto istantaneo nella Revisione Testi:** `<audio id="flow-review-audio" preload="auto">` collegato a `GET .../source-media/{media_id}/audio` (FLAC con Range `206`); cliccando `▶` su una frase mette in pausa `<video>`, riproduce subito `[seg.start, seg.end]` con stop automatico (`⏹` per fermare) e allinea silenziosamente il fotogramma sul `<canvas>` senza rallentare l'audio; premendo Play sul player principale ferma subito l'audio di revisione.
  3. **Ricarica pagina (`F5`/`Ctrl+R`) deterministica:** `#flow-boot-loader` visibile finché `restoreFromUrlOrSession()` + `hydrateMediaState()` non hanno risolto progetto, `media_id`, impostazioni, trascrizione, traduzione e job attivi (`/active-jobs`), con `#flow-home-view` nascosto di default per eliminare qualsiasi flash della Home o del Passo 1, URL sincronizzato in tempo reale (`replaceState`/`pushState` + `popstate`) e fallback Home solo su `404` reale.
  4. **Controlli Font & Stile visuali al Passo 4 (zero `<select>`, zero accordion):** Griglia Visuale di Card Font (`.flow-font-grid`) con anteprima `FontFace` reale `"أهلاً • Ciao"` su ogni card + card tratteggiata `+ Carica un nuovo font (.ttf / .otf)`, dimensioni con `A`/`أ` progressivi, diagrammi SVG parole (`1..5 | Tutto`), icone telefono per posizione (`Alto | Centro | Basso`), 4 mini-anteprime realistiche `.flow-box-mini` e icone SVG mirate su colori/bordi/ombra/punteggiatura.

- **Persistenza pagina al Refresh (`F5`/`Ctrl+R`):** stato sincronizzato via query string (`?view=home`, `?view=project&project=<id>`, `?view=survey&project=<id>&step=<n>&media=<id>` con `history.replaceState`/`pushState` + `popstate`) e backup `sessionStorage` (`clipflow.nav.v1`), riaggancio automatico dei job attivi tramite `GET .../active-jobs` e fallback pulito alla Home su `404`.
- **Pipeline background reale e disaccoppiata (`BG_JOBS`):** trascrizione Groq avviata immediatamente dopo upload o import YouTube senza venire mai cancellata cambiando step, con pillola live reale `0%–100%` in topbar (`#flow-bg-pill`).
- **Passo 3 esplicito "Tradurre: Sì o No?" + Skip istantaneo + Traduzione Parallela veloce:**
  - `No, tieni solo la lingua originale`: chiama `POST /api/projects/{id}/source-media/{mid}/skip-translation` (`0` chiamate LLM, `<100ms`, `render-readiness` subito `200`).
  - `Sì, traduci il video`: `LLMTranslationService` esegue batch da `16` segmenti in parallelo (`ThreadPoolExecutor(max_workers=3)`), split automatico in sotto-batch da `8` su JSON troncato/malformato, ri-controllo cooldown `429` anti-storm e fast-path opzionale `trim_start_seconds`/`trim_end_seconds` (traduce solo la finestra Short/Trim ±2s mantenendo intatto lo schema di `translated.json`).
- **Player Video ridisegnato (`dir="ltr"`, `-5s` / `+5s`):** seek bar dedicata con hit-area `30px`, traccia `6px→8px`, tooltip timestamp in hover, scrubbing fluido su `<canvas>`, pulsanti `-5s` / `▶/⏸` / `+5s`, clock `tabular-nums`, supporto Trim/Short e scorciatoie da tastiera (`Spazio`, `←`, `→`).
- **Passo 4 completamente piatto (zero accordion nascosti) + Editor Testi sincronizzato:** switcher `Stile | Modifica Testi` affiancato al video sticky; tutti i controlli visibili a colpo d'occhio su 3 card piatte (`Stili pronti`, `Testo`, `Aspetto & Colori`); editor testi con ricerca rapida, clic su card/timestamp → salto immediato sul video (`seg.start + 0.05s`), evidenziazione automatica della riga attiva, editing live su `<canvas>` e auto-save con ri-approvazione automatica.

- **Interfaccia unica Light Mode bilingue (`studio_flow.js`):** rimossi completamente la vecchia Modalità Avanzata (`project.js`) e `#simple-workspace`; UI unica ariosa e guidata in **Arabo di default (`<html lang="ar" dir="rtl">`)** con switch immediato `العربية | Italiano` (`localStorage: clipflow.ui.lang`), proprietà CSS logiche RTL/LTR e font `Cairo` caricato da `/api/fonts/files/`.
- **Tool Downloader YouTube dedicato sempre visibile:** barra compatta con 4 destinazioni (`MP4 sul PC`, `MP3 sul PC` con pulsante 1-clic `+ Salva nella musica`, `Nel progetto`, `Come musica`), scaricamento diretto sul computer via `GET /api/downloads/{job_id}/file` (`Content-Disposition: attachment`) e flag opzionale `save_to_library` su `POST /api/downloads`.
- **Survey a 7 passi con navigazione `Indietro` sempre libera e trascrizione automatica in background:** al Passo 1 il nome progetto è obbligatorio prima dell'upload; subito dopo upload o import YouTube parte automaticamente la trascrizione Groq in background con pillola live nella topbar (`#flow-bg-pill`). Il Passo 3 permette solo la scelta lingua (nessun pulsante manuale *"Prepara i testi"*) e al passaggio verso il Passo 4 accoda automaticamente traduzione + approvazione ordinata 3/3.
- **Anteprima video interattiva in tempo reale (`<video>` + `<canvas>` 1:1 con FFmpeg/ASS):** streaming Range `206` del video sorgente (`GET /api/projects/{id}/source-media/{media_id}/stream`), caricamento `FontFace` esatto da `GET /api/fonts/files/{filename}`, rendering `requestAnimationFrame` su `1080×1920` / `1920×1080` per sottotitoli, Word Box Pill (`per_word`/`full_line`/`full_plus_word`), evidenziazione e 5 preset Titolo Hook, più pulsante discreto `Verifica frame FFmpeg` e controlli stile semplificati a 3 tab (`Stili pronti`, `Testo & Dimensione`, `Colori & Sfondo`).

- Progetti & Home ricca: crea, apre, rinomina, salva descrizione, elimina con conferma; indice SQLite + JSON versionati (`project.json`, `settings.json`, `shorts_history.json`) e riepilogo Home in `GET /api/projects` (`render_count`, `latest_render_at`, `shorts_count`, `has_transcript`, `has_translation`, `active_media_duration`, `last_output_mode`).
- **Memoria impostazioni per progetto + "Ultimo Video":** `settings.json` atomico per progetto + `data/last_settings.json` globale con fallback automatico `inherited_from_last: true` sui nuovi progetti, auto-salvataggio all'avvio del render e supporto export sia Video Intero (`output_mode="full"`) sia Short/Trim nello stesso progetto.
- **Accelerazione GPU automatica & Frame Cache anteprime:** auto-rilevamento cached (`h264_nvenc` → `h264_qsv` → `h264_amf` → fallback `libx264` con `ultrafast`/`veryfast`/`medium`), endpoint `GET /api/system/capabilities`, fallback automatico a runtime su `libx264` in caso di errore encoder hardware, e cache LRU disco (`data/temp/frame_cache/`, max 40 PNG) per rigenerare le anteprime sottotitoli/crop in `<0.4s` cambiando font/colori/box/titolo sullo stesso secondo.
- **Traduzione veloce con cooldown anti-429 & Sticky Model:** cooldown per modello su HTTP 429 (`60s` o `Retry-After` `5..120s`, skip in `0ms` sui batch successivi), sticky model per il job, attesa limitata max `15s` se tutti i modelli sono in cooldown (stesso cooldown leggero anche su `ShortsFinderService`).
- **Caricatori reali `0%`–`100%` + ETA:** `elapsed_seconds` e `eta_seconds` reali su tutti i 5 job asincroni, `encoder_used` su `VideoRenderJob`, `active_provider`/`active_model` su `TranslationJob` e `ShortsFinderJob`, e `uploadFileWithProgress` (`XMLHttpRequest`) con `%` e MB reali su upload video, musica e font.
- Import MP4/MOV con analisi FFprobe e verifica hash; **Downloader YouTube compatto sempre visibile** (`Video` con auto-import nel progetto attivo oppure `Musica MP3` 192K con import automatico in `data/Music/`).
- Trascrizione Groq asincrona con progresso, ripresa/chunking audio e editor dei segmenti.
- Traduzione italiana e pulizia dell'arabo egiziano con Groq/OpenRouter, fallback configurabile e job; editor bilingue, sync-ar per segmento, metadati e approvazioni persistenti.
- Gate `render-readiness`: trascrizione, traduzioni e metadati devono essere approvati; le operazioni protette rispondono HTTP 409 se il gate non è soddisfatto.
- Sottotitoli SRT/VTT/ASS: **font default `100` (max `180`)**, **upload font diretto `.ttf`/`.otf` (`POST /api/fonts`)**, **preset personali salvabili in `localStorage`**, Word Box Pill a 2 layer (HarfBuzz + Bézier `{\p1}`), **Titolo Hook in cima al video** (5 preset + durata + RTL automatico), modalità Reels, preview FFmpeg sul video reale, **overlay Safe-Zone Reels/TikTok solo in anteprima** e download protetti.
- **Taglio (`Trim`) Inizio/Fine** sincronizzato su sottotitoli ASS (shift a `0:00:00.00`), Titolo Hook, musica fade-out, anteprime e progresso/verifica FFmpeg.
- **AI Shorts Finder da video lunghi (`shorts_finder_service.py`)** con memoria anti-duplicati atomica (`shorts_history.json`, overlap <= 15%, HTTP 409 se non restano finestre libere) + **Pacchetto Social & YouTube Tags** (<= 500 caratteri, copia 1-clic).
- **Musica di sottofondo & Audio Ducking:** libreria locale `data/Music/` (`mp3`/`wav`/`m4a`/`aac`/`ogg`, max 50 MB), anteprima audio mix 12s (`.m4a`), loop automatico (`-stream_loop -1`), `sidechaincompress` + `afade` + `amix` + `alimiter`.
- **Rendering MP4 asincrono 16:9/9:16 + Storico Export + Player HTML5 `<video>`:** streaming Range sicuro (`GET .../renders/files/{filename}`), download (`?download=1`) ed eliminazione protetta (`DELETE`, 409 se in uso).
- **Import MP4/MOV & tolleranza H.264:** verifica FFprobe + check decodifica 1 frame FFmpeg all'import (`HTTP 422` su file illeggibili); download YouTube in formato pulito `bv*[ext=mp4][vcodec^=avc1]+ba[ext=m4a]/b[ext=mp4]/bv*+ba/b`; retry automatico con accurate-seek (`-err_detect ignore_err -max_error_rate 1.0` + `-ss` dopo `-i`) nelle anteprime e resilienza decode nel render MP4.
- **Lanciatore silenzioso Windows & icona dedicata:** `frontend/static/clipflow.ico` (32/64/256px + favicon), `start_clipflow_silent.vbs` (`--no-browser` + attesa `/health`), `stop_clipflow.vbs` e `crea_icona_desktop.bat`.

## Contratto REST corrente

Tutti i path sono relativi a `http://127.0.0.1:8765` (server in ascolto su `0.0.0.0:8765`, configurabile via `CLIPFLOW_HOST`). Gli ID progetto, media e job sono UUID; `segment_id` è stringa. I body JSON non previsti sono assenti. Le date sono ISO-8601. Gli errori FastAPI sono normalmente `{"detail":"messaggio"}`; gli errori di validazione body sono HTTP 422 con `detail` strutturato. Gli endpoint che restituiscono file sono indicati come binari.

### Servizio, dashboard e progetti

| Metodo e path | Input | Risposta |
|---|---|---|
| `GET /health` | — | `200 {"status":"ok"}` |
| `GET /api/system/capabilities` | — | `200 SystemCapabilities`: `{video_encoder, hardware_accelerated, available_encoders}`. |
| `POST /api/system/shutdown` | — (solo localhost `127.0.0.1`/`::1`) | `200 {"status":"shutting_down","cleanup":{...}}`; client remoto → **403**; pulisce file temporanei e arresta Uvicorn in modo pulito. |
| `GET /api/preferences` | — | `200 UserPreferences` da `impostazioni_utente.json` (`language`, `custom_presets`, `last_view`, `updated_at`). |
| `PUT /api/preferences` | JSON `UserPreferences` | `200 UserPreferences` salvato atomicamente su disco in `impostazioni_utente.json`. |
| `POST /api/projects/{project_id}/open-folder` | `{"subfolder?":"root\|renders\|texts"}` | `200 {"status":"opened","subfolder":"..."}`; apre la cartella progetto in Esplora File (validazione anti-traversal/symlink). |
| `GET /api/settings/last` | — | `200 ProjectSettings` da `data/last_settings.json` (o default con font `100`). |
| `PUT /api/settings/last` | JSON `ProjectSettings` | `200 ProjectSettings` salvato atomicamente in `data/last_settings.json`. |
| `GET /` | — | HTML dashboard (`frontend/templates/index.html`). |
| `GET /static/{path}` | asset statico | File CSS/JS; gestito da StaticFiles. |
| `GET /api/projects` | — | `200` array di `ProjectIndexEntry`: `{id,name,created_at,updated_at,last_opened_at,render_count,latest_render_at,shorts_count,has_transcript,has_translation,active_media_duration,last_output_mode}`. |
| `POST /api/projects` | `{"name":"..."}` | `201` `ProjectDocument`. |
| `GET /api/projects/{project_id}` | — | `200` `ProjectDocument`. |
| `GET /api/projects/{project_id}/settings` | — | `200 ProjectSettings` (`settings.json` del progetto; fallback a `last_settings.json` con `inherited_from_last:true`). |
| `PUT /api/projects/{project_id}/settings` | JSON `ProjectSettings` | `200 ProjectSettings` salvato atomicamente in `settings.json` e propagato a `data/last_settings.json`. |
| `PATCH /api/projects/{project_id}` | `{"name":"..."}` | `200` `ProjectDocument` rinominato. |
| `PUT /api/projects/{project_id}` | `{"description":"..."}` | `200` `ProjectDocument` aggiornato. |
| `DELETE /api/projects/{project_id}` | `{"confirm":true}` | `200 {"status":"deleted"}`; `confirm:false` → 400. |
| `POST /api/projects/{project_id}/source` | `multipart/form-data`, campo `file` | `201` `ProjectDocument` aggiornato con `source_media`; solo MP4/MOV. |
| `GET /api/projects/{project_id}/source-media/{source_media_id}/stream` | — | Stream binario `video/mp4` / `video/quicktime` con supporto HTTP Range (`206`) e validazione anti-traversal/symlink; route non inclusa nello schema OpenAPI. |

`ProjectDocument`: `{schema_version:2,id,name,description,created_at,updated_at,source_media:[...]}`. Ogni `SourceMedia` espone `{id,filename,stored_path,sha256,size_bytes,imported_at,duration_seconds,width,height,fps,video_codec,audio_codec,format_name}`.

Errori progetti: 404 non trovato; 409 conflitto/nome duplicato; 400 cancellazione senza conferma; 415 formato non supportato; 422 video non valido; 500 errore dati/IO.

### Download YouTube e trascrizione

| Metodo e path | Input | Risposta |
|---|---|---|
| `POST /api/downloads` | `{"url":"https://...","mode?":"video\|audio_mp3","project_id?":"UUID","save_to_library?":true}` | `202 DownloadJob`; in `video` con `project_id` importa automaticamente nel progetto (`imported_media_id`); in `audio_mp3` estrae MP3 192K (se `save_to_library:true` registra in `data/Music/`, se `false` mantiene il file in `data/Downloads/` per download diretto su PC). |
| `GET /api/downloads/{job_id}` | — | `200 DownloadJob`. |
| `GET /api/downloads/{job_id}/file` | — | File binario scaricato (`Content-Disposition: attachment`, anti-traversal/symlink); job non completato → **409**, job/file mancante → **404**; route non inclusa nello schema OpenAPI. |
| `POST /api/projects/{project_id}/transcriptions` | `{"source_media_id":"UUID","language":"ar"}`; lingua opzionale, default `ar` | `202 TranscriptionJob`. |
| `GET /api/projects/{project_id}/transcriptions/{job_id}` | — | `200 TranscriptionJob`. |
| `GET /api/projects/{project_id}/source-media/{source_media_id}/transcript` | — | `200 TranscriptDocument`. |
| `PUT /api/projects/{project_id}/source-media/{source_media_id}/transcript` | `{"segments":[{"id":"...","start":0.0,"end":1.0,"text":"..."}]}` | `200 TranscriptDocument`; modifica esplicita della trascrizione. |
| `GET /api/projects/{project_id}/source-media/{source_media_id}/audio` | — | Binario `audio/flac`; route non inclusa nello schema OpenAPI. |

`DownloadJob`: `{id,mode,project_id,status,progress,message,filename,imported_media_id,music_track_id,error,elapsed_seconds?,eta_seconds?,created_at,updated_at}`, con `mode` `video|audio_mp3` e status `queued|downloading|completed|failed`.
`TranscriptionJob`: `{id,source_media_id,status,progress,message,error,transcript_path,segment_count,elapsed_seconds?,eta_seconds?,created_at,updated_at}`, status `queued|extracting_audio|transcribing|completed|failed`.
`TranscriptDocument`: `{source_media_id,duration_seconds,text,segments:[{id,start,end,text}]}`.

Errori download: 422 URL rifiutato, 503 prerequisiti mancanti, 404 job. Errori trascrizione: 404 progetto/media/job, 409 già in esecuzione o trascrizione non pronta, 422 input/servizio, 500 dati progetto.

### Provider LLM, traduzioni e approvazioni

| Metodo e path | Input | Risposta |
|---|---|---|
| `GET /api/settings/llm` | — | `200 {"chain":["provider:model",...],"providers":{"groq":bool,"openrouter":bool}}`; non restituisce credenziali. |
| `POST /api/projects/{project_id}/translations` | `{"source_media_id":"UUID","trim_start_seconds?":N,"trim_end_seconds?":N}` | `202 TranslationJob` (parallelo `max_workers=3`, batch `16` con split-fallback a `8`, fast-path finestra trim ±2s opzionale). |
| `POST /api/projects/{project_id}/source-media/{source_media_id}/skip-translation` | `{}` | `200 TranslationDocument` passthrough già approvato (0 chiamate LLM, `<100ms`, `render-readiness` subito `200`; preserva eventuale traduzione reale già esistente). |
| `GET /api/projects/{project_id}/source-media/{source_media_id}/active-jobs` | — | `200 {"transcription": TranscriptionJob \| null, "translation": TranslationJob \| null}` per riaggancio trasparente al refresh. |
| `GET /api/projects/{project_id}/translations/{job_id}` | — | `200 TranslationJob`. |
| `GET /api/projects/{project_id}/source-media/{source_media_id}/translation` | — | `200 TranslationDocument`. |
| `PUT /api/projects/{project_id}/source-media/{source_media_id}/translation` | `{"segments":[{"id":"...","it":"...","ar":"..."}],"metadata":{"title":"...","description":"...","tags":["..."]}}` | `200 TranslationDocument`; timestamp originali riassociati dal backend. |
| `POST /api/projects/{project_id}/source-media/{source_media_id}/translation/segments/{segment_id}/sync-ar` | `{"it":"testo italiano"}` | `200 TranslationDocument`; solo segmento indicato. |
| `PUT /api/projects/{project_id}/source-media/{source_media_id}/translation/approvals` | `{"item":"transcript|translation|metadata","status":"reviewed|approved"}` | `200 TranslationDocument`. |
| `GET /api/projects/{project_id}/source-media/{source_media_id}/render-readiness` | — | Gate superato: `200 {"ready":true,"missing_approvals":[]}`; non pronto/obsoleto: **409** `{"detail":"..."}`. |

`TranslationJob`: `{id,source_media_id,status,progress,message,error,translated_count,segment_count,active_provider?,active_model?,elapsed_seconds?,eta_seconds?,created_at,updated_at}`, status `queued|translating|completed|failed`.
`TranslationDocument`: `{schema_version,source_media_id,source_fingerprint,model,provider,models_used,status,metadata,segments,failed_segment_ids,approvals,updated_at}`. Segmento: `{id,start,end,it,ar,status}`; approvazioni hanno chiavi `transcript`, `translation`, `metadata` e valori `draft|ai_draft|reviewed|approved`. Metadata: `{title,description,tags}`.

Errori: 404 progetto/media/job; 409 traduzione/trascrizione non pronta, sorgente obsoleta, stato già attivo o gate; 422 dati/ID/approvazione/input non validi; 429 rate limit nel sync-ar; 503 configurazione/timeout/provider temporaneamente non disponibile; 500 dati corrotti. Un salvataggio effettivo revoca e persiste a `draft` l'approvazione del gruppo modificato.

### Font, musica, AI Shorts Finder, sottotitoli e rendering

| Metodo e path | Input | Risposta |
|---|---|---|
| `GET /api/fonts` | — | `200 [{"filename":"...ttf","family":"..."}]`. |
| `GET /api/fonts/files/{filename}` | — | File binario `font/ttf` o `font/otf` (`Cache-Control: public, max-age=3600`) per caricamento `FontFace` su `<canvas>`; allowlist `.ttf`/`.otf` con anti-traversal/symlink (404 altrimenti); route non inclusa nello schema OpenAPI. |
| `POST /api/fonts` | `multipart/form-data`, campo `file` | `201 SubtitleFontOption`; accetta `.ttf`/`.otf` (max 15 MB, validato con `fontTools.ttLib.TTFont`; 415 formato non valido, 422 corrotto). |
| `GET /api/music` | — | `200` array di `MusicTrack` (`data/Music/library.json`). |
| `POST /api/music` | `multipart/form-data`, campo `file` | `201 MusicTrack`; accetta `mp3|wav|m4a|aac|ogg` (max 50 MB, FFprobe). |
| `GET /api/music/{track_id}/stream` | — | Stream binario audio della traccia; route non inclusa nello schema OpenAPI. |
| `DELETE /api/music/{track_id}` | — | `200 {"status":"deleted"}`; in uso da render attivo → **409**. |
| `POST /api/projects/{project_id}/shorts/jobs` | JSON `FindShortRequest`: `{source_media_id,target_duration_seconds?,topic_hint?}` | `202 ShortsFinderJob`; ricerca asincrona con percentuale live `0..100` (404 media/progetto, 409 trascrizione mancante o job già attivo). |
| `GET /api/projects/{project_id}/shorts/jobs/{job_id}` | — | `200 ShortsFinderJob` (polling live `progress`, `message`, `clip`, `error_code`). |
| `POST /api/projects/{project_id}/shorts/find` | JSON `FindShortRequest`: `{source_media_id,target_duration_seconds?,topic_hint?}` | `201 ShortClipCandidate` (sincrono retrocompatibile); persistito in `shorts_history.json` con anti-overlap <= 15%. Se non restano intervalli liberi → **409**. |
| `GET /api/projects/{project_id}/source-media/{source_media_id}/shorts` | — | `200` array di `ShortClipCandidate` (dal più recente). |
| `DELETE /api/projects/{project_id}/shorts/{clip_id}` | — | `200 {"status":"deleted"}`; elimina dallo storico e libera l'intervallo temporale. |
| `POST /api/projects/{project_id}/source-media/{source_media_id}/subtitles` | JSON `SubtitleGenerationRequest` (anche `{}`): `{style_options?,preview_at_seconds?,preset?,karaoke?,title_overlay?,trim_start_seconds?,trim_end_seconds?}` | `200 {"downloads":{"srt":"URL","vtt":"URL","ass":"URL"},"preview_url":"URL","preview_timestamp_seconds":N}`. |
| `GET /api/projects/{project_id}/source-media/{source_media_id}/subtitles/{output_name}` | `output_name=srt|vtt|ass|preview` | File binario; PNG per `preview`, altrimenti download del sottotitolo. Route non inclusa nello schema OpenAPI. |
| `POST /api/projects/{project_id}/renders/preview` | JSON `VideoRenderRequest` | PNG `image/png`, anteprima crop + ASS + Titolo + Trim sul video reale; route non inclusa nello schema OpenAPI. |
| `POST /api/projects/{project_id}/renders/music-preview` | JSON `MusicPreviewRequest` | Audio `audio/mp4` (`.m4a` AAC, 3–30s), anteprima mix voce + musica + ducking; protetto da gate 409; route non inclusa nello schema OpenAPI. |
| `POST /api/projects/{project_id}/renders/save-browser` | `multipart/form-data`: `file` (MP4), `aspect_ratio?`, `output_mode?`, `quality_preset?`, `source_media_id?`, `trim_start_seconds?`, `trim_end_seconds?` | `201 RenderedVideoEntry` (`source:"browser"`); streaming a chunk da 1 MB in `2 - Video Pronti/`, verifica header `ftyp` MP4 e anti-traversal (422 su payload/nome non validi). |
| `GET /api/projects/{project_id}/renders` | — | `200` array di `RenderedVideoEntry` (storico MP4 del progetto ordinato dal più recente, inclusi render `browser` e `server`). |
| `GET /api/projects/{project_id}/renders/files/{filename}` | query opzionale `?download=1` | Stream `video/mp4` con supporto Range per `<video>` inline (o `attachment` se `download=1`); path traversal → **404**; route non inclusa nello schema OpenAPI. |
| `DELETE /api/projects/{project_id}/renders/files/{filename}` | — | `200 {"status":"deleted"}`; file in scrittura da render attivo → **409**. |
| `POST /api/projects/{project_id}/renders` | JSON `VideoRenderRequest` | `202 VideoRenderJob`. |
| `GET /api/projects/{project_id}/renders/{job_id}` | — | `200 VideoRenderJob` aggiornato per polling. |
| `POST /api/projects/{project_id}/renders/{job_id}/cancel` | — | `200 VideoRenderJob` aggiornato; non attivo/completato → 409. |
| `GET /api/projects/{project_id}/renders/{job_id}/download` | — | MP4 `video/mp4`; route non inclusa nello schema OpenAPI. |

`SubtitleStyleOptions` (opzionale, default server): `font_family`, `arabic_font_size` (20–180, default `100`), `italian_font_size` (16–180, default `100`), `bold`, `text_color`, `highlight_color`, `outline_color`, `outline_width` (0–12), `background_enabled`, `background_color`, `background_opacity` (0–100), `vertical_position` (0–80), `language_mode` (`both_it_top|both_ar_top|ar_only|it_only`), `max_words_per_cue` (null o 1–12), `highlight_mode` (`none|active_word|progressive|reels_type_highlight|reels_type_active`), `highlight_target` (`ar|both`), `strip_punctuation`, `box_mode` (`none|per_word|full_line|full_plus_word`), `box_color` (default `#B061FF`), `box_line_color` (default `#14141A`), `box_opacity` (0–100, default `100`), `box_padding_x` (0–40, default `10`), `box_padding_y` (0–30, default `4`), `box_radius` (0–30, default `10`), `shadow_opacity` (0–100, default `65`), `shadow_distance` (0–12, default `2.0`).

`MusicTrack`: `{id,filename,original_name,duration_seconds,size_bytes,audio_codec,sample_rate,channels,created_at}`.
`BackgroundMusicOptions` (opzionale su `VideoRenderRequest`, default `null`): `enabled` (bool, default `false`), `track_id` (richiesto se `enabled:true`, validato contro path traversal), `music_volume` (`0.0..1.0`, default `0.25`), `ducking_enabled` (bool, default `true`), `ducking_strength` (`light|medium|strong`, default `medium`), `fade_in_seconds` (`0.0..10.0`, default `1.0`), `fade_out_seconds` (`0.0..10.0`, default `2.0`).
`MusicPreviewRequest`: `{source_media_id,start_seconds?,duration_seconds?,background_music}`.
`FindShortRequest`: `{source_media_id,target_duration_seconds:15..180 (default 60),topic_hint?:str (max 200)}`.
`ShortClipCandidate`: `{id,source_media_id,start_seconds,end_seconds,duration_seconds,title_hook,social_title,social_description,hashtags:[str],youtube_tags:str (max 500 senza #),reason,created_at}`.
`ShortsFinderJob`: `{id,project_id,source_media_id,status,progress,message,error,error_code,clip?,active_provider?,active_model?,elapsed_seconds?,eta_seconds?,created_at,updated_at}`; status `queued|loading|analyzing|validating|completed|failed`; `error_code` = `409` se finestre esaurite.
`RenderedVideoEntry`: `{filename,size_bytes,created_at,aspect_ratio?,quality_preset?,source_media_id?,job_id?,trim_start_seconds?,trim_end_seconds?,stream_url,download_url}`.
`ProjectSettings`: `{subtitle_style:SubtitleStyleOptions,title_overlay:TitleOverlayOptions,background_music:BackgroundMusicOptions,aspect_ratio:"16:9"|"9:16" (default "9:16"),crop_position:"left"|"center"|"right",crop_offset_percent?:0..100,background_fill_mode:"blur"|"black" (default "blur"),quality_preset:"preview"|"balanced"|"high",output_mode:"full"|"short"|"trim" (default "full"),trim_start_seconds?,trim_end_seconds?,translate_enabled:bool,inherited_from_last:bool,updated_at}`.
`SystemCapabilities`: `{video_encoder:str,hardware_accelerated:bool,available_encoders:[str]}`.
`TitleOverlayOptions` (opzionale su `SubtitleGenerationRequest`, `VideoRenderRequest` e `VideoRenderJob`, default `null`): `enabled` (bool, default `false`), `text` (max 160 char), `preset` (`top_banner|reels_pill|yellow_impact|dark_glass|minimal_bold`, default `top_banner`), `duration_seconds` (`null` = tutto il video oppure `0.5..600.0`, default `4.0`), `top_margin_percent` (`5..35`, default `12`), `title_font_size` (`null` = auto oppure `28..130` px). Renderizzato su Layer 2 (`TitleBox` Bézier `{\p1}` calibrato con HarfBuzz) + Layer 3 (`TitleText`, `Alignment=8`, `{\fad(150,250)}`, `WrapStyle: 0`, RTL automatico se presente arabo).
`SubtitleGenerationRequest`: `style_options?`, `preview_at_seconds?`, `preset?` (`classic|compact|large|reels_box`), `karaoke?`, `title_overlay?`, `trim_start_seconds?`, `trim_end_seconds?`.
`VideoRenderRequest`: `source_media_id` richiesto; `aspect_ratio` (`16:9|9:16`, default `16:9`), `crop_position` (`center|left|right`), `crop_offset_percent?` (`0..100`), `background_fill_mode` (`blur|black`, default `blur`), `style_options?`, `preview_at_seconds?`, `subtitle_preset?` (`classic|compact|large|reels_box`), `karaoke?`, `quality_preset` (`preview|balanced|high`, default `balanced`), `output_mode?` (`full|short|trim`; con `full` esporta sempre l'intero video ignorando eventuali trim/short), `background_music?`, `title_overlay?`, `trim_start_seconds?`, `trim_end_seconds?`.
`VideoRenderJob`: `{id,project_id,source_media_id,status,progress,message,error,aspect_ratio,crop_position,crop_offset_percent?,background_fill_mode,quality_preset,style_options,background_music,title_overlay,trim_start_seconds,trim_end_seconds,output_filename,encoder_used?,elapsed_seconds?,eta_seconds?,created_at,updated_at}`; status `queued|running|completed|failed|cancelled|interrupted`.

Preview, generazione, download sottotitoli, render e download MP4 rispettano tutti `render-readiness`: il backend restituisce **HTTP 409** finché le tre approvazioni non sono valide. Altri errori: 404 risorsa/output/job; 409 rendering già attivo/stato non annullabile/gate; 503 errore FFmpeg o generazione.

FastAPI espone inoltre la documentazione automatica `GET /docs`, `GET /redoc` e `GET /openapi.json`.

## Do-Not-Touch e invarianti

- **Traduzione:** non alterare `backend/services/llm_translation_service.py` senza richiesta esplicita. La catena è Groq + OpenRouter via API OpenAI-compatible; `BATCH_SIZE = 16` con split-fallback automatico a `8` e parallelismo controllato `MAX_PARALLEL_WORKERS = 3`, non aggiungere `response_format`, preservare fallback automatico tra modelli su errori HTTP/rete/timeout e JSON non valido. L'italiano deve restare fedele; l'arabo è pulizia del parlato in dialetto egiziano `العامية المصرية`, **mai Fusha/MSA**.
- **Dati:** `original.json` è la fonte originale. Traduzione, sottotitoli, render e redesign UI non devono riscriverlo; il solo flusso di editing esplicito della trascrizione esistente può salvarvi modifiche deliberate. Non modificare `translated.json` dall'interfaccia se non tramite API. Tutti i JSON persistenti si salvano atomicamente (temp file + replace).
- **Revisioni:** ogni modifica effettiva revoca e persiste a `draft` l'approvazione relativa. Non aggirare `render-readiness`: HTTP 409 è vincolante per export/render/download.
- **ASS/RTL:** mantenere `WrapStyle: 0`; non introdurre `{\q2}`, `\h` rigidi, reset `{\r}` o marker RTL interni tra parole. Embedding RTL ai bordi della riga araba; tag colore uniformi per anti-jitter. Preservare `strip_punctuation` e `reels_type_highlight` / `reels_type_active`. I font devono essere scoperti da `fonts/`; FFmpeg su Windows richiede escaping corretto del filtro e di `fontsdir`.
- **Sicurezza:** non leggere, stampare, loggare, esporre o copiare contenuto/valori da `.env`; mai mettere credenziali nel frontend o nei log. Host predefinito `0.0.0.0` (configurabile via `CLIPFLOW_HOST`); validare percorsi/input (anti-traversal e anti-symlink); subprocess con argomenti separati, mai `shell=True`.
- **Dati multimediali:** non sovrascrivere video sorgente né render completati con file parziali. Mantieni hash sorgente, output temporanei isolati e gate alla pubblicazione.

## Verifica Windows dopo le modifiche

Eseguire dalla root `C:\Users\mekha\Documents\ClipFlow`, usando il venv già presente:

```powershell
.\venv\Scripts\python.exe -m unittest discover -s .\tests -v
.\venv\Scripts\python.exe -m compileall -q .\main.py .\config.py .\backend .\scripts .\tests
node --check .\frontend\static\js\runtime_adapter.js
node --check .\frontend\static\js\fs_workspace_store.js
node --check .\frontend\static\js\browser_audio_extractor.js
node --check .\frontend\static\js\local_renders_store.js
node --check .\frontend\static\js\canvas_compositor.js
node --check .\frontend\static\js\browser_renderer.js
node --check .\frontend\static\js\studio_flow.js
node .\tests\test_frontend_sync.js
node .\tests\test_web_audio_chunking.js
.\venv\Scripts\python.exe -m pip check
```

Risultato di riferimento corrente (`web-vercel`): **151 unittest passati** (`Ran 151 tests in 83.605s OK`); `compileall` (`main.py`, `config.py`, `backend`, `api`, `scripts`, `tests`), `node --check` su tutti i 7 file JS (`browser_audio_extractor.js`, `browser_renderer.js`, `canvas_compositor.js`, `fs_workspace_store.js`, `local_renders_store.js`, `runtime_adapter.js`, `studio_flow.js`), regressioni frontend (`test_frontend_sync.js`), test estrazione/chunking/merge audio (`test_web_audio_chunking.js`), verifica DOM 1:1 (`43` ID HTML, `41` ref JS, `0` duplicati, `0` mancanti), dry-run `build_vercel_public.py` e `pip check` tutti passati. Non dichiarare una modifica riuscita senza aver eseguito i controlli pertinenti e riportato l'output effettivo.

## Prossimi obiettivi

1. **Collaudo finale deploy Vercel su `web-vercel`:** verifica end-to-end su Chrome/Edge desktop (accesso diretto senza PIN, riconnessione 1-clic cartella + ripristino tab dopo `F5`, export WebCodecs `>= 16 Mbps`, template stile con stella Predefinito, overlay YouTube Shorts / TikTok e switch `AR | IT | EN` + Dark Mode).
