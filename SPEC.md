# SPEC.md — ClipFlow (esecuzione deterministica)

Radice: `C:\Users\mekha\Documents\ClipFlow` · App locale Windows · Costo software 0 €.
Utente non tecnico: non scrive codice e non usa il terminale. Tutti i comandi li esegui tu nel terminale integrato.

## 0. REGOLE FERREE (violarle = errore grave)

1. **Nessuna improvvisazione architetturale.** Stack bloccato: Python + FastAPI, HTML/CSS/JS puro (HTMX facoltativo), SQLite, JSON versionati, Groq Whisper, Gemini API, FFmpeg/FFprobe, yt-dlp. Vietati: React, Node a runtime (salvo eventuale runtime JS per yt-dlp, da documentare), Docker, Redis, Celery, ORM pesanti, nuovi framework, rinomina o spostamento di cartelle/file dell'albero sotto.
2. **Una fase alla volta.** Esegui SOLO la fase richiesta. A fine fase: report, STOP, attendi il messaggio esatto "Procedi alla Fase N".
3. **Niente completamento anticipato.** Una fase è "superata" solo se hai ESEGUITO i test AUTO e riportato l'output reale. I test UMANO li esegue l'utente: elencali con istruzioni passo-passo e non dichiararli superati.
4. **Divieto di reinstallare** Python, FFmpeg, FFprobe, Node, né creare un nuovo venv se ne esiste già uno in `C:\Users\mekha\Documents\ClipFlow`. `pip install` ammesso SOLO nel venv esistente, SOLO pacchetti in `requirements.txt` con versioni fissate. Se manca un prerequisito: NON installarlo, riportalo e proponi la soluzione.
5. **Modifiche circoscritte.** Per un bug intervieni solo sul modulo responsabile. Non riscrivere componenti già approvati senza necessità documentata in CHANGELOG.md.
6. **Nessuna perdita di dati.** Mai cancellare/sovrascrivere automaticamente progetti, video originali, trascrizioni approvate, esportazioni. Rendering parziali non sovrascrivono export precedenti. Scritture JSON atomiche (file temporaneo + `os.replace`).
7. **Niente invenzioni.** Non inventare nomi di modelli, endpoint, flag o parametri. Se non sei certo, verifica nella documentazione ufficiale o con una chiamata reale e riportalo. In dubbio: chiedi in 2 righe.
8. **Documentazione obbligatoria a fine fase:** aggiorna `CHANGELOG.md` e `docs/PROJECT_STATUS.md` con: file creati, file modificati, funzionalità, test eseguiti, superati/falliti, problemi aperti.
9. **Comandi distruttivi** (`del`, `rmdir`, `git clean`, `git reset --hard`, ecc.): chiedi conferma esplicita.
10. **Sicurezza:** server solo su `127.0.0.1`; chiavi API solo nel backend (`.env`, mai al frontend, mai nei log, `.env` in `.gitignore`); percorsi e URL validati; FFmpeg/yt-dlp chiamati con lista di argomenti, mai `shell=True`.
11. **Economia di contesto:** all'inizio di ogni fase leggi solo la sezione di quella fase e i file che modifichi.

## 1. DECISIONI TECNICHE BLOCCATE

