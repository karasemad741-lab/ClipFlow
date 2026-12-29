# Changelog

## 2026-12-29 (`web-vercel` — Release Finale: Blocco Login 20 Tentativi, Contatore Cohere Non Resettabile, Logo Trascinabile su Canvas, Musica Ordine Fisso, Risorse Offline `ClipFlow` & Traduzione Parallela Zero-504)

- **1. Sicurezza Finale & Limite Rigoroso 20 Tentativi Login (`api/_auth.py`, `api/auth.py`, `api/_llm.py`, `api/transcribe_chunk.py`, `studio_flow.js`):**
  - Implementato `MAX_LOGIN_ATTEMPTS = 20` con doppio tracciamento lato server: mappa per-IP in memoria + cookie `HttpOnly` firmato HMAC-SHA256 `clipflow_login_rl` non falsificabile e resistente ai cold start Vercel.
  - Tentativi 1–19 restituiscono HTTP `401` con `remaining_attempts` esatto; al 20° errore e durante la finestra di blocco (20 min) restituisce HTTP `429 Too Many Requests` + `Retry-After`; il login valido azzera il contatore e ripulisce `clipflow_login_rl`.
  - Modale login aggiornata con messaggio trilingue sui tentativi rimasti (`X / 20`) e conto alla rovescia live `mm:ss` che disabilita input e pulsante durante il blocco.
  - Aggiunta `redact_secrets()` su errori upstream LLM/ASR per azzerare il rischio di leakage di chiavi API; risolti bug minori da audit (`var(--f-primary-text)` su hover link Cohere, guard `FSStore()` in `openHub`, `esc(id)` in `jobBox`, forma coerente di `S.webAuth` su `401`).
- **2. Contatore Cohere Fedelissimo e NON Resettabile (`api/transcribe_chunk.py`, `browser_audio_extractor.js`, `studio_flow.js`, `style.css`):**
  - Rimossi completamente dalla UI e dal JS ogni pulsante o metodo di reset/modifica manuale (`asr-quota-reset`, `asr-quota-edit-toggle`, `asr-quota-save`, `resetCounter`, `setUsed`, `setRemaining`).
  - `api/transcribe_chunk.py` restituisce `cohere_calls_used: 1`, `cohere_month: "YYYY-MM"` (UTC) e `cohere_call_id` (da `chunk_id`) solo su HTTP `200` reale da Cohere 2.0.
  - `createCohereQuotaTracker` traccia in modo deduplicato i `callIds` per mese UTC con persistenza combinata `localStorage` + IndexedDB (`clipflow_cohere_quota_db_v1`) + `ClipFlow/_dati_app/cohere_quota.json`, azzerandosi automaticamente solo al cambio mese solare UTC; il popover `#flow-asr-popover` mostra statistiche in sola lettura + link rapido a `https://dashboard.cohere.com`.
- **3. Logo Libero Trascinabile sul Canvas + Persistente + Export MP4 1:1 (`canvas_compositor.js`, `browser_renderer.js`, `studio_flow.js`, `style.css`):**
  - Supporto Drag & Drop libero del logo direttamente sopra il `<canvas>` nello Step 6 via Pointer Events (`pointerdown`/`pointermove`/`pointerup`/`pointercancel` + `setPointerCapture` + `touch-action: none`), cornice di selezione discreta visibile solo in anteprima Step 6 (mai esportata), clamp rigoroso nei bordi e 4 pulsanti angolo mantenuti come scorciatoie rapide.
  - Salvataggio automatico di immagine + coordinate normalizzate `xPct`/`yPct` (`0..1`) + `size_percent` + `opacity` in IndexedDB, `localStorage` e `ClipFlow/_dati_app/saved_logo.json`; `computeLogoDrawRect`/`drawLogoWatermark` applicano le stesse coordinate 1:1 sia in anteprima sia nell'export MP4 WebCodecs.
- **4. Musica — Rimozione Completa "Più usate" (`studio_flow.js`, `style.css`):**
  - Rimossi `clipflow.music.usage.v1`, `createMusicUsageTracker`, ordinamento dinamico e badge `★ Più usata` / `★ N`.
  - **"Nessuna musica"** rimane sempre fissata per prima seguita dalle **22 tracce CC0** nell'ordine fisso del `manifest.json` (mantenuti musica MAI automatica, slider `8%` `0–35%`, ricerca e anteprima sincronizzata Video + Canvas + Logo + Musica).
- **5. Setup Cartella `ClipFlow` + "Scarica Risorse Offline / Velocizza App" (`fs_workspace_store.js`, `studio_flow.js`, `browser_renderer.js`, `style.css`):**
  - Aggiunta sottocartella `assets_cache/` e helper `saveCachedAsset`/`readCachedAsset`/`saveWorkspaceMetaJson`/`readWorkspaceMetaJson` in `fs_workspace_store.js`, con fallback trasparente su Browser Cache API (`clipflow-offline-assets-v1`) per mobile e browser non-Chromium.
  - Aggiunto pannello **"Scarica risorse offline / Velocizza app"** con progress bar reale `X / N` che pre-scarica tutte le 22 musiche `.mp3`, i 27 font OFL, il logo salvato e i runtime locali JS/CSS; caricamento cache-first (0 ms) in `studio_flow.js` e `browser_renderer.js` con badge *"Risorse pronte offline"* e pulsante aggiornamento.
- **6. Velocizzazione Traduzione & Zero Blocchi `504` al 92% (`api/_llm.py`, `api/translate_batch.py`, `api/find_short.py`, `studio_flow.js`):**
  - Batch ridotti a `10` segmenti con pool parallelo controllato a concorrenza `3` (riduzione automatica a `1` su `429` con backoff breve).
  - Sblocco immediato dello Step 4 al termine dei segmenti (eliminato il blocco sincrono al 92%); generazione metadati/tag (<= 500 char) spostata in background (`generateWebMetadataInBackground`, timeout `20s`) con pulsante manuale **"Rigenera metadati e tag"** su Step 8 e Hub.
  - Timeout stretti lato backend (`12–13s` per tentativo, budget totale `20–24s`), `max_tokens` calibrato per modalità, prompt JSON compatto e fallback JSON deterministico su `mode="metadata"` (zero `504`).
- **7. Test & Verifiche (`tests/test_frontend_sync.js`, `tests/test_web_audio_chunking.js`, `tests/test_vercel_api.py`):**
  - AUTO: branch `web-vercel`, `node --check` `11/11`, DOM 1:1 (`HTML IDs: 46, Duplicates: 0, Missing: 0`), `I18N_PARITY` (`526` chiavi `ar|it|en`, `0` mancanti), `CSS_VARS` (`0` undefined), `ICONS` (`0` undefined), `test_frontend_sync.js`, `test_web_audio_chunking.js`, `compileall`, dry-run `scripts\build_vercel_public.py` (`71 static files, 27 font files, 22 audio presets`) e **162 test unittest Python** — tutti PASS.

## 2026-12-28 (`web-vercel` — Studio 8 Passi: Step 6 Logo Persistente, Fix Musica Mai Automatica, Rifacimento Revisione Testi / Riepilogo Export / Scarica Render Vecchi, Tag Manager 500 Char & 5 Upgrade Confermati)

- **0. Fix sintassi `canvas_compositor.js`:** ripulito il frammento di commento scoperto alla riga 7.
- **1. Nuovo Step 6 dedicato al Logo / Watermark persistente + Opacità/Margine/Safe-Zone (`canvas_compositor.js`, `browser_renderer.js`, `studio_flow.js`, `style.css`):**
  - Esteso lo stepper guidato da 7 a **8 passi** (`1 Video → 2 Modalità → 3 Lingua → 4 Stile & Testi → 5 Titolo → 6 Logo → 7 Musica → 8 Riepilogo & Export`) mantenendo parità DOM 1:1 (`46` ID HTML, `0` duplicati, `0` mancanti).
  - Scelta chiara **"Vuoi mettere il tuo logo?" → `Sì` / `No`** (default `No`); upload PNG trasparente / WebP / SVG / JPG salvato persistentemente (`clipflow_logo_store_v1` IndexedDB + fallback `localStorage`) con **Cambia logo** e **Rimuovi logo salvato**.
  - Posizionamento visuale nei **4 angoli** + avviso automatico Safe-Zone `9:16` per YouTube Shorts/TikTok, slider Fluent **Grandezza** (`6%–32%`), **Opacità** (`20%–100%`) e **Margine** (`2%–10%`); anteprima live sul `<canvas>` e burn-in reale 1:1 in ogni frame dell'export MP4 WebCodecs (`computeLogoDrawRect`/`drawLogoWatermark`).
- **2. Fix Musica — MAI automatica (`studio_flow.js`):**
  - `normalizeSettings(..., { fresh: true })` e `buildSettingsPayload({ forGlobalLast: true })` forzano sempre `"Nessuna musica"` (`enabled: false, track_id: null, user_selected: false`), impedendo l'ereditarietà da progetti precedenti o l'avvio automatico su altri step; la musica può essere attivata esclusivamente dall'utente dentro lo Step 7 Musica con anteprima live combinata Video + Canvas + Musica.
- **3. Rifacimento totale UI/UX Revisione Testi + Trova & Sostituisci + Velocità `0.75×–1.5×` (`studio_flow.js`, `style.css`):**
  - Toolbar sticky Sun Valley con ricerca live, contatore segmenti/modificati, filtro `Tutti / Solo modificati`, barra **Trova & Sostituisci** (AR+IT / Solo AR / Solo IT, compatibile con `↺` reset singolo riquadro), card segmento ridisegnate con gerarchia netta Arabo (`dir="rtl" lang="ar"`) / Italiano (`dir="ltr" lang="it"`) e selettore velocità di riproduzione (`0.75×`, `1×`, `1.25×`, `1.5×`) + cattura **Copertina HD PNG** sullo stage.
- **4. Rifacimento totale Riepilogo Progetto / Export + Download `.SRT/.VTT/.TXT` + Tag Manager <= 500 char (`api/translate_batch.py`, `api/find_short.py`, `studio_flow.js`, `style.css`):**
  - Nuovo Step 8 con griglia riepilogativa cliccabile (Video, Stile/Font, Titolo, Logo, Musica), card Export alta qualità e download diretto in 1 clic di `.srt` (Bilingue/AR/IT), `.vtt` e `.txt` (anche dalla Scheda Progetto).
  - Prompt e validatori backend aggiornati per generare 22–35 tag bilingui AR + IT pertinenti impacchettati rigorosamente entro `500` caratteri (inclusi separatori `", "`), abbinati al nuovo **Tag Manager** interattivo con barra/contatore live `X / 500`, chip rimovibili, aggiunta inline e **"Copia tutti i tag"**.
- **5. Rifacimento sezione "Scarica render vecchi" (`local_renders_store.js`, `studio_flow.js`, `style.css`):**
  - Aggiunti `listAllRenders()`, `getTotalBytes()`, `project_name` e `thumbnail_data_url` (catturata dal Canvas in export) in `local_renders_store.js`, integrazione dei render OPFS/IDB anche in modalità `web-vercel` e nuova griglia card Sun Valley in Home e Scheda Progetto (miniatura, data/ora, durata, peso, anteprima video inline, **Scarica MP4** in primo piano, elimina con conferma e stato vuoto curato).
- **6. Verifiche (`tests/test_frontend_sync.js`, `tests/test_vercel_api.py`):**
  - Aggiunto `testPhase2EightStepsLogoTagsMusicAndRenders` + test Python sui tag densi bilingui `<= 500` char; AUTO: branch `web-vercel`, `node --check` `11/11`, DOM 1:1 (`HTML IDs: 46, Duplicates: 0, Missing: 0`), `test_frontend_sync.js`, `test_web_audio_chunking.js`, `compileall`, dry-run `scripts\build_vercel_public.py` (`71 static files, 27 font files, 22 audio presets`) e **160 test unittest Python** — tutti PASS.

## 2026-12-25 (`web-vercel` — Release Pre-Check: 22 Musiche CC0/PD + Ordinamento "Più usate", Responsive Smartphone Completo & Audit Sicurezza/UI)

- **1. Espansione Libreria Audio CC0/Public Domain (da 10 a 22 tracce, `11,46 MB` totali) + Ordinamento "Più usate":**
  - Aggiunte **12 nuove registrazioni reali verificate CC0 / Public Domain** (Wikimedia Commons / Musopen: Erik Satie, J.S. Bach, Claude Debussy, Robert Schumann, Tomaso Albinoni, Josef Suk, Antonio Vivaldi, Romance Anónimo, Antonín Dvořák, Frédéric Chopin, Franz Schubert — `11-still-waters.mp3` … `22-quiet-andante.mp3`), uniformate ai 10 preset originali (`64 kbps` stereo 44.1 kHz, `68s`, normalizzate `-18 LUFS` 2-pass, fade `2.0s/3.0s`, `~532 KB` ciascuna, verificate zero errori con FFmpeg), aggiornati `frontend/static/audio/presets/manifest.json` (titoli trilingue `ar`/`it`/`en`, `mood`, `durationSec`, `previewStartSec` melodico) e `CREDITS_CC0.md`.
  - Implementato `createMusicUsageTracker` in `frontend/static/js/studio_flow.js` con persistenza `localStorage` (`clipflow.music.usage.v1`, `{ count, lastUsedAt }`): incrementa 1 sola volta per sessione/progetto su selezione traccia (`select-music-track`) e su completamento export (`startFinalRender`), mantiene sempre **"Nessuna musica"** fissata in cima, ordina automaticamente i preset per `count` decrescente → `lastUsedAt` più recente → ordine `manifest.json`, mostra badge discreti trilingue (`★ Più usata · N` / `★ N`), filtro di ricerca in-place (`[data-music-search]`) senza ricreare `<video>`/`<canvas>` e scroll compatto `.flow-music-list-scroll`.
- **2. Responsive Completo per Smartphone (`<= 768px` e `<= 480px` in `frontend/static/css/style.css` + `studio_flow.js`):**
  - Mantenute tutte le schede, step e funzionalità del PC lasciando invariato il desktop (`> 1080px`).
  - Zero overflow orizzontale su `360px–430px` (LTR e RTL) con `overflow-x: clip`, topbar mobile compatta con stepper scorrevole orizzontalmente (`overflow-x: auto; -webkit-overflow-scrolling: touch; scrollbar-width: none`) + auto-scroll sul passo attivo, `#flow-asr-popover` centrato su `vw <= 540`, split impilato a 1 colonna con anteprima Video+Canvas in cima proporzionata senza tagliare il Canvas, griglia dei 16 font a 2 colonne, Revisione Testi con `AR` (`dir="rtl"`) / `IT` (`dir="ltr"`) e pulsanti `↺`/`↻` da `40×40px`, target touch `>= 40–44px`, `font-size: 16px` su input/textarea mobile (anti-zoom iOS Safari) e margini sicuri `env(safe-area-inset-bottom)`.
- **3. Audit Completo di Sicurezza & Interfaccia (fix chirurgici a basso rischio):**
  - **Sicurezza:** aggiunti header HTTP sicuri in `vercel.json` (`X-Content-Type-Options: nosniff`, `Referrer-Policy: strict-origin-when-cross-origin`, `X-Frame-Options: DENY`, `Permissions-Policy`, senza COEP) e `api/_auth.py`; aggiunte validazione/sanitizzazione MIME anti-CRLF (`_sanitize_audio_mime`) e guardie `math.isfinite()` in `api/transcribe_chunk.py` e `api/find_short.py`; aggiunti `safeCssFont()` / `safeCssColor()` ed escape `esc()` su tutti gli ID/URL interpolati in HTML e stili inline in `studio_flow.js`; confermato blocco anti-Groq intatto e zero segreti nel client.
  - **UI/Stabilità JS:** corretto bug Dark Mode su `.flow-play-btn` (`color: var(--f-primary-text)` invece di `#ffffff` invisibile su sfondo chiaro), definito `--radius-md: 12px` in `:root` e aggiunti `:focus-visible` ring; definite icone mancanti `ICONS.pause`/`ICONS.square` e rimosso duplicato `ICONS.refresh`; corrette 3 chiavi toast inesistenti (`toast_deleted`, `toast_template_updated`, `toast_template_default`); aggiunto cleanup `URL.revokeObjectURL` (`revokeCustomTrackUrls` + `beforeunload`), pausa esplicita di `stageVideo` al cambio vista/step/logout e `.catch(...)` sulle action asincrone.
- **4. Test & Verifiche (`tests/test_frontend_sync.js`, `tests/test_vercel_api.py`):**
  - Aggiunti test per catalogo espanso (`>= 20` MP3 reali `<= 14 MB`), `createMusicUsageTracker` + "Nessuna musica" prima, regole CSS mobile `@media (max-width: 768px)`/`480px`, regressioni sicurezza/UI (`safeCssFont`, `safeCssColor`, `ICONS.pause`/`square`, `--radius-md`, `.flow-play-btn`, header `vercel.json`, MIME sanitization, `math.isfinite`).
  - AUTO: branch `web-vercel`, `node --check` su tutti gli 11 JS (`9 frontend + 2 test`), DOM 1:1 (`HTML_IDS=46 Duplicates=0 Missing=0`), `node .\tests\test_frontend_sync.js`, `node .\tests\test_web_audio_chunking.js`, `compileall`, dry-run `scripts\build_vercel_public.py` (`71 static files, 27 font files, 22 audio presets`) e **160 test unittest Python** — tutti PASS.

## 2026-12-24 (`web-vercel` — Passo 6: Anteprima Live Combinata Video + Canvas Sottotitoli + Musica Sincronizzata)

- **1. Canvas sottotitoli sempre sovrapposto e attivo nel Passo 6 (`frontend/static/js/studio_flow.js`, `frontend/static/css/style.css`):**
  - Allineato `step6Music()` a `.flow-w-1120` (identico ai Passi 4/5/7) con `stageHtml()` completo (`<video>` + `<canvas data-stage-canvas>`), aggiunto `isolation: isolate` su `.flow-stage` e `z-index: 1` esplicito su `.flow-stage video` così il `<canvas>` (`z-index: 2`) resta sempre visibile sopra il video anche con accelerazione hardware.
  - Rafforzato `mountLiveStageIfPresent()` con preloading esplicito `Compositor().preloadFontsForStyle(...)`, `rebuildCanvasCues()`, `CanvasLoop.start()`/`drawNow()` e listener `waiting`/`playing` su `stageVideo` per sincronizzare musica e Canvas anche su buffering/seek.
- **2. Riproduzione combinata immediata e hot-swap senza interruzioni (`createStageMusicSyncController`):**
  - Selezionando una traccia prestabilita (o caricando un audio locale) nel Passo 6: se il video è fermo parte subito la riproduzione combinata **video (voce) + sottotitoli Canvas + musica** al volume dello slider (`8%` default, `0%–35%`) sfruttando il gesto clic per evitare blocchi autoplay; se il video è già in play, cambia musica al volo (`hotSwapped: true`) allineata al secondo corrente senza mai mettere in pausa o ricaricare `<video>`/`<canvas>`.
  - Trascinare lo slider (`0%–35%`) aggiorna il bilanciamento all'istante senza desincronizzare il video (`0%` mette in pausa solo la musica); selezionare **"Nessuna musica"** ferma immediatamente il sottofondo lasciando intatti voce + Canvas; il pulsante `▶/⏸` sulla singola riga continua a offrire l'anteprima della sola musica da `previewStartSec`.
