# ClipFlow - Stato progetto

## Fase 0 - Verifica ambiente

**Superata:** verifiche AUTO concluse e l'utente ha confermato che il frame ASS arabo/italiano è corretto.

| Voce | Stato | Versione | Percorso / nota |
|---|---|---|---|
| Python nel venv | OK | Python 3.15.3 | `venv\Scripts\python.exe` |
| FFmpeg / FFprobe | OK | 9.1-essentials_build-www.gyan.dev | `C:\ffmpeg\bin`; non sono nel PATH |
| Filtri subtitles, ass, sidechaincompress, amix | OK | - | Tutti disponibili |
| Encoder libx264 e aac | OK | - | Entrambi disponibili |
| Node.js | OK | v26.15.0 | `C:\Program Files\nodejs\node.exe` |
| yt-dlp | Assente in Fase 0; installato in Fase 1 | 2026.12.12 | Venv esistente |
| Frame RTL | OK | - | `data\temp\phase0\frame.png`; confermato dall'utente |

## Fase 1 - Scheletro

**Superata:** test AUTO e avvio manuale da `run.bat` confermati dall'utente.

### File creati

- `requirements.txt`
- `.env`, `.env.example`, `.gitignore`
- `config.py`, `main.py`, `run.bat`
- `backend/__init__.py`, `backend/api.py`
- `frontend/templates/index.html`
- `tests/test_config.py`
- `fonts/Cairo-Regular.ttf`, `fonts/Cairo-Bold.ttf`, `fonts/OFL.txt`
- `CHANGELOG.md`

### Cartelle create

- `backend/services/`
- `frontend/static/css/`, `frontend/static/js/`, `frontend/static/assets/`
- `data/Projects/`, `data/Downloads/`, `data/Music/`, `data/Output/`, `data/logs/`
- `fonts/`, `tests/`

### Funzionalità

- App FastAPI servita esclusivamente su `127.0.0.1`; `GET /health` e dashboard HTML vuota.
- `config.py` carica `.env`, valida host/porta e non espone chiavi nei log.
- Logging su `data/logs/clipflow.log`; `run.bat` usa il venv esistente e avvia l'app, che apre la dashboard nel browser.
- Dipendenze fissate: FastAPI 0.168.1, Uvicorn 0.57.0, yt-dlp 2026.12.12 e FontTools 4.69.1; `venv\Scripts\yt-dlp.exe --version` ha restituito `2026.12.12`.
- Cairo scaricato dal repository ufficiale Google Fonts; font variabile convertito nei file statici Regular (400) e Bold (700), con licenza OFL inclusa.

### Test AUTO eseguiti

- `.\venv\Scripts\python.exe -m unittest discover -s .\tests -v` — **3 test superati** (default/local host, rifiuto host non locale, validazione porta).
- `.\venv\Scripts\python.exe -m compileall -q .\main.py .\config.py .\backend .\tests` — **PASS**.
- `.\venv\Scripts\python.exe -m pip check` — **No broken requirements found**.
- Avvio reale di `main.py` — Uvicorn avviato su `http://127.0.0.1:8765`.
- `GET /health` — **HTTP 200**, corpo `{"status":"ok"}`.
- `GET /` — **HTTP 200**, titolo `ClipFlow`, pagina in italiano.
- Verifica FontTools — Cairo Regular e Bold leggibili come font statici distinti, entrambi con famiglia `Cairo`.
- Processo di collaudo terminato dopo la verifica.

### Test UMANO da eseguire

L'utente ha confermato che `run.bat` apre correttamente la dashboard su `http://127.0.0.1:8765`.

## Fase 2 - Dashboard e progetti

**Stato:** superata; test AUTO e test UMANO confermati dall'utente.

### File creati

- `backend/models.py`
- `backend/database.py`
- `backend/project_manager.py`
- `frontend/static/css/style.css`
- `frontend/static/js/project.js`
- `tests/test_projects.py`

### File modificati

- `backend/api.py`
- `frontend/templates/index.html`
- `docs/PROJECT_STATUS.md`
- `CHANGELOG.md`

### Funzionalità

- Dashboard in italiano con elenco recenti, creazione, apertura, rinomina e cancellazione con conferma esplicita.
- Ogni progetto usa `data/Projects/<nome>/project.json` versionato; la Fase 2 introdusse lo schema 1, aggiornato allo schema 2 in Fase 3, con le cartelle `source`, `audio`, `transcripts`, `metadata`, `drafts`, `renders` e `logs`.
- SQLite in modalità WAL conserva solo indice/metadati di progetto; le note restano in `project.json`.
- Le note si salvano automaticamente con scrittura JSON atomica; apertura aggiorna l'ordine dei recenti.
- La lettura migra il formato `project.json` schema 0 a schema 1; in Fase 3 è stata aggiunta la migrazione da schema 1 a 2. Schemi futuri o file non validi vengono segnalati senza sovrascriverli.
- I percorsi e i nomi progetto sono validati; la cancellazione API richiede `confirm: true` e la dashboard richiede conferma dell'utente.

### Test AUTO eseguiti

- `.\venv\Scripts\python.exe -m unittest discover -s .\tests -v` — **11 test superati**, inclusi creazione/lettura, SQLite WAL, migrazione, autosalvataggio dopo riavvio del manager, rinomina senza perdita file, conferma cancellazione e validazione percorsi.
- `C:\Program Files\nodejs\node.exe --check .\frontend\static\js\project.js` — **PASS**.
- `.\venv\Scripts\python.exe -m compileall -q .\main.py .\config.py .\backend .\tests` — **PASS**.
- `.\venv\Scripts\python.exe -m pip check` — **No broken requirements found**.
- Test HTTP live su `127.0.0.1:8765`: health/dashboard/JS **200**; creazione **201**; apertura, autosalvataggio e rinomina **200**; cancellazione senza conferma **400**; cancellazione confermata **200**; indice ripristinato al conteggio iniziale.
- Prova UI nel browser: progetto creato, note autosalvate, rinomina, ricaricamento pagina e riapertura hanno restituito il nome rinominato e le note persistite.
- Il progetto temporaneo usato per la prova è stato eliminato esplicitamente; elenco finale vuoto.

### Test UMANO da eseguire

L'utente ha confermato creazione progetto, autosalvataggio note, chiusura e riapertura con `run.bat`, ed eliminazione con conferma.

### Problemi aperti

- FFmpeg e FFprobe funzionano tramite percorso assoluto ma non sono nel `PATH`.
- I font Noto Sans Arabic previsti nell'albero non sono ancora presenti; Cairo è disponibile.

## Fase 3 - Importazione video e downloader

**Stato:** superata; l'utente ha confermato il test UMANO di importazione locale e riproduzione del download H.264/AAC su Windows.

### File creati

- `backend/file_manager.py`
- `backend/services/metadata_service.py`
- `backend/services/downloader_service.py`
- `tests/test_jobs.py`

### File modificati

- `.github/copilot-instructions.md` (spostato da `.GITHUB/.github/`)
- `requirements.txt`
- `backend/api.py`
- `backend/models.py`
- `backend/project_manager.py`
- `frontend/templates/index.html`
- `frontend/static/css/style.css`
- `frontend/static/js/project.js`
- `tests/test_projects.py`
- `CHANGELOG.md`
- `docs/PROJECT_STATUS.md`

### Funzionalità

- Importazione video da selezione o drag & drop nel progetto aperto; sono accettati solo MP4 e MOV. I file sono copiati con nome interno univoco e il contenuto originale non viene modificato.
- FFprobe registra durata, risoluzione, FPS, codec e formato. `project.json` schema 2 conserva i metadati e l'hash SHA-256; le versioni 0 e 1 vengono migrate senza perdere le note.
- Downloader con URL HTTPS limitati ai domini YouTube, avviso informativo sui diritti (senza checkbox bloccante), processo yt-dlp separato con `shell=False`, avanzamento, errori e output in `data/Downloads`.
- yt-dlp 2026.12.12 usa l'extra `default` con `yt-dlp-ejs` 0.9.0. Node.js 26.15.0 è il runtime JS già presente e necessario per YouTube; non è stato installato un runtime aggiuntivo.

### Test AUTO eseguiti

- `.\venv\Scripts\python.exe -m unittest discover -s .\tests -v` — **17 test superati** (configurazione, progetti, migrazione, importazione e downloader simulato).
- Test FFmpeg/FFprobe con fixture MP4 e MOV sintetiche — metadati verificati, hash delle sorgenti e delle copie identici; AVI e MP4 non valido rifiutati senza file parziali.
- Downloader simulato senza contattare YouTube — URL/consenso, comando con lista argomenti e `shell=False`, avanzamento, esito positivo/negativo ed errore senza URL esposto verificati.
- Smoke HTTP su server temporaneo e progetto isolato — health **200**, creazione progetto **201**, upload MP4 e FFprobe **201**, AVI rifiutato **415**, downloader senza consenso **400**; hash originale invariato.
- `.\venv\Scripts\python.exe -m compileall -q .\main.py .\config.py .\backend .\tests` — **PASS**.
- `C:\Program Files\nodejs\node.exe --check .\frontend\static\js\project.js` — **PASS**.
- `.\venv\Scripts\python.exe -m pip check` — **No broken requirements found**.
- Generazione schema OpenAPI — **PASS**, route importazione e download presenti.
- Nessun video YouTube reale è stato scaricato durante i test automatici.

### Test UMANO

L'utente ha confermato: importazione video locale con metadati FFprobe senza alterare l'originale e download YouTube riproducibile con video H.264 e audio AAC nel lettore standard di Windows.

### Diagnosi e correzione dopo il test manuale