- **Human-in-the-loop:** stati Bozza IA → Revisionato → Approvato. Nessuna chiamata Groq/Gemini può modificare contenuti approvati. Modificare una traduzione invalida la sua approvazione. Rendering disabilitato finché non sono approvati i contenuti obbligatori.
- **Progetto:** cartella `data/Projects/<nome>/` con `project.json` (schema versionato e validato), `source/`, `audio/`, `transcripts/` (`original.json`, `translated.json`, `subtitles.ass`), `metadata/`, `drafts/`, `renders/`, `logs/`. SQLite (WAL) = solo indice progetti/job. Contenuti = JSON. Il progetto è riprendibile dopo chiusura o spegnimento.
- **Groq:** `GROQ_MODEL=whisper-large-v3-turbo` (ripetibile con `whisper-large-v3`), `response_format=verbose_json`, timestamp segment+word, `language` esplicita se nota. Limite 25 MB gratuito: audio FLAC/MP3 mono 16 kHz, controllo dimensione, chunk con overlap 5 s, offset temporale per chunk, deduplica dei segmenti nell'overlap. Tetto giornaliero audio: se raggiunto, salva e informa. Trascrizione originale conservata per sempre.
- **Gemini:** `GEMINI_MODEL=gemini-3.5-flash-lite`, `GEMINI_MODEL_FALLBACK=gemini-3.5-flash`. Prima dell'uso verifica l'ID con `models.list`; se assente, FERMATI e chiedi. NON passare `temperature` né altri parametri di sampling (rimossi nei 3.x); usa output strutturato/JSON schema. Leggi la guida di migrazione Gemini 3.x prima di scrivere `gemini_service.py`. Input: segmenti `{id, text}`. Output: `{id, it, ar}`. Unione ai timestamp SOLO per `id`; id mancante/duplicato/extra ⇒ traduzione NON approvabile. Mai chiedere timestamp a Gemini. Reinvia solo i segmenti falliti.
- **FFmpeg su Windows:** esecuzione con `cwd` = radice ClipFlow; ASS copiato in `data/temp/render_cache/<job>/`; filtro con percorso relativo e slash: `subtitles=filename=<rel>/subs.ass:fontsdir=fonts`. Ordine filtri: crop → scale → subtitles. `PlayResX/Y` dell'ASS = risoluzione d'uscita. Esecuzione in thread worker con `subprocess.Popen`, `-progress pipe:1 -nostats`, annullamento con `taskkill /T /F`. Niente `uvicorn --reload`. Un solo rendering alla volta; all'avvio i job `RUNNING` diventano `INTERRUPTED`.
- **Arabo:** ASS + libass (shaping complesso) + font Cairo / Noto Sans Arabic (`Fontname` = nome famiglia, non nome file). Stili e eventi separati `IT` e `AR`. Mai invertire o rimodellare caratteri a mano. Anteprima = frame/clip renderizzato da FFmpeg, non VTT del browser.
- **Preset:** Preview / Balanced (`libx264`, `veryfast`, CRF 23, `yuv420p`, AAC 192k, `-movflags +faststart`, FPS originali) / High Quality. Risoluzione originale salvo richiesta. Shorts 1080×1920, crop manuale con anteprima (no riconoscimento volti in v1).
- **Ducking:** `sidechaincompress` + `amix` + `volume`. Parametri: Music Volume, Threshold, Ratio, Attack, Release, Ducking Level. Anteprima audio 30 s.
- **Errori API:** timeout configurabili, retry limitati con backoff, mai loop infinito, salva ogni risposta API prima della fase successiva, i servizi esterni non disponibili non bloccano il lavoro locale. Tabella comportamenti: Groq irraggiungibile → errore + riprova; limite API → salva e informa; Gemini non disponibile → mantieni trascrizione; JSON non valido → una correzione controllata; internet assente → attività locali; FFmpeg fallisce → conserva file e mostra log; disco insufficiente → stop senza cancellare dati.
- **Temporanei:** `data/temp/{audio,thumbnails,previews,render_cache}` separata dai progetti; pulizia solo manuale e mai di file in uso.
- **Downloader:** yt-dlp separato dal montaggio, solo per contenuti autorizzati. Verifica nella documentazione ufficiale se per YouTube serve un runtime JS esterno e riportalo prima di implementare.
- **Privacy:** il tier gratuito Gemini può usare i contenuti per migliorare i prodotti Google. Aggiungi in `.env` il flag `GEMINI_PRIVACY_ACK=false` e mostra un avviso in Impostazioni finché l'utente non lo conferma.
- **Interfaccia:** comprensibile senza conoscenze informatiche; messaggi chiari in italiano.

## 2. ALBERO FILE (esatto, non aggiungere file fuori da qui senza autorizzazione)