- **3. Verifiche (`tests/test_frontend_sync.js`):**
  - Aggiunto test completo per binding `.flow-w-1120` + `<canvas>` + `createStageMusicSyncController` (avvio combinato da pausa, hot-swap live senza pause/restart video, slider volume `18% -> 0% -> 10%` e clear su *"Nessuna musica"*).
  - AUTO: branch `web-vercel`, `node --check` su `studio_flow.js` e `test_frontend_sync.js`, controllo DOM 1:1 (`HTML_IDS=46 Duplicate=[] Missing=[]`), `node .\tests\test_frontend_sync.js` e dry-run `scripts\build_vercel_public.py` (`static_files=59, font_files=27, audio_presets=10`) — tutti PASS.

## 2026-12-24 (`web-vercel` — Blocco A: 10 Musiche CC0/PD, Slider `8%` `0–35%` & Mix Export + Blocco B: Fix `i18n`, `notranslate` & Isolamento `LTR`/`RTL`)

- **Blocco A — Libreria Audio No-Copyright CC0/PD, Slider Volume Bassissimo & Mix Reale:**
  - Create **10 tracce reali CC0/Public Domain** in `frontend/static/audio/presets/` (`01-piano-meditation.mp3` … `10-warm-intermezzo.mp3`, `72 kbps` stereo, `66–70s`, `~530 KB` cad., `5,22 MB` totali, loudness-balanced `-18 LUFS` con fade `2.0s/3.0s`), con `manifest.json` trilingue (`ar`/`it`/`en`, `mood`, `durationSec`, `previewStartSec` non silenzioso) e `CREDITS_CC0.md` completo di URL sorgente, autore/esecutore e licenza.
  - Aggiornato `scripts/build_vercel_public.py` per verificare e riportare i preset audio nel dry-run (`audio_presets=10`, copiati in `public/static/audio/presets/`).
  - Aggiornato Passo 6 in `studio_flow.js` e `style.css` con layout split Sun Valley (controlli + anteprima video live affiancata), card *"Nessuna musica"* (default), 10 preset con anteprima esclusiva `▶/⏸` da `previewStartSec` (`createExclusiveAudioPreviewController` ferma altri ascolti e `<video>`), upload audio locale e **slider Fluent volume `0%–35%` (default `8%`, step `1%`)** con sincronia live `stageMusicAudio` (play/pause/seek/mute/loop sul video) e persistenza progetto.
  - Aggiunti `mixVoiceAndMusicPcm` e `softLimitSample` in `browser_renderer.js` (loop pulito, guadagno `volume/100`, fade-in `1.2s`, fade-out `1.5s`, ducking e soft-limiter `[-1, 1]`) + `buildBackgroundMusicFilterGraph`/`mixBackgroundMusicWithWasm` in `wasm_media_fallback.js`; con *"Nessuna musica"* o volume `0%` il percorso audio originale resta invariato.
- **Blocco B — Fix Localizzazione (`i18n`), Stop Google Traduttore & Direzione `LTR`/`RTL` per Campo:**
  - Aggiornato `frontend/templates/index.html`: `<html lang="it" dir="ltr" translate="no" class="notranslate">`, `<meta name="google" content="notranslate">`, `<meta http-equiv="Content-Language" content="it">`, script inline in `<head>` che sincronizza tema + `lang`/`dir`/`Content-Language` prima del primo paint senza flash, e rimosse tutte le stringhe arabe hardcoded dallo shell HTML.
  - Aggiunto `syncDocumentLanguage` in `studio_flow.js` per mantenere sempre allineati `documentElement.lang`, `dir` (`rtl` solo su `ar`, `ltr` su `it`/`en`), `Content-Language`, `document.title` e `aria-label` in `AR | IT | EN`.
  - Isolati rigorosamente i campi di testo in Revisione Testi e anteprime: Italiano sempre `dir="ltr" lang="it" translate="no"` + `direction: ltr !important; text-align: left !important; unicode-bidi: isolate;` e Arabo sempre `dir="rtl" lang="ar" translate="no"` + `direction: rtl !important; text-align: right !important; unicode-bidi: isolate;` indipendentemente dalla lingua UI.
- **Test & Verifiche (`tests/test_frontend_sync.js`):**
  - Aggiunti `testAudioPresetsVolumeAndPcmMixer` e `testLocalizationSyncNotranslateAndBidiFields`.
  - AUTO: branch `web-vercel`, `node --check` su tutti i 9 JS + `test_frontend_sync.js` (`10/10`), controllo DOM 1:1 (`HTML_IDS=46 Duplicate=[] Missing=[]`), `node .\tests\test_frontend_sync.js`, `node .\tests\test_web_audio_chunking.js`, dry-run `scripts\build_vercel_public.py` (`static_files=59, font_files=27, audio_presets=10`) e `VercelBuildAndConfigTests` (`2/2 OK`) — tutti PASS.

## 2026-12-24 (`web-vercel` — 16 Font OFL Distinti AR+IT con Preload Canvas, Pulsante Reset `↺` per Singolo Segmento & Restyling Minimal "Sun Valley")

- **1. Catalogo 16 font OFL realmente distinti + Rendering reale su Canvas/Export (`frontend/static/fonts/`, `style.css`, `canvas_compositor.js`, `studio_flow.js`, `scripts/build_vercel_public.py`):**
  - Scaricati/riutilizzati 18 file `.ttf` OFL validati in `frontend/static/fonts/` con `manifest.json` e licenze `OFL-*.txt`:
    - **8 font Arabi:** 2 puliti (`Cairo`, `Tajawal`) + 6 calligrafici/artistici (`Aref Ruqaa`, `Amiri`, `Rakkas`, `Reem Kufi`, `Marhey`, `Lalezar`).
    - **8 font Italiani/Latini:** 2 puliti (`Inter`, `Montserrat`) + 6 corsivi/manoscritti/eleganti (`Dancing Script`, `Great Vibes`, `Caveat`, `Playfair Display`, `Cormorant Garamond`, `Cinzel`).
  - Registrati tutti i 18 `@font-face` in `frontend/static/css/style.css`, impacchettati in `public/static/fonts/` e fusi con i 12 legacy in `public/api/fonts/index.json` da `scripts/build_vercel_public.py` (retrocompatibilità 100%).
  - Aggiunti `ensureCanvasFontReady` e `preloadFontsForStyle` (`document.fonts.load(...)`) in `canvas_compositor.js`, invocati sia al cambio stile sia prima dell'export MP4 WebCodecs; selettore font Passo 4 riprogettato con gruppi Arabo/Italiano e anteprima reale resa col proprio font (`سلام ومحبة` / `Parole di luce`).
- **2. Pulsante "Ritorna all'inizio" (`↺`) su ogni singolo riquadro in Revisione Testi (`studio_flow.js`, `style.css`):**
  - Salvato per ogni segmento lo snapshot immutabile (`originalAr`, `originalIt`, `originalWords`) via `seedOriginalSegmentSnapshots`, persistito in `translated.json` e `localStorage` (`clipflow.seg.originals.<projectId>.<mediaId>`) attraverso i refresh pagina.
  - Aggiunto pulsante discreto `↺` (`data-action="reset-seg-original"`, tooltip trilingue `AR | IT | EN`) nell'header di ogni singola card, abilitato solo quando `isSegmentModified(seg)` è vero.
  - Al clic `resetSegment(seg)` ripristina esclusivamente quel segmento (Arabo, Italiano e `words`/`_baseWords`), lascia intatti gli altri riquadri, annulla richieste `AR -> IT` in volo e genera **zero** chiamate API (anche cliccando `↺` direttamente da textarea araba a fuoco grazie a `suppressBlurResetSegId`).
- **3. Restyling UI Minimal "Sun Valley" (Windows 11 Fluent) (`style.css`):**
  - Introdotto linguaggio visivo Sun Valley in Light & Dark Mode e RTL/LTR: sfondi Mica stratificati (`--f-bg-mica`), card/pannelli Acrylic (`backdrop-filter: blur(18px) saturate(160%)`), bordi nitidi `1px` + `--f-sheen`, slider Fluent personalizzati, griglia visuale font e card Revisione Testi curate senza alterare topbar né popover `#flow-asr-widget`.
- **4. Test & Verifiche (`tests/test_frontend_sync.js`):**
  - Esteso `testOneWayArToItSingleSegmentRetranslation` (persistenza snapshot `localStorage`, `resetSegment` con 0 chiamate API, cancellazione `p4` in volo, isolamento segmenti vicini) e aggiunto `testDistinctFontSetsAndCanvasPreload` (verifica 18 file TTF/OTF, 8 AR + 8 IT, `@font-face` CSS e chiamate `document.fonts.load`).
  - AUTO: branch `web-vercel`, `node --check` su tutti i 9 JS + `test_frontend_sync.js`, controllo DOM 1:1 (`HTML_IDS=46 Duplicate=[] Missing=[]`), `node .\tests\test_frontend_sync.js`, `node .\tests\test_web_audio_chunking.js`, dry-run `scripts\build_vercel_public.py` (`static_files=47, font_files=27, static_manifest=18`) e `VercelBuildAndConfigTests` (`2/2 OK`) — tutti PASS.

## 2026-12-24 (`web-vercel` — Fix Topbar Zero-Sovrapposizioni, Pillola ASR Ultra-Compatta & Restyling Studio UI)

- **1. Topbar sticky Flexbox a 3 zone senza sovrapposizioni (`frontend/templates/index.html`, `frontend/static/css/style.css`, `frontend/static/js/studio_flow.js`):**
  - Ristrutturata `.flow-topbar` da grid rigido `1fr auto 1fr` (che faceva collidere `.flow-topbar-end` sui pallini degli step) a Flexbox `sticky` traslucido (`backdrop-filter: blur(12px)`) con sottogruppi `.flow-topbar-status` e `.flow-topbar-controls` ad altezza uniforme `32px`, `min-width: 0` e cascata responsive pulita (`<= 1280px` nasconde progress bar ridondante e testo logout; `<= 1080px` sposta lo stepper su una seconda riga centrata ordinata senza mai sovrapporre testi o tagliare controlli).
  - Resa ultra-compatta la pillola `#flow-asr-toggle` (solo pallino stato + `Cohere 2.0`/`Groq` + contatore `rem/1000` su singola riga `32px`), spostando `WAV HQ`, barra mensile, stima ore, finestra live `X/20 req/min`, ripristino/modifica manuale e selettore emergenza Groq dentro `#flow-asr-popover` (`position: fixed; z-index: 150`) con ancoraggio dinamico `positionAsrPopover()` sicuro contro overflow sia in RTL arabo sia in LTR.
- **2. Restyling visivo coerente & Editor Revisione Testi (`frontend/static/css/style.css`):**
  - Armonizzate variabili CSS (`--surface-1/2/3`, `--radius-sm/lg/pill`, `--border`, `--shadow-sm/md`) in Light & Dark Mode; raffinate gerarchia CTA primaria/secondaria, dropzone upload, pannelli e layout split desktop (`max-width: 1200px`, anteprima sticky `top: 76px`).
  - Migliorate le card di Revisione Testi: header con separatore pulito, accento laterale sul segmento attivo, Arabo `18.5px` leggibile con focus ring chiaro, sezione Italiano ben separata con `.flow-seg-field-head` a `min-height: 26px` per impedire salti di layout durante la ri-traduzione `AR -> IT`.
- **3. Verifiche:**
  - AUTO: branch `web-vercel`, `node --check` su tutti i 9 JS, controllo DOM 1:1 (`HTML_IDS=46 Duplicate=[] Missing=[]`), `node .\tests\test_frontend_sync.js`, `node .\tests\test_web_audio_chunking.js` e dry-run `scripts\build_vercel_public.py` (`13 static_files, 12 font_files`) — tutti PASS.

## 2026-12-24 (`web-vercel` — Fix Contatore Quota Mensile Cohere `1000->99` & Ri-traduzione Automatica a Senso Unico `AR -> IT` per Singolo Timestamp)

- **1. Fix bug contatore quota mensile Cohere (`browser_audio_extractor.js`, `api/transcribe_chunk.py`, `studio_flow.js`, `style.css`):**
  - Eliminata la sovrascrittura del saldo mensile (`1.000/mese`) da header di finestra breve/burst (`x-trial-endpoint-call-remaining`, `x-ratelimit-remaining`, `x-endpoint-monthly-call-limit`) che causava il crollo anomalo `1000 -> 99` dopo il primo video.
  - Il contatore mensile in `createCohereQuotaTracker.recordRequest` scala ora **esclusivamente** di `-1` (`used += 1`) per ogni chunk `HTTP 200` riuscito verso Cohere; gli header `rate_limit` sono conservati solo come telemetria della finestra al minuto (`rpmTelemetry`) e `Retry-After` su `429`.
  - Aggiunto `resetCounter()` + pulsante rapido **`Ripristina contatore` / `إعادة ضبط العداد` / `Reset counter`** (`data-action="asr-quota-reset"`) nel popover `#flow-asr-popover` per ripristinare in 1 clic eventuali saldi errati in `localStorage`.
  - Mantenuto intatto il blocco ferreo anti-Groq sulla trascrizione in `api/transcribe_chunk.py`.
- **2. Ri-traduzione automatica a senso unico `AR -> IT` su singolo timestamp (`api/translate_batch.py`, `studio_flow.js`, `style.css`):**
  - Aggiunta modalità `mode="single_segment"` su `POST /api/translate-batch` (Groq/OpenRouter, zero Cohere) con `text` + contesto di sola lettura opzionale `prev_ar`/`next_ar`, restituendo esclusivamente `{"it": "..."}`. Rimossa completamente la modalità inversa `sync_ar` (`IT -> AR`, ora rifiutata con HTTP `400`).
  - Aggiunto `createOneWayArToItController` in `studio_flow.js`: su `focusout` della casella araba modificata (e solo se il testo è cambiato), mantiene subito `realignSegmentWords` sull'arabo e ri-traduce in italiano **solo quel segmento** con spinner inline discreto sulla sola casella italiana (editor sempre libero), protezione da race condition (`arRevision` + `itManualRevision` per scartare risposte obsolete su nuove modifiche arabe o edit manuali italiani), pulsante discreto `↻` (`data-action="retranslate-seg-it"`) con tooltip trilingue `AR | IT | EN`, salvataggio automatico su storage e aggiornamento live preview `[start, end]`.
  - **Divieto assoluto `IT -> AR`:** modificare il testo italiano non modifica mai il testo arabo e non invoca mai alcuna traduzione.
- **3. Test & Verifiche (`tests/test_web_audio_chunking.js`, `tests/test_frontend_sync.js`, `tests/test_vercel_api.py`):**
  - Aggiunti test per immunità del saldo mensile Cohere a `rateLimit.remaining=99/19` (`1000->999->998->997`) + `resetCounter()`, test unitario eseguibile `testOneWayArToItSingleSegmentRetranslation` (singolo segmento + contesto `prev_ar`/`next_ar`, doppia race condition AR e IT manuale, zero chiamate e arabo identico bit-a-bit su modifica IT) e test Python su `mode="single_segment"` + rifiuto `400` di `sync_ar`.
  - AUTO: branch `web-vercel`, `node --check` su tutti i 9 JS, DOM 1:1 (`HTML_IDS=46 Duplicate=[] Missing=[]`), `node .\tests\test_frontend_sync.js`, `node .\tests\test_web_audio_chunking.js`, `compileall`, dry-run `scripts\build_vercel_public.py` (`13 static files, 12 font files`) e **159 test unittest Python** (`Ran 159 tests in 58.929s OK`) — tutti PASS.

## 2026-12-24 (`web-vercel` — Cohere Transcribe 2.0 `cohere-transcribe-2.0`, WAV 16 kHz Mono Non Compresso, Blocco Anti-Groq, Pacing 20 req/min, Riallineamento Parola & Contatore Quota Mensile)

- **1. Backend Serverless Vercel (`api/_auth.py`, `api/transcribe_chunk.py`, `api/runtime_info.py`, `vercel.json`):**
  - Integrato **Cohere Transcribe 2.0 (`cohere-transcribe-2.0`)** come motore ASR primario tramite `COHERE_API_KEY` (`POST https://api.cohere.com/v2/audio/transcriptions` con `model=cohere-transcribe-2.0`, `language` obbligatorio, `response_format=verbose_json`, `timestamp_granularities[]=word`, `transcript_mode=verbatim`, `temperature=0`, `audio/wav`).
  - **Blocco ferreo anti-Groq:** quando `provider == "cohere"`, `api/transcribe_chunk.py` non chiama **mai** Groq in fallback su alcun errore (`429`, `5xx`, timeout, risposta invalida o chiave mancante `503 cohere_not_configured`). Groq (`whisper-large-v3`) gira solo su richiesta esplicita `provider == "groq"`.
  - Aggiunta ricostruzione deterministica `build_segments_from_words` per trasformare i `words` di Cohere (`segments: []`) in segmenti naturali (pause `>= 0.55s`, punteggiatura `. ؟ ! ، ? ؛`, max 11 parole / `5.5s`) mantenendo `words: [{word, start, end}]` dentro ogni segmento.
  - Propagazione completa di `provider`, `model`, `rate_limit` su `200`, e `retry_after` / `retry_after_seconds` + flag `quota_exhausted` (`true` su esaurimento quota mensile 1.000 req/mese vs `false` su limite temporaneo 20 req/min) su `429`.
  - Esposti `has_cohere`, `has_groq`, `default_asr_provider`, `cohere_model` e `groq_model` (zero segreti) su `GET /api/runtime-info` e alias `/api/config` in `vercel.json`.