- Analizzati i log recenti in `data/logs/clipflow.log`: i tentativi riportano `GET /?url=...` e le richieste successive della pagina, senza `POST /api/downloads`. Non ci sono errori backend/yt-dlp associati: il job non partiva.
- Nel JavaScript il listener `submit` del downloader (e i listener dell'importazione) era accidentalmente annidato nel callback di autosalvataggio note. Al caricamento iniziale non veniva quindi registrato e il browser eseguiva il submit GET nativo del form.
- Listener spostati al livello principale del modulo; il submit del downloader chiama `event.preventDefault()`. Il testo dell'errore viene mantenuto nell'area `role=status`; gli stati `failed` e il progresso non vengono nascosti o azzerati.
- Parsing delle opzioni verificato senza rete con il vero `venv\Scripts\yt-dlp.exe` e con l'invocazione usata dal servizio (`python -m yt_dlp`). Sintassi passata come argomenti distinti: `--js-runtimes` + `node:C:\Program Files\nodejs\node.exe`; `--ffmpeg-location` + `C:\ffmpeg\bin\ffmpeg.exe`.
- Browser reale su server e progetto temporanei: job `failed` simulato, pagina rimasta sullo stesso URL, errore e barra di progresso visibili. La richiesta è stata intercettata nel test; nessun download YouTube reale e nessuna modifica al progetto utente.
- Dopo il fix: `unittest discover` — **17 test superati**; `node --check`, `compileall`, `pip check` e parsing yt-dlp — **PASS**.

### Compatibilità codec Windows

- Il selettore di formato preferisce video H.264 (`avc1`) + audio AAC (`mp4a`), poi prova i fallback previsti; `--merge-output-format mp4` richiede il contenitore MP4.
- `tests/test_jobs.py` verifica l'espressione di formato e l'opzione di merge presenti nel comando.
- Verifica reale senza rete con `venv\Scripts\yt-dlp.exe`, `--simulate` e metadati sintetici: selezionato `avc-video+aac-audio` con i flussi preferiti; selezionato `combined-mp4` nel caso fallback senza video H.264.
- Suite completa dopo il fix codec: **17 test superati**; `compileall`, `node --check` e `pip check` — **PASS**.
- Test UMANO superato: l'utente ha confermato importazione locale e riproduzione audio/video del download nel lettore Windows.

## Fase 4 - Estrazione audio e trascrizione Groq

**Stato:** superata; l'utente ha confermato la trascrizione Groq reale di un video in arabo e l'accuratezza di testo e timestamp in `original.json`.

### File creati

- `backend/services/audio_service.py`
- `backend/services/groq_service.py`
- `tests/test_transcription.py`

### File modificati

- `backend/api.py`
- `backend/models.py`
- `backend/project_manager.py`
- `frontend/templates/index.html`
- `frontend/static/css/style.css`
- `frontend/static/js/project.js`
- `config.py`
- `tests/test_config.py`
- `tests/test_transcription.py`
- `CHANGELOG.md`
- `docs/PROJECT_STATUS.md`

### Funzionalità

- Estrazione audio mono a 16 kHz e compressione FLAC con FFmpeg; verifica della dimensione effettiva del file e adattamento della durata dei chunk fino al limite di upload.
- Chunk FLAC con 5 secondi di sovrapposizione; limite request Groq di 25.000.000 byte con margine di 64.000 byte per il multipart. Un WAV PCM temporaneo rende affidabile il seeking dei chunk e viene rimosso dopo l'estrazione.
- Trascrizione con `whisper-large-v3-turbo`, risposta `verbose_json` e timestamp a livello di segmento e parola. Lingua selezionabile (arabo predefinito o rilevamento automatico).
- Offset dei timestamp sul video, deduplica dei risultati sovrapposti, retry limitati per errori di rete/rate limit e checkpoint atomico in `transcripts/<source_media_id>/original.json` dopo ciascun chunk.
- Ripresa dai soli chunk incompleti; un checkpoint completato con lingua/modello diversi viene rifiutato senza sovrascrivere i dati salvati. Hash e dimensione della sorgente verificati; il video originale non viene modificato.
- Route API asincrone per avvio e polling; dashboard con avanzamento e stato/errore, mantenuti visibili. Il cambio progetto azzera lo stato visualizzato e impedisce a un polling precedente di aggiornarlo.

### Test AUTO eseguiti

- `.\venv\Scripts\python.exe -m unittest discover -s .\tests -v` — **30 test superati**, inclusi 11 test della Fase 4.
- Test FFmpeg con video sintetici brevi, lunghi (AAC) e silenziosi; verifica mono 16 kHz, chunk sotto soglia, overlap 5 s, traccia audio assente e hash originale invariato.
- Test client Groq con mock — multipart, timestamp segmento/parola, retry 429, soglia 25 MB e gestione di risposta senza segmenti (silenzio); nessuna richiesta reale.
- Test ripresa dopo interruzione di rete simulata: il primo chunk resta salvato, il retry invia solo il chunk incompleto, timestamp offset e deduplica verificati.
- Test checkpoint completato: cambio modello non modifica il file JSON esistente.
- Smoke API/browser su server e dati temporanei isolati con job fallito simulato: il messaggio di errore resta visibile e la pagina non si ricarica. Nessun dato del progetto utente è stato usato.
- `.\venv\Scripts\python.exe -m compileall -q .\main.py .\config.py .\backend .\tests` — **PASS**.
- `C:\Program Files\nodejs\node.exe --check .\frontend\static\js\project.js` — **PASS**.
- `.\venv\Scripts\python.exe -m pip check` — **No broken requirements found**.

### Diagnosi e correzione autenticazione Groq

- Verificato localmente il percorso assoluto `C:\Users\mekha\Documents\ClipFlow\.env`; la chiave effettiva è presente, ha prefisso `gsk_` e la lunghezza attesa. Il valore non è stato stampato né registrato.
- `config.py` ora ripulisce spazi/virgolette e sostituisce variabili d'ambiente mancanti o vuote con i valori `.env`; variabili d'ambiente non vuote mantengono la precedenza.
- Un solo `GET /openai/v1/models` con token diagnostico fittizio e gli header pre-fix ha restituito **HTTP 403**, corpo `error code: 1010`; la richiesta usava lo User-Agent predefinito `Python-urllib`, bloccato dal filtro Cloudflare. Nessuna chiave reale è stata inviata.
- `GroqAPIClient` invia ora `User-Agent: ClipFlow/1.0`. Gli errori sono distinti: HTTP 401 per autenticazione, HTTP 403 per blocco Cloudflare o permessi, oltre ai messaggi già specifici per altri codici.
- Aggiunti test di normalizzazione/precedenza `.env`, User-Agent, 401, 403 Cloudflare/permessi e altri errori HTTP; suite completa aggiornata: **30 test superati**.

### Test UMANO

Superato: l'utente ha confermato l'estrazione audio e la trascrizione Groq su video reale in arabo, con testo e timestamp accurati in `original.json`.

## Fase 5 - Editor trascrizione

**Stato:** superata; l'utente ha confermato il test UMANO di modifica, divisione/unione e persistenza dopo il riavvio.

### File modificati

- `backend/models.py`
- `backend/api.py`
- `backend/services/groq_service.py`
- `frontend/templates/index.html`
- `frontend/static/css/style.css`
- `frontend/static/js/project.js`
- `tests/test_transcription.py`
- `CHANGELOG.md`
- `docs/PROJECT_STATUS.md`

### Funzionalità

- Editor per i segmenti della trascrizione completata con modifica del testo e dei timestamp.
- Divisione al cursore del testo con timestamp iniziale stimato in proporzione alla posizione; il nuovo timestamp resta modificabile.
- Unione con il segmento precedente, conservando il primo ID e aggiornando testo e intervallo temporale.
- Riproduzione dell'audio FLAC del solo segmento tramite endpoint limitato al progetto/video selezionato; il browser interrompe la riproduzione al timestamp finale.
- Salvataggio atomico delle modifiche in `transcripts/<source_media_id>/original.json`; gli ID sono mantenuti e i timestamp parola vengono rimossi quando il testo segmentato viene modificato.
- Validazione backend di ID univoci, testo non vuoto, timestamp finiti, ordine cronologico e durata massima. Modifiche non salvate sono segnalate prima di cambiare progetto o chiudere la pagina.

### Test AUTO eseguiti

- `.\venv\Scripts\python.exe -m unittest discover -s .\tests -v` — **33 test superati**, inclusi 14 test di trascrizione/audio.
- Test editor: modifica persistente dopo riavvio del manager, rifiuto di ID duplicati e timestamp fuori durata, blocco dell'editing su trascrizione incompleta e risoluzione sicura del file audio.
- Smoke browser isolato con dati sintetici: split, merge, modifica testo/timestamp, salvataggio, reload, riapertura e riproduzione del solo segmento verificati.
- `.\venv\Scripts\python.exe -m compileall -q .\main.py .\config.py .\backend .\tests` — **PASS**.
- `C:\Program Files\nodejs\node.exe --check .\frontend\static\js\project.js` — **PASS**.
- `.\venv\Scripts\python.exe -m pip check` — **No broken requirements found**.

### Test UMANO da eseguire

Superato: modifica testo/timestamp, ascolto del singolo segmento, divisione con aggiornamento del timestamp, unione e persistenza dopo il riavvio da `run.bat` confermati dall'utente.

### Problemi aperti

- Nessuno per la Fase 5.

## Fase 6 - Gemini e traduzione bilingue

**Stato:** superata; l'utente ha confermato traduzione reale, metadati, persistenza e integrità di `original.json`/timestamp.

### File creati

- `backend/services/gemini_service.py`
- `tests/test_translation.py`

### File modificati

- `.env` (solo `GEMINI_MODEL`, senza leggere o stampare segreti)
- `.env.example`
- `config.py`
- `backend/models.py`
- `backend/api.py`
- `frontend/templates/index.html`
- `frontend/static/css/style.css`
- `frontend/static/js/project.js`
- `tests/test_config.py`
- `CHANGELOG.md`
- `docs/PROJECT_STATUS.md`

### Funzionalità

- Modello configurato: `gemini-3.8-flash`; `GEMINI_MODEL_FALLBACK=gemini-3.5-flash` resta disponibile come configurazione alternativa, senza fallback automatico. `gemini-3.8-flash` è indicato stabile nella [documentazione ufficiale](https://ai.google.dev/gemini-api/docs/models/gemini-3.8-flash).
- Verifica reale `models.list`: **HTTP 200**; il modello configurato e il fallback sono presenti e supportati. Le richieste HTTP usano `User-Agent: ClipFlow/1.0` e trasmettono la chiave esclusivamente nell'header `x-goog-api-key`; il valore non è stato stampato.
- Client REST basato sull'Interactions API raccomandata per i nuovi progetti Gemini. Usa output strutturato con schema JSON, interpreta la risposta `steps` e imposta `store: false`; non passa parametri di sampling.
- Prima della richiesta, l'interfaccia mostra l'avviso privacy e richiede una conferma esplicita, salvata atomicamente in `.env`. La chiave API non è esposta all'interfaccia. La traduzione resta bloccata finché la conferma non è data.
- Gemini riceve segmenti con soli `{id, text}`; nessun timestamp viene inviato. L'output è validato per schema, chiavi esatte, testi non vuoti e corrispondenza uno-a-uno degli ID. ID mancanti, duplicati o extra invalidano il batch; è consentito un solo tentativo controllato di correzione.
- Il backend associa ogni traduzione all'ID originale e copia i timestamp direttamente da `original.json`, verificandone l'uguaglianza. Non modifica `original.json`: traduzioni e metadati in italiano (titolo, descrizione, tag) sono salvati atomicamente in `translated.json` come `ai_draft`.
- Le risposte valide vengono salvate progressivamente; un errore conserva la bozza valida e registra gli ID incompleti, che sono gli unici reinviati al retry. Un fingerprint impedisce di riutilizzare una bozza dopo modifiche alla trascrizione sorgente.

### Test AUTO eseguiti

- `.\venv\Scripts\python.exe -m unittest discover -s .\tests -v` — **43 test superati** (output Gemini e API mock nei test).
- Test mirati: modello non disponibile, output JSON scorretto e singola correzione, ID mancanti/duplicati/extra, retry dei soli ID incompleti, timestamp identici e byte di `original.json` invariati anche in caso di errore.
- Client HTTP mock: header User-Agent, header chiave non incluso nell'URL, schema strutturato, `store: false`, errori 401/403 e retry limitato su 429.
- Smoke API via ASGI diretto: `/health`, impostazioni Gemini e OpenAPI **200**; tutte le nuove route presenti. `TestClient` non è disponibile perché `httpx2` non è installato; non è stata aggiunta una dipendenza.
- Smoke browser isolato con progetto sintetico: UI di traduzione visibile, warning privacy visibile, pulsante disabilitato senza consenso e conferma abilitabile senza inviare contenuti a Gemini.
- `.\venv\Scripts\python.exe -m compileall -q .\main.py .\config.py .\backend .\tests` — **PASS**.
- `C:\Program Files\nodejs\node.exe --check .\frontend\static\js\project.js` — **PASS**.
- `.\venv\Scripts\python.exe -m pip check` — **No broken requirements found**.

### Test UMANO da eseguire

Superato: l'utente ha confermato traduzione reale italiano/arabo tramite Gemini dopo la conferma privacy, generazione di titolo/descrizione/tag, persistenza dopo riavvio e integrità di `original.json` e timestamp.

### Problemi aperti

- Nessuno per la Fase 6.

## Fase 7 - Editor bilingue e approvazioni

**Stato:** superata; test AUTO e test UMANO confermati dall'utente.

### File creati

- Nessuno.

### File modificati

- `backend/models.py`
- `backend/api.py`
- `backend/services/downloader_service.py`
- `backend/services/gemini_service.py`
- `frontend/templates/index.html`
- `frontend/static/css/style.css`
- `frontend/static/js/project.js`
- `tests/test_translation.py`
- `tests/test_frontend_sync.js`
- `tests/test_jobs.py`
- `CHANGELOG.md`
- `docs/PROJECT_STATUS.md`

### Funzionalità

- Editor in tabella Tempo | Originale | Italiano | Arabo (egiziano), con traduzioni modificabili direttamente, ricerca testuale, navigazione tra risultati e autosalvataggio atomico in `translated.json`.
- Le istruzioni Gemini mantengono `it` come traduzione fedele in italiano e richiedono per `ar` solo la pulizia ortografica/punteggiatura dell'arabo egiziano colloquiale originale, senza conversione in Fusha/MSA.
- Ogni segmento ha `Aggiorna Arabo da Italiano`: la route POST dedicata invia a Gemini solo il testo italiano di quel segmento, salva il risultato atomicamente e riassocia i timestamp originali; nessun invio Gemini avviene mentre si digita.
- Per le nuove traduzioni, generazione dei metadati e primo batch dei segmenti procedono in parallelo; ciascun risultato viene salvato appena disponibile e i batch successivi mantengono il comportamento di ripresa.
- Sync-ar usa una sola richiesta Gemini con timeout backend di 25 s; la route sincrona FastAPI viene eseguita nel threadpool. Timeout/HTTP 5xx producono HTTP 503, limiti HTTP 429 e JSON non valido errori HTTP 422, senza modificare `translated.json`.
- La UI cancella l'autosave pendente, attende le mutazioni già in volo, invia il valore italiano corrente e applica la risposta senza un `PUT` ridondante. Timeout browser 35 s con `AbortController`, salvataggi mutazione limitati a 30 s, messaggio di errore visibile e riabilitazione garantita in `finally`.
- All'apertura dell'editor viene interrogato `render-readiness` anche se le approvazioni non sono complete; risposte asincrone obsolete non sovrascrivono lo stato aggiornato.
- Modifica dei metadati italiano (titolo, descrizione, tag) con autosalvataggio e validazione server. Il backend accetta solo ID e testi di traduzione, non timestamp; in salvataggio riassocia ogni riga al segmento sorgente e copia i timestamp immutati.
- Testo arabo nelle colonne originale/Arabo visualizzato in contenitori isolati; campi di traduzione araba con `dir="rtl"` e CSS `unicode-bidi: isolate`. Il testo originale rilevato come arabo riceve gli stessi attributi. Etichette restano elementi italiani separati.
- Flusso Human-in-the-loop separato per trascrizione originale, coppia di traduzioni e metadati: Bozza IA → Revisionato → Approvato. L'approvazione richiede la revisione precedente; modifiche effettive alle traduzioni o ai metadati persistono lo stato `draft` del gruppo relativo e non alterano gli altri gruppi. Le risposte obsolete frontend non ripristinano l'approvazione.
- Le approvazioni sono persistite in `translated.json`, legate all'hash logico della trascrizione originale. Una trascrizione sorgente cambiata rende la bozza obsoleta, blocca approvazioni/readiness e conserva i file preesistenti.
- Gate backend `render-readiness`: restituisce conflitto **409** se traduzione/metadati non sono completi o una delle tre approvazioni manca; restituisce pronto solo dopo tutte le approvazioni. La Fase 8 usa obbligatoriamente questo gate prima di generare sottotitoli.
- Compatibilità: i precedenti `translated.json` senza campi approvazione si caricano come bozze non approvate, senza riscrittura automatica.

### Test AUTO eseguiti

- `.\venv\Scripts\python.exe -m unittest discover -s .\tests -v` — **53 test superati** (suite Gemini/translazione: 19 test).
- `C:\Program Files\nodejs\node.exe .\tests\test_frontend_sync.js` — regressioni frontend: attesa mutazione in volo, nessun `PUT` ridondante dopo sync, timeout con sblocco controlli.
- Test backend/ASGI: concorrenza metadati/primo batch; errore timeout HTTP **503**, errore HTTP **503/429**, JSON invalido HTTP **422** senza riscrivere `translated.json`; sync valido conserva timestamp e `original.json`. Modifica approvata invalidata su disco, readiness HTTP **409**, vincolo anti-Fusha/MSA e compatibilità documenti precedenti.
- Downloader: test aggiornati per avvio con solo URL e validazione degli host HTTPS.
- Smoke browser isolato con dati sintetici UTF-8: ricerca e navigazione, autosalvataggio, persistenza dopo reload, tre approvazioni, readiness, punteggiatura `،`/`؟`, `dir="rtl"` e computed `unicode-bidi: isolate`. Nessuna chiamata Gemini reale.
- `.\venv\Scripts\python.exe -m compileall -q .\main.py .\config.py .\backend .\tests` — **PASS**.
- `C:\Program Files\nodejs\node.exe --check .\frontend\static\js\project.js` — **PASS**.
- `.\venv\Scripts\python.exe -m pip check` — **No broken requirements found**.

### Test UMANO superato

L'utente ha confermato il flusso bilingue, sync-ar senza blocchi/race, approvazioni revocate in modo persistente e `render-readiness` corretto anche dopo il riavvio di `run.bat`.

### Problemi aperti

- Nessuno per la Fase 7.

## Fase 8 - Generazione sottotitoli

**Stato:** superata; l'utente ha confermato traduzione Groq/OpenRouter, gate approvazioni e anteprima reale Cairo/RTL/karaoke.

### File creati

- `backend/services/subtitle_service.py`
- `backend/services/llm_translation_service.py` (sostituisce il servizio di traduzione Gemini)
- `tests/test_subtitles.py`
- Aggiornati `tests/test_translation.py` e `tests/test_config.py`

### File modificati

- `config.py`, `.env.example`
- `backend/models.py`
- `backend/api.py`
- `frontend/templates/index.html`
- `frontend/static/css/style.css`
- `frontend/static/js/project.js`
- `CHANGELOG.md`
- `docs/PROJECT_STATUS.md`

### Funzionalità

- Genera SRT, WebVTT e ASS bilingui dai segmenti Italiano / Arabo (egiziano) approvati; i file vengono salvati in `data/Projects/<progetto>/subtitles/<source_media_id>/`.
- Nell'interfaccia sono disponibili preset Classico, Compatto e Grande, scelta del karaoke, stato di generazione, download per formato e anteprima PNG FFmpeg.
- Il karaoke ASS evidenzia parola per parola il testo arabo, usando i timestamp Whisper quando disponibili; sovrapposizioni e inversioni adiacenti vengono normalizzate senza riordinare le parole. Se Whisper non fornisce parole, le durate sono distribuite tra le parole del segmento.
- L'ASS usa `fonts/Cairo-Regular.ttf` e `fonts/Cairo-Bold.ttf`; il percorso Windows viene convertito ed escapato nel filtergraph FFmpeg per `filename` e `fontsdir`. Le righe arabe usano embedding RTL Unicode per mantenere la punteggiatura neutra nella posizione corretta.
- Ogni generazione e ogni download/anteprima chiamano il gate `render-readiness`; il backend restituisce HTTP **409** finché trascrizione, traduzione e metadati non sono approvati o se la traduzione è incompleta/obsoleta. La generazione non riscrive `original.json` né i timestamp.
- Il pulsante `Sottotitoli` nella riga del video porta direttamente alla sezione, che mostra il gate, i preset, l'opzione karaoke, i download SRT/VTT/ASS e `Anteprima sul video`. Quest'ultima mostra un frame del video sorgente al centro del primo segmento con l'ASS applicato da FFmpeg.
- Rimossa Gemini dalla traduzione: chat completions OpenAI-compatibili usano Groq come primario e OpenRouter opzionale, secondo `LLM_TRANSLATION_CHAIN`. Fallback su HTTP 429/502/503/504, timeout ed errori di rete; header `User-Agent: ClipFlow/1.0` e timeout esplicito di 25 secondi. Nessun consenso Gemini in UI/API.
- La UI mostra catena configurata, disponibilità dei provider e provider/modelli realmente usati. `translated.json` conserva `provider`, `model` e `models_used`; le API non restituiscono chiavi e i log non le registrano.
- Restano invariate le regole di traduzione italiano/arabo egiziano, la validazione stretta degli ID, i timestamp originali, i checkpoint/ripresa e il salvataggio atomico; una modifica effettiva revoca l'approvazione del gruppo interessato.
- Anteprime generate da FFmpeg in `data/temp/previews/`: italiano, arabo, frase mista, numeri e punteggiatura. Le immagini sono state aperte e ispezionate; il frame di punteggiatura conferma `!` a sinistra dopo `نعم`. Il test di generazione usa anche un video MP4 sintetico e verifica che la preview mostri il frame sorgente al timestamp del segmento.

### Test AUTO

- `.\venv\Scripts\python.exe -m unittest discover -s .\tests -v` — **61 test superati**, inclusi fallback Groq tra modelli, fallback Groq→OpenRouter, skip OpenRouter senza chiave, `sync-ar`, gate HTTP **409** per generazione e download, formati sottotitoli, karaoke, preservazione di `original.json`, sanitizzazione dei timestamp e render FFmpeg su video reale di test.
- Anteprime PNG dei cinque casi in `data/temp/previews/`; ogni immagine è stata verificata come PNG valido e ispezionata visivamente.
- `.\venv\Scripts\python.exe -m compileall -q .\main.py .\config.py .\backend .\tests` — **PASS**.
- `C:\Program Files\nodejs\node.exe --check .\frontend\static\js\project.js` — **PASS**.
- `C:\Program Files\nodejs\node.exe .\tests\test_frontend_sync.js` — **PASS**, incluso il blocco del pulsante prima di tutte le approvazioni.
- `.\venv\Scripts\python.exe -m pip check` — **No broken requirements found**.

### Test UMANO superato

L'utente ha confermato che 44 segmenti sono stati tradotti con Groq, che il gate di approvazione funziona e che l'anteprima sul video reale mostra Cairo, RTL e karaoke giallo.

## Fase 9 - Rendering video MP4

**Stato:** test AUTO superati, incluso rendering FFmpeg reale 16:9 e 9:16; in attesa del test UMANO. La Fase 10 non è iniziata.

### File creati

- `backend/services/render_service.py`
- `tests/test_render.py`

### File modificati

- `backend/models.py`
- `backend/api.py`
- `backend/services/subtitle_service.py`
- `frontend/templates/index.html`
- `frontend/static/css/style.css`
- `frontend/static/js/project.js`
- `tests/test_subtitles.py`
- `tests/test_translation.py` (aspettative aggiornate per le modifiche LLM manuali già presenti; `llm_translation_service.py` non è stato modificato)
- `CHANGELOG.md`
- `docs/PROJECT_STATUS.md`

### Funzionalità

- Sezione `Export / Render MP4` con selezione 16:9 o 9:16, crop Centro/Sinistra/Destra, preset Preview/Balanced/High Quality, `Anteprima crop e sottotitoli`, `Avvia rendering MP4`, barra di avanzamento, `Annulla rendering` e download del file finale.
- Il rendering è un job asincrono, uno alla volta. FFmpeg usa `-progress pipe:1`, percentuale calcolata dalla durata sorgente, `shell=False` e `cwd` radice ClipFlow; H.264 (`libx264`), `yuv420p`, AAC e `+faststart`. FFprobe controlla codec, risoluzione e durata prima di pubblicare l'output in `data/Projects/<progetto>/renders/`.
- Gli MP4 temporanei sono scritti nella cache e rinominati atomicamente solo dopo la verifica; gli export precedenti non vengono sovrascritti. L'annullamento termina il processo e rimuove il file parziale; la chiusura/riapertura marca come `interrupted` i job non terminali.
- `render-readiness` viene verificato prima dell'accodamento, prima del lavoro FFmpeg e prima del download; approvazioni mancanti o revocate bloccano con HTTP **409**. Il video sorgente e `original.json` sono verificati invariati.
- Il verticale produce 1080×1920; sorgenti orizzontali sono ritagliate secondo la scelta Centro/Sinistra/Destra, mentre sorgenti già verticali vengono adattate senza crop laterale. Il 16:9 produce 1920×1080.
- Le righe ASS ora usano `WrapStyle: 0`, spazi normali tra parole karaoke, nessun `\q2`, `PlayResX/Y` pari alla risoluzione target e font/margini scalati. Il filtergraph usa il percorso relativo della cache da `cwd` radice e `fontsdir=fonts`, mantenendo Cairo e RTL Unicode.

### Test AUTO eseguiti

- `.\venv\Scripts\python.exe -m unittest discover -s .\tests -v` — **68 test superati** (23.191 s, `OK`).
- Nuovi test: gate render HTTP **409**, filtri/crop per 16:9 e 9:16, encoder e flag MP4, wrapping ASS, annullamento prima/durante FFmpeg senza parziali e render smoke reale in entrambi i formati. FFprobe ha verificato risoluzione, H.264, `yuv420p`, AAC e durata di entrambi gli output; hash sorgente e byte di `original.json` sono rimasti invariati.
- Il frame verticale è stato generato e ispezionato visivamente: [render-vertical-smoke.png](../data/temp/previews/render-vertical-smoke.png). Italiano e arabo vanno a capo su due righe senza tagli laterali; l'arabo mantiene shaping RTL.
- `.\venv\Scripts\python.exe -m compileall -q .\main.py .\config.py .\backend .\tests` — **PASS**.
- `C:\Program Files\nodejs\node.exe --check .\frontend\static\js\project.js` — **PASS**.
- `.\venv\Scripts\python.exe -m pip check` — **No broken requirements found**.

### Test UMANO da eseguire

1. Riavvia `run.bat`, apri un progetto con trascrizione, traduzioni e metadati approvati e dalla riga del video premi `Sottotitoli`; verifica che il gate risulti superato.
2. Scegli `16:9 orizzontale`, un preset e premi `Avvia rendering MP4`; segui la percentuale, scarica `Scarica MP4 16:9` e controlla riproduzione, audio, sottotitoli e proporzioni.
3. Scegli `9:16 verticale`, prova Centro/Sinistra/Destra su un video orizzontale; premi `Anteprima crop e sottotitoli`, verifica l'inquadratura e che entrambe le lingue restino entro i bordi. Avvia il render e controlla `Scarica MP4 9:16`.
4. Verifica che il gate blocchi il render prima delle approvazioni e dopo una modifica che ne revoca una; il download deve essere rifiutato finché non viene riapprovato.
5. Se disponibile un video lungo, premi `Annulla rendering`: lo stato deve diventare annullato senza presentare un MP4 parziale come download.
6. Controlla che gli output precedenti restino presenti e che il video sorgente e `transcripts/<source_media_id>/original.json` non cambino.

### Problemi aperti

- Nessun problema AUTO noto; in attesa del collaudo UMANO sui due MP4.

## Aggiornamento Fasi 8–9 - Editor sottotitoli configurabile

**Stato:** test AUTO superati; in attesa del nuovo collaudo UMANO. La Fase 10 non è iniziata.

### File modificati

- `backend/models.py`
- `backend/api.py`
- `backend/services/subtitle_service.py`
- `backend/services/render_service.py`
- `frontend/templates/index.html`
- `frontend/static/css/style.css`
- `frontend/static/js/project.js`
- `tests/test_subtitles.py`
- `tests/test_render.py`
- `tests/test_frontend_sync.js`
- `CHANGELOG.md`
- `docs/PROJECT_STATUS.md`

### Funzionalità

- `SubtitleStyleOptions` valida e trasporta famiglia font, dimensioni IT/AR, grassetto, colori, contorno, sfondo, posizione verticale, ordine lingue, numero di parole per cue e modalità/target di evidenziazione.
- `GET /api/fonts` elenca i nomi famiglia estratti dai `.ttf`/`.otf` locali. La UI presenta controlli per ogni opzione, salva le preferenze nel browser e offre preset rapidi `Compatto`, `Reels` e `Classico`, modificabili dopo la selezione.
- `max_words_per_cue` divide i segmenti mantenendo i timestamp Whisper corrispondenti; `SequenceMatcher` normalizza arabo rimuovendo solo tashkeel/punteggiatura per l'allineamento e interpola le parole aggiunte o unite. L'italiano viene ripartito proporzionalmente sugli stessi cue.
- Le modalità `none`, `active_word` e `progressive` sono applicate in ASS. Le modalità Reels `reels_type_highlight` e `reels_type_active` rivelano le parole una alla volta ai timestamp Whisper, resettando ogni blocco; la seconda colora solo l'ultima parola apparsa. Tutte le parole mantengono stile e dimensione uniformi, senza reset o marcatori RTL per-parola.
- `strip_punctuation` ripulisce solo la generazione ASS da virgole, punti e separatori (anche arabi), conservando `?`/`؟` e `!` quando attaccati al testo. SRT/VTT e `translated.json` non vengono modificati. Il preset `Reels` imposta 3 parole, `reels_type_highlight`, pulizia punteggiatura, giallo `#FFE600`, font grande/grassetto, contorno nero da 4 e sfondo disattivato; i controlli restano liberamente modificabili.
- L'embedding RTL resta ai bordi esterni della riga araba; tra le parole si usano solo override uniformi del colore. Il wrapping ASS continua a usare spazi normali e preserva le legature e la stabilità visiva.
- Export SRT/VTT/ASS, anteprima sul secondo scelto e rendering MP4 usano lo stesso oggetto di stile. Il timestamp del frame viene mantenuto anche dopo il seek FFmpeg. Le opzioni sono persistite nei job di render.
- Le operazioni restano protette dal gate backend `render-readiness`; le approvazioni mancanti restituiscono HTTP **409**.

### Test AUTO eseguiti

- `.\venv\Scripts\python.exe -m unittest discover -s .\tests -v` — **76 test superati**, inclusi gate 409, font endpoint, allineamento con conteggio differente, chunking con timestamp crescenti, modalità Reels typewriter, strip punctuation italiana/araba, vincoli anti-jitter/RTL, anteprima FFmpeg reale e render MP4 16:9/9:16 con stile personalizzato.
- `.\venv\Scripts\python.exe -m compileall -q .\main.py .\config.py .\backend .\tests` — **PASS**.
- `node --check .\frontend\static\js\project.js` — **PASS**.
- `node .\tests\test_frontend_sync.js` — **PASS**, inclusi sync-ar senza PUT ridondante, timeout/sblocco e stato gate readiness.
- `.\venv\Scripts\python.exe -m pip check` — **No broken requirements found**.
- L'anteprima reale [subtitle-config-active-word.png](../data/temp/previews/subtitle-config-active-word.png) è stata controllata visivamente: l'arabo è nell'ordine corretto da destra a sinistra, le parole sono mostrate progressivamente in giallo e il testo resta entro i bordi senza virgole sparse.
- Verifica browser locale: `/api/fonts` carica `Cairo`, il gate approvazioni riporta pronto sul progetto esistente e la UI mostra tutti i controlli/preset senza reload.

### Test UMANO da eseguire

1. Riapri `run.bat`, apri un progetto approvato e la sezione `Sottotitoli`; verifica caricamento font, preset rapidi e possibilità di modificare singolarmente ogni valore.
2. Scegli `Reels`, poi cambia dimensione, colori, parole per schermata (`3`), modalità `Reels: scrive mentre parla`/`Reels: evidenzia l'ultima`, target e secondo anteprima. Verifica la checkbox di pulizia punteggiatura; genera SRT/VTT/ASS e controlla che la preview mostri lo stesso stile e la parola corretta al tempo scelto.
3. Esegui preview e rendering MP4 sia 16:9 sia 9:16. Verifica visivamente testo italiano/arabo, ordine RTL, legature, punteggiatura, wrapping senza tagli e persistenza delle preferenze dopo riavvio.
4. Prova font aggiuntivi copiando un `.ttf`/`.otf` valido in `fonts/`; controlla che la famiglia appaia nel selettore e sia usata da preview e render.
5. Revoca un'approvazione e verifica che generazione/preview/render restino bloccati fino alla nuova approvazione.

### Problemi aperti

- Nessun problema automatico noto; il risultato visivo finale resta soggetto al collaudo UMANO in ClipFlow.

## Aggiornamento Motore ASS — Word Box Pill (2 Layer LTR/RTL)

**Stato:** implementazione backend completata, preview FFmpeg IT/AR calibrate e ispezionate visivamente, test AUTO superati (80 unittest). In attesa di verifica visiva utente sui 2 PNG prima del redesign UI. Fase 10 non iniziata.

### File modificati

- `requirements.txt` (aggiunto `uharfbuzz==0.57.0`)
- `backend/models.py`
- `backend/services/subtitle_service.py`
- `tests/test_subtitles.py`
- `AI_HANDOFF.md`
- `CHANGELOG.md`
- `docs/PROJECT_STATUS.md`

### Funzionalità

- Nuovi campi in `SubtitleStyleOptions`: `box_mode` (`none|per_word|full_line|full_plus_word`), `box_color` (`#B061FF`), `box_line_color` (`#14141A`), `box_opacity` (`0..100`), `box_padding_x` (`0..40`), `box_padding_y` (`0..30`), `box_radius` (`0..30`), `shadow_opacity` (`0..100`), `shadow_distance` (`0..12`).
- Nuovo preset `reels_box` (`Reels Box`): `max_words_per_cue=3`, `box_mode="per_word"`, `box_color="#B061FF"`, `text_color="#FFFFFF"`, `bold=True`, `strip_punctuation=True`, `highlight_mode="none"`.
- Architettura ASS a 2 layer: Layer 0 disegna rettangoli arrotondati Bézier `{\p1}...{\p0}` con stile `Box` (`Alignment=7`, `BorderStyle=1`, outline/shadow 0); Layer 1 renderizza il testo pulito senza jitter, senza `BorderStyle=3` e con embedding RTL esterno e legature arabe intatte.
- Misurazione esatta con `uharfbuzz` + `fontTools` sullo stesso `.ttf`/`.otf` in `fonts/` e scala verticale `Fontsize / (ascender + descender)` coerente con `libass`, con supporto LTR (italiano), RTL (arabo) e righe wrapped (`WrapStyle: 0`).

### Test AUTO eseguiti

- `.\venv\Scripts\python.exe -m unittest discover -s .\tests -v` — **80 test superati**.
- `.\venv\Scripts\python.exe -m compileall -q .\main.py .\config.py .\backend .\tests` — **PASS**.
- `node --check .\frontend\static\js\project.js` — **PASS**.
- `node .\tests\test_frontend_sync.js` — **PASS**.
- `.\venv\Scripts\python.exe -m pip check` — **No broken requirements found**.
- Anteprime FFmpeg reali ispezionate visivamente: [word-box-pill-italiano.png](../data/temp/previews/word-box-pill-italiano.png) e [word-box-pill-arabo.png](../data/temp/previews/word-box-pill-arabo.png).

## Redesign UI/UX Desktop (Priorità 1 — solo frontend)

**Stato:** implementazione frontend completata e verificata con i 5 controlli automatici; in attesa del collaudo UMANO nel browser. Nessun file backend, `tests/`, `config.py`, `main.py` o `data/` modificato. Fase 10 non iniziata.

### File modificati

- `frontend/templates/index.html`
- `frontend/static/css/style.css`
- `frontend/static/js/project.js`
- `CHANGELOG.md`
- `docs/PROJECT_STATUS.md`
- `AI_HANDOFF.md`

### Funzionalità

- Shell desktop full-height a tema scuro (`#0E1015` / `#161922` / `#262B38` / `#B061FF`) con sidebar progetti collassabile, riepilogo media attivo e stepper orizzontale a 5 fasi (`1. Importa` → `2. Trascrivi` → `3. Traduci & Approva` → `4. Sottotitoli & Stile` → `5. Esporta MP4`) con badge live.
- **Step 1–3:** upload drag & drop MP4/MOV, downloader YouTube con progresso, selezione media attivo, trascrizione Groq con player audio sincronizzato ed editor segmenti, traduzione bilingue IT/AR RTL con `sync-ar` protetto e barra Gate Approvazioni in evidenza (`Trascrizione`, `Traduzione`, `Metadati`).
- **Step 4 (2 colonne stile Edit Buddy):** preset visivi con mini-anteprima CSS (`Reels Box`, `Reels Giallo`, `Parola Singola`, `Classico`, `Compatto`), tutti i 26 parametri di `SubtitleStyleOptions` (inclusi `box_mode`, `box_color` + swatch, `box_line_color`, `box_opacity`, `box_padding_x`, `box_padding_y`, `box_radius`, `shadow_opacity`, `shadow_distance`), preview FFmpeg sticky con scrubber temporale, persistenza `localStorage` per progetto e download `SRT`/`VTT`/`ASS`.
- **Step 5 (2 colonne):** selettore visivo `16:9` / `9:16`, crop `Sinistra`/`Centro`/`Destra`, preset qualità, riepilogo stile sottotitoli attivo, anteprima inquadratura reale, progresso percentuale FFmpeg e card download MP4.

### Test AUTO eseguiti

- `.\venv\Scripts\python.exe -m unittest discover -s .\tests -v` — **80 test superati**.
- `.\venv\Scripts\python.exe -m compileall -q .\main.py .\config.py .\backend .\tests` — **PASS**.
- `node --check .\frontend\static\js\project.js` — **PASS**.
- `node .\tests\test_frontend_sync.js` — **PASS**.
- `.\venv\Scripts\python.exe -m pip check` — **No broken requirements found**.

## Modalità Semplificata One-Page Studio (`#simple-workspace` — solo frontend)

**Stato:** riprogettata come vista dedicata One-Page Studio a 2 colonne mantenendo intatta al 100% la Modalità Avanzata a 5 step; tutti i 5 controlli automatici e verifica DOM 1:1 superati. Backend, `tests/`, `config.py`, `main.py` e `data/` invariati.

### File modificati

- `frontend/templates/index.html`
- `frontend/static/css/style.css`
- `frontend/static/js/project.js`
- `CHANGELOG.md`
- `docs/PROJECT_STATUS.md`
- `AI_HANDOFF.md`

### Funzionalità

- Vista dedicata `#simple-workspace` (98 ID `simple-*`) attivata via `body.mode-simple` senza reload né perdita stato, lasciando la Modalità Avanzata (159 ID) completamente invariata.
- Header compatto in `Semplice`: selettore progetti, `+ Nuovo`, `Elimina` con conferma e switch `Semplice` / `Avanzata` persistito in `localStorage`.
- Colonna sinistra a 3 card: (1) Video & Traduzione con drag & drop, YouTube opzionale, creazione automatica progetto e scelta *"Vuoi tradurre il video?"* (`Sì — Traduci in Italiano` / `No — Solo Arabo`), (2) Stile & Font a 4 mini-tab (`Preset`, `Font & Testo`, `Box & Colori`, `Bordi & Ombra`) con tutte le opzioni di `SubtitleStyleOptions` sincronizzate e `strip_punctuation: true` forzato lato API senza intaccare la preferenza Avanzata, (3) cassetto collassabile opzionale Testi con auto-riapprovazione.
- Colonna destra sticky: anteprima FFmpeg live con scrubber, formato `9:16` / `16:9` + crop verticale, barra di avanzamento unificata, `Prepara testi e anteprima`, pipeline 1-clic `Crea Video MP4` (qualità `balanced`, auto-approvazione ordinata 3/3 rispettando il gate HTTP 409), `Annulla` e `Scarica Video MP4`.

### Test AUTO eseguiti

- `.\venv\Scripts\python.exe -m unittest discover -s .\tests -v` — **80 test superati**.
- `.\venv\Scripts\python.exe -m compileall -q .\main.py .\config.py .\backend .\tests` — **PASS**.
- `node --check .\frontend\static\js\project.js` — **PASS**.
- `node .\tests\test_frontend_sync.js` — **PASS**.
- `.\venv\Scripts\python.exe -m pip check` — **No broken requirements found**.
- Verifica DOM 1:1: `257` ID HTML (`159` Avanzata, `98` `#simple-workspace`), `0` duplicati, `0` selettori mancanti; corrispondenza 26/26 sui campi `SubtitleStyleOptions`.

## Fase 10 - Musica di sottofondo & Audio Ducking automatico

**Stato:** implementazione backend + frontend + test FFmpeg reali completata e verificata automaticamente; in attesa del collaudo UMANO. `llm_translation_service.py`, `original.json`, `translated.json`, video sorgenti e `.env` invariati.

### File creati

- `backend/services/music_service.py`
- `tests/test_music_ducking.py`

### File modificati

- `backend/models.py`
- `backend/services/render_service.py`
- `backend/api.py`
- `frontend/templates/index.html`
- `frontend/static/css/style.css`
- `frontend/static/js/project.js`
- `AI_HANDOFF.md`
- `CHANGELOG.md`
- `docs/PROJECT_STATUS.md`

### Funzionalità

- Libreria musica locale in `data/Music/` con indice atomico `library.json`, formati `mp3`/`wav`/`m4a`/`aac`/`ogg` (limite 50 MB), validazione FFprobe, anti-symlink/path traversal e blocco eliminazione (HTTP 409) se in uso.
- Endpoint REST: `GET /api/music`, `POST /api/music`, `GET /api/music/{track_id}/stream`, `DELETE /api/music/{track_id}` e `POST /api/projects/{project_id}/renders/music-preview` (anteprima mix AAC `.m4a` 12s protetta dal gate HTTP 409).
- Pipeline FFmpeg `filter_complex` con `-stream_loop -1`, taglio durata video, `volume`, `afade` in/out, `asplit=2` + `sidechaincompress` (`light`/`medium`/`strong`) + `amix` (`normalize=0`) + `alimiter=limit=0.95`, supporto `ducking_enabled=False` e video sorgenti privi di audio; retrocompatibilità completa quando disabilitata.
- UI completa in Modalità Avanzata (Step 5: card collassabile con drag & drop, lista tracce/ascolto/elimina, volume `%`, toggle ducking + intensità, fade-in/out e anteprima mix 12s) e in Modalità Semplice (`#simple-workspace`: toggle `Nessuna / Aggiungi musica`, scelta/upload/ascolto e 3 livelli `Bassa / Media / Alta` con ducking `medium` e fade `1s/2s` sempre attivi dietro le quinte).

### Test AUTO eseguiti

- `.\venv\Scripts\python.exe -m unittest discover -s .\tests -v` — **88 test superati** (inclusi 8 nuovi test in `tests/test_music_ducking.py` con smoke render FFmpeg reali verificati via FFprobe).
- `.\venv\Scripts\python.exe -m compileall -q .\main.py .\config.py .\backend .\tests` — **PASS**.
- `node --check .\frontend\static\js\project.js` — **PASS**.
- `node .\tests\test_frontend_sync.js` — **PASS**.
- `.\venv\Scripts\python.exe -m pip check` — **No broken requirements found**.
- Verifica DOM 1:1: `290` ID HTML (`182` Avanzata, `108` `#simple-workspace`), `0` duplicati, `0` selettori mancanti.

### Test UMANO da eseguire

1. Avviare ClipFlow con `run.bat` e aprire un progetto già pronto (con video, traduzione e 3/3 approvazioni).
2. **Modalità Avanzata (Step 5):** espandere *"Musica di sottofondo & Audio Ducking"*, caricare un file `.mp3`/`.wav`, ascoltarlo dalla lista, attivare la musica, regolare volume/ducking/fade e cliccare *"Ascolta anteprima mix (12s)"* per verificare che la musica si abbassi quando la voce parla e si rialzi nelle pause.
3. Avviare un render MP4 con musica + ducking attivi, scaricarlo e riprodurlo su Windows verificando assenza di distorsioni/clipping, sottotitoli Word Box Pill intatti e fade-in/out puliti.
4. Passare in **Modalità Semplice**, testare *"Musica di sottofondo (opzionale)"* (`Aggiungi musica`, ascolto brano, `Bassa / Media / Alta`) e verificare che il render funzioni senza esporre parametri tecnici e senza alterare le preferenze salvate della Modalità Avanzata.

## Aggiornamento Post-Fase 10 - YouTube Compatto (Video/MP3) & Titolo Hook in alto

**Stato:** implementazione backend + frontend + verifica visiva FFmpeg 9:16 completata e verificata automaticamente; in attesa del collaudo UMANO. `llm_translation_service.py`, `original.json`, `translated.json`, video sorgenti e `.env` invariati.

### File creati

- `tests/test_youtube_and_title.py`

### File modificati

- `backend/models.py`
- `backend/services/downloader_service.py`
- `backend/services/subtitle_service.py`
- `backend/services/render_service.py`
- `backend/api.py`
- `frontend/templates/index.html`
- `frontend/static/css/style.css`
- `frontend/static/js/project.js`
- `AI_HANDOFF.md`
- `CHANGELOG.md`
- `docs/PROJECT_STATUS.md`

### Funzionalità

- **YouTube Downloader compatto sempre visibile (Video / Musica MP3):** barra singola compatta con `Incolla`, switch `Video | Musica MP3`, `Scarica` e mini progresso inline in Step 1 (Avanzata), card Musica Step 5 (estrazione MP3 diretta) e Card 1 (Semplice). Auto-import del video scaricato nel progetto attivo (`imported_media_id`) e auto-estrazione MP3 192K nella libreria `data/Music/` (`music_track_id`) con selezione e attivazione immediata.
- **Titolo Hook in cima al video:** `TitleOverlayOptions` con 5 preset (`top_banner`, `reels_pill`, `yellow_impact`, `dark_glass`, `minimal_bold`), durata personalizzabile (`3s | 5s | 8s | Tutto il video` o libera `0.5..600s`) e margine superiore (`5..35%`). Rendering ASS Layer 2 (`TitleBox` Bézier `{\p1}` calibrato con HarfBuzz) + Layer 3 (`TitleText`, `Alignment=8`, `{\fad(150,250)}`, `WrapStyle: 0`, RTL automatico su testo arabo). Controlli sincronizzati in Step 4 (Avanzata) e 5ª mini-tab `Titolo` (Semplice).

### Test AUTO eseguiti

- `.\venv\Scripts\python.exe -m unittest discover -s .\tests -v` — **94 test superati**.
- `.\venv\Scripts\python.exe -m compileall -q .\main.py .\config.py .\backend .\tests` — **PASS**.
- `node --check .\frontend\static\js\project.js` — **PASS**.
- `node .\tests\test_frontend_sync.js` — **PASS**.
- `.\venv\Scripts\python.exe -m pip check` — **No broken requirements found**.
- Verifica DOM 1:1: `315` ID HTML (`197` Avanzata, `118` `#simple-workspace`), `0` duplicati, `0` selettori mancanti.
- Verifica visiva FFmpeg 9:16 ispezionata: `data/temp/previews/title-hook-9x16.png` e `data/temp/previews/title-hook-9x16-ar.png`.

## Milestone Feature Freeze (7 moduli — pronto per redesign estetico finale)

**Stato:** completato e verificato automaticamente; `llm_translation_service.py`, `original.json`, `translated.json`, video sorgenti e `.env` invariati.

### File creati

- `backend/services/shorts_finder_service.py`
- `start_clipflow_silent.vbs`
- `crea_icona_desktop.bat`
- `tests/test_feature_freeze.py`

### File modificati

- `backend/models.py`
- `backend/services/subtitle_service.py`
- `backend/services/render_service.py`
- `backend/api.py`
- `frontend/templates/index.html`
- `frontend/static/css/style.css`
- `frontend/static/js/project.js`
- `AI_HANDOFF.md`
- `CHANGELOG.md`
- `docs/PROJECT_STATUS.md`

### Funzionalità

1. Font default a `100` e limite massimo portato a `180` (`SubtitleStyleOptions`, `reels_box`, slider HTML); verificato visivamente su `data/temp/previews/font-100pt-9x16.png`.
2. Taglio (`Trim`) Inizio/Fine sincronizzato su ASS (`0:00:00.00`), Titolo Hook, fade-out musica, anteprime, progresso FFmpeg e verifica durata FFprobe.
3. AI Shorts Finder (`POST /api/projects/{id}/shorts/find`, `GET`, `DELETE`) con storico atomico `shorts_history.json`, anti-overlap rigido `<= 15%` e HTTP 409 a finestre esaurite.
4. Pacchetto Social & YouTube Tags (`<= 500` caratteri, senza `#`) con copia 1-clic in Avanzata e Semplice.
5. Storico Export MP4 (`GET /api/projects/{id}/renders`, stream/download `GET .../files/{filename}`, `DELETE`) con player HTML5 `<video controls>` integrato.
6. Upload font diretto (`POST /api/fonts`, `.ttf`/`.otf`, max 15 MB, validato con `TTFont`) e preset personali salvabili in `localStorage` (stile + titolo).
7. Overlay Safe-Zone Reels/TikTok solo anteprima (mai impresso nell'MP4) e lanciatore Desktop silenzioso Windows (`start_clipflow_silent.vbs` + `crea_icona_desktop.bat`).

### Test AUTO eseguiti

- `.\venv\Scripts\python.exe -m unittest discover -s .\tests -v` — **99 test superati**.
- `.\venv\Scripts\python.exe -m compileall -q .\main.py .\config.py .\backend .\tests` — **PASS**.
- `node --check .\frontend\static\js\project.js` — **PASS**.
- `node .\tests\test_frontend_sync.js` — **PASS**.
- `.\venv\Scripts\python.exe -m pip check` — **No broken requirements found**.
- Verifica DOM 1:1: `378` ID HTML (`230` Avanzata, `148` `#simple-workspace`), `0` duplicati, `0` selettori mancanti.
- Verifica visiva FFmpeg 9:16 a `100pt` ispezionata: `data/temp/previews/font-100pt-9x16.png`.

## Hardening H.264 / Windows, AI Shorts Live & Lanciatore Desktop Dedicato

**Stato:** completato e verificato automaticamente; `llm_translation_service.py`, `original.json`, `translated.json`, video sorgenti e `.env` invariati.

### File creati

- `frontend/static/clipflow.ico`
- `stop_clipflow.vbs`
- `tests/test_windows_hardening_and_shorts_jobs.py`

### File modificati

- `main.py`
- `run.bat`
- `start_clipflow_silent.vbs`
- `crea_icona_desktop.bat`
- `backend/models.py`
- `backend/file_manager.py`
- `backend/services/downloader_service.py`
- `backend/services/subtitle_service.py`
- `backend/services/render_service.py`
- `backend/services/shorts_finder_service.py`
- `backend/api.py`
- `frontend/templates/index.html`
- `frontend/static/css/style.css`
- `frontend/static/js/project.js`
- `tests/test_jobs.py`
- `AI_HANDOFF.md`
- `CHANGELOG.md`
- `docs/PROJECT_STATUS.md`

### Correzioni e miglioramenti

1. **Fix H.264 & YouTube (`downloader_service.py`, `subtitle_service.py`, `render_service.py`, `file_manager.py`):** formato YouTube H.264+M4A pulito (`bv*[ext=mp4][vcodec^=avc1]+ba[ext=m4a]/b[ext=mp4]/bv*+ba/b`), retry automatico accurate-seek (`-err_detect ignore_err -max_error_rate 1.0` + `-ss` dopo `-i`) nelle anteprime, `-err_detect ignore_err -max_error_rate 1.0` nel render MP4 e check decodifica FFmpeg 1-frame all'import (`HTTP 422`).
2. **Fix `WinError 32` su Windows (`render_service.py`):** `_safe_unlink(retries=8, delay=0.25)`, retry su `_remove_cache_directory` e attesa garantita dell'uscita di FFmpeg nel `finally` di `_run_render`.
3. **Stop freeze CMD & spam polling (`main.py`, `run.bat`):** `_disable_windows_quick_edit()` su Windows, `PYTHONUNBUFFERED=1` in `run.bat`, `_PollingAccessLogFilter` su `uvicorn.access` e timeout HTTP finiti (`30s` traduzione, `45s` deadline wall-clock Shorts).
4. **AI Shorts Finder anti-429 / anti-hang + barra live (`0%`–`100%`):** compattazione blocchi liberi (~18s, max 12.000 caratteri), fallback `reasoning`/`reasoning_content`, endpoint `POST/GET /api/projects/{id}/shorts/jobs` e barra percentuale live in Avanzata e Semplice.
5. **Icona Desktop dedicata & avvio/arresto silenzioso:** `frontend/static/clipflow.ico` (32/64/256px + favicon), `main.py --no-browser`, `start_clipflow_silent.vbs` con polling `/health` e singola scheda, `stop_clipflow.vbs` e `crea_icona_desktop.bat`.

### Test AUTO eseguiti

- `.\venv\Scripts\python.exe -m unittest discover -s .\tests -v` — **106 test superati**.
- `.\venv\Scripts\python.exe -m compileall -q .\main.py .\config.py .\backend .\tests` — **PASS**.
- `node --check .\frontend\static\js\project.js` — **PASS**.
- `node .\tests\test_frontend_sync.js` — **PASS**.
- `.\venv\Scripts\python.exe -m pip check` — **No broken requirements found**.
- Verifica DOM 1:1: `386` ID HTML (`234` Avanzata, `152` `#simple-workspace`), `0` duplicati, `0` selettori mancanti.

## Blocco 1 — Performance (GPU + Frame Cache + Cooldown anti-429), Memoria Progetti & Caricatori reali

**Stato:** implementato e verificato automaticamente (114 test verdi); pronto per collaudo utente e successivo redesign estetico finale del frontend.

### File creati

- `backend/services/settings_service.py`
- `tests/test_performance_and_settings.py`

### File modificati

- `backend/models.py`
- `backend/project_manager.py`
- `backend/services/render_service.py`
- `backend/services/subtitle_service.py`
- `backend/services/llm_translation_service.py`
- `backend/services/shorts_finder_service.py`
- `backend/services/groq_service.py`
- `backend/services/downloader_service.py`
- `backend/api.py`
- `frontend/static/js/project.js`
- `AI_HANDOFF.md`
- `CHANGELOG.md`
- `docs/PROJECT_STATUS.md`

### Funzionalità implementate

1. **Rendering GPU automatico + Frame Cache anteprime:** rilevatore cached `detect_hardware_encoder()` (`h264_nvenc` → `h264_qsv` → `h264_amf` → `libx264`), endpoint `GET /api/system/capabilities`, fallback runtime automatico a `libx264`, preset `high` ottimizzato a `medium`, e cache disco LRU `data/temp/frame_cache/` (max 40 PNG) per anteprime quasi istantanee.
2. **Traduzione & Shorts Finder anti-429:** cooldown per modello (`60s` o `Retry-After` `5..120s`), sticky model per job e attesa limitata max `15s` quando tutti i modelli sono in cooldown, senza alterare prompt, `BATCH_SIZE = 8`, dialetto egiziano né parsing.
3. **Memoria impostazioni per progetto + "Ultimo Video" + Home ricca:** `ProjectSettings`, persistenza atomica `settings.json` / `data/last_settings.json`, `GET/PUT /api/settings/last`, `GET/PUT /api/projects/{project_id}/settings`, auto-salvataggio all'avvio render, supporto `output_mode="full"` e arricchimento retrocompatibile di `GET /api/projects`.
4. **Caricatori reali (`0%`–`100%`) e ETA:** `elapsed_seconds`/`eta_seconds` su tutti i job, `encoder_used` su render, `active_provider`/`active_model` su traduzione e Shorts Finder, `uploadFileWithProgress` (`XMLHttpRequest`) per tutti gli upload file e sync impostazioni backend in `project.js`.

### Test AUTO eseguiti

- `.\venv\Scripts\python.exe -m unittest discover -s .\tests -v` — **114 test superati** (`Ran 114 tests in 174.182s OK`).
- `.\venv\Scripts\python.exe -m compileall -q .\main.py .\config.py .\backend .\tests` — **PASS**.
- `node --check .\frontend\static\js\project.js` — **PASS**.
- `node .\tests\test_frontend_sync.js` — **PASS** (`Frontend sync regression tests passed.`).
- `.\venv\Scripts\python.exe -m pip check` — **No broken requirements found**.
- Verifica DOM 1:1: `386` ID HTML, `0` duplicati, `352` selettori JS verificati, `0` mancanti.
- Verifica capabilities live su questo PC: `{'video_encoder': 'libx264', 'hardware_accelerated': False, 'available_encoders': ['libx264']}`.

## Semplificazione strutturale, UI Bilingue Arabo/Italiano & Preview Live `<canvas>`

**Stato:** completato e verificato automaticamente (**120 test unittest verdi** + regressioni JS/Canvas + DOM 1:1); `llm_translation_service.py`, `original.json`, `translated.json`, video sorgenti e `.env` invariati. In attesa di collaudo manuale nel browser.

### File eliminati

- `frontend/static/js/project.js` (rimossa completamente la vecchia Modalità Avanzata e `#simple-workspace`)

### File creati

- `frontend/static/js/studio_flow.js` (interfaccia unica bilingue Light Mode + motore `<canvas>` 1:1)
- `tests/test_stream_fonts_download_endpoints.py`

### File modificati

- `backend/models.py` (`save_to_library: bool = True` opzionale su `YouTubeDownloadRequest`)
- `backend/services/downloader_service.py` (`resolve_download_file`, `DownloadFileNotReadyError`, supporto `save_to_library=False`)
- `backend/services/subtitle_service.py` (`resolve_font_file`, `FontNotFoundError`)
- `backend/api.py` (`GET /api/projects/{id}/source-media/{media_id}/stream`, `GET /api/fonts/files/{filename}`, `GET /api/downloads/{job_id}/file`)
- `frontend/templates/index.html` (riscritto pulito con `<html lang="ar" dir="rtl">` e 38 ID `flow-*`)
- `frontend/static/css/style.css` (riscritto pulito in Light Mode con proprietà CSS logiche RTL/LTR e `@font-face` Cairo)
- `tests/test_frontend_sync.js` (riscritto per validare `studio_flow.js`, rimozione `project.js`, i18n AR/IT e parità Canvas)
- `AI_HANDOFF.md`, `CHANGELOG.md`, `docs/PROJECT_STATUS.md`

### Test AUTO eseguiti

- `.\venv\Scripts\python.exe -m unittest discover -s .\tests -v` — **120 test superati** (`Ran 120 tests in 64.789s OK`).
- `.\venv\Scripts\python.exe -m compileall -q .\main.py .\config.py .\backend .\tests` — **PASS**.
- `node --check .\frontend\static\js\studio_flow.js` — **PASS**.
- `node .\tests\test_frontend_sync.js` — **PASS** (`Unified bilingual frontend & Canvas parity tests passed.`).
- `.\venv\Scripts\python.exe -m pip check` — **No broken requirements found**.
- Verifica DOM 1:1: `38` ID HTML, `35` selettori JS statici verificati, `0` duplicati, `0` mancanti.

## Persistenza Navigazione, Traduzione Parallela, Skip Istantaneo & Redesign Player / Passo 4 / Editor Testi

**Stato:** completato e verificato automaticamente (**127 test unittest verdi** + regressioni JS/Canvas + DOM 1:1); `original.json`, `translated.json` esistenti, video sorgenti e `.env` invariati. In attesa di collaudo manuale nel browser.

### File creati

- `tests/test_fast_translation_and_skip.py`

### File modificati

- `backend/models.py` (`trim_start_seconds` / `trim_end_seconds` opzionali con validatore su `StartTranslationRequest`)
- `backend/services/groq_service.py` (`get_active_job`)
- `backend/services/llm_translation_service.py` (`BATCH_SIZE = 16`, `SPLIT_FALLBACK_BATCH_SIZE = 8`, `MAX_PARALLEL_WORKERS = 3`, fast-path trim ±2s, `skip_translation`, `get_active_job`, re-check cooldown `429`)
- `backend/api.py` (`POST .../skip-translation`, `GET .../active-jobs`, inoltro trim su `POST .../translations`)
- `frontend/static/css/style.css` (seek bar LTR custom `30px` hit-area, trasporto `-5s`/`+5s`, card piatte Passo 4, editor testi sincronizzato)
- `frontend/static/js/studio_flow.js` (persistenza URL+`sessionStorage`+`popstate`, `BG_JOBS` disaccoppiato, Passo 3 esplicito Sì/No + skip istantaneo, player LTR `-5s`/`+5s` + tastiera, Passo 4 piatto senza `<details>`, editor testi live con salto sul video)
- `tests/test_frontend_sync.js`, `AI_HANDOFF.md`, `CHANGELOG.md`, `docs/PROJECT_STATUS.md`

### Test AUTO eseguiti

- `.\venv\Scripts\python.exe -m unittest discover -s .\tests -v` — **127 test superati** (`Ran 127 tests in 67.381s OK`).
- `.\venv\Scripts\python.exe -m compileall -q .\main.py .\config.py .\backend .\tests` — **PASS**.
- `node --check .\frontend\static\js\studio_flow.js` — **PASS**.
- `node .\tests\test_frontend_sync.js` — **PASS** (`Unified bilingual frontend & Canvas parity tests passed.`).
- `.\venv\Scripts\python.exe -m pip check` — **No broken requirements found**.
- Verifica DOM 1:1: `38` ID HTML, `35` selettori JS statici verificati, `0` duplicati, `0` mancanti.

## 4 Bug Fix Frontend + Motore Additivo Rendering MP4 nel Browser (WebCodecs)

**Stato:** completato e verificato automaticamente (**127 test unittest verdi** + regressioni JS/Compositor/WebCodecs + DOM 1:1); backend, `llm_translation_service.py`, `original.json`, `translated.json`, video sorgenti e `.env` completamente invariati. In attesa di collaudo manuale nel browser.

### File creati

- `frontend/static/js/vendor/mp4box.all.min.js` (demuxer MP4 locale, zero CDN)
- `frontend/static/js/vendor/mp4-muxer.js` (muxer MP4 `fastStart` locale, zero CDN)
- `frontend/static/js/canvas_compositor.js` (`window.ClipFlowCompositor`, compositing 1:1 condiviso tra anteprima live ed export WebCodecs)
- `frontend/static/js/browser_renderer.js` (`window.ClipFlowBrowserRenderer`, pipeline WebCodecs + `OfflineAudioContext` audio ducking + backpressure RAM + `AbortSignal`)

### File modificati

- `frontend/templates/index.html` (caricamento ordinato dei 5 script, `#flow-boot-loader`, `#flow-home-view` hidden di default, `<audio id="flow-review-audio" preload="auto">`, 41 ID `flow-*`)
- `frontend/static/css/style.css` (boot loader, griglia card font `.flow-font-grid`, pillole icone progressive, 4 mini-anteprime `.flow-box-mini`, swatch grandi, badge motore WebCodecs, stato play audio review)
- `frontend/static/js/studio_flow.js` (singleton `CanvasLoop` + `patchStepControls`, cache `loadedFontsCache` + `fontLoadSeq`, `saveSettings` anti-race `AbortController`, audio review istantaneo su `/audio`, boot deterministico `F5` + `hydrateMediaState`, card font visuali + icone SVG Passo 4, selettore Browser WebCodecs / Server FFmpeg con fallback automatico al Passo 7)
- `tests/test_frontend_sync.js`, `AI_HANDOFF.md`, `CHANGELOG.md`, `docs/PROJECT_STATUS.md`

### Test AUTO eseguiti

- Verifica DOM 1:1 (`studio_flow.js`, `canvas_compositor.js`, `browser_renderer.js` vs `index.html`): `HTML IDs count: 41`, `JS referenced IDs count: 38`, `Duplicate HTML IDs: []`, `Missing IDs in HTML: []` — **PASS**.
- `node --check .\frontend\static\js\canvas_compositor.js` — **PASS** (`0`).
- `node --check .\frontend\static\js\browser_renderer.js` — **PASS** (`0`).
- `node --check .\frontend\static\js\studio_flow.js` — **PASS** (`0`).
- `node .\tests\test_frontend_sync.js` — **PASS** (`Unified bilingual frontend, Canvas compositor & WebCodecs renderer tests passed.`).
- `.\venv\Scripts\python.exe -m compileall -q .\main.py .\config.py .\backend .\tests` — **PASS** (`0`).
- `.\venv\Scripts\python.exe -m unittest discover -s .\tests -v` — **127 test superati** (`Ran 127 tests in 58.636s OK`).
- `.\venv\Scripts\python.exe -m pip check` — **PASS** (`No broken requirements found.`).

## Crop Continuo 9:16, Sfondo Sfocato 16:9, Cronologia Locale OPFS/IDB, Qualità & Sistema Icone

**Stato:** completato e verificato automaticamente (**128 test unittest verdi** + regressioni JS/Compositor/WebCodecs/OPFS + DOM 1:1); `llm_translation_service.py`, `original.json`, `translated.json`, video sorgenti e `.env` invariati. In attesa di collaudo manuale nel browser.

### File creati

- `frontend/static/js/local_renders_store.js` (`window.ClipFlowLocalRenders`, persistenza MP4 browser in OPFS `clipflow_renders/` + fallback IndexedDB)

### File modificati

- `backend/models.py` (`crop_offset_percent: float | None` `0..100` e `background_fill_mode: "blur" | "black"` su `ProjectSettings`, `VideoRenderRequest`, `VideoRenderJob`)
- `backend/services/settings_service.py` (persistenza `crop_offset_percent` e `background_fill_mode` in `record_from_render_request`)
- `backend/services/subtitle_service.py` (`build_frame_cache_key` estesa con `crop_offset_percent` e `background_fill_mode`)
- `backend/services/render_service.py` (`resolve_crop_offset_percent`, crop continuo `0..100` e filtro FFmpeg `split`+`gblur=sigma=24`+`eq=brightness=-0.06`+`overlay` per sorgenti strette in `16:9`)
- `frontend/templates/index.html` (caricamento `local_renders_store.js` in ordine prima di `canvas_compositor.js`)
- `frontend/static/js/canvas_compositor.js` (`resolveCropOffsetPercent`, `isNarrowFor16x9`, `computeCoverDrawRect`, scratch blur `240×135` ~15× più veloce + velo scuro + ombra foreground)
- `frontend/static/js/browser_renderer.js` (`QUALITY_VIDEO_BITRATES` `2.5/4.0/6.0 Mbps`, `estimateRenderSizeBytes`, inoltro `cropOffsetPercent` e `backgroundFillMode`)
- `frontend/static/js/studio_flow.js` (sistema `ICONS` Lucide unificato, slider pan `0%–100%`, mini-card `Sfondo sfocato`/`Bande nere`, selettore qualità + stima `MB`, cronologia Hub unificata Browser+Server con OPFS/IDB, allineamento colori Passo 4, auto-seek iniziale anti-frame nero)
- `frontend/static/css/style.css` (palette Light Mode rifinita `#F6F7FB`/`#FFFFFF`, `.flow-icon-badge`, `.flow-color-grid`/`.flow-color-field`, `.flow-pan-wrap`, `.flow-fill-mini`, `.flow-quality-grid`, `.flow-browser-badge`)
- `tests/test_performance_and_settings.py`, `tests/test_frontend_sync.js`, `AI_HANDOFF.md`, `CHANGELOG.md`, `docs/PROJECT_STATUS.md`

### Test AUTO eseguiti

- Verifica DOM 1:1 (`local_renders_store.js`, `canvas_compositor.js`, `browser_renderer.js`, `studio_flow.js` vs `index.html`): `HTML IDs count: 41`, `JS referenced IDs count: 38`, `Duplicate HTML IDs: []`, `Missing IDs in HTML: []` — **PASS**.
- `node --check .\frontend\static\js\local_renders_store.js` — **PASS** (`0`).
- `node --check .\frontend\static\js\canvas_compositor.js` — **PASS** (`0`).
- `node --check .\frontend\static\js\browser_renderer.js` — **PASS** (`0`).
- `node --check .\frontend\static\js\studio_flow.js` — **PASS** (`0`).
- `node .\tests\test_frontend_sync.js` — **PASS** (`Unified bilingual frontend, Canvas compositor & WebCodecs renderer tests passed.`).
- `.\venv\Scripts\python.exe -m compileall -q .\main.py .\config.py .\backend .\tests` — **PASS** (`0`).
- `.\venv\Scripts\python.exe -m unittest discover -s .\tests -v` — **128 test superati** (`Ran 128 tests in 392.722s OK`).
- `.\venv\Scripts\python.exe -m pip check` — **PASS** (`No broken requirements found.`).

## App 100% Portatile USB, UX delle Cartelle Pulita, Leggerezza PC & Launcher Nativi C#

**Stato:** completato e verificato automaticamente (**134 test unittest verdi** + regressioni JS/Compositor/WebCodecs + DOM 1:1 + compilazione reale `Avvia/Chiudi ClipFlow.exe` con `csc.exe`); logica di traduzione in `llm_translation_service.py`, `original.json`, `translated.json`, video sorgenti e `.env` preservati. In attesa di collaudo manuale su cartella/chiavetta USB.

### File creati

- `backend/services/preferences_service.py` (persistenza atomica su disco in `impostazioni_utente.json`, indipendente dall'account browser)
- `backend/services/cleanup_service.py` (`cleanup_temporary_files()` per file `.tmp`/`.partial`, frame cache LRU `<= 12` / `>24h` e cartelle temp vuote)
- `scripts/build_portable.py` (packager USB idempotente `dist/ClipFlow_Portatile/` con launcher nativi C# `Avvia ClipFlow.exe` / `Chiudi ClipFlow.exe` via `csc.exe` + fallback `.vbs`, Python Windows Embeddable opzionale, FFmpeg, font e `LEGGIMI.txt` bilingue)
- `tests/test_portable_and_folder_ux.py` (6 test completi incluse simulazione spostamento fisico USB, sicurezza e compilazione `.exe` reale)

### File modificati

- `config.py` (`WorkspacePaths`, `CLIPFLOW_WORKSPACE_DIR`, `normalize_relative_path`, `resolve_portable_path`, rilevamento `.env` portatile senza esporre segreti)
- `backend/models.py` (`SourceMedia.stored_path` compatibile con `source/` e `1 - Video Originale/`, `RenderedVideoEntry.source`, `UserPreferences`, `OpenFolderRequest`)
- `backend/project_manager.py` (layout pulito `1 - Video Originale/`, `2 - Video Pronti/`, `3 - Testi/`, `_dati_app/`, helper centralizzati auto-rilevanti per retrocompatibilità legacy, `export_readable_texts`, `resolve_media_file`, `resolve_project_subfolder`)
- `backend/file_manager.py` (nomi file sorgente leggibili in `1 - Video Originale/`, retrocompatibile con `source/` legacy)
- `backend/services/metadata_service.py` (priorità a `_Sistema/ffmpeg/bin/` in modalità portatile)
- `backend/services/music_service.py` (primario `La Mia Musica/` + fallback lettura `data/Music/`, `data/music/`)
- `backend/services/subtitle_service.py` (`FRAME_CACHE_MAX_ENTRIES = 12`, ricerca multi-cartella `I Miei Font/` + `fonts/`, helper layout `ProjectManager`)
- `backend/services/render_service.py` (`save_browser_render` in streaming a chunk da 1 MB con verifica `ftyp` MP4, nomi puliti ordinati per data in `2 - Video Pronti/`, manifest in `_dati_app/render_manifests/`)
- `backend/services/groq_service.py`, `backend/services/settings_service.py`, `backend/services/shorts_finder_service.py`, `backend/services/downloader_service.py`, `backend/services/llm_translation_service.py` (solo percorso `_translation_path` tramite helper centralizzato, logica di traduzione invariata)
- `backend/api.py`, `main.py` (`GET/PUT /api/preferences`, `POST /api/projects/{id}/open-folder`, `POST /api/projects/{id}/renders/save-browser`, `POST /api/system/shutdown` localhost-only + cleanup avvio/chiusura + arresto Uvicorn pulito)
- `frontend/static/js/studio_flow.js`, `frontend/static/js/browser_renderer.js` (sync preferenze su disco, salvataggio diretto WebCodecs su `/renders/save-browser`, pulsante `Apri cartella`, rilascio esplicito buffer RAM e `ObjectURL`)
- `.gitignore` (aggiunto `dist/`), `tests/test_frontend_sync.js`, `AI_HANDOFF.md`, `CHANGELOG.md`, `docs/PROJECT_STATUS.md`

### Test AUTO eseguiti

- Verifica DOM 1:1 (`local_renders_store.js`, `canvas_compositor.js`, `browser_renderer.js`, `studio_flow.js` vs `index.html`): `HTML IDs: 41 | JS refs: 38`, `Duplicate HTML IDs: []`, `Missing IDs in HTML: []` — **PASS**.
- `node --check` su tutti e 4 i file JS in `frontend/static/js/` — **PASS** (`0`).
- `node .\tests\test_frontend_sync.js` — **PASS** (`Unified bilingual frontend, Canvas compositor & WebCodecs renderer tests passed.`).
- `.\venv\Scripts\python.exe -m compileall -q .\main.py .\config.py .\backend .\scripts .\tests` — **PASS** (`0`).
- `.\venv\Scripts\python.exe -m unittest discover -s .\tests -v` — **134 test superati** (`Ran 134 tests in 271.764s OK`).
- `.\venv\Scripts\python.exe -m pip check` — **PASS** (`No broken requirements found.`).

## Branch `web-vercel` — Deploy Same-Origin Vercel (Blocchi 1, 2 e 3)

**Stato:** completato e verificato automaticamente (**151 test unittest verdi** + regressioni JS `test_frontend_sync.js` e `test_web_audio_chunking.js` + DOM 1:1 `0` duplicati/`0` mancanti + `compileall` + `pip check`); modalità desktop `local-python`, `backend/api.py`, `main.py`, `backend/services/llm_translation_service.py`, `requirements.txt` e `.env` completamente intatti. Pronto per il collegamento del branch `web-vercel` su Vercel.

### File creati

- `frontend/static/js/runtime_adapter.js` (`window.ClipFlowRuntime`, rilevamento `"local-python"` | `"web-vercel"` e feature flags)
- `frontend/static/js/fs_workspace_store.js` (`window.ClipFlowFSStore`, File System Access API + solo handle in IndexedDB + layout cartelle desktop + fallback bilingue)
- `frontend/static/js/browser_audio_extractor.js` (`window.ClipFlowAudioExtractor`, estrazione audio streaming `file.slice` 4 MB + WebCodecs AAC mono `<= 3.5 MB` + overlap `1.5 s` + `mergeChunkTranscripts`)
- `api/_auth.py`, `api/_llm.py`, `api/runtime_info.py`, `api/auth.py`, `api/transcribe_chunk.py`, `api/translate_batch.py`, `api/find_short.py` (API serverless Python stateless 100% stdlib con auth PIN cookie HMAC-SHA256)
- `scripts/build_vercel_public.py` (build statico `public/` con iniezione `window.CLIPFLOW_MODE = "web-vercel"`, asset statici e font Cairo)
- `vercel.json` (configurazione build, `outputDirectory: "public"`, `excludeFiles`, `rewrites` `/api/*` e cache headers)
- `tests/test_web_audio_chunking.js`, `tests/test_vercel_api.py`

### File modificati

- `frontend/templates/index.html` (caricamento ordinato `runtime_adapter.js`, `fs_workspace_store.js`, `browser_audio_extractor.js`; nessun hardcoded `web-vercel`)
- `frontend/static/js/browser_renderer.js` (`demuxMp4FileInChunks`, `createMuxerTarget` con `Mp4Muxer.StreamTarget` su `writableStream`)
- `frontend/static/js/studio_flow.js` & `frontend/static/css/style.css` (integrazione completa `web-vercel` dietro `ClipFlowRuntime.isWeb()`: modale PIN AR/IT + logout, onboarding cartella PC, orchestrazione AI client-side chunked/batched, streaming MP4 su disco)
- `.gitignore` (aggiunto `public/`), `tests/test_frontend_sync.js`, `AI_HANDOFF.md`, `CHANGELOG.md`, `docs/PROJECT_STATUS.md`

### Test AUTO eseguiti (Blocco 3)

- Verifica DOM 1:1 sui 7 file JS vs `frontend/templates/index.html`: `HTML IDs: 41 | JS IDs: 39`, `Duplicate: []`, `Missing: []` — **PASS**.
- `node --check` su tutti i 7 file JS in `frontend/static/js/` — **PASS** (`0`).
- `node .\tests\test_frontend_sync.js` — **PASS**.
- `node .\tests\test_web_audio_chunking.js` — **PASS**.
- `.\venv\Scripts\python.exe -m compileall -q .\main.py .\config.py .\backend .\api .\scripts .\tests` — **PASS** (`0`).
- `.\venv\Scripts\python.exe -m unittest discover -s .\tests -v` — **151 test superati** (`Ran 151 tests in 99.898s OK`).
- `.\venv\Scripts\python.exe -m pip check` — **PASS** (`No broken requirements found.`).