```
ClipFlow/
├── main.py  config.py  .env  .env.example  .gitignore  requirements.txt  run.bat
├── CHANGELOG.md   SPEC.md
├── .github/copilot-instructions.md        (5 righe: "leggi SPEC.md, solo la fase corrente")
├── docs/PROJECT_STATUS.md
├── scripts/check_env.py                   (solo Fase 0)
├── backend/
│   ├── __init__.py  api.py  database.py  models.py  project_manager.py
│   ├── job_manager.py  file_manager.py  validators.py  error_handler.py
│   └── services/
│       ├── groq_service.py  gemini_service.py  translation_service.py  metadata_service.py
│       ├── ffmpeg_service.py  audio_service.py  subtitle_service.py  render_service.py
│       ├── crop_service.py  downloader_service.py
│       └── progress_service.py  cleanup_service.py
├── frontend/
│   ├── templates/  index.html dashboard.html project.html editor.html settings.html
│   └── static/  css/style.css · js/{app,project,editor,render,settings}.js · assets/logo.png
├── data/  clipflow.db · Projects/ · Downloads/ · Music/ · Output/ · temp/ · logs/
├── tests/  test_{config,projects,transcription,translation,subtitles,rtl,render,jobs}.py
└── fonts/  Cairo-{Regular,Bold}.ttf · NotoSansArabic-{Regular,Bold}.ttf
```

`.env.example` (solo nomi): `GROQ_API_KEY=` `GEMINI_API_KEY=` `GROQ_MODEL=whisper-large-v3-turbo` `GEMINI_MODEL=gemini-3.5-flash-lite` `GEMINI_MODEL_FALLBACK=gemini-3.5-flash` `GEMINI_PRIVACY_ACK=false` `APP_HOST=127.0.0.1` `APP_PORT=8765`

## 3. FASI (AUTO = lo esegui tu e riporti l'output · UMANO = lo esegue l'utente)

**Fase 0 — Verifica ambiente (SOLA LETTURA).** Crea solo `scripts/check_env.py`, `docs/PROJECT_STATUS.md` e `data/temp/phase0/`. Verifica senza installare nulla: Python e venv esistenti (versioni, percorso, eventuali duplicati); FFmpeg e FFprobe (versione, percorso, build); filtri `subtitles`, `ass`, `sidechaincompress`, `amix`; encoder `libx264` e `aac`; Node presente (solo informativo); yt-dlp presente o no; cartelle e font esistenti.
- AUTO: genera `test.ass` con riga araba (es. «السلام عليكم ورحمة الله 2026») e riga italiana, renderizzalo su 5 s di colore uniforme e salva `data/temp/phase0/frame.png`.
- UMANO: l'utente apre `frame.png` e conferma che le lettere arabe sono unite e lette da destra a sinistra. Se no, FASE 0 NON superata.
- Report: tabella voce/stato/versione/percorso/note. Se manca qualcosa, proponi la soluzione senza applicarla.

**Fase 1 — Scheletro.** Struttura cartelle, FastAPI su 127.0.0.1:8765, `config.py` + `.env`, logging su `data/logs/` senza chiavi, `run.bat` (usa il venv esistente, apre il browser), dashboard vuota.
- AUTO: l'app parte, `GET /health` = 200, test config. UMANO: doppio clic su `run.bat`, il browser si apre sulla dashboard.

**Fase 2 — Dashboard e progetti.** Crea/apri/rinomina/elimina (con conferma) e lista recenti. `project.json` validato e versionato, SQLite indice, salvataggio automatico.
- AUTO: test creazione/lettura/migrazione schema. UMANO: crea progetto, chiudi, riapri, il progetto c'è e i dati sono intatti.

**Fase 3 — Importazione e downloader.** Drag&drop e selezione file, verifica formato, FFprobe (durata, risoluzione, FPS), originale mai modificato, downloader yt-dlp con avanzamento ed errori leggibili.
- AUTO: MP4 e MOV accettati, file non supportato rifiutato, hash dell'originale invariato. UMANO: scarica un contenuto autorizzato.