- **2. Estrazione WAV 16 kHz Mono Non Compresso, Pacing 20 req/min & Riallineamento Parola (`browser_audio_extractor.js`, `wasm_media_fallback.js`, `canvas_compositor.js`, `runtime_adapter.js`, `studio_flow.js`):**
  - Quando Cohere è attivo, `extractAudioChunks` (`outputFormat: "wav"`, `preferUncompressedWav: true`) produce direttamente chunk **WAV 16 kHz Mono 16-bit PCM non compressi** (`<= 3.5 MB`, ~1.80 min netti/chunk, overlap `1.5 s`, zero compressione lossy; supportato anche in Livello 3 `ffmpeg.wasm` con `pcm_s16le`), mantenendo intatto l'audio originale del video in Revisione Testi e Export MP4 (`playbackBlob: null`).
  - Aggiunti `createCohereQuotaTracker` (contatore mensile persistente `clipflow_cohere_quota_YYYY-MM` con stima minuti `remaining * 1.80` + finestra scorrevole 60s con pacing automatico prima di 20 req/min) e `realignSegmentWords` (allineamento deterministico LCS che preserva i timestamp reali sulle parole invariate quando l'utente corregge una frase).
  - Aggiornato `canvas_compositor.js` (`buildCanvasCues` + `renderOverlayFrame`) per usare i timestamp reali parola-per-parola (`arWordTimings`) sul Word Box Pill / karaoke con fallback proporzionale pulito.
- **3. UI Elegante: Badge Motore Attivo & Contatore Quota Mensile (`frontend/templates/index.html`, `frontend/static/css/style.css`, `frontend/static/js/studio_flow.js`):**
  - Aggiunto `#flow-asr-widget` in topbar accanto a `#flow-bg-pill` (Light + Dark Mode, trilingue `AR | IT | EN` RTL/LTR): badge distinto **`Cohere 2.0 • WAV HQ`** (teal) vs **`Groq Backup`** (ambra), barra sottile + richieste rimanenti (`rem / 1.000`) + minuti video stimati (`~30h`), indicatore live `X/20 req/min`, popover con modifica manuale del contatore mensile e selettore esplicito del motore (default Cohere 2.0; bottone manuale **"Passa a Groq (backup)"** mostrato solo su `quota_exhausted === true`).
- **4. Test & Verifiche (`tests/test_vercel_api.py`, `tests/test_web_audio_chunking.js`, `tests/test_frontend_sync.js`):**
  - AUTO: branch `web-vercel`, `node --check` su tutti i 9 JS, DOM 1:1 (`HTML_IDS=46 Duplicate=[] Missing=[]`), `node .\tests\test_frontend_sync.js`, `node .\tests\test_web_audio_chunking.js`, `compileall`, dry-run `scripts\build_vercel_public.py` (`13 static files, 12 font files`) e **158 test unittest Python** (`Ran 158 tests in 61.618s OK`) — tutti PASS.

## 2026-12-23 (`web-vercel` — Fix Critico `EncodedAudioChunk` / `releaseUsedSamples`, Fallback Lettura Diretta `File`, Diagnostica `L1|L2|L3` & Blob Worker `ffmpeg.wasm`)

- **1. Causa radice risolta (`mp4box.releaseUsedSamples` in-place mutation):**
  - `ISOFile.prototype.releaseSample` in `mp4box.all.min.js` imposta `e.data = null` **in-place** sui riferimenti dei sample passati in `onSamples`, causando `Failed to construct 'EncodedAudioChunk': The provided value is not of type 'ArrayBuffer or ArrayBufferView'` su file Premiere perfettamente validi (`mp4a.40.2`, `48000Hz`, `2ch`, `esds=1190`) e saltando anche Livello 2 (ADTS).
  - Risolto in [mp4_audio_utils.js](file:///c:/Users/mekha/Documents/ClipFlow/frontend/static/js/mp4_audio_utils.js), [browser_audio_extractor.js](file:///c:/Users/mekha/Documents/ClipFlow/frontend/static/js/browser_audio_extractor.js) e [browser_renderer.js](file:///c:/Users/mekha/Documents/ClipFlow/frontend/static/js/browser_renderer.js) tramite `detachMp4Sample(s)` + `toValidByteView(raw)` prima di invocare `mp4box.releaseUsedSamples(id, last.number + 1)` (sia su audio sia su video).
- **2. Fallback lettura diretta da `File` & Diagnostica separata `L1 | L2 | L3`:**
  - Aggiunto `resolveSampleBytesRange(fileOrBlob, samples, start, count)`: se `sample.data` manca ma `offset`/`size` sono validi, raggruppa e legge i byte direttamente dal `File` originale (`file.slice` `<= 4 MB`, gap merge `<= 64 KB`) sia per Livello 1 (`EncodedAudioChunk`/`EncodedVideoChunk`) sia per Livello 2 (ADTS `decodeAudioData`).
  - Aggiunta validazione rigorosa `data instanceof Uint8Array && data.byteLength > 0` prima di ogni `new EncodedAudioChunk` / `new EncodedVideoChunk` con `describeInvalidSample` (`typeof`, `offset`, `size`, `number`, `keys`) e report diagnostico separato **`L1=... | L2=... | L3=...`**.
- **3. Fix Cross-Origin Worker per Livello 3 (`wasm_media_fallback.js`):**
  - Scarica `814.ffmpeg.js` in same-origin `Blob` URL passandolo come `classWorkerURL` a `ffmpeg.load({ classWorkerURL, coreURL, wasmURL })` per evitare `SecurityError` cross-origin Worker su CDN/Vercel senza aggiungere COOP/COEP globali.
- **4. Test & Verifiche (`tests/test_web_audio_chunking.js`, `tests/test_frontend_sync.js`):**
  - Aggiunti test per `sample.data === undefined` con hydration da `File` (Livello 1 + Livello 2 ADTS), `byteOffset > 0`, dati invalidi (`null`, plain object, `Uint8Array(0)`) con diagnostica `L1|L2|L3`, e parità bit-esatta con `mdat` su MP4 reale non-Fast-Start (`moov`-at-end) con `MP4Box` + `releaseUsedSamples`.

## 2026-12-23 (`web-vercel` — Fix Audio Adobe Premiere Pro `mp4a.40.2`, Scanner `moov`-at-end, Fallback ADTS Streaming & Supporto Multi-Formato Lazy `ffmpeg.wasm` WORKERFS)

- **1. Diagnostica reale & Helper condiviso Livello 1 (`frontend/static/js/mp4_audio_utils.js`, `browser_audio_extractor.js`, `browser_renderer.js`):**
  - Risolte tutte le cause reali dell'errore `"Il codec audio (mp4a.40.2) non è decodificabile in streaming e il video è troppo grande per il fallback in memoria"` su export Adobe Premiere Pro:
    - **Probing `AudioEncoder` compatibile Windows Media Foundation:** esteso `pickMonoAacEncoderConfig` a `[32k, 48k, 64k, 96k, 128k]` × `[16k, 24k, 32k, 44.1k, 48k]` (mono + stereo) + fallback `createStreamingWavChunker` (`<= 3.5 MB`, overlap `1.5 s`), impedendo che un rifiuto dell'encoder AAC su Windows venisse scambiato per errore di decodifica.
    - **Parsing `esds`/`wave` sicuro & `AudioSpecificConfig`:** slicing sicuro `new Uint8Array(buf, byteOffset, byteLength).slice()`, supporto lunghezze padded a 4 byte (`0x80 0x80 0x80 XX`) e atomi QuickTime `wave->esds`; probing ordinato `AudioDecoder.isConfigSupported` (codec esatto + `esds` → `mp4a.40.2` con ASC 2 byte sintetizzato `[0x11, 0x90]` → senza `description` → `mp4a.40.5` HE-AAC → multicanale con downmix ITU-R 5.1/7.1 a mono/stereo).
    - **Selezione intelligente traccia audio:** scarto automatico di tracce `tmcd` (timecode), sottotitoli e tracce a 0 sample con preferenza alla traccia stereo principale con più sample (e supporto `preferredTrackId`).
    - **Scanner top-level MP4 per `moov` in fondo (non-Fast-Start):** `scanMp4TopLevelBoxes` legge solo 8–16 byte per box (supporto `largesize` 64-bit per file > 4 GB), alimenta `moov` subito a `MP4Box` e poi streamma `mdat` a blocchi da 4 MB senza mai terminare prematuramente prima di leggere `mdat`.
    - **Log & diagnostica tecnica trilingue (`AR | IT | EN`):** inclusi `trackId`, `codec`, `sampleRate`, `channels`, lunghezza/hex `esds` ed eventuale `AudioDecoder.onerror`.
- **2. Livello 2 — Fallback streaming audio-only ADTS 7 byte -> `decodeAudioData` a 0 KB extra (`mp4_audio_utils.js`, `browser_audio_extractor.js`, `browser_renderer.js`):**
  - Rimosso il limite rigido di `120 MB` del vecchio fallback in memoria sull'intero file video.
  - Quando WebCodecs `AudioDecoder` rifiuta un AAC (`mp4a.*`), i soli sample audio demuxati vengono incapsulati in blocchi da `90 s` con header **ADTS 7 byte** puro JS (`buildAdtsHeader`), decodificati blocco-per-blocco con `decodeAudioData()` e subito liberati, funzionando sia in estrazione Whisper sia nel mix audio di `browser_renderer.js` su export Premiere multi-GB.
- **3. Livello 3 — Supporto Universale Multi-Estensione con `ffmpeg.wasm` lazy + `WORKERFS` (`frontend/static/js/wasm_media_fallback.js`, `frontend/templates/index.html`, `studio_flow.js`):**
  - Caricamento 100% lazy (0 KB WASM su MP4/MOV standard) in modalità **single-thread** (`@ffmpeg/ffmpeg@0.12.10` + `@ffmpeg/core@0.12.6`, mirror jsDelivr/unpkg + override opzionale `window.CLIPFLOW_FFMPEG_WASM_BASE`, **zero header COOP/COEP** aggiunti a `vercel.json`).
  - Montaggio del `File` locale tramite **`WORKERFS`** senza copiare GB nella RAM WASM; supporto estensioni `.mp4,.mov,.m4v,.mkv,.webm,.avi,.wmv,.flv,.mts,.m2ts,.ts,.mxf,.mpg,.mpeg,.3gp` e codec `AC-3`/`E-AC-3`/`DTS`/`PCM`/`ALAC`/`WMA`.
  - Per Whisper produce chunk `.m4a` `<= 3.5 MB` (`16 kHz` mono `32 kbps`, overlap `1.5 s`, `playbackBlob: null`); per file non riproducibili nativamente esegue remux rapido `-c:v copy -c:a aac -b:a 256k` (o transcode H.264 solo se indispensabile con avviso e progresso trilingue) persistito in `1 - Video Originale/`.
- **4. Test & Verifiche (`tests/test_web_audio_chunking.js`, `tests/test_frontend_sync.js`, `tests/test_vercel_api.py`):**
  - Aggiunti 6 nuovi test completi: `esds` con `byteOffset > 0` + `wave` + probing Premiere 5B→2B + encoder Windows Media Foundation; filtro tracce `tmcd`/vuote; header ADTS 7 byte bit-a-bit + Level 2 streaming su MP4 `500 MB`; scanner `moov`-at-end su MP4 virtuale `3 GB` (`<= 48 B` letti); trigger/zero-load lazy `ffmpeg.wasm` (`WORKERFS`, remux + transcode); downmix 5.1.
  - AUTO: branch `web-vercel`, `node --check` su tutti i 9 JS, DOM 1:1 (`HTML_IDs=43 Ref_IDs=41 Duplicate=[] Missing=[]`), `node .\tests\test_frontend_sync.js`, `node .\tests\test_web_audio_chunking.js`, `compileall`, dry-run `scripts\build_vercel_public.py` (`13 static files, 12 font files`) e **155 test unittest Python** (`Ran 155 tests in 59.503s OK`) — tutti PASS.

## 2026-12-23 (`web-vercel` — Login Username+Password 30gg, Fix Critico Audio Non Compresso + Video Live in Revisione, Export Sempre Max Qualità, Preview Player AI Shorts, 12 Font OFL Lazy & Dark Mode Edit Text)

- **1. Login con Username e Password personalizzati (`api/_auth.py`, `api/auth.py`, `api/runtime_info.py`, `runtime_adapter.js`, `studio_flow.js`, `style.css`):**
  - Riattivata l'autenticazione stateless su Vercel tramite `CLIPFLOW_USERNAME`, `CLIPFLOW_PASSWORD` e `SESSION_SECRET` (`hmac.compare_digest` in tempo costante, HTTP `503` se una delle 3 variabili manca), cookie `clipflow_session` firmato HMAC-SHA256 con scadenza **30 giorni** (`HttpOnly; Secure; SameSite=Lax; Path=/`, `CLIPFLOW_ALLOW_INSECURE_COOKIE=1` solo per test HTTP locali).
  - Protetti con `require_auth` (`401` + Same-Origin `403`) tutti gli endpoint AI (`transcribe_chunk`, `translate_batch`, `find_short`); `GET /api/runtime-info` restituisce `{ mode: "web-vercel", features: { youtube: false, server_render: false, open_folder: false, login_auth: true } }` (zero YouTube in `web-vercel`).
  - Aggiunta schermata modale di login minimal (Light & Dark Mode, `AR | IT | EN`) con Username, Password, toggle mostra/nascondi occhio, invio con `Enter`, errori chiari e pulsante discreto Logout in topbar.
- **2. Fix Critico Audio — Zero Compressione nei Timestamp e nell'Export MP4 + Video in Movimento (`browser_audio_extractor.js`, `browser_renderer.js`, `studio_flow.js`):**
  - Isolati i chunk AAC mono 32 kbps di `browser_audio_extractor.js` **esclusivamente** per Groq Whisper (`playbackBlob: null`, `whisperOnly: true`, memoria rilasciata subito e mai salvati in `_dati_app/audio/`).
  - **Revisione Testi:** cliccando `▶` su una frase/timestamp riproduce direttamente il `<video>` del file sorgente originale (`sourceFile` ObjectURL) a qualità audio nativa con anteprima video e sottotitoli in movimento, fermandosi automaticamente a `segment.end`.
  - **Export MP4 (`browser_renderer.js`):** rimosso ogni uso di `audioBlob` Whisper; `demuxMp4FileInChunks` estrae video + traccia audio originale in un unico passaggio chunked `file.slice`; applica **passthrough AAC diretto** (copia bit-esatta zero ricompressione) quando non c'è musica/ducking e il sorgente è AAC, oppure decodifica WebCodecs `AudioDecoder` dei sample originali + mix/ducking + ricodifica stereo 48 kHz a **`256 kbps`** (fallback `192 kbps`).
- **3. Rimozione Selettore Qualità (Export Sempre Bloccato alla Massima Qualità) (`studio_flow.js`, `browser_renderer.js`, `style.css`):**
  - Eliminata la griglia di scelta qualità al Passo 7; export sempre bloccato a risoluzione nativa `1080p`, `imageSmoothingQuality = "high"`, `>= 16 Mbps` @30fps / `>= 24 Mbps` @60fps, H.264 High Profile + `prefer-hardware` e audio originale/256k stereo, mostrando solo un badge fisso informativo (`.flow-hq-summary`).
- **4. Player Integrato Video + Audio Originale per AI Shorts (`studio_flow.js`, `style.css`):**
  - Aggiunto player inline `ShortPreview` sia sul risultato AI Short e lista al Passo 2 sia nella Scheda Progetto: riproduce il `sourceFile` originale strettamente in `[start_seconds, end_seconds]` con audio non compresso, Play/Pausa, barra di avanzamento relativa (`00:00 / 00:42`), Loop ON/OFF, Volume/Muto e cleanup completo dei listener al cambio vista.
- **5. Pacchetto 12 Font OFL Statici + Caricamento Lazy On-Demand + Upload `.ttf`/`.otf`/`.woff2` (`fonts/`, `scripts/build_vercel_public.py`, `fs_workspace_store.js`, `studio_flow.js`):**
  - Aggiunti 10 font OFL statici verificati in `fonts/` (`Tajawal-Bold`, `Almarai-ExtraBold`, `Alexandria-Bold`, `IBMPlexSansArabic-Bold`, `ReadexPro-Bold`, `Rubik-Bold`, `Montserrat-ExtraBold`, `Poppins-Bold`, `BebasNeue-Regular`, `Anton-Regular`) accanto a `Cairo-Regular` e `Cairo-Bold`.
  - Aggiornato `scripts/build_vercel_public.py` (100% stdlib) per generare `public/api/fonts/index.json` con `{ filename, name, family, bold, category }` (`bilingual`/`latin`).
  - Caricamento `FontFace` lazy on-demand tramite `IntersectionObserver` + hover/focus/selezione, badge categoria e supporto upload custom `.ttf`, `.otf` e `.woff2` in `I Miei Font/`.
- **6. Fix Completo Dark Mode in Modifica Testi (`style.css`):**
  - Sostituiti tutti i colori chiari hardcoded nelle card, textarea, input, badge e pulsanti della sezione Modifica Testi con variabili CSS tematiche (`--f-input-bg`, `--f-input-border`, `--f-seg-active-bg`, `--f-green-text`, `--f-danger-border`).
- **7. Test & Verifiche (`tests/test_vercel_api.py`, `tests/test_frontend_sync.js`, `tests/test_web_audio_chunking.js`):**
  - AUTO: branch `web-vercel`, `node --check` su tutti i 7 JS, DOM 1:1 (`HTML_IDs=43 Ref_IDs=41 Duplicate=[] Missing=[]`), `node .\tests\test_frontend_sync.js`, `node .\tests\test_web_audio_chunking.js`, `compileall`, dry-run `scripts\build_vercel_public.py` (`11 static files, 12 font files`) e **155 test unittest Python** (`Ran 155 tests in 68.393s OK`) — tutti PASS.

## 2026-12-23 (`web-vercel` — Rifinitura Post-Deploy: Accesso Diretto Same-Origin, Reload Esatto, Titolo Fisso Ridimensionabile, Tag Bilingui AR+IT, Export Sempre Alta Qualità, Template Stile, Overlay Shorts/TikTok, Dark Mode & Inglese)

- **1. Rimozione PIN (accesso diretto) + sicurezza Same-Origin (`api/_auth.py`, `api/auth.py`, `api/runtime_info.py`, `runtime_adapter.js`, `studio_flow.js`, `style.css`):**
  - Disattivato l'obbligo di login/PIN su Vercel (`GET /api/runtime-info` → `pin_auth: false`, `GET/POST /api/auth` → `{authenticated: true, pin_required: false}`); rimossi il modal PIN e il pulsante logout dalla UI per accesso immediato.
  - Aggiunto controllo server `is_same_origin_request(headers)` su tutte le route `api/` (`Origin`/`Referer` coerenti con `Host`/`X-Forwarded-Host`, equivalenza `localhost`/`127.0.0.1`, HTTP `403` su cross-origin o `Origin: null`).
- **2. Cartella locale persistente + Ripristino esatto dopo reload (`fs_workspace_store.js`, `studio_flow.js`, `style.css`):**
  - Su `web-vercel`, ripristino automatico silenzioso su `granted`; su `needs-permission` mostra una barra compatta con il nome della cartella già salvata e un bottone 1-clic *"Riconnetti cartella [Nome]"* (più link discreto *"Cambia cartella"*).
  - Stato navigazione (`projectId`, vista/step/tab e `activeShortId`) sincronizzato in URL hash (`#/project/<id>/<tab>`), `localStorage`, `sessionStorage` e `impostazioni_utente.json` (`last_nav`), con ripristino esatto sia dopo `F5` sia immediatamente dopo la riconnessione 1-clic della cartella.
- **3. Rimozione `تحديث العربي` + Dimensione Titolo Fisso + Tag bilingui AR + IT (`backend/models.py`, `subtitle_service.py`, `canvas_compositor.js`, `api/find_short.py`, `api/translate_batch.py`, `shorts_finder_service.py`, `studio_flow.js`):**
  - Rimosso il pulsante `تحديث العربي` (`sync-ar`) dalla UI preservando la parità DOM 1:1.
  - Aggiunto parametro `title_font_size` (`28–130 px`) in `TitleOverlayOptions`, `subtitle_service.py`, `canvas_compositor.js` e controlli dedicati (slider + `-`/`+` + badge numerico) al Passo 4 e Passo 5 con word-wrap sicuro dentro i margini e persistenza nei progetti e nei template stile.
  - Aggiornati `api/find_short.py`, `api/translate_batch.py` (`metadata`) e `shorts_finder_service.py` per garantire hashtag e YouTube Tags bilingui **Arabo + Italiano** bilanciati e sempre `<= 500` caratteri (senza `#`), visualizzati con pillole dedicate e contatore `XX / 500`.
- **4. Export Browser MP4 Sempre in Alta Qualità (`browser_renderer.js`, `canvas_compositor.js`, `studio_flow.js`):**
  - Esportazione sempre a risoluzione piena (`1080×1920` / `1920×1080`, `imageSmoothingQuality = "high"`), bitrate dinamico **`>= 16 Mbps`** a 1080p@30fps (**`24–26 Mbps`** a 1080p@60fps+), H.264 High Profile (`avc1.64002a` / `avc1.640032` con fallback Main/Baseline) con `prefer-hardware` e audio AAC stereo 48 kHz a **`192–256 kbps`** (mantenendo `browser_audio_extractor.js` a 32 kbps mono `< 3.5 MB` per Groq Whisper).
- **5. Gestore Template Stile migliorato (`studio_flow.js`, `fs_workspace_store.js`, `backend/models.py`, `style.css`):**
  - Aggiunta card dedicata con salvataggio inline (niente `window.prompt`), lista con mini-anteprima reale (font, colori, dimensione sottotitoli e `title_font_size`), applicazione 1-clic, aggiornamento in-place (`tpl-update`), **Imposta come Predefinito** con stella (`default_preset_id` applicato automaticamente ai nuovi progetti) ed eliminazione, salvati in `impostazioni_utente.json` + `localStorage`.
- **6. Overlay Realistici YouTube Shorts & TikTok solo in Anteprima (`studio_flow.js`, `style.css`):**
  - Sostituite le safe-zone generiche con selettore **`Nessuno` | `YouTube Shorts` | `TikTok`** (`pointer-events: none`, solo DOM preview, mai esportati nel video MP4), canale predefinito **`Chiesa di San Atanasio BO`** (`@ChiesadiSanAtanasioBO` / `@chiesadisanatanasiobo`) modificabile, troncamento realistico a 2 righe (`...` / `... altro` / `... more` / `... المزيد`) e contatori live (`100` char Shorts, `2200` char TikTok).
- **7. Rifinitura UI, Icone SVG Lucide, Dark Mode & Lingua Inglese (`index.html`, `style.css`, `studio_flow.js`):**
  - Interfaccia completa in 3 lingue (**`AR`** default RTL, **`IT`** LTR, **`EN`** LTR) con parità chiavi/tipi al 100% e switch compatto `AR | IT | EN`.
  - Aggiunto toggle Sole/Luna per **Dark Mode** neutra ad alto contrasto (`[data-theme="dark"]`) con script inline anti-flash in `<head>` e persistenza su `localStorage` + `impostazioni_utente.json`.
- **8. Test & Verifiche (`tests/test_vercel_api.py`, `tests/test_frontend_sync.js`):**
  - Aggiornati e ampliati i test su accesso diretto/same-origin `403`, tag bilingui AR+IT `<= 500` char, parità trilingue `AR`/`IT`/`EN`, `title_font_size`, Always High Quality WebCodecs (`>= 16 Mbps`, High Profile, `192–256 kbps` audio) e tutte le guardie UI.
  - AUTO: DOM 1:1 (`HTML IDs: 43 | JS IDs: 41`, `Duplicate: []`, `Missing: []`), `node --check` su tutti i 7 JS, `node .\tests\test_frontend_sync.js`, `node .\tests\test_web_audio_chunking.js`, `compileall`, dry-run `scripts\build_vercel_public.py` (`11 static files, 2 font files`), **151 test unittest Python** (`Ran 151 tests in 83.605s OK`) e `pip check` — tutti PASS.

## 2026-12-23 (`web-vercel` — Blocco 3: API Serverless Python Vercel, Auth PIN HMAC, Build Statico & Integrazione `studio_flow.js`)

- **1. API Serverless Python 100% stdlib (`api/_auth.py`, `api/_llm.py`, `api/runtime_info.py`, `api/auth.py`, `api/transcribe_chunk.py`, `api/translate_batch.py`, `api/find_short.py`):**
  - Autenticazione stateless con PIN verificato tramite `hmac.compare_digest` (rifiuto `503` se `CLIPFLOW_PIN`/`SESSION_SECRET` mancano), cookie `clipflow_session` firmato HMAC-SHA256 valido 7 giorni (`HttpOnly; Secure; SameSite=Lax; Path=/`, con flag `CLIPFLOW_ALLOW_INSECURE_COOKIE=1` solo per test locali HTTP) e controllo `require_auth` (`401` su cookie mancante/scaduto/manomesso).
  - `GET /api/runtime-info` (pubblico, zero segreti), `GET/POST /api/auth` (stato sessione, login PIN e logout), `POST /api/transcribe-chunk` (tetto `4.2 MB` → `413`, parsing multipart puro in memoria, Groq Whisper `whisper-large-v3-turbo` con `verbose_json` e timestamp parola/segmento + propagazione `429`/`Retry-After`).
  - `POST /api/translate-batch` (max `25` segmenti → `400`, prompt arabo egiziano `العامية المصرية` senza `response_format`, catena Groq → OpenRouter con `preferred_model` e `429`/`Retry-After`, modalità `batch`, `metadata` e `sync_ar`) e `POST /api/find-short` (anti-overlap `<= 15%`, compattazione prompt `<= 12.000` char, normalizzazione hashtag e YouTube Tags `<= 500` char).
  - Zero modifiche a `backend/api.py`, `main.py`, `backend/services/llm_translation_service.py` e `requirements.txt`.
- **2. Build statico Vercel & configurazione (`scripts/build_vercel_public.py`, `vercel.json`, `.gitignore`):**
  - Aggiunto `public/` a `.gitignore`; `scripts/build_vercel_public.py` genera `public/` copiando solo `index.html` (con iniezione di `<script>window.CLIPFLOW_MODE = "web-vercel";</script>` senza alterare `frontend/templates/index.html`), `frontend/static/` e i font in `public/api/fonts/files/` + manifest `public/api/fonts/index.json`.
  - Creato `vercel.json` con `buildCommand`, `outputDirectory: "public"`, `excludeFiles` sulle funzioni Python, `rewrites` same-origin per tutti i 5 endpoint `/api/*` + `/api/fonts` e header `Cache-Control: immutable` su vendor e font.
- **3. Integrazione completa `web-vercel` nel frontend (`frontend/static/js/studio_flow.js`, `fs_workspace_store.js`, `style.css`):**
  - Tutto rigorosamente isolato dietro `ClipFlowRuntime.isWeb()` (modalità desktop `local-python` intatta al 100%): modale PIN Light Mode bilingue AR/IT + logout topbar, onboarding cartella locale PC sulla Home (`pickWorkspaceFolder` / `restoreWorkspaceHandle` / `requestWorkspacePermission` / avviso fallback), rimozione UI server-only (barra YouTube, `Apri cartella`, FFmpeg server), font/musica/progetti/render su cartella locale dell'utente (`deleteRender` e fallback sessione aggiunti in `fs_workspace_store.js`).
  - Pipeline AI client-side completa: `ClipFlowAudioExtractor.extractAudioChunks` → `/api/transcribe-chunk` → `mergeChunkTranscripts` → `original.json` + `.txt`/`.srt` in `3 - Testi/`; skip traduzione `0s` o traduzione batch da `16` (max 2 worker + backoff `429`) su `/api/translate-batch`; AI Shorts Finder su `/api/find-short`; export WebCodecs in streaming diretto via `createRenderWritableStream` (`StreamTarget`) in `2 - Video Pronti/` con fallback `triggerDirectDownload`.
- **4. Test & Verifiche (`tests/test_vercel_api.py`, `tests/test_frontend_sync.js`):**
  - Aggiunti **17 nuovi test** in `tests/test_vercel_api.py` (auth/PIN/cookie/expiry/tamper/logout, `transcribe-chunk` 401/413/multipart/429, `translate-batch` 401/400/prompt egiziano/no `response_format`/fallback+429, `find-short` 401/409/tags, `build_vercel_public.py` zero leak e validazione `vercel.json`) ed esteso `tests/test_frontend_sync.js` con guardie `web-vercel`.
  - AUTO: DOM 1:1 (`HTML IDs: 41 | JS IDs: 39`, `Duplicate: []`, `Missing: []`), `node --check` su tutti i 7 JS, `node .\tests\test_frontend_sync.js`, `node .\tests\test_web_audio_chunking.js`, `compileall`, **151 test unittest Python** (`Ran 151 tests in 99.898s OK`) e `pip check` — tutti PASS.

## 2026-12-23 (`web-vercel` — Blocco 2: Estrazione Audio Client-Side a Bassa RAM, Chunk `<= 3.5 MB` & Merge Trascrizioni)

- **1. Estrazione e chunking audio streaming nel browser (`frontend/static/js/browser_audio_extractor.js`):**
  - Creato `window.ClipFlowAudioExtractor` con demux audio streaming a blocchi da `4 MB` (`file.slice` + `MP4Box`, senza mai leggere l'intero video con `file.arrayBuffer()`), decodifica incrementale WebCodecs `AudioDecoder`, conversione mono + downsampling `16 kHz` a blocchi (`createMonoResampler`) e ricodifica `AudioEncoder` AAC mono `32 kbps` impacchettata in `.m4a` via `mp4-muxer.js`.
  - Rotazione automatica del chunk prima di superare **`3.5 MB`** (con margine box `ftyp`/`moov`) o **`9 minuti`** (`540 s`), con ring buffer da **`1.5 s`** di overlap sull'audio originale (~96 KB in RAM) per non troncare mai parole al confine.
  - Generazione simultanea di `playbackBlob` continuo (timestamp monotoni senza duplicare l'overlap) + helper `savePlaybackAudioToWorkspace` / `readPlaybackAudioFromWorkspace` collegati a `ClipFlowFSStore.saveAudioBlob` / `readAudioBlob` (`_dati_app/audio/`).
  - Fallback controllato `OfflineAudioContext` riservato a clip brevi/medie (`<= 120 MB` e `<= 12 min`) con errori espliciti bilingui AR/IT che indicano il codec audio non supportato.
- **2. Unione timestamp e deduplica (`mergeChunkTranscripts`):**
  - Somma `startOffset` a tutti i segmenti e parole, deduplica sovrapposizioni nella finestra di `1.5 s` (gestendo jitter temporale, punteggiatura/diacritici arabi e sovrapposizioni parziali di frase) con ordine temporale strettamente monotono e schema JSON compatibile `{ segments, words, text, language, duration }`.
- **3. Wiring & Verifiche (`frontend/templates/index.html`, `tests/test_frontend_sync.js`, `tests/test_web_audio_chunking.js`):**
  - Caricato `browser_audio_extractor.js` in `index.html` e aggiunto `tests/test_web_audio_chunking.js` (limiti `<= 3.5 MB`, `startOffset` + overlap `1.5 s`, streaming `file.slice` + salvataggio `ClipFlowFSStore`, errore bilingue codec non supportato, `mergeChunkTranscripts` multi-chunk IT/AR).
  - AUTO: DOM 1:1 sui 7 file JS (`HTML IDs: 41 | JS refs: 38`, `Duplicate: []`, `Missing: []`), `node --check` su tutti i 7 JS + test, `node .\tests\test_frontend_sync.js`, `node .\tests\test_web_audio_chunking.js` e **134 test unittest Python** (`Ran 134 tests in 88.299s OK`) — tutti PASS.

## 2026-12-23 (`web-vercel` — Blocco 1: Runtime Adapter, Storage Cartella Reale PC & Streaming MP4 a Bassa RAM)

- **1. Rilevamento runtime isolato (`frontend/static/js/runtime_adapter.js`):**
  - Creato `window.ClipFlowRuntime` con default `"local-python"` (zero impatto sull'app desktop); rileva `"web-vercel"` da `window.CLIPFLOW_MODE` o `GET /api/runtime-info` (fallback silenzioso su 404/errore) ed espone `isWeb()`, `supportsDirectoryPicker()` e `getFeatures()` (`youtube`, `server_render`, `open_folder`, `pin_auth`).
- **2. Storage su cartella reale dell'utente (`frontend/static/js/fs_workspace_store.js`):**
  - Creato `window.ClipFlowFSStore` su File System Access API (`showDirectoryPicker({ mode: "readwrite" })`): salva in IndexedDB (`clipflow_fs_handles`) **solo** handle leggeri (con guardia esplicita anti-Blob/ArrayBuffer), mai i video MP4.
  - Replica 1:1 il layout cartelle desktop (`I Miei Progetti/<Nome>/1 - Video Originale / 2 - Video Pronti / 3 - Testi / _dati_app`, `La Mia Musica/`, `I Miei Font/`, `impostazioni_utente.json`), gestisce `restoreWorkspaceHandle()` (`"needs-permission"` + `requestWorkspacePermission()`), `attachSourceVideo` handle-first senza copie inutili, `createRenderWritableStream` in `2 - Video Pronti/`, `writeTextExports` in `3 - Testi/` (`.txt` + `.srt` UTF-8 BOM) e fallback bilingue AR/IT per browser senza `showDirectoryPicker`.
- **3. Streaming Input & Output a bassa RAM (`frontend/static/js/browser_renderer.js`):**
  - Aggiunto `demuxMp4FileInChunks()` con lettura sequenziale `file.slice(offset, offset + chunkSize)` da `2–4 MB` (`buf.fileStart = offset`, senza chiamare `file.arrayBuffer()` sull'intero MP4) e supporto diretto `sourceFile` / `audioBlob` / `musicBlob`.
  - Aggiunto `createMuxerTarget()`: usa `Mp4Muxer.StreamTarget` (`chunked: true`, `chunkSize: 4 MB`, `fastStart: false`, verificato sul file vendored) per scrivere direttamente su `FileSystemWritableFileStream` quando fornito, mantenendo `ArrayBufferTarget` (`fastStart: "in-memory"`) come fallback retrocompatibile.
- **4. Wiring & Verifiche (`frontend/templates/index.html`, `tests/test_frontend_sync.js`):**
  - Caricati `runtime_adapter.js` e `fs_workspace_store.js` in `index.html` prima di `studio_flow.js`; aggiunti test unitari completi su `runtime_adapter.js`, `fs_workspace_store.js` (mock handle + fallback) e streaming `file.slice` + `StreamTarget`/`ArrayBufferTarget` in `tests/test_frontend_sync.js`.
  - AUTO: controllo DOM 1:1 sui 6 file JS (`HTML IDs: 41 | JS refs: 38`, `Duplicate: []`, `Missing: []`), `node --check` su tutti i 6 JS, `node .\tests\test_frontend_sync.js` e **134 test unittest Python** (`Ran 134 tests in 96.201s OK`) — tutti PASS.

## 2026-12-23 (App 100% Portatile USB, UX delle Cartelle Pulita, Leggerezza PC & Launcher Nativi C#)

- **1. UX delle Cartelle Pulita & Workspace Portatile (`config.py`, `project_manager.py`, `file_manager.py`, `music_service.py`, `subtitle_service.py`, `metadata_service.py`):**
  - Aggiunto `WorkspacePaths` / `resolve_workspace_paths()` con supporto `CLIPFLOW_WORKSPACE_DIR` (e auto-rilevamento da `_Sistema/app/`): cartelle utente `I Miei Progetti/`, `La Mia Musica/`, `I Miei Font/` e cartella di sistema `_Sistema/dati/` (con fallback trasparente di lettura su `data/Projects/`, `data/Music/`, `fonts/` e priorità a `_Sistema/ffmpeg/bin/`).
  - Struttura pulita per i nuovi progetti (`1 - Video Originale/` con nomi file leggibili, `2 - Video Pronti/` con nomi ordinati per data es. `YYYY-MM-DD_HH-MM_Short_9x16.mp4`, `3 - Testi/` con auto-export atomico di `.txt` e `.srt` dopo trascrizione/traduzione/editing, `_dati_app/` per i file tecnici) con rilevamento automatico retrocompatibile dei progetti legacy.
  - Aggiunto endpoint sicuro `POST /api/projects/{project_id}/open-folder` (`subfolder: root|renders|texts`, anti-traversal/symlink, `os.startfile` su Windows) e pulsante bilingue **`Apri cartella` / `فتح المجلد`** nella Scheda Progetto e accanto a `Scarica Video MP4`.
- **2. Percorsi 100% Relativi & Indipendenza dall'Account Browser (`preferences_service.py`, `render_service.py`, `api.py`, `studio_flow.js`):**
  - Tutti i percorsi salvati in SQLite e JSON restano POSIX relativi (`resolve_portable_path` recupera in modo resiliente eventuali record assoluti legacy di altri PC/dischi).
  - Nuovi endpoint `GET/PUT /api/preferences` con persistenza atomica su `impostazioni_utente.json` (lingua AR/IT, preset personalizzati, ultima vista) sincronizzati con `studio_flow.js`.
  - Nuovo endpoint `POST /api/projects/{project_id}/renders/save-browser`: salva gli MP4 esportati da WebCodecs direttamente in `2 - Video Pronti/` con streaming a chunk da 1 MB, verifica header `ftyp` MP4 e manifest `source="browser"`, evitando duplicazioni su OPFS/IndexedDB.
- **3. Zero Impatto su RAM/Disco/CPU (`cleanup_service.py`, `subtitle_service.py`, `main.py`, `browser_renderer.js`, `studio_flow.js`):**
  - Ridotto `FRAME_CACHE_MAX_ENTRIES` da `40` a **`12`** (~15 MB max).
  - Aggiunto `cleanup_temporary_files()` eseguito all'avvio del server e su `POST /api/system/shutdown` (consentito solo da localhost `127.0.0.1`/`::1`, HTTP `403` da remoto) con arresto Uvicorn pulito (`server.should_exit = True`, zero processi fantasma).
  - Rilascio esplicito di `videoBuffer`, `mixedAudio`, `demuxed`, `activeSamples`, `Blob` e `ObjectURL` in `browser_renderer.js` e `studio_flow.js`.
- **4. Packager USB 1-Clic con Launcher Nativi C# (`scripts/build_portable.py`, `.gitignore`):**
  - Script idempotente per generare `dist/ClipFlow_Portatile/` (aggiunto `dist/` a `.gitignore`) con `Avvia ClipFlow.exe` (icona incorporata, `BaseDirectory`, zero finestra CMD, attende `/health` e apre il browser) e `Chiudi ClipFlow.exe` (chiama `/api/system/shutdown` con fallback mirato al solo runtime locale), compilati con `csc.exe` (+ fallback `.vbs`), `LEGGIMI.txt` bilingue, font inclusi, FFmpeg e Python Windows Embeddable (`--with-python-embed` / `--no-python-embed`, `--include-env`).
- **5. Test & Verifiche:**
  - Creato `tests/test_portable_and_folder_ux.py` (6 nuovi test: layout pulito + export `3 - Testi/`, retrocompatibilità legacy + recupero percorsi assoluti, simulazione spostamento fisico workspace USB tra dischi diversi con verifica zero percorsi assoluti residui, `cleanup_temporary_files()`, sicurezza anti-traversal/`403` shutdown remoto, builder portatile + compilazione reale `csc.exe` dei due `.exe`) ed esteso `tests/test_frontend_sync.js`.
  - AUTO: **134 test unittest superati** (`Ran 134 tests in 271.764s OK`), `compileall`, `node --check` su tutti e 4 i file JS, `node .\tests\test_frontend_sync.js`, controllo DOM 1:1 (`41` ID HTML, `0` duplicati, `0` mancanti) e `pip check` — PASS.

## 2026-12-22 (Crop Continuo 9:16, Sfondo Sfocato 16:9, Cronologia Locale OPFS/IDB, Qualità & Sistema Icone)

- **1. Slider continuo di posizionamento Shorts `9:16` (`backend/models.py`, `render_service.py`, `settings_service.py`, `subtitle_service.py`, `canvas_compositor.js`, `browser_renderer.js`, `studio_flow.js`):**
  - Aggiunto `crop_offset_percent: float | None (0..100)` retrocompatibile su `ProjectSettings`, `VideoRenderRequest`, `VideoRenderJob` e frame cache key; `render_service.py` calcola `crop_x = round((src_w - crop_w) * pct / 100)` preservando le espressioni legacy quando `None`.
  - Al Passo 7 aggiunta barra continua `dir="ltr"` (`0%–100%`) sincronizzata con i 3 tasti rapidi (`Sinistra` `0%` / `Centro` `50%` / `Destra` `100%`) e con aggiornamento 60fps sul live `<video>`/`<canvas>`.
- **2. Effetto Sfondo Sfocato (`Blurred Fill`) per video verticali in `16:9` (`backend/models.py`, `render_service.py`, `canvas_compositor.js`, `browser_renderer.js`, `studio_flow.js`):**
  - Aggiunto `background_fill_mode: "blur" | "black"` (default `"blur"`). Su FFmpeg applica `split` + `scale` cover + `gblur=sigma=24` + `eq=brightness=-0.06` + `overlay` del video nitido centrato; su Canvas/WebCodecs usa un canvas scratch riutilizzabile `240×135` con `blur(7px)` (~15× più veloce) + velo `rgba(0,0,0,0.28)` + ombra `shadowBlur: 28` + foreground nitido.
  - Al Passo 7 (quando `16:9` su sorgente stretto) aggiunte 2 mini-card visive `Sfondo sfocato` vs `Bande nere` con preview live 1:1.
- **3. Cronologia Locale Render Browser (OPFS + IndexedDB) + Qualità & Peso stimato (`local_renders_store.js`, `browser_renderer.js`, `studio_flow.js`, `index.html`):**
  - Creato `frontend/static/js/local_renders_store.js`: salva automaticamente gli MP4 esportati dal browser in OPFS (`clipflow_renders/`) con fallback IndexedDB; la Scheda Progetto unifica render `Browser` e `Server` ordinati dal più recente con Play `<video>`, Scarica MP4 ed Elimina persistenti anche dopo `F5`.
  - Mappato `quality_preset` ai bitrate WebCodecs (`preview` `2.5 Mbps`, `balanced` `4.0 Mbps`, `high` `6.0 Mbps`) con 3 bottoni rapidi e stima live del peso in `MB` al Passo 7.
- **4. Sistema Icone SVG Lucide unificato + Fix visivi (`studio_flow.js`, `style.css`):**
  - Introdotta libreria `ICONS` coerente RTL/LTR su topbar, barra YouTube, Home, Scheda Progetto, pillole 7 passi, intestazioni, card `.flow-icon-badge` e Revisione Testi, con Light Mode rifinito (`#F6F7FB` / `#FFFFFF`, anello selezione `#4F46E5`).
  - Allineati uniformemente tutti i color picker al Passo 4 (`.flow-color-grid` / `.flow-color-field`) e aggiunto auto-seek iniziale al primo segmento parlato (`firstCue.start + 0.2s` o `1.5s`) per evitare il frame `00:00` nero.
- **5. Test & Verifiche:**
  - Estesi `tests/test_performance_and_settings.py` (persistenza + validazione `crop_offset_percent`/`background_fill_mode`, filtri FFmpeg crop continuo e `gblur`+`overlay`, smoke FFmpeg reale verticale → `16:9` sfocato) e `tests/test_frontend_sync.js` (crop `0/25/50/100%`, blur vs black fill, `local_renders_store.js`, bitrate/stima MB, DOM 1:1 sui 4 file JS).
  - AUTO: **128 test unittest superati** (`Ran 128 tests in 392.722s OK`), `compileall`, `node --check` su tutti e 4 i file JS, `node .\tests\test_frontend_sync.js`, controllo DOM 1:1 (`41` ID HTML, `0` duplicati, `0` mancanti) e `pip check` — PASS.

## 2026-12-22 (Fix Rendering Nero WebCodecs, Word-Wrapping Bilanciato & `strip_punctuation` Completo su Canvas)

- **1. Fix video esportato dal browser nero dietro i sottotitoli (`frontend/static/js/canvas_compositor.js`, `frontend/static/js/browser_renderer.js`):**
  - Estrazione completa delle dimensioni sorgente (`displayWidth || videoWidth || codedWidth || width`) con errore esplicito se `<= 0` (mai più MP4 neri silenziosi).
  - Rilevamento e applicazione della rotazione MP4 (`tkhd.matrix`: `0°`/`90°`/`180°`/`270°`) da `mp4box` nel compositing.
  - Uso di `HTMLCanvasElement` con `getContext("2d")` (evita i bug Windows/Chromium di `OffscreenCanvas` + `{ alpha: false }` su `VideoFrame`), pipeline frame asincrona serializzata (`frameChain` atteso prima di `videoEncoder.flush()` e chiusura garantita di `frame.close()` nel `finally`), e sanity check pixel `32×32` sul primo frame (con re-check periodico su eventuali fade-in) con fallback automatico `await createImageBitmap(frame)` + fallback secondario `VideoFrame.copyTo("RGBA")`.
- **2. Word-wrapping bilanciato `WrapStyle: 0` (`frontend/static/js/canvas_compositor.js`):**
  - Larghezza massima riga `Math.floor(canvasWidth * 0.88)` al netto del padding box/contorno, spezzamento bilanciato su 2+ righe con `ctx.measureText`, auto-scaling temporaneo per singole parole troppo larghe e spaziatura verticale non sovrapposta tra righe wrappate e tra blocco Italiano e Arabo (mantenendo RTL e pillola attiva coerenti).
- **3. Allineamento completo `strip_punctuation` su `<canvas>` ed export browser (`frontend/static/js/canvas_compositor.js`):**
  - Rimozione completa di `. , ; : ! ? ؟ ، ؛ … " “ ” « » ( ) [ ]` con normalizzazione spazi e preservazione degli apostrofi interni italiani (`l'amore`, `un'altra`, `c'è`). Backend `subtitle_service.py` invariato per compatibilità con i 127 test esistenti.
- **4. Test (`tests/test_frontend_sync.js`):** aggiunti test su dimensioni `VideoFrame` (`displayWidth`/`codedWidth`), rotazione `tkhd.matrix`, word-wrapping multi-riga/parola singola gigante a font `160–164` e `strip_punctuation` IT+AR con apostrofi italiani.

## 2026-12-22 (4 Bug Fix Frontend + Motore Additivo Rendering MP4 nel Browser WebCodecs)

### Stabilità Canvas, Ascolto Istantaneo `/audio`, Boot F5 Deterministico, Card Font Visuali & WebCodecs Export

- **1. Fix cambio rapido impostazioni su `<canvas>` (`frontend/static/js/studio_flow.js`, `canvas_compositor.js`):**
  - Introdotto singleton `CanvasLoop` (un solo `requestAnimationFrame` attivo, flag `needsRedraw`, frame protetto da `try/catch`) e `patchStepControls()` che aggiorna i soli controlli senza mai distruggere `<video>`/`<canvas>`.
  - Aggiunta cache `FontFace` globale (`loadedFontsCache` + contatore `fontLoadSeq` anti-race) e salvataggio settings anti-race (`400ms` debounce + `AbortController` + `saveSeq`) senza mai sovrascrivere lo stato UI locale.
- **2. Fix ascolto istantaneo nella Revisione Testi (`index.html`, `studio_flow.js`, `style.css`):**
  - Aggiunto `<audio id="flow-review-audio" preload="auto">` precaricato sull'endpoint leggero `GET /api/projects/{id}/source-media/{mid}/audio` (HTTP Range `206`).
  - Il pulsante `▶` su ogni frase mette in pausa `<video>`, riproduce istantaneamente `[seg.start, seg.end]` con stop automatico (`⏹` al secondo clic) e aggiorna silenziosamente il fotogramma del `<canvas>`; Play sul video principale arresta subito l'audio di revisione.
- **3. Fix ricarica pagina (`F5` / `Ctrl+R`) deterministica al 100% (`index.html`, `studio_flow.js`, `style.css`):**
  - `#flow-home-view` nasce nascosto e `#flow-boot-loader` resta visibile finché `restoreFromUrlOrSession()` + `hydrateMediaState()` non hanno caricato progetto, media, impostazioni, trascrizione, traduzione e job attivi (`/active-jobs`), azzerando ogni flash della Home o dello Step 1 e gestendo `popstate` (Indietro/Avanti browser).
- **4. Passo 4 visuale e intuitivo (`studio_flow.js`, `style.css`):**
  - Sostituito `<select>` font con Griglia Card Font visuale (`.flow-font-grid`) con anteprima `FontFace` reale su ciascuna card + card tratteggiata `+ Carica un nuovo font (.ttf / .otf)`.
  - Aggiunti pulsanti `A`/`أ` progressivi per dimensione, diagrammi SVG per parole (`1..5 | Tutto`), icone telefono per posizione (`Alto | Centro | Basso`), 4 mini-anteprime realistiche `.flow-box-mini` per lo sfondo e icone SVG mirate su colori/bordi/ombra/punteggiatura.
- **5. Motore additivo di Rendering Video nel Browser (`canvas_compositor.js`, `browser_renderer.js`, `vendor/mp4box.all.min.js`, `vendor/mp4-muxer.js`):**
  - Estratto `window.ClipFlowCompositor` condiviso 1:1 tra preview live ed export WebCodecs (crop 9:16 `left|center|right`, letterbox 16:9, Word Box Pill, 5 Titoli Hook, defensive NaN clamping).
  - Implementato `window.ClipFlowBrowserRenderer` con librerie vendored locali (zero CDN), `canRenderInBrowser()` reale, demux MP4Box + `DataStream`, mix audio `OfflineAudioContext` con loop musica + ducking sul parlato (`light`/`medium`/`strong`) + fade-in/out + limiter, backpressure su `decodeQueueSize`/`encodeQueueSize`, `frame.close()` nel `finally`, `AbortSignal` e muxer `fastStart`.
  - Integrato al Passo 7 come default quando supportato, mantenendo **Rendering su Server (FFmpeg)** sempre selezionabile e come fallback automatico se il browser/codec non è supportato.
- **6. Test e verifiche:**
  - Esteso `tests/test_frontend_sync.js` con test `vm` su `canvas_compositor.js`, `browser_renderer.js` (`buildDuckingSchedule`, `canRenderInBrowser`, `BrowserRenderError`), parità DOM 1:1 sui 3 moduli JS e guardie strutturali per tutti i 4 bug fix e il fallback FFmpeg.
  - AUTO: **127 test unittest superati** (`Ran 127 tests in 58.636s OK`), `compileall`, `node --check` su tutti e 3 i file JS, `node .\tests\test_frontend_sync.js`, controllo DOM 1:1 (`41` ID HTML, `0` duplicati, `0` mancanti) e `pip check` — PASS.

## 2026-12-22 (Navigazione Persistente, Traduzione Parallela, Skip Istantaneo & Redesign Player / Passo 4 / Editor Testi)

### Stato navigazione al refresh, pipeline background reale, traduzione veloce & UX video/testi

- **1. Persistenza pagina al Refresh (`F5` / `Ctrl+R`) (`frontend/static/js/studio_flow.js`, `backend/api.py`, `groq_service.py`, `llm_translation_service.py`):**
  - Sincronizzazione completa dello stato con URL (`?view=home`, `?view=project&project=<id>`, `?view=survey&project=<id>&step=<n>&media=<id>` via `history.replaceState`/`pushState` + `popstate`) e backup `sessionStorage` (`clipflow.nav.v1`).
  - Aggiunto endpoint `GET /api/projects/{project_id}/source-media/{source_media_id}/active-jobs` per riagganciare automaticamente trascrizioni/traduzioni in corso dopo un refresh senza errori `409`, con fallback pulito alla Home se il progetto non esiste più (`404`).
- **2. Fix Trascrizione Asincrona reale subito dopo l'upload (`studio_flow.js`):**
  - Disaccoppiato il gestore dei job background in `BG_JOBS` (`Map` per `projectId:mediaId`): cambiare step non interrompe mai il polling della trascrizione/traduzione, avviato realmente con `POST /api/projects/{id}/transcriptions` subito dopo upload video o import YouTube, con stato live `0%–100%` in topbar (`#flow-bg-pill`).
- **3. Passo 3 esplicito "Tradurre: Sì o No?" + Traduzione Parallela velocissima (`backend/models.py`, `backend/services/llm_translation_service.py`, `backend/api.py`, `studio_flow.js`):**
  - Nuovo endpoint `POST /api/projects/{project_id}/source-media/{source_media_id}/skip-translation`: prepara e approva istantaneamente `translated.json` passthrough in `<100ms` con **0 chiamate LLM** (`render-readiness` subito `200`, preservando eventuali traduzioni reali già esistenti).
  - Ottimizzato `LLMTranslationService`: `BATCH_SIZE = 16`, parallelismo controllato `ThreadPoolExecutor(max_workers=3)` con ordine esatto garantito, split automatico in sotto-batch da `8` su JSON troncato/invalido, ri-controllo live del cooldown `429` anti-storm e fast-path opzionale `trim_start_seconds`/`trim_end_seconds` su `StartTranslationRequest` per tradurre istantaneamente i soli segmenti dello Short/Trim (±2s).
- **4. Player Video & Seek Bar ridisegnati (`dir="ltr"`, `-5s` / `+5s`):**
  - Barra temporale forzata `dir="ltr"` anche con UI Araba, hit-area `30px` su traccia `6px→8px`, tooltip timestamp in hover, scrubbing pointer fluido su `<canvas>`, pulsanti `-5s` / `▶/⏸` / `+5s`, clock `tabular-nums` consapevole del Trim/Short e scorciatoie da tastiera (`Spazio`, `←`, `→`).
- **5. Redesign piatto del Passo 4 (zero accordion nascosti) & Editor Testi sincronizzato (`style.css`, `studio_flow.js`):**
  - Eliminato ogni `<details>` nascosto: tutti i controlli sono piatti, visibili e organizzati su 3 card chiare (`Stili pronti`, `Testo`, `Aspetto & Colori`) affiancate al video live sticky.
  - Tab affiancata `Stile | Modifica Testi`: ricerca rapida, clic su qualsiasi card o timestamp per saltare subito a quel punto del video (`seg.start + 0.05s`), mini-play `▶` per frase, evidenziazione live della riga attiva durante la riproduzione, aggiornamento immediato del `<canvas>` mentre digiti e auto-save debounced con ri-approvazione automatica (zero HTTP `409`).
- **6. Test (`tests/test_fast_translation_and_skip.py` + `tests/test_frontend_sync.js`):**
  - Aggiunti 7 test Python (skip-translation 0 LLM + readiness `200` + `409` senza trascrizione + transizione skip→reale→skip, parallelismo `max_workers=3` con ordine garantito, split-fallback `16→8` su JSON troncato, fast-path `trim` + successivo full-video, endpoint `active-jobs`) ed estesi i test JS frontend.
  - AUTO: **127 test unittest superati** (`Ran 127 tests in 67.381s OK`), `compileall`, `node --check .\frontend\static\js\studio_flow.js`, `node .\tests\test_frontend_sync.js`, controllo DOM 1:1 (`38` ID HTML, `0` duplicati, `0` mancanti) e `pip check` — PASS.

## 2026-12-22 (Semplificazione strutturale, UI Bilingue RTL/LTR & Preview Live `<canvas>`)

### Interfaccia unica Light Mode Arabo/Italiano, Downloader standalone e anteprima `<video>` + `<canvas>` 1:1

- **1. Rimozione completa della Modalità Avanzata e legacy (`frontend/static/js/project.js` eliminato):**
  - Rimosso `frontend/static/js/project.js`, tutti i blocchi HTML obsoleti in `frontend/templates/index.html` e tutto il CSS scuro/legacy in `frontend/static/css/style.css`.
  - Un'unica interfaccia leggera Light Mode gestita da `frontend/static/js/studio_flow.js` (`38` ID HTML `flow-*`, `0` duplicati, `0` mancanti).
  - Riscritto `tests/test_frontend_sync.js` per verificare rimozione di `project.js`, parità DOM 1:1, parità chiavi i18n AR/IT, motore `<canvas>` (`stripPunctuationWord`, `buildCanvasCues`, `renderOverlayFrame` su `per_word`/`full_line`/`full_plus_word` + 5 preset Titolo Hook + Trim) e approvazioni ordinate.
- **2. Interfaccia bilingue Arabo default (RTL) + Italiano (LTR):**
  - `<html lang="ar" dir="rtl">` di default con arabo semplice e naturale, switch compatto `العربية | Italiano` sempre visibile in topbar persistito in `localStorage` (`clipflow.ui.lang`), proprietà CSS logiche RTL/LTR (`inset-inline`, `padding-inline`, `text-align: start`) e font `@font-face` `Cairo` da `/api/fonts/files/`.
- **3. Tool Downloader YouTube dedicato (sempre visibile, 4 destinazioni):**
  - Aggiunto endpoint `GET /api/downloads/{job_id}/file` (`Content-Disposition: attachment`, anti-traversal/symlink, `409` se non completato) e parametro retrocompatibile `save_to_library: bool = True` su `POST /api/downloads`.
  - Destinazioni nella barra superiore: `MP4 للجهاز / MP4 sul PC`, `MP3 للجهاز / MP3 sul PC` (con bottone 1-clic `+ Salva nella musica`), `لمشروع / Nel progetto`, `كموسيقى / Come musica`.
- **4. Passo 1 nome progetto obbligatorio + `Indietro` sempre libero + trascrizione automatica post-upload:**
  - Al Passo 1 l'area upload e `Avanti` restano disabilitati finché non si inserisce il nome progetto.
  - Subito dopo upload o import YouTube parte automaticamente in background la trascrizione Groq con pillola stato live in topbar (`#flow-bg-pill`).
  - Rimosso il pulsante manuale *"Prepara i testi"* dal Passo 3: scegliendo la lingua e premendo `Avanti` si avvia/accoda automaticamente la traduzione e l'approvazione 3/3, con caricatore live al Passo 4 finché i testi non sono pronti.
- **5. Anteprima live `<video>` + `<canvas>` (parità 1:1 con FFmpeg/ASS) + Controlli Stile a 3 tab:**
  - Aggiunti `GET /api/projects/{project_id}/source-media/{source_media_id}/stream` (HTTP Range `206` + anti-traversal) e `GET /api/fonts/files/{filename}` (`.ttf`/`.otf` + anti-traversal).
  - Rendering `requestAnimationFrame` su `1080×1920` / `1920×1080` con `FontFace`, Word Box Pill, evidenziazione, 5 preset Titolo Hook e pulsante discreto `Verifica frame FFmpeg`.
  - Controlli Passo 4 semplificati in 3 tab: `Stili pronti`, `Testo & Dimensione`, `Colori & Sfondo` (con `<details>` discreto per bordi, ombra, padding e punteggiatura).
- **6. Test (`tests/test_stream_fonts_download_endpoints.py` + `tests/test_frontend_sync.js`):**
  - Aggiunti 6 test Python sugli endpoint stream (`200`/`206`/`404`/tamper), font files (`200`/`404`/traversal) e download diretto (`200 attachment`/`409`/`404`/`save_to_library=False|True`).
  - AUTO: **120 test unittest superati** (`Ran 120 tests in 64.789s OK`), `compileall`, `node --check .\frontend\static\js\studio_flow.js`, `node .\tests\test_frontend_sync.js`, controllo DOM 1:1 (`38` ID HTML, `0` duplicati, `0` mancanti) e `pip check` — PASS.

## 2026-12-22 (Light Mode Redesign)

### Nuova esperienza guidata Light Mode (stile Apple / Typeform / Stripe) — solo frontend

- **Design Light Mode puro (`body.mode-flow` in `frontend/static/css/style.css`):** sfondo `#F7F8FA`, card `#FFFFFF`, superfici `#F1F3F5`, testo `#111827`/`#6B7280`, bordi `1px solid #E5E7EB`, pulsante primario `#111827`, accento selezione `#4F46E5`, verde `#16A34A` per conferme/download, zero sfondi scuri/neon e zero sigle tecniche visibili. Modalità Avanzata (`project.js`) mantenuta intatta.
- **Topbar 56px + Barra YouTube compatta in alto (`frontend/templates/index.html`, `frontend/static/js/studio_flow.js`):** topbar bianca fissa con logo `ClipFlow`, indicatore posizione, progresso `Passo X di 7` e tasto `Modalità Avanzata`; striscia YouTube sempre visibile subito sotto (`Incolla`, `Video | MP3`, `Scarica`, `%` live) senza mai sovrapporsi ai tasti `Indietro` / `Avanti`.
- **Home & Scheda Progetto pulite:** `I tuoi video` (`max-width: 960px`) con durata leggibile (`2 min 30 sec`) e badge `video pronti`; Scheda Progetto con cronologia completa degli MP4 (player `<video controls>`, `Scarica`, `Elimina`), riepilogo impostazioni in italiano semplice, Short trovati e testi pronti da incollare + YouTube Tags (`X/500`).
- **Percorso guidato a 7 passi con foto anteprima reale live:**
  1. **Video:** drag & drop con caricatore `XMLHttpRequest` (`%` + MB) ed estrazione client-side della foto anteprima del video caricato dal PC (`<video>` + `<canvas>`).
  2. **Video intero o Short (AI):** 2 card visive + taglio manuale discreto; ricerca Short asincrona (`/shorts/jobs`) con `%` e tempo rimasto.
  3. **Lingua delle scritte:** 3 card con mini-riquadro anteprima realistica (`Italiano + Arabo`, `Solo Arabo`, `Solo Italiano`), preparazione automatica con 1 caricatore unico (`Sto ascoltando il video…` → `Sto preparando le scritte…`) e correzione parole opzionale (`dir="rtl"` + `Aggiorna Arabo`).
  4. **Stile delle scritte:** card visive con **aggiornamento automatico della foto reale a destra** (`250ms` debounce, frame cache) + cassetto chiuso *"Personalizza font, colori e grandezza"* con upload font `%`, tutti i controlli completi e preset personali.
  5. **Titolo in cima:** 5 card visive + durata (`3s | 5s | 8s | Tutto il video`) con aggiornamento automatico della foto reale posizionata nel punto in cui il titolo è visibile.
  6. **Musica di sottofondo:** lista brani con `Ascolta`, upload audio `%` + MB, volume `Bassa / Media / Alta` con abbassamento automatico sotto la voce e prova audio `12s`.
  7. **Formato & Crea Video:** `Verticale (9:16)` con `Sinistra | Centro | Destra` vs `Orizzontale (16:9)` con foto live e Safe-Zone; al termine del render player `<video controls>`, pulsante verde `Scarica Video MP4` e testi pronti da incollare.

## 2026-12-22 (sera)

### Nuova interfaccia "Flow": Home Progetti, Scheda Progetto, Survey a 7 passi, cartellino YouTube persistente (solo frontend)

- **Nuovo `frontend/static/js/studio_flow.js`** (caricato dopo `project.js`, che resta intatto): Home (`GET /api/projects`, badge `GET /api/system/capabilities`), Scheda Progetto (impostazioni salvate, cronologia MP4 con player/scarica/elimina, Short trovati, pacchetto social + YouTube Tags `X/500`) e Survey a 7 passi (Video, Normale/Short/Taglio, Traduzione e testi con auto-approvazione, Stile con anteprima frame reale, Titolo, Musica, Formato ed Esporta) con precompilazione da `/api/settings/last` e salvataggio su `/api/projects/{id}/settings`.
- **Cartellino YouTube** sempre visibile (`#flow-yt-dock`): `Incolla`, `Video | Musica MP3`, `Scarica`, barra progresso reale con ETA.
- **`index.html`:** aggiunti i contenitori `flow-*` (27 ID), `body.mode-flow` di default; tutti i 386 ID esistenti invariati. Pulsante `← Nuova interfaccia` per tornare dal flusso Avanzata/Semplice.
- **`style.css`:** palette aggiornata (`#090A0F` / `#11131A` / `#171A24`, accento `#A855F7`) e nuova sezione `flow-*` aggiunta in coda (gli stili Avanzata/Semplice non sono stati riscritti per non rischiare regressioni).
- Verifica: 414 ID HTML, 0 duplicati, 352 riferimenti `project.js` e 27 di `studio_flow.js` tutti presenti; `node --check` e `test_frontend_sync.js` PASS.

## 2026-12-22

### Blocco 1 — Performance (GPU + Frame Cache + Cooldown anti-429), Memoria Progetti & Caricatori reali (`0%`–`100%` + ETA)

- **1. Accelerazione GPU automatica & Frame Cache anteprime (`backend/services/render_service.py`, `backend/services/subtitle_service.py`, `backend/api.py`):**
  - Introdotto rilevatore cached `detect_hardware_encoder()` / `get_system_capabilities()` con micro-test FFmpeg `lavfi` reale in ordine `h264_nvenc` → `h264_qsv` → `h264_amf` → fallback `libx264` (`ultrafast`/`veryfast`/`medium`), esposto via `GET /api/system/capabilities`.
  - Aggiunto **fallback automatico a runtime** da encoder hardware a `libx264` se l'encoder GPU fallisce o non supera la verifica FFprobe, mantenendo MP4 100% compatibili (`H.264 yuv420p + AAC + faststart`).
  - Implementata cache frame disco LRU (`data/temp/frame_cache/`, max 40 PNG) su `SubtitleService` e `RenderService.render_preview`: al cambio di font, colore, box o titolo sullo stesso secondo (`0.1s`), FFmpeg riapplica il solo filtro `.ass` sul PNG cachato senza ri-decodificare l'H.264, preservando al pixel Word Box Pill e Titolo Hook.
- **2. Cooldown anti-429 & Sticky Model (`backend/services/llm_translation_service.py`, `backend/services/shorts_finder_service.py`):**
  - Aggiunto cooldown istanza-scoped thread-safe per modello su HTTP 429 (`60s` o `Retry-After` clamped `5..120s`, skip immediato in `0ms`), sticky model per il job corrente e attesa limitata (max `15s` interrompibile) nel caso limite in cui tutti i modelli siano in cooldown contemporaneamente. Prompt, `BATCH_SIZE = 8`, dialetto egiziano, assenza di `response_format` e parsing rimangono invariati.
- **3. Memoria Impostazioni per Progetto + "Ultimo Video" + Riepilogo Home (`backend/services/settings_service.py`, `backend/models.py`, `backend/project_manager.py`, `backend/api.py`):**
  - Aggiunto modello `ProjectSettings` con persistenza atomica in `data/Projects/<nome>/settings.json` e `data/last_settings.json`, endpoint `GET/PUT /api/settings/last` e `GET/PUT /api/projects/{project_id}/settings` (con `inherited_from_last: true` se eredita da `last_settings.json`), auto-salvataggio all'avvio di `POST .../renders` e supporto esplicito `output_mode="full"` (esporta sempre il video intero anche se esistono Short).
  - Arricchito `GET /api/projects` (`ProjectIndexEntry`) in modo retrocompatibile con `render_count`, `latest_render_at`, `shorts_count`, `has_transcript`, `has_translation`, `active_media_duration`, `last_output_mode`.
- **4. Caricatori reali (`0%`–`100%`), ETA e sync backend (`backend/models.py`, `frontend/static/js/project.js`):**
  - Aggiunti `elapsed_seconds` e `eta_seconds` reali su tutti i 5 job asincroni (`TranscriptionJob`, `TranslationJob`, `VideoRenderJob`, `DownloadJob`, `ShortsFinderJob`), `encoder_used` su `VideoRenderJob` e `active_provider`/`active_model` su `TranslationJob` e `ShortsFinderJob`.
  - Introdotto `uploadFileWithProgress` (`XMLHttpRequest`) con `%` e MB reali su upload video, musica e font, visualizzazione di ETA / encoder / modello attivo nei caricatori e sincronizzazione automatica con `GET/PUT /api/projects/{id}/settings` e `GET /api/settings/last` (mantenendo `localStorage` come fallback).
- **Test (`tests/test_performance_and_settings.py`):** 8 nuovi test (timing/ETA, cooldown 429 + sticky model + all-in-cooldown wait su traduzione e Shorts Finder, rilevamento GPU + `/api/system/capabilities` + fallback runtime a `libx264`, frame cache anteprime con Word Box Pill, `/api/settings/last` + `/api/projects/{id}/settings` + auto-save render + `output_mode="full"` + riepilogo Home `GET /api/projects`).
- AUTO: **114 test unittest superati**, `compileall`, `node --check`, `tests/test_frontend_sync.js`, controllo DOM 1:1 (`386` ID HTML, `0` duplicati, `0` selettori mancanti) e `pip check` — PASS.

## 2026-12-19

### Hardening H.264 / Windows (WinError 32, QuickEdit, polling log) + AI Shorts Finder live + Icona Desktop dedicata

- **1. Fix definitivo video H.264 corrotti / artefatti YouTube (`downloader_service.py`, `subtitle_service.py`, `render_service.py`, `file_manager.py`):**
  - Aggiornato formato YouTube `mode="video"` a `bv*[ext=mp4][vcodec^=avc1]+ba[ext=m4a]/b[ext=mp4]/bv*+ba/b` con `--merge-output-format mp4` e `--ffmpeg-location`.
  - Aggiunto retry automatico con **accurate seek** (`-err_detect ignore_err -max_error_rate 1.0` prima di `-i`, `-ss` dopo `-i`) nelle anteprime sottotitoli e crop quando il fast-seek incontra pacchetti NAL corrotti; aggiunti `-err_detect ignore_err -max_error_rate 1.0` anche sugli input video del render MP4.
  - Aggiunto check decodifica FFmpeg a 1 frame in `SourceFileManager.import_video` (`-v error -err_detect ignore_err -max_error_rate 1.0 -frames:v 1 -f null -`), rifiutando file illeggibili con HTTP 422.
- **2. Eliminato crash `PermissionError [WinError 32]` su Windows (`backend/services/render_service.py`):**
  - Introdotto `_safe_unlink(path, retries=8, delay=0.25)` e retry sicuro su `_remove_cache_directory` con log `WARNING` (mai crash del thread), e attesa/terminazione garantita del sottoprocesso FFmpeg nel `finally` di `_run_render`.
- **3. Stop freeze CMD Windows & spam polling (`main.py`, `run.bat`):**
  - `_disable_windows_quick_edit()` su Windows, `PYTHONUNBUFFERED=1` in `run.bat`, `_PollingAccessLogFilter` su `uvicorn.access`, timeout finito `30s` verificato in `llm_translation_service.py` (invariato) e deadline wall-clock rigida `45s` a chunk in `shorts_finder_service.py`.
- **4. AI Shorts Finder anti-429 + Job asincroni con percentuale live (`0%`–`100%`):**
  - Compattazione prompt su soli segmenti liberi (~18s/blocco, max `12.000` char), fallback su `reasoning`/`reasoning_content` per risposte con `content` vuoto, nuovi endpoint `POST/GET /api/projects/{id}/shorts/jobs` + barra percentuale live (`0%`–`100%`) in Avanzata e Semplice.
- **5. Icona Desktop dedicata e avvio/arresto silenzioso (`frontend/static/clipflow.ico`, `main.py`, `start_clipflow_silent.vbs`, `stop_clipflow.vbs`, `crea_icona_desktop.bat`):**
  - Generata icona multi-size `frontend/static/clipflow.ico` (32/64/256px, `#0E1015` + pillola viola `#B061FF` + Play bianco) collegata come favicon in `index.html`.
  - Aggiunto flag `--no-browser` in `main.py`; `start_clipflow_silent.vbs` avvia `pythonw.exe main.py --no-browser` in invisibile, attende `/health` = `200` (max 15s) e apre una sola scheda; aggiunto `stop_clipflow.vbs` per spegnimento pulito sulla porta `8765`; aggiornato `crea_icona_desktop.bat` per usare `clipflow.ico`.
- **Test (`tests/test_windows_hardening_and_shorts_jobs.py`):** 7 nuovi test (fallback accurate-seek H.264 + `-err_detect` + check decodifica import, `_safe_unlink` WinError 32, `_disable_windows_quick_edit`, `_PollingAccessLogFilter`, `clipflow.ico` multi-size + `--no-browser`, compattazione prompt 40min + reasoning fallback, ciclo asincrono `/shorts/jobs` fino a `100%` e `409`).
- AUTO: **106 test unittest superati**, `compileall`, `node --check`, `tests/test_frontend_sync.js` e `pip check` — PASS; verifica DOM 1:1 su `386` ID HTML (`234` Avanzata, `152` `#simple-workspace`, `0` duplicati, `0` selettori mancanti).

### Milestone Feature Freeze — 7 moduli completi (pronto per redesign estetico finale)

- **1. Font default `100` (max `180`):** aggiornati default e limite massimo di `arabic_font_size` e `italian_font_size` a `100` / `180` (`backend/models.py`, `reels_box`, HTML/JS); verificato visivamente con FFmpeg 9:16 in `data/temp/previews/font-100pt-9x16.png` (wrapping `WrapStyle: 0` e pill viola puliti senza tagli).
- **2. Taglio (`Trim`) sincronizzato:** aggiunti `trim_start_seconds` e `trim_end_seconds` opzionali su `SubtitleGenerationRequest`, `VideoRenderRequest` e `VideoRenderJob`; cue ASS filtrati e traslati a `0:00:00.00`, Titolo Hook limitato a `clip_duration`, `fade_out` musica, progresso FFmpeg e verifica durata FFprobe tarati esattamente sulla clip tagliata.
- **3. AI Shorts Finder + Memoria Anti-Duplicati:** nuovo servizio dedicato `backend/services/shorts_finder_service.py` (riusa la catena Groq/OpenRouter di `config.py` senza toccare `llm_translation_service.py`) con storico atomico `shorts_history.json` per progetto, controllo rigido anti-sovrapposizione (`<= 15%`), retry/fallback deterministico, `HTTP 409` a finestre esaurite ed endpoint `POST .../shorts/find`, `GET .../shorts`, `DELETE .../shorts/{clip_id}`.
- **4. Pacchetto Social & YouTube Tags (<= 500 char):** normalizzazione tag YouTube senza `#` con contatore `X / 500 caratteri` e box *"Pronto da pubblicare (Reels & YouTube)"* con copia 1-clic (`Copia Titolo`, `Copia Desc + Hashtag`, `Copia YouTube Tags`, `Copia Tutto`) in entrambe le modalità.
- **5. Storico Export MP4 + Player HTML5 `<video>`:** aggiunti `GET /api/projects/{id}/renders`, streaming Range `GET .../renders/files/{filename}` (`?download=1` per download) e `DELETE .../renders/files/{filename}` (409 se attivo), integrati con player `<video controls>` e storico in Avanzata e Semplice.
- **6. Upload Font diretto (`POST /api/fonts`) + Preset personali (`localStorage`):** validazione reale con `fontTools.ttLib.TTFont` (`.ttf`/`.otf`, max 15 MB, scrittura atomica in `fonts/`), bottone `+ Font` e salvataggio/caricamento/eliminazione di preset completi (stile + titolo) in entrambe le modalità.
- **7. Safe-Zone Reels/TikTok (solo anteprima) + Lanciatore silenzioso Desktop:** toggle CSS non bloccante sopra le anteprime (`Step 4`, `Step 5`, `Semplice`, mai impresso nell'MP4) e script Windows `start_clipflow_silent.vbs` + `crea_icona_desktop.bat`.
- **Test (`tests/test_feature_freeze.py`):** 5 nuove suite end-to-end (font 100/180, Trim ASS + smoke render FFmpeg reale, Shorts Finder anti-duplicati/409/delete + YouTube Tags, Render History/streaming/path traversal/delete, Font Upload 201/415/422).
- AUTO: **99 test unittest superati**, `compileall`, `node --check`, `tests/test_frontend_sync.js` e `pip check` — PASS; verifica DOM 1:1 su `378` ID HTML (`230` Avanzata, `148` `#simple-workspace`, `0` duplicati, `0` selettori mancanti).

### Downloader YouTube compatto (Video / Musica MP3) + Titolo Hook in cima al video

- **Feature 1 — Downloader YouTube con destinazione Video o Musica MP3 (`backend/models.py`, `backend/services/downloader_service.py`, `backend/api.py`, frontend):**
  - Estesi `YouTubeDownloadRequest` (`mode: "video" | "audio_mp3"`, `project_id?: UUID`) e `DownloadJob` (`mode`, `project_id`, `imported_media_id`, `music_track_id`) mantenendo il 100% di retrocompatibilità.
  - In `mode="video"` con `project_id`, il video scaricato viene automaticamente importato nel progetto via `SourceFileManager` (FFprobe + SHA-256 + `project.json` atomico), selezionato subito come video attivo nella UI e ripulito da `data/Downloads`.
  - In `mode="audio_mp3"`, `yt-dlp` estrae l'audio in MP3 192K (`-x --audio-format mp3 --audio-quality 192K --ffmpeg-location ...`), registra automaticamente la traccia nella libreria musicale `data/Music/` via `MusicService`, la seleziona e attiva la musica di sottofondo in entrambe le modalità.
  - Barra YouTube compatta, su una sola riga e **sempre visibile** (nessun `<details>` collassato) con campo URL, pulsante `Incolla` (Clipboard API con fallback), switch `Video | Musica MP3`, `Scarica` e mini barra progresso inline: presente in Step 1 (Avanzata), nella card Musica dello Step 5 (estrazione rapida MP3) e nella Card 1 (Semplice).
- **Feature 2 — Titolo Hook in cima al video (`backend/models.py`, `backend/services/subtitle_service.py`, `backend/services/render_service.py`, frontend):**
  - Aggiunto `TitleOverlayOptions` opzionale (`enabled`, `text`, `preset`, `duration_seconds` con `None` = tutto il video, `top_margin_percent` `5..35`) su `SubtitleGenerationRequest`, `VideoRenderRequest` e `VideoRenderJob`.
  - Implementati i 5 formati prestabiliti nel motore ASS + HarfBuzz su Layer 2 (`TitleBox` vettoriale arrotondato `{\p1}`) e Layer 3 (`TitleText`, `Alignment=8`, `{\fad(150,250)}`, `WrapStyle: 0`, rilevamento RTL arabo ai soli bordi esterni): `top_banner`, `reels_pill`, `yellow_impact`, `dark_glass`, `minimal_bold`.
  - Aggiunti controlli titolo sincronizzati e salvati in `localStorage` in **Step 4 (Avanzata)** e nella **5ª mini-tab `Titolo` (Semplice)** con 5 card visive cliccabili, pulsanti durata (`3s | 5s | 8s | Tutto`) + input libero e slider posizione dall'alto.
  - Verifica visiva FFmpeg 9:16 completata su `data/temp/previews/title-hook-9x16.png` (IT `top_banner`) e `data/temp/previews/title-hook-9x16-ar.png` (AR RTL `reels_pill`).
- **Test (`tests/test_youtube_and_title.py`):** 6 nuovi test (YouTube Video auto-import, YouTube Audio MP3 + FFprobe + MusicService, API REST 202/404, validazione `TitleOverlayOptions`, ASS per tutti e 5 i preset + durate + RTL arabo, smoke test FFmpeg reale 9:16).
- AUTO: **94 test unittest superati**, `compileall`, `node --check`, `tests/test_frontend_sync.js` e `pip check` — PASS; verifica DOM 1:1 su `315` ID HTML (`197` Avanzata, `118` `#simple-workspace`, `0` duplicati, `0` selettori mancanti).

### Fase 10 - Musica di sottofondo & Audio Ducking automatico

- **Modelli e libreria audio locale (`backend/models.py`, `backend/services/music_service.py`, `backend/api.py`):**
  - Aggiunti `MusicTrack`, `BackgroundMusicOptions` (opzionale su `VideoRenderRequest` e `VideoRenderJob`, default `None`) e `MusicPreviewRequest`.
  - Creato `MusicService` per la gestione locale in `data/Music/` con indice atomico `library.json`, scoperta automatica di tracce locali, limite 50 MB, allowlist `mp3`/`wav`/`m4a`/`aac`/`ogg`, validazione FFprobe reale, protezione da symlink e path traversal, e blocco eliminazione (HTTP 409) se una traccia è in uso in un rendering attivo.
  - Esposti i nuovi endpoint REST: `GET /api/music`, `POST /api/music` (201, 415 formato non valido, 422 file non audio/corrotto), `GET /api/music/{track_id}/stream`, `DELETE /api/music/{track_id}` e `POST /api/projects/{project_id}/renders/music-preview` (anteprima audio `.m4a` AAC 12s protetta dal gate HTTP 409 `render-readiness`).
- **Pipeline FFmpeg Audio Ducking (`backend/services/render_service.py`):**
  - Quando `background_music.enabled=True`: loop automatico `-stream_loop -1`, taglio alla durata video, `volume` + `afade` (fade-in e fade-out calcolato sulla durata reale), `asplit=2` + `sidechaincompress` (`light` / `medium` / `strong`) + `amix=inputs=2:duration=first:dropout_transition=2:normalize=0` + `alimiter=limit=0.95`.
  - Supportati anche `ducking_enabled=False` (mix a volume costante con limiter) e video sorgenti privi di audio (solo musica con fade-in/out e limiter senza fallire FFmpeg). Con musica disabilitata il comando FFmpeg resta identico al comportamento legacy.
- **Integrazione UI in entrambe le modalità (`frontend/templates/index.html`, `frontend/static/css/style.css`, `frontend/static/js/project.js`):**
  - **Modalità Avanzata (Step 5 — Esporta MP4):** card collassabile *"Musica di sottofondo & Audio Ducking"* con toggle abilita, drag & drop + bottone upload, lista tracce con ascolto rapido ed elimina, slider Volume (`%`), toggle Audio Ducking + selettore `Leggero / Medio / Forte`, slider Fade-in / Fade-out, pulsante *"Ascolta anteprima mix (12s)"* con player integrato e persistenza in `localStorage`.
  - **Modalità Semplice (`#simple-workspace`):** card compatta *"Musica di sottofondo (opzionale)"* con toggle `Nessuna / Aggiungi musica`, scelta/caricamento brano con mini-ascolto e 3 livelli volume (`Bassa` / `Media` / `Alta`), con ducking `medium` e fade `1s/2s` sempre attivi dietro le quinte senza sovrascrivere le impostazioni della modalità Avanzata.
- **Test e verifica (`tests/test_music_ducking.py`):**
  - Aggiunti 8 nuovi test (upload/validazione/415/422/path traversal/409 in uso, costruzione `filter_complex` in tutte le varianti + retrocompatibilità legacy, gate HTTP 409 su render e anteprima mix, e smoke test FFmpeg reali su video con voce + ducking, senza ducking, video muto + musica e anteprima `.m4a` verificati con FFprobe).
- AUTO: **88 test unittest superati**, `compileall`, `node --check`, `tests/test_frontend_sync.js` e `pip check` — PASS; verifica DOM 1:1 su `290` ID HTML (`182` Avanzata, `108` `#simple-workspace`, `0` duplicati, `0` selettori mancanti).
- In attesa del collaudo manuale dell'utente (musica, ducking e anteprima mix in entrambe le modalità).

### Modalità Semplificata One-Page Studio (`#simple-workspace`) — solo frontend

- Riprogettata da zero la Modalità Semplificata come vista dedicata **`#simple-workspace`** (98 ID univoci `simple-*`), lasciando completamente intatta la Modalità Avanzata a 5 step (159 ID originali, zero regressioni, `tests/test_frontend_sync.js` intatto).
- **Header compatto in `body.mode-simple`:** nascosti sidebar pesante e stepper a 5 fasi; nella barra superiore restano il selettore rapido progetti recenti, `+ Nuovo` (barra inline), `Elimina` con conferma e lo switch a pillola `Semplice` / `Avanzata`.
- **Layout One-Page Studio a 2 colonne:**
  - **Card 1 — Video & Traduzione:** upload drag & drop MP4/MOV + link YouTube con creazione automatica del progetto se non ancora aperto, barra media con durata leggibile (`2m 40s`) e domanda esplicita *"Vuoi tradurre il video?"* (`Sì — Traduci in Italiano` con scelta `Italiano + Arabo` / `Arabo + Italiano` / `Solo Italiano`, oppure `No — Solo Arabo`).
  - **Card 2 — Stile & Font (4 mini-tab compatte):** tutte le impostazioni di `SubtitleStyleOptions` sincronizzate in tempo reale con la modalità Avanzata, organizzate in `Preset`, `Font & Testo` (dimensione Italiano attenuata/disabilitata in `ar_only`), `Box & Colori` e `Bordi & Ombra`. In Modalità Semplice `strip_punctuation` è sempre forzato a `true` nelle chiamate API (badge *"Punteggiatura rimossa in automatico"*) senza sovrascrivere la preferenza salvata per la modalità Avanzata.
  - **Card 3 — Testi (cassetto collassabile opzionale, chiuso di default):** segmenti editabili con Arabo `dir="rtl"` (e Italiano + `Aggiorna Arabo` solo se traduzione attiva) con auto-riapprovazione al salvataggio.
  - **Colonna destra sticky:** anteprima FFmpeg live con scrubber temporale e `Aggiorna anteprima`, formato compatto `9:16 Verticale` / `16:9 Orizzontale` + crop verticale, barra di avanzamento unificata, pulsanti `Prepara testi e anteprima`, **`Crea Video MP4`** (pipeline automatica completa: trascrizione → traduzione/pulizia → auto-approvazione gate 3/3 → render MP4 qualità `balanced`), `Annulla` e download finale **`Scarica Video MP4`**.
- AUTO: **80 test unittest superati**, `compileall`, `node --check`, `tests/test_frontend_sync.js` e `pip check` — PASS; verifica 1:1 su tutti i 257 ID HTML (`Duplicates: []`, `Missing: []`) e 26/26 campi `SubtitleStyleOptions`.

## 2026-12-18

### Modalità Semplificata ("Modalità Semplice" / `Semplice` ↔ `Avanzata`) — solo frontend

- Aggiunto switch a pillola nell'header superiore (**`Semplice` / `Avanzata`**, salvato in `localStorage` come `clipflow_ui_mode`) che applica istantaneamente `body.mode-simple` senza ricaricare la pagina né perdere stato o dati, mantenendo intatti tutti gli ID DOM esistenti.
- In **Modalità Semplice**:
  - Sidebar pulita con pulsante `+ Nuovo Video`, lista progetti e riepilogo video attivo senza dettagli tecnici (`codec`, `fps`, `sha256`, note avanzate); stepper con etichette quotidiane (`1. Carica video` → `2. Prepara testi` → `3. Controlla testi` → `4. Stile sottotitoli` → `5. Scarica video`), testo più leggibile e pulsanti più grandi.
  - **Step 1:** area drag & drop "Carica video dal PC", box link YouTube e lista video con sola durata leggibile (es. `2 min 40 sec`).
  - **Step 2 (1-clic):** pulsante `Trascrivi e traduci automaticamente` che avvia Groq (lingua `ar`) se manca la trascrizione, attende il completamento e avvia la traduzione con messaggi amichevoli (*"Sto ascoltando il video…"* → *"Sto preparando Italiano e Arabo…"*) passando poi automaticamente allo Step 3.
  - **Step 3 (1-clic rispettando il gate backend):** editor bilingue pulito (solo colonne `Italiano` e `Arabo` `dir="rtl"` con `Aggiorna Arabo` per riga) e pulsante verde `Conferma testi e scegli stile` che salva eventuali modifiche pendenti e approva ordinatamente `transcript`, `translation` e `metadata` (`draft/ai_draft` → `reviewed` → `approved`) verificando `GET .../render-readiness` prima di passare allo Step 4.
  - **Step 4 & Step 5:** preset visivi + controlli rapidi (lingue, colore, grandezza `Piccolo/Medio/Grande`) con anteprima video sticky, scelta visiva formato `Orizzontale (YouTube / TV)` / `Verticale (Reels / TikTok / Shorts)` e pulsante `Crea video finale`.
- AUTO: **80 test unittest superati**, `compileall`, `node --check`, `tests/test_frontend_sync.js` e `pip check` — PASS.

### Redesign UI/UX Desktop — Flusso a 5 Fasi & Studio Sottotitoli Edit Buddy

- Ridisegnati esclusivamente i 3 file frontend (`frontend/templates/index.html`, `frontend/static/css/style.css`, `frontend/static/js/project.js`) con estetica scura da editor desktop (`#0E1015`, `#161922`, `#262B38`, accento `#B061FF`, stati verde/ambra/rosso), sidebar sinistra collassabile e header con stepper orizzontale a 5 fasi (`1. Importa`, `2. Trascrivi`, `3. Traduci & Approva`, `4. Sottotitoli & Stile`, `5. Esporta MP4`) con badge di stato live.
- **Step 4 — Sottotitoli & Stile (2 colonne):** inspector sinistro con griglia preset visivi (`Reels Box` consigliato, `Reels Giallo`, `Parola Singola`, `Classico`, `Compatto`), controlli completi Word Box (`box_mode` segmentato `None | Per word | Full line | Full + word`, color picker + swatch rapidi `#B061FF`/`#FFE600`/`#00D26A`/`#FF3B5C`/`#111111`, `box_line_color`, `box_opacity`, `box_padding_x`, `box_padding_y`, `box_radius`) e ombra (`shadow_opacity`, `shadow_distance`), persistiti in `localStorage` per progetto e globalmente; colonna destra sticky con anteprima FFmpeg grande, scrubber temporale esatto, gate HTTP 409 e download `SRT`/`VTT`/`ASS`.
- **Step 5 — Esporta MP4 (2 colonne):** selettore visivo `16:9`/`9:16`, crop `Sinistra`/`Centro`/`Destra`, preset qualità, riepilogo stile attivo con link allo Step 4, anteprima inquadratura reale, barra progresso percentuale FFmpeg e card risultato download MP4.
- Preservati al 100% il contratto REST, il gate HTTP 409 `render-readiness`, tutte le garanzie di autosave e anti-race-condition di `sync-ar` (`tests/test_frontend_sync.js`) e l'intero backend intatto (80 test unittest).

### Aggiornamento Motore ASS — Effetto "Word Box Pill" a 2 Layer (LTR + RTL)

- Aggiunti in `SubtitleStyleOptions` (`backend/models.py`) i nuovi campi retrocompatibili: `box_mode` (`none|per_word|full_line|full_plus_word`), `box_color` (default `#B061FF`), `box_line_color` (default `#14141A`), `box_opacity` (`0..100`), `box_padding_x` (`0..40`), `box_padding_y` (`0..30`), `box_radius` (`0..30`), `shadow_opacity` (`0..100`, default `65`) e `shadow_distance` (`0..12`, default `2.0`), oltre al preset `reels_box` (`Reels Box`).
- Implementato in `backend/services/subtitle_service.py` il motore ASS a 2 layer: **Layer 1** per il testo nitido continuo senza jitter né `BorderStyle=3`, `{\r}` o marcatori RTL interni; **Layer 0** per i box vettoriali arrotondati Bézier `{\p1}...{\p0}` posizionati al pixel tramite shaping reale HarfBuzz (`uharfbuzz==0.57.0`) e metriche `fontTools` sui font in `fonts/`.
- Gestite coordinate X in LTR (italiano) e RTL (arabo egiziano con legature intatte), clamping del padding orizzontale contro i bordi delle parole adiacenti e supporto righe wrapped (`WrapStyle: 0`).
- Verifica visiva FFmpeg completata su `data/temp/previews/word-box-pill-italiano.png` (`"oggi vi dico"` su `"dico"`) e `data/temp/previews/word-box-pill-arabo.png` (`"تعالوا النهاردة بقى"` su `"النهاردة"`).
- AUTO: **80 test unittest superati** (inclusi validazione nuovi campi, preset `reels_box`, layer 0 `{\p1}`, coordinate LTR/RTL e modalità `per_word`/`full_line`/`full_plus_word`), `compileall`, `node --check`, `test_frontend_sync.js` e `pip check` — PASS.

### Aggiornamento Fasi 8–9 - Editor sottotitoli configurabile

- Aggiunti `SubtitleStyleOptions` con font, dimensioni distinte per arabo/italiano, grassetto, colori, contorno, sfondo, posizione verticale, ordine lingue, chunking ed evidenziazione. `GET /api/fonts` legge i nomi famiglia dai font TTF/OTF presenti in `fonts/`.
- Sostituito il selettore preset fisso con controlli modificabili e preset rapidi `Compatto`, `Reels` e `Classico`; le preferenze vengono riutilizzate dal browser. Le stesse opzioni sono inviate a export SRT/VTT/ASS, anteprima FFmpeg e render MP4, e salvate nei job di rendering.
- Allineate le parole arabe tradotte ai timestamp Whisper tramite `SequenceMatcher` normalizzato; parole aggiunte vengono interpolate. `max_words_per_cue` crea cue con timestamp crescenti, mentre `none`, `active_word` e `progressive` regolano l'evidenziazione.
- Aggiunte le modalità Reels `reels_type_highlight` e `reels_type_active`: mostrano le parole progressivamente sui timestamp Whisper e resettano il blocco ogni `max_words_per_cue`. La parola attiva cambia solo colore, senza reset di stile o marcatori RTL interni che alterino larghezza o posizione.
- Aggiunta `strip_punctuation` per ripulire solo i cue ASS (incluse virgole arabe e punti), mantenendo `?`/`؟` e `!` attaccati al testo; SRT/VTT e `translated.json` restano invariati. Il preset UI `Reels` imposta 3 parole, evidenziazione progressiva gialla, font grande e grassetto con contorno nero e senza sfondo.
- Corretto il tempo dell'anteprima FFmpeg sul frame scelto e mantenuto l'ordine RTL delle parole con embedding Unicode ai bordi della riga araba. Le righe mantengono wrapping; gli export rispettano il gate `render-readiness` HTTP 409.
- Frame reale con font grande, 3 parole per cue e parola attiva: `data/temp/previews/subtitle-config-active-word.png`; ispezione visiva conferma ordine RTL, evidenziazione attiva e margini senza tagli.
- AUTO: **76 test unittest superati**, inclusi regressioni per entrambe le modalità Reels, pulizia punteggiatura IT/AR solo in ASS, assenza di reset e marcatori RTL tra parole, anteprima FFmpeg custom e smoke render 16:9/9:16. `compileall`, `node --check`, regressioni frontend sync/autosave e `pip check` — PASS.
- In attesa del collaudo manuale dell'editor e dei file MP4 aggiornati; Fase 10 non iniziata.

### Fase 8 - Generazione sottotitoli

- Implementata la generazione bilingue SRT, WebVTT e ASS dai segmenti tradotti approvati, con preset Classico/Compatto/Grande e download dalla dashboard.
- Aggiunto il karaoke parola-per-parola in ASS. Le parole Whisper conservano l'ordine logico; sovrapposizioni e inversioni sono rese sequenziali e limitate ai timestamp del segmento.
- L'ASS usa Cairo Regular/Bold locali e il filtro `ass` di FFmpeg con escaping esplicito dei percorsi Windows (`fontsdir` incluso). L'anteprima PNG viene generata da FFmpeg e visualizzata nell'editor.
- Il backend applica `render-readiness` prima della generazione: approvazioni mancanti, traduzione incompleta o obsoleta restituiscono HTTP 409; `original.json` e i timestamp sorgente non vengono modificati.
- Test FFmpeg reali producono anteprime per italiano, arabo, frase mista, numeri e punteggiatura in `data/temp/previews/`; la resa Cairo/RTL è stata ispezionata visivamente e mostra lettere connesse e punteggiatura corretta.
- AUTO: **57 test unittest superati**; `compileall`, `node --check` e `pip check` — PASS.
- Il test manuale Fase 8 è stato superato dall'utente: traduzione Groq/OpenRouter, gate approvazioni e anteprima reale Cairo/RTL/karaoke.

### Aggiornamento Fase 8 - Provider LLM e anteprima sul video

- Rimossa la dipendenza Gemini e sostituita la traduzione/sincronizzazione con chat completions OpenAI-compatibili: Groq primario e OpenRouter opzionale. La catena predefinita è configurabile con `LLM_TRANSLATION_CHAIN`; HTTP 429/502/503/504, timeout ed errori di rete fanno passare al modello successivo. Ogni richiesta usa `User-Agent: ClipFlow/1.0` e timeout di 25 secondi.
- `OPENROUTER_API_KEY` è facoltativa; la UI mostra catena, disponibilità booleana dei provider e provider/modelli realmente usati. `translated.json` conserva `provider`, `model` e `models_used`; le chiavi non sono esposte o registrate. Rimossi consenso privacy Gemini e relativi endpoint/controlli.
- Conservate le regole di traduzione, gli ID e i timestamp sorgente, i checkpoint/ripresa, il salvataggio atomico e la revoca delle approvazioni dopo una modifica. `sync-ar` usa lo stesso fallback LLM senza autosave ridondante.
- Le righe arabe ASS sono racchiuse in embedding RTL Unicode; il frame di punteggiatura è stato rigenerato con FFmpeg e ispezionato visivamente: `!` resta a sinistra dopo `نعم`.
- Il pulsante `Sottotitoli` apre direttamente la sezione dalla riga del video. L'anteprima FFmpeg impressiona l'ASS su un frame del video sorgente al centro del primo segmento; i download e l'anteprima restano protetti dal gate di approvazione, anche se un output esiste già.
- AUTO: **61 test unittest superati**, inclusi Groq primario, fallback Groq tra modelli, fallback Groq→OpenRouter, skip OpenRouter senza chiave, `sync-ar`, gate download, frame video reale e render Cairo/RTL. `compileall`, `node --check`, regressioni frontend e `pip check` — PASS.
- Il collaudo manuale aggiornato della Fase 8 è stato confermato dall'utente.

### Fase 9 - Rendering video MP4

- Implementato il rendering asincrono in `data/Projects/<progetto>/renders/` con un solo job attivo, progressione FFmpeg basata su `out_time`, annullamento controllato, verifica finale FFprobe e recupero dei job attivi come `interrupted` al riavvio. I file parziali restano nella cache temporanea e non sostituiscono export precedenti.
- Aggiunti formati 16:9 (1920×1080) e 9:16 (1080×1920), crop manuale centro/sinistra/destra per sorgenti orizzontali, preset Preview/Balanced/High Quality e preview FFmpeg dal frame del segmento sorgente.
- I video finali usano H.264 (`libx264`), `yuv420p`, audio AAC e `+faststart`; gli ASS Cairo hanno `PlayResX/Y` di destinazione e il filtergraph usa percorsi relativi compatibili con FFmpeg su Windows (`fontsdir=fonts`).
- Corretto il wrapping ASS: `WrapStyle: 0`, nessun override `\q2`, spazi normali tra parole karaoke e dimensionamento di font/margini in base alla risoluzione. Il frame verticale reale di smoke test è stato controllato: italiano e arabo vanno a capo senza tagli, con RTL arabo leggibile.
- Il gate `render-readiness` viene verificato prima dell'avvio, prima dell'esecuzione e prima della pubblicazione/download; mancanza o revoca di approvazioni blocca con HTTP 409. Hash sorgente e `original.json` restano invariati.
- Aggiunta la UI Export / Render con formato, crop, preset, anteprima, barra di progresso, annullamento e download MP4.
- Il servizio `llm_translation_service.py` è rimasto invariato: mantenuti `BATCH_SIZE = 8`, assenza di `response_format`, dettagli HTTP e fallback in caso di JSON non valido. Aggiornate le aspettative dei test al timeout configurato di 30 secondi.
- AUTO: **68 test unittest superati**, inclusi gate HTTP 409, comandi 16:9/9:16, annullamento durante setup e FFmpeg, smoke render reale in entrambi i formati con verifica FFprobe e integrità del sorgente/`original.json`. `compileall`, `node --check` e `pip check` — PASS.
- In attesa del test manuale Fase 9: riproduzione dei due MP4, verifica del crop scelto e annullamento dalla UI. Fase 10 non iniziata.

### Correzioni richieste durante il collaudo della Fase 7

- Ridotto il tempo del primo risultato Gemini eseguendo in parallelo la generazione di metadati e del primo batch di segmenti, quando entrambi sono necessari. I due risultati vengono validati e salvati in modo indipendente, mantenendo i checkpoint di ripresa e gli aggiornamenti di progresso; aggiunta regressione che verifica la concorrenza.
- Corretto il flusso `sync-ar`: il backend usa una singola richiesta Gemini con timeout di 25 s e la rotta sincrona FastAPI resta nel threadpool. Timeout e HTTP 5xx diventano errori JSON 503, 429 mantiene HTTP 429 e JSON Gemini non valido restituisce un errore 422; in tutti questi casi `translated.json` resta invariato.
- La UI aspetta le mutazioni già in coda, annulla il timer autosave prima del sync, invia il valore corrente del campo italiano e applica la risposta senza un `PUT` ridondante. Le modifiche non coinvolte restano dirty e vengono salvate dopo il sync. `AbortController` (35 s), messaggio d'errore persistente e `finally` riabilitano sempre i controlli; le mutazioni traduzione hanno inoltre timeout di 30 s.
- Il caricamento dell'editor interroga ora sempre `render-readiness`, anche quando le approvazioni non sono complete; risposte obsolete non sostituiscono lo stato più recente.
- Aggiunte regressioni per sync riuscito, timeout, HTTP 503/429, JSON non valido, integrità del file su errore e coda/autosave frontend senza PUT successivo che sovrascriva il sync.
- Aggiornate le istruzioni Gemini: `it` traduce fedelmente in italiano; `ar` conserva e ripulisce il parlato in arabo egiziano colloquiale (`العامية المصرية`), senza convertirlo in Fusha/MSA. L'editor identifica ora il campo come `Arabo (egiziano)`.
- Aggiunto `Aggiorna Arabo da Italiano` per ciascun segmento e la route `POST .../translation/segments/{segment_id}/sync-ar`. La richiesta invia soltanto l'italiano di quel segmento; il backend verifica modello e consenso, aggiorna atomicamente `translated.json` e conserva `original.json` e i timestamp sorgente.
- Corretto il reset delle approvazioni: le modifiche effettive a traduzioni o metadati persistono lo stato `draft` del gruppo coinvolto e la risposta API riflette il dato su disco. Le mutazioni frontend sono serializzate; aggiornamenti per ID e revisioni dei gruppi impediscono risposte obsolete di ripristinare lo stato approvato. I precedenti `ai_draft` restano leggibili.
- Rimosso il checkbox obbligatorio per i diritti dal downloader YouTube, dal modello API e dal servizio; resta l'avviso informativo. Il form invia solo l'URL e non ricarica la pagina.
- AUTO: **53 test unittest superati**; test Node frontend sync/autosave — PASS; `compileall`, `node --check` e `pip check` — PASS.
- In attesa della verifica manuale aggiornata della Fase 7; Fase 8 non iniziata.

## 2026-12-15

### Fase 0 - Verifica ambiente

- Creato `scripts/check_env.py` per verificare Python/venv, FFmpeg/FFprobe, filtri, encoder, Node, yt-dlp e font.
- Creati `data/temp/phase0/test.ass` e `data/temp/phase0/frame.png`; l'utente ha confermato la resa araba/italiana.
- Creato `docs/PROJECT_STATUS.md` con risultati e test umani.

### Fase 1 - Scheletro

- Aggiunti config `.env`, logging locale, app FastAPI su `127.0.0.1:8765`, dashboard vuota e launcher `run.bat`.
- Aggiunti test di configurazione e dipendenze Python a versioni fissate nel venv già esistente, incluso yt-dlp.
- Scaricati Cairo Regular e Bold dal repository ufficiale Google Fonts; inclusa licenza OFL.
- AUTO: 3 test di configurazione, compilazione Python, `pip check`, `GET /health` (200) e dashboard (200) superati.
- Test UMANO: l'utente ha confermato l'avvio di `run.bat` e l'apertura della dashboard.

### Fase 2 - Dashboard e progetti

- Aggiunti validazione e migrazione versionata di `project.json`, persistenza atomica e indice SQLite in modalità WAL.
- Implementati API e dashboard per creare/aprire/rinominare/eliminare progetti, elenco recenti e salvataggio automatico delle note.
- AUTO: 11 test Python, check JavaScript, compilazione, `pip check` e flusso HTTP CRUD con conferma cancellazione superati.
- Test UMANO: l'utente ha confermato creazione, autosalvataggio note, chiusura e riapertura da `run.bat`, ed eliminazione con conferma.

### Fase 3 - Importazione video e downloader

- Spostate le istruzioni Copilot in `.github/copilot-instructions.md` e rimossa la directory `.GITHUB/.github` duplicata.
- Aggiunta l'importazione MP4/MOV da selezione o drag & drop: copia nel progetto, hash SHA-256, analisi FFprobe e registrazione atomica dei metadati in `project.json` schema 2. Il file originale resta invariato; i progetti schema 0/1 vengono migrati.
- Integrato yt-dlp con URL HTTPS YouTube consentiti, conferma esplicita dei diritti, stato/progresso, errori comprensibili e output in `data/Downloads`. I comandi usano argomenti separati e `shell=False`.
- `requirements.txt`: aggiunti `python-multipart` e `yt-dlp[default]`; l'extra EJS installa `yt-dlp-ejs`. Il runtime Node.js 26.15.0 già presente è usato per i download YouTube.
- AUTO: 17 test Python superati; inclusi MP4/MOV sintetici, rifiuto AVI/video non valido, hash originale invariato, migrazione schema 1 e downloader simulato senza richieste a YouTube.
- AUTO: compilazione Python, controllo sintassi JavaScript, `pip check`, generazione OpenAPI e smoke HTTP isolato superati. API: health 200, creazione progetto 201, upload MP4 201, AVI 415, download senza autorizzazione 400; hash originale invariato.
- UMANO in attesa: provare importazione con un proprio MP4/MOV e download di un contenuto autorizzato dalla dashboard.

### Diagnosi e fix dopo il test manuale della Fase 3

- I log recenti di `data/logs/clipflow.log` mostrano richieste `GET /?url=...` con ricaricamento della dashboard, ma nessun `POST /api/downloads`: il backend non aveva avviato yt-dlp e non risultano errori backend/yt-dlp per quei tentativi.
- Causa: i listener di importazione e download erano annidati nel callback di autosalvataggio note. Al caricamento iniziale non venivano registrati, quindi il form usava il submit HTML nativo.
- Fix circoscritto: listener e funzioni spostati al livello principale del modulo JavaScript; il submit usa ora `event.preventDefault()`. Gli errori della richiesta restano nel messaggio dedicato al downloader e lo stato `failed` rimane visibile.
- Verificata la sintassi Windows con il binario reale `venv\Scripts\yt-dlp.exe` e con `python -m yt_dlp`: entrambi accettano `--js-runtimes "node:C:\Program Files\nodejs\node.exe"` e `--ffmpeg-location "C:\ffmpeg\bin\ffmpeg.exe"`. Il controllo usa `--help` e non avvia connessioni o download.
- Test browser su server/progetto isolati, con risposta yt-dlp simulata: il form non ricarica la pagina; URL invariato, messaggio `failed` e barra di avanzamento restano visibili. Nessun download YouTube reale è stato avviato.
- AUTO dopo il fix: tutti i 17 test, check JavaScript, compilazione Python, `pip check` e test di parsing dei comandi superati.
- Test UMANO della Fase 3 superato: importazione video locale e riproduzione del download YouTube H.264/AAC confermate dall'utente.

### Compatibilità codec Windows - Fase 3

- Il comando yt-dlp ora dà priorità ai flussi video H.264 (`avc1`) e audio AAC (`mp4a`), con fallback progressivi se non disponibili, e richiede il merge in MP4.
- Il test aggiornato verifica nel comando passato al processo l'espressione di formato e `--merge-output-format mp4`.
- Verifica col vero `venv\Scripts\yt-dlp.exe` e metadati sintetici: selezionati `avc-video+aac-audio` quando disponibili e `combined-mp4` come fallback; test senza rete né download.
- L'intera suite AUTO resta superata: 17 test; compilazione Python, check JavaScript e `pip check` superati.
- Test UMANO superato: l'utente ha confermato importazione locale e riproduzione audio/video del download nel lettore Windows.

### Fase 4 - Estrazione audio e trascrizione Groq

- Implementata l'estrazione audio mono a 16 kHz con FFmpeg e compressione FLAC; la dimensione viene misurata sul file prodotto e i chunk vengono ridotti adattivamente per restare sotto il limite di richiesta Groq di 25 MB, con 64 KB riservati al multipart.
- I chunk audio sono FLAC con 5 secondi di sovrapposizione. Per evitare errori di seeking su alcuni frame FLAC derivati da AAC, FFmpeg genera un WAV PCM temporaneo come sorgente dei chunk e lo elimina al completamento.
- Aggiunta la trascrizione Groq `whisper-large-v3-turbo` tramite multipart, `verbose_json` e granularità timestamp per segmento/parola. Il client usa la libreria standard; timeout, retry limitati e messaggi d'errore non espongono la chiave API.
- I timestamp relativi ai chunk sono convertiti in assoluti, i risultati sovrapposti sono deduplicati e un checkpoint JSON atomico viene aggiornato dopo ogni chunk. La ripresa riutilizza i chunk completati; un risultato già completato non è sovrascritto se si cambia modello o lingua.
- Aggiunte le route asincrone per avvio/polling, la selezione della lingua e lo stato di avanzamento/errore nella dashboard. I job sono associati al video sorgente; l'hash del video viene verificato prima dell'elaborazione.
- La Fase 3 è stata confermata manualmente dall'utente: importazione locale senza alterare l'originale e video YouTube H.264/AAC riproducibile su Windows.
- AUTO Fase 4: 10 test mirati inclusi nella suite completa — **27 test superati**. Coperti video sintetici breve/lungo/silenzioso, dimensione e overlap chunk, retry 429, soglia multipart, silenzio, timestamp, deduplica, errore di rete e ripresa; tutte le chiamate Groq sono mock.
- `compileall`, `node --check` e `pip check` — **PASS**. Smoke API/browser isolato: errore simulato visibile senza reload. Nessuna richiesta Groq con chiave reale.
- Test UMANO superato: l'utente ha confermato trascrizione Groq di un video reale in arabo con testo e timestamp accurati in `original.json`.

### Diagnosi e correzione autenticazione Groq

- Controllato localmente il caricamento da `.env` senza stampare o loggare il segreto: percorso corretto, chiave presente e prefisso `gsk_`. Individuata inoltre una lacuna per variabili d'ambiente già definite ma vuote.
- `config.py` ripulisce ora spazi/virgolette e usa il valore `.env` quando la variabile d'ambiente è assente o vuota, mantenendo la precedenza per valori d'ambiente non vuoti.
- Un solo GET diagnostico a `/openai/v1/models`, con token fittizio e User-Agent predefinito, ha ricevuto **HTTP 403 / error code 1010** da Cloudflare. La chiave reale non è stata inviata.
- Il client Groq invia ora `User-Agent: ClipFlow/1.0`; i messaggi distinguono autenticazione HTTP 401, blocco Cloudflare HTTP 403, permessi HTTP 403 e gli altri errori.
- Aggiunti test per pulizia/prevalenza delle variabili `.env`, User-Agent e risposte HTTP. Suite completa: **30 test superati**; `compileall`, `node --check` e `pip check` — **PASS**.
- Test UMANO della Fase 4 superato dopo la correzione: trascrizione reale in arabo e `original.json` accurato confermati dall'utente.

### Fase 5 - Editor trascrizione

- Aggiunto l'editor per modificare testo e timestamp dei segmenti di una trascrizione completata; il salvataggio atomico aggiorna `original.json` mantenendo gli ID dei segmenti.
- Implementati split al cursore (con stima proporzionale del timestamp) e merge con il segmento precedente; timestamp e testo possono essere corretti prima del salvataggio.
- Aggiunta la riproduzione del singolo segmento dall'audio FLAC estratto, con endpoint audio vincolato a progetto e sorgente e arresto al timestamp finale.
- La validazione rifiuta ID duplicati, testo vuoto, intervalli non validi/non finiti, segmenti fuori ordine e timestamp oltre la durata. I timestamp parola Whisper vengono azzerati dopo una modifica dei segmenti per non conservare allineamenti non più validi.
- Test AUTO: **33 test superati** (14 test audio/trascrizione); persistenza verificata dopo riapertura di un nuovo manager. Smoke browser sintetico: split, merge, edit, save, reload e riproduzione confermati.
- `compileall`, `node --check` e `pip check` — **PASS**.
- Test UMANO superato: testo/timestamp, ascolto del segmento, divisione/unione e persistenza dopo riavvio da `run.bat` confermati.

### Fase 6 - Gemini e traduzione bilingue

- Verificato con `models.list` reale (HTTP 200) che `gemini-3.8-flash` e il fallback `gemini-3.5-flash` siano disponibili; configurato `gemini-3.8-flash` in `.env`, `config.py` e `.env.example`. La documentazione Google indica il modello stabile: https://ai.google.dev/gemini-api/docs/models/gemini-3.8-flash.
- Implementato il client REST Interactions API raccomandato da Google, con `User-Agent: ClipFlow/1.0`, chiave solo nell'header, risposta JSON strutturata e `store: false`; nessun parametro di sampling.
- Implementati traduzione italiano/arabo per ID, generazione di titolo/descrizione/tag in italiano, validazione rigorosa di chiavi e ID e un solo tentativo controllato di correzione.
- La richiesta Gemini non contiene timestamp. Il backend abbina per ID e copia tempi direttamente dalla trascrizione; salva atomicamente `translated.json` con stato `ai_draft`, senza modificare `original.json`. Gli errori conservano la bozza valida e il retry invia solo i segmenti incompleti.
- Aggiunta conferma privacy esplicita nella UI, salvata in `.env` senza esporre la chiave; la chiamata di traduzione resta bloccata finché non viene confermata.
- Test AUTO: **43 test superati**, inclusi mock Interactions, timestamp invariati, ID mancanti/duplicati/extra, correzione JSON limitata, resume, errori HTTP e conservazione dell'originale.
- Smoke API ASGI: health, impostazioni e OpenAPI **200**. Smoke browser isolato: avviso privacy presente e traduzione disabilitata senza consenso. `compileall`, `node --check` e `pip check` — **PASS**.
- In attesa del test UMANO: confermare consapevolmente l'informativa, tradurre un video e verificare bozze, metadati, timestamp invariati e persistenza. Nessuna chiamata Gemini con contenuto di progetto è stata eseguita durante i test.
- Test UMANO superato: l'utente ha confermato traduzione Gemini reale, metadati, persistenza dopo riavvio e integrità di `original.json` e timestamp.

### Fase 7 - Editor bilingue e approvazioni

- Implementata tabella Tempo | Originale | Italiano | Arabo con modifica diretta delle traduzioni, ricerca/navigazione e autosalvataggio persistente dei testi e dei metadati titolo/descrizione/tag.
- Il backend valida gli ID completi e univoci e riceve solo `{id, it, ar}`: i timestamp non sono modificabili dalla richiesta e vengono riassociati dal transcript originale. Scritture su `translated.json` atomiche; `original.json` resta invariato.
- Applicati `dir="rtl"` e `unicode-bidi: isolate` ai campi arabi; l'originale viene marcato RTL quando contiene caratteri arabi. Etichette italiane sono elementi separati dal testo arabo.
- Aggiunti stati di revisione indipendenti per trascrizione, traduzioni e metadati: Bozza IA → Revisionato → Approvato. L'editing di una traduzione o dei metadati invalida la rispettiva approvazione.
- Aggiunto gate backend `render-readiness`: HTTP **409** se i contenuti obbligatori sono incompleti o non approvati, pronto solo dopo tutte le approvazioni. Sottotitoli ed export rimangono non implementati e disabilitati (fasi successive).
- Le modifiche alla trascrizione sorgente invalidano la corrispondenza della traduzione tramite fingerprint senza sovrascrivere i file; traduzioni precedenti senza stato approvazione sono caricate come bozze non approvate.
- Test AUTO: **48 test superati**, inclusi salvataggio, invalidazione selettiva, approvazioni sequenziali, blocco readiness API, timestamp invariati, versioni precedenti del JSON e fingerprint sorgente.
- Smoke browser sintetico: ricerca/navigazione, autosalvataggio e reload, flusso di approvazione, gate, `dir=rtl`, `unicode-bidi:isolate` e punteggiatura `؟`/`،` verificati. Nessuna richiesta Gemini reale.
- `compileall`, `node --check`, `pip check` — **PASS**.
- In attesa del test UMANO dell'editor bilingue, flusso di approvazione, invalidazione dopo modifica e persistenza.