**Fase 4 — Audio e trascrizione Groq.** Estrazione e compressione audio, controllo dimensione, chunk con overlap e deduplica, chiamata Groq, salvataggio `original.json`, ripresa senza perdere i chunk già ottenuti.
- AUTO: video breve, video lungo (chunking), audio senza voce, interruzione di rete simulata con ripresa. UMANO: trascrizione di un video reale in arabo.

**Fase 5 — Editor trascrizione.** Modifica testo e timestamp, dividi/unisci segmenti, ascolta un segmento, salva.
- AUTO: test persistenza. UMANO: modifica una frase, chiudi l'app, riapri, la modifica c'è.

**Fase 6 — Gemini e traduzione.** Verifica modello con `models.list`, traduzione IT+AR, titolo, descrizione, tag, JSON strutturato, unione per ID, stati Bozza IA.
- AUTO: ogni segmento ha il suo ID; timestamp identici a `original.json`; id mancante/duplicato blocca l'approvazione; errore Gemini non cancella la trascrizione. UMANO: modifica a mano una traduzione.

**Fase 7 — Editor bilingue e approvazioni.** Tabella Tempo | Originale | Italiano | Arabo, modifica diretta, ricerca, navigazione, autosalvataggio, approvazione esplicita per trascrizione/traduzione/metadati; modifica ⇒ invalida approvazione.
- AUTO: il render è rifiutato dal backend se le approvazioni mancano. UMANO: provare il flusso completo di revisione.

**Fase 8 — Sottotitoli e RTL.** Export SRT/VTT, generazione ASS (stili IT e AR, font, posizione, allineamento configurabili), anteprima a frame via FFmpeg.
- AUTO: test su italiano, arabo, frase mista, numeri e punteggiatura; PNG di tutti i casi in `data/temp/previews/`. UMANO (BLOCCANTE): l'utente verifica sui PNG e su una clip esportata che l'arabo sia corretto *nel video esportato*. Corretto nell'editor ma errato nel video = fase NON superata.

**Fase 9 — Rendering.** Orizzontale e verticale 9:16, crop manuale con anteprima, sottotitoli incorporati, export SRT/VTT separati, preset, barra di avanzamento, interruzione controllata, un job alla volta.
- AUTO: render breve in entrambi i formati, controllo durata e sync con FFprobe, annullamento senza file corrotti. UMANO: guarda i due video.

**Fase 10 — Musica e auto-ducking.** Libreria locale, selezione traccia, parametri (volume, threshold, ratio, attack, release, ducking level), anteprima audio 30 s.
- AUTO: render con e senza ducking. UMANO: confronta i due audio.

**Fase 11 — Rifinitura e collaudo.** Monitor RAM/disco/temporanei/processo FFmpeg, messaggi chiari («Trascrizione completata», «Traduzione da revisionare», «Rendering in corso», «Spazio insufficiente», «Connessione API non disponibile»), recupero dopo interruzioni, progetto lungo.
- AUTO: kill dell'app durante un job, riavvio, il job risulta INTERRUPTED e nessun dato è perso. UMANO: una persona non tecnica completa importazione → revisione → export senza aiuto.

**Fase 12 — Pacchetto finale.** Backup ed esportazione progetti, documentazione d'uso in italiano, verifica avvio pulito su Windows. Upload automatico YouTube/TikTok FUORI perimetro.
- AUTO: backup e ripristino di un progetto. UMANO: avvio da zero con `run.bat`.

(Opzionale dopo la Fase 12, solo su richiesta: karaoke per parola intera.)

## 4. FORMATO DEL REPORT DI OGNI FASE

Tabella: file creati · file modificati · funzionalità · test AUTO eseguiti (output reale) · test UMANO da eseguire (istruzioni) · superati/falliti · problemi aperti. Poi termina con: "Fase N completata. Attendo: Procedi alla Fase N+1".

## 5. ISTRUZIONE IMMEDIATA

Esegui **SOLO la Fase 0**. Non creare altro. Non installare nulla. Mostrami il report di verifica e il percorso di `frame.png`, poi FERMATI e attendi il mio messaggio "Procedi alla Fase 1".