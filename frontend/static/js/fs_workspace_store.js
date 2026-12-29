/* ClipFlow — Real User-Folder Workspace Store (File System Access API + Zero-Bloat Fallback)
   Stores ONLY lightweight FileSystemHandle references in IndexedDB (clipflow_fs_handles) —
   NEVER copies MP4 video blobs into IndexedDB or OPFS.
   Folder layout matches the Portable Desktop UX 1:1:
     <Workspace>/
       I Miei Progetti/<Nome Pulito>/
         1 - Video Originale/
         2 - Video Pronti/
         3 - Testi/
         _dati_app/ (project.json, settings.json, transcripts/, audio/, render_manifests/)
       La Mia Musica/
       I Miei Font/
       impostazioni_utente.json */
(() => {
  "use strict";

  const IDB_NAME = "clipflow_fs_handles";
  const IDB_VERSION = 1;
  const STORE_HANDLES = "handles";
  const STORE_META = "fallback_meta";

  const ROOT_HANDLE_KEY = "workspace_root";
  const SOURCE_HANDLE_PREFIX = "project_source:";

  const DIR_PROJECTS = "I Miei Progetti";
  const DIR_MUSIC = "La Mia Musica";
  const DIR_FONTS = "I Miei Font";
  const DIR_ASSETS_CACHE = "assets_cache";
  const DIR_APP_DATA = "_dati_app";
  const FILE_PREFERENCES = "impostazioni_utente.json";

  const SUB_MEDIA = "1 - Video Originale";
  const SUB_RENDERS = "2 - Video Pronti";
  const SUB_TEXTS = "3 - Testi";
  const SUB_META = "_dati_app";
  const META_TRANSCRIPTS = "transcripts";
  const META_AUDIO = "audio";
  const META_RENDER_MANIFESTS = "render_manifests";
  const STREAM_COPY_CHUNK_BYTES = 4 * 1024 * 1024;

  const INVALID_FS_CHARS = /[<>:"/\\|?*\x00-\x1f]/g;
  const RESERVED_WIN_NAMES = new Set([
    "CON", "PRN", "AUX", "NUL",
    "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8", "COM9",
    "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
  ]);

  const FALLBACK_NOTICES = {
    ar: "متصفحك الحالي لا يدعم الحفظ المباشر داخل مجلد على جهازك. للحصول على أفضل تجربة وحفظ تلقائي، يُنصح باستخدام Chrome أو Edge على الكمبيوتر.",
    it: "Questo browser non supporta il salvataggio diretto nella tua cartella locale. Per l'esperienza migliore ti consigliamo Chrome o Edge su PC.",
    en: "Your current browser does not support direct saving into a local folder. For the best experience we recommend Chrome or Edge on desktop.",
  };

  let rootHandle = null;
  let workspaceStatus = "uninitialized"; // "uninitialized" | "ready" | "needs-permission" | "fallback"
  const projectDirCache = new Map(); // projectId -> { folderName, handle }
  const sessionFiles = new Map(); // fallback/in-memory File references (never persisted as blobs in IDB)
  const memoryFallbackMeta = new Map(); // used when IndexedDB itself is unavailable (e.g. Node tests / private mode)

  /* ---------- 1. Sanitization & Path Safety ---------- */
  function generateId() {
    if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
      return crypto.randomUUID();
    }
    return `cf-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  }

  function sanitizeFolderName(rawName, fallback = "Progetto") {
    let clean = String(rawName ?? "")
      .replace(INVALID_FS_CHARS, " ")
      .replace(/\s+/g, " ")
      .trim()
      .replace(/^[.\s]+|[.\s]+$/g, "");
    if (!clean || clean === "." || clean === "..") clean = fallback;
    if (clean.length > 90) clean = clean.slice(0, 90).replace(/[.\s]+$/g, "") || fallback;
    const baseUpper = clean.split(".", 1)[0].toUpperCase();
    if (RESERVED_WIN_NAMES.has(baseUpper)) clean = `${clean}_project`;
    return clean;
  }

  function sanitizeFileName(rawName, requiredExt = "") {
    const baseName = String(rawName ?? "").split(/[\\/]/).pop() || "";
    const dotIdx = baseName.lastIndexOf(".");
    const rawStem = dotIdx > 0 ? baseName.slice(0, dotIdx) : baseName;
    const rawExt = dotIdx > 0 ? baseName.slice(dotIdx).toLowerCase() : "";
    const ext = requiredExt
      ? (requiredExt.startsWith(".") ? requiredExt.toLowerCase() : `.${requiredExt.toLowerCase()}`)
      : (rawExt.replace(/[^a-z0-9.]/g, "") || "");
    let stem = rawStem
      .replace(INVALID_FS_CHARS, "_")
      .replace(/\s+/g, "_")
      .replace(/_+/g, "_")
      .replace(/^[._]+|[._]+$/g, "");
    if (!stem || stem === "." || stem === "..") stem = "file";
    if (stem.length > 80) stem = stem.slice(0, 80).replace(/[._]+$/g, "") || "file";
    if (RESERVED_WIN_NAMES.has(stem.toUpperCase())) stem = `${stem}_file`;
    return `${stem}${ext}`;
  }

  function splitSafeRelativePath(relativePath) {
    const raw = String(relativePath ?? "").replace(/\\/g, "/").trim();
    if (!raw || raw.startsWith("/") || raw.includes(":")) {
      throw new Error("Percorso relativo non valido.");
    }
    const parts = raw.split("/").filter(Boolean);
    if (!parts.length || parts.some((p) => p === "." || p === ".." || INVALID_FS_CHARS.test(p))) {
      throw new Error("Percorso relativo contiene segmenti non consentiti.");
    }
    return parts;
  }

  /* ---------- 2. Lightweight IndexedDB Layer (Handles + JSON Metadata ONLY) ---------- */
  function hasIndexedDb() {
    return typeof window !== "undefined" && typeof window.indexedDB !== "undefined" && window.indexedDB !== null;
  }

  function openHandlesDb() {
    if (!hasIndexedDb()) return Promise.resolve(null);
    return new Promise((resolve, reject) => {
      const req = window.indexedDB.open(IDB_NAME, IDB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_HANDLES)) {
          db.createObjectStore(STORE_HANDLES);
        }
        if (!db.objectStoreNames.contains(STORE_META)) {
          db.createObjectStore(STORE_META);
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error || new Error("Impossibile aprire IndexedDB."));
    });
  }

  async function idbGet(storeName, key) {
    try {
      const db = await openHandlesDb();
      if (!db) return memoryFallbackMeta.get(`${storeName}:${key}`) ?? null;
      return await new Promise((resolve, reject) => {
        const tx = db.transaction(storeName, "readonly");
        const req = tx.objectStore(storeName).get(key);
        req.onsuccess = () => resolve(req.result ?? null);
        req.onerror = () => reject(req.error);
      });
    } catch {
      return memoryFallbackMeta.get(`${storeName}:${key}`) ?? null;
    }
  }

  async function idbSet(storeName, key, value) {
    // Hard guard: never allow raw binary video Blobs or ArrayBuffers into IndexedDB!
    if (
      (typeof Blob !== "undefined" && value instanceof Blob)
      || value instanceof ArrayBuffer
      || ArrayBuffer.isView(value)
    ) {
      throw new Error("I file binari video non possono essere salvati in IndexedDB.");
    }
    memoryFallbackMeta.set(`${storeName}:${key}`, value);
    try {
      const db = await openHandlesDb();
      if (!db) return;
      await new Promise((resolve, reject) => {
        const tx = db.transaction(storeName, "readwrite");
        tx.objectStore(storeName).put(value, key);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
    } catch { /* memory cache already holds reference for session */ }
  }

  async function idbDelete(storeName, key) {
    memoryFallbackMeta.delete(`${storeName}:${key}`);
    try {
      const db = await openHandlesDb();
      if (!db) return;
      await new Promise((resolve, reject) => {
        const tx = db.transaction(storeName, "readwrite");
        tx.objectStore(storeName).delete(key);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
    } catch { /* ignore */ }
  }

  /* ---------- 3. Capability & Workspace Handle Management ---------- */
  function supportsDirectoryPicker() {
    return typeof window !== "undefined" && typeof window.showDirectoryPicker === "function";
  }

  function getFallbackNotice(lang = "ar") {
    if (lang === "it") return FALLBACK_NOTICES.it;
    if (lang === "en") return FALLBACK_NOTICES.en;
    return FALLBACK_NOTICES.ar;
  }

  function getWorkspaceState(lang = "ar") {
    const supported = supportsDirectoryPicker();
    return {
      supported,
      status: supported ? workspaceStatus : "fallback",
      folderName: rootHandle ? (rootHandle.name || "") : "",
      fallbackNotice: supported ? null : getFallbackNotice(lang),
    };
  }

  async function ensureWorkspaceFolders(dirHandle) {
    await dirHandle.getDirectoryHandle(DIR_PROJECTS, { create: true });
    await dirHandle.getDirectoryHandle(DIR_MUSIC, { create: true });
    await dirHandle.getDirectoryHandle(DIR_FONTS, { create: true });
    // Create default impostazioni_utente.json if absent
    let exists = false;
    try {
      await dirHandle.getFileHandle(FILE_PREFERENCES, { create: false });
      exists = true;
    } catch {
      exists = false;
    }
    if (!exists) {
      await writeJsonToDir(dirHandle, FILE_PREFERENCES, {
        language: "ar",
        custom_presets: [],
        last_view: "home",
        updated_at: new Date().toISOString(),
      });
    }
  }

  async function pickWorkspaceFolder({ pickerImpl } = {}) {
    const picker = typeof pickerImpl === "function"
      ? pickerImpl
      : (supportsDirectoryPicker() ? window.showDirectoryPicker.bind(window) : null);
    if (!picker) {
      workspaceStatus = "fallback";
      return {
        status: "fallback",
        supported: false,
        handle: null,
        folderName: "",
        fallbackNotice: getFallbackNotice("ar"),
      };
    }
    const handle = await picker({ id: "clipflow-workspace", mode: "readwrite" });
    await ensureWorkspaceFolders(handle);
    rootHandle = handle;
    workspaceStatus = "ready";
    projectDirCache.clear();
    await idbSet(STORE_HANDLES, ROOT_HANDLE_KEY, handle);
    return {
      status: "ready",
      supported: true,
      handle,
      folderName: handle.name || "",
    };
  }

  async function restoreWorkspaceHandle() {
    if (!supportsDirectoryPicker()) {
      workspaceStatus = "fallback";
      return {
        status: "fallback",
        supported: false,
        handle: null,
        folderName: "",
        fallbackNotice: getFallbackNotice("ar"),
      };
    }
    const saved = await idbGet(STORE_HANDLES, ROOT_HANDLE_KEY);
    if (!saved || typeof saved.getDirectoryHandle !== "function") {
      rootHandle = null;
      workspaceStatus = "uninitialized";
      return { status: "uninitialized", supported: true, handle: null, folderName: "" };
    }
    let perm = "granted";
    if (typeof saved.queryPermission === "function") {
      try {
        perm = await saved.queryPermission({ mode: "readwrite" });
      } catch {
        perm = "prompt";
      }
    }
    rootHandle = saved;
    if (perm === "granted") {
      await ensureWorkspaceFolders(saved);
      workspaceStatus = "ready";
      return { status: "ready", supported: true, handle: saved, folderName: saved.name || "" };
    }
    workspaceStatus = "needs-permission";
    return { status: "needs-permission", supported: true, handle: saved, folderName: saved.name || "" };
  }

  async function requestWorkspacePermission() {
    if (!rootHandle) {
      const restored = await restoreWorkspaceHandle();
      if (!rootHandle) return restored;
    }
    if (typeof rootHandle.requestPermission === "function") {
      const perm = await rootHandle.requestPermission({ mode: "readwrite" });
      if (perm !== "granted") {
        workspaceStatus = "needs-permission";
        return { status: "needs-permission", supported: true, handle: rootHandle, folderName: rootHandle.name || "" };
      }
    }
    await ensureWorkspaceFolders(rootHandle);
    workspaceStatus = "ready";
    return { status: "ready", supported: true, handle: rootHandle, folderName: rootHandle.name || "" };
  }

  function requireReadyRoot() {
    if (!rootHandle || workspaceStatus !== "ready") {
      throw new Error("Seleziona o riapri prima la cartella di lavoro ClipFlow.");
    }
    return rootHandle;
  }

  /* ---------- 4. Directory / JSON Low-Level Helpers ---------- */
  async function resolveDirPath(baseDir, parts, { create = false } = {}) {
    let cur = baseDir;
    for (const seg of parts) {
      cur = await cur.getDirectoryHandle(seg, { create });
    }
    return cur;
  }

  async function writeTextToDir(baseDir, relativePath, text) {
    const parts = splitSafeRelativePath(relativePath);
    const filename = parts.pop();
    const dir = parts.length ? await resolveDirPath(baseDir, parts, { create: true }) : baseDir;
    const fh = await dir.getFileHandle(filename, { create: true });
    const writable = await fh.createWritable();
    try {
      await writable.write(String(text ?? ""));
      await writable.close();
    } catch (err) {
      try { if (typeof writable.abort === "function") await writable.abort(); } catch { /* ignore */ }
      throw err;
    }
    return fh;
  }

  async function writeJsonToDir(baseDir, relativePath, data) {
    const payload = `${JSON.stringify(data, null, 2)}\n`;
    return writeTextToDir(baseDir, relativePath, payload);
  }

  async function readJsonFromDir(baseDir, relativePath) {
    const parts = splitSafeRelativePath(relativePath);
    const filename = parts.pop();
    try {
      const dir = parts.length ? await resolveDirPath(baseDir, parts, { create: false }) : baseDir;
      const fh = await dir.getFileHandle(filename, { create: false });
      const file = await fh.getFile();
      const text = await file.text();
      return JSON.parse(text);
    } catch {
      return null;
    }
  }

  async function streamBlobToFileHandle(fileHandle, blobOrFile) {
    const writable = await fileHandle.createWritable();
    try {
      if (typeof blobOrFile.stream === "function" && typeof writable.getWriter !== "function") {
        // Native FileSystemWritableFileStream supports pipeTo in modern Chromium
        if (typeof blobOrFile.stream().pipeTo === "function") {
          await blobOrFile.stream().pipeTo(writable);
          return;
        }
      }
      const total = Number(blobOrFile.size || 0);
      for (let offset = 0; offset < total; offset += STREAM_COPY_CHUNK_BYTES) {
        const slice = blobOrFile.slice(offset, Math.min(total, offset + STREAM_COPY_CHUNK_BYTES));
        const buf = await slice.arrayBuffer();
        await writable.write({ type: "write", position: offset, data: new Uint8Array(buf) });
      }
      await writable.close();
    } catch (err) {
      try { if (typeof writable.abort === "function") await writable.abort(); } catch { /* ignore */ }
      throw err;
    }
  }

  async function iterDirEntries(dirHandle) {
    const out = [];
    if (typeof dirHandle.entries === "function") {
      for await (const [name, handle] of dirHandle.entries()) {
        out.push({ name, handle });
      }
    } else if (typeof dirHandle.values === "function") {
      for await (const handle of dirHandle.values()) {
        out.push({ name: handle.name, handle });
      }
    }
    return out;
  }

  /* ---------- 5. Project Folder Resolution & CRUD ---------- */
  async function findProjectDirEntry(projectId) {
    const idStr = String(projectId || "").trim();
    if (!idStr) return null;
    if (projectDirCache.has(idStr)) return projectDirCache.get(idStr);
    const root = requireReadyRoot();
    const projectsRoot = await root.getDirectoryHandle(DIR_PROJECTS, { create: true });
    for (const entry of await iterDirEntries(projectsRoot)) {
      if (!entry.handle || entry.handle.kind !== "directory") continue;
      const doc = await readJsonFromDir(entry.handle, `${SUB_META}/project.json`);
      if (doc && String(doc.id) === idStr) {
        const cached = { folderName: entry.name, handle: entry.handle };
        projectDirCache.set(idStr, cached);
        return cached;
      }
    }
    return null;
  }

  async function resolveProjectDir(target) {
    if (target && typeof target.getDirectoryHandle === "function") return target;
    const found = await findProjectDirEntry(target);
    if (!found) throw new Error("Cartella del progetto non trovata.");
    return found.handle;
  }

  async function readJson(targetOrProjectId, relativePath) {
    if (!supportsDirectoryPicker() || workspaceStatus === "fallback") {
      const key = `json:${String(targetOrProjectId || "root")}:${splitSafeRelativePath(relativePath).join("/")}`;
      return idbGet(STORE_META, key);
    }
    const baseDir = targetOrProjectId === "root" || targetOrProjectId == null
      ? requireReadyRoot()
      : await resolveProjectDir(targetOrProjectId);
    return readJsonFromDir(baseDir, relativePath);
  }

  async function writeJson(targetOrProjectId, relativePath, data) {
    if (!supportsDirectoryPicker() || workspaceStatus === "fallback") {
      const key = `json:${String(targetOrProjectId || "root")}:${splitSafeRelativePath(relativePath).join("/")}`;
      await idbSet(STORE_META, key, data);
      return true;
    }
    const baseDir = targetOrProjectId === "root" || targetOrProjectId == null
      ? requireReadyRoot()
      : await resolveProjectDir(targetOrProjectId);
    await writeJsonToDir(baseDir, relativePath, data);
    return true;
  }

  async function createProjectFolder(name, { id } = {}) {
    const displayName = String(name ?? "").trim();
    if (!displayName) throw new Error("Il nome del progetto è obbligatorio.");
    const projectId = id ? String(id) : generateId();
    const now = new Date().toISOString();
    const baseFolder = sanitizeFolderName(displayName, "Progetto");

    if (!supportsDirectoryPicker() || workspaceStatus === "fallback") {
      const existing = (await idbGet(STORE_META, "fallback_projects")) || [];
      const doc = {
        schema_version: 2,
        id: projectId,
        name: displayName,
        folder_name: baseFolder,
        description: "",
        created_at: now,
        updated_at: now,
        source_media: [],
      };
      existing.unshift(doc);
      await idbSet(STORE_META, "fallback_projects", existing);
      await idbSet(STORE_META, `json:${projectId}:${SUB_META}/project.json`, doc);
      return { ...doc, folderName: baseFolder, projectHandle: null };
    }

    const root = requireReadyRoot();
    const projectsRoot = await root.getDirectoryHandle(DIR_PROJECTS, { create: true });

    // Pick a unique clean folder name without overwriting existing projects
    let folderName = baseFolder;
    let counter = 2;
    for (;;) {
      let taken = false;
      try {
        await projectsRoot.getDirectoryHandle(folderName, { create: false });
        taken = true;
      } catch {
        taken = false;
      }
      if (!taken) break;
      folderName = `${baseFolder} (${counter})`;
      counter += 1;
    }

    const projectHandle = await projectsRoot.getDirectoryHandle(folderName, { create: true });
    await projectHandle.getDirectoryHandle(SUB_MEDIA, { create: true });
    await projectHandle.getDirectoryHandle(SUB_RENDERS, { create: true });
    await projectHandle.getDirectoryHandle(SUB_TEXTS, { create: true });
    const metaDir = await projectHandle.getDirectoryHandle(SUB_META, { create: true });
    await metaDir.getDirectoryHandle(META_TRANSCRIPTS, { create: true });
    await metaDir.getDirectoryHandle(META_AUDIO, { create: true });
    await metaDir.getDirectoryHandle(META_RENDER_MANIFESTS, { create: true });

    const doc = {
      schema_version: 2,
      id: projectId,
      name: displayName,
      description: "",
      created_at: now,
      updated_at: now,
      source_media: [],
    };
    await writeJsonToDir(projectHandle, `${SUB_META}/project.json`, doc);
    projectDirCache.set(projectId, { folderName, handle: projectHandle });

    return {
      ...doc,
      folderName,
      projectHandle,
    };
  }

  async function listProjects() {
    if (!supportsDirectoryPicker() || workspaceStatus === "fallback") {
      const list = (await idbGet(STORE_META, "fallback_projects")) || [];
      return list.map((p) => ({
        id: p.id,
        name: p.name,
        folder_name: p.folder_name || p.name,
        created_at: p.created_at,
        updated_at: p.updated_at,
        last_opened_at: p.updated_at,
        render_count: 0,
        latest_render_at: null,
        shorts_count: 0,
        has_transcript: false,
        has_translation: false,
        active_media_duration: p.source_media?.[0]?.duration_seconds ?? null,
        last_output_mode: null,
      }));
    }

    const root = requireReadyRoot();
    const projectsRoot = await root.getDirectoryHandle(DIR_PROJECTS, { create: true });
    const projects = [];
    for (const entry of await iterDirEntries(projectsRoot)) {
      if (!entry.handle || entry.handle.kind !== "directory") continue;
      const doc = await readJsonFromDir(entry.handle, `${SUB_META}/project.json`);
      if (!doc || !doc.id) continue;
      projectDirCache.set(String(doc.id), { folderName: entry.name, handle: entry.handle });

      let renderCount = 0;
      let latestRenderAt = null;
      try {
        const rDir = await entry.handle.getDirectoryHandle(SUB_RENDERS, { create: false });
        for (const f of await iterDirEntries(rDir)) {
          if (f.handle.kind === "file" && f.name.toLowerCase().endsWith(".mp4") && !f.name.startsWith(".")) {
            renderCount += 1;
            try {
              const fileObj = await f.handle.getFile();
              const iso = new Date(fileObj.lastModified).toISOString();
              if (!latestRenderAt || iso > latestRenderAt) latestRenderAt = iso;
            } catch { /* ignore */ }
          }
        }
      } catch { /* no renders yet */ }

      const settings = await readJsonFromDir(entry.handle, `${SUB_META}/settings.json`);
      const shorts = await readJsonFromDir(entry.handle, `${SUB_META}/shorts_history.json`);
      let hasTranscript = false;
      let hasTranslation = false;
      try {
        const tDir = await resolveDirPath(entry.handle, [SUB_META, META_TRANSCRIPTS], { create: false });
        for (const mEntry of await iterDirEntries(tDir)) {
          if (mEntry.handle.kind !== "directory") continue;
          if (!hasTranscript && await readJsonFromDir(mEntry.handle, "original.json")) hasTranscript = true;
          if (!hasTranslation && await readJsonFromDir(mEntry.handle, "translated.json")) hasTranslation = true;
        }
      } catch { /* ignore */ }

      projects.push({
        id: doc.id,
        name: doc.name,
        folder_name: entry.name,
        created_at: doc.created_at,
        updated_at: doc.updated_at,
        last_opened_at: doc.updated_at,
        render_count: renderCount,
        latest_render_at: latestRenderAt,
        shorts_count: Array.isArray(shorts) ? shorts.length : 0,
        has_transcript: hasTranscript,
        has_translation: hasTranslation,
        active_media_duration: doc.source_media?.[0]?.duration_seconds ?? null,
        last_output_mode: settings?.output_mode || null,
      });
    }
    projects.sort((a, b) => String(b.updated_at || "").localeCompare(String(a.updated_at || "")));
    return projects;
  }

  async function deleteProject(projectId) {
    const idStr = String(projectId || "").trim();
    sessionFiles.delete(idStr);
    await idbDelete(STORE_HANDLES, `${SOURCE_HANDLE_PREFIX}${idStr}`);

    if (!supportsDirectoryPicker() || workspaceStatus === "fallback") {
      const list = (await idbGet(STORE_META, "fallback_projects")) || [];
      await idbSet(STORE_META, "fallback_projects", list.filter((p) => String(p.id) !== idStr));
      await idbDelete(STORE_META, `json:${idStr}:${SUB_META}/project.json`);
      return true;
    }

    const found = await findProjectDirEntry(idStr);
    if (!found) return false;
    const root = requireReadyRoot();
    const projectsRoot = await root.getDirectoryHandle(DIR_PROJECTS, { create: false });
    await projectsRoot.removeEntry(found.folderName, { recursive: true });
    projectDirCache.delete(idStr);
    return true;
  }

  /* ---------- 6. Source Video Attachment (Handle-First, Zero Unnecessary Copy) ---------- */
  async function attachSourceVideo(projectId, file, fileHandle = null, copyIntoFolder = false) {
    const idStr = String(projectId || "").trim();
    if (!file && !fileHandle) {
      throw new Error("Seleziona un file video valido.");
    }
    const resolvedFile = file || (fileHandle && typeof fileHandle.getFile === "function" ? await fileHandle.getFile() : null);
    const originalName = (resolvedFile && resolvedFile.name) || (fileHandle && fileHandle.name) || "video.mp4";
    const safeName = sanitizeFileName(originalName);
    const mediaId = generateId();
    const now = new Date().toISOString();

    const mediaRecord = {
      id: mediaId,
      filename: originalName,
      stored_path: `${SUB_MEDIA}/${safeName}`,
      storage_mode: "handle",
      size_bytes: Number(resolvedFile?.size || 0),
      imported_at: now,
    };

    if (!supportsDirectoryPicker() || workspaceStatus === "fallback") {
      mediaRecord.storage_mode = "session";
      if (resolvedFile) sessionFiles.set(idStr, resolvedFile);
      const doc = (await readJson(idStr, `${SUB_META}/project.json`)) || { id: idStr, source_media: [] };
      doc.source_media = [...(doc.source_media || []), mediaRecord];
      doc.updated_at = now;
      await writeJson(idStr, `${SUB_META}/project.json`, doc);
      return { media: mediaRecord, copied: false, persistedHandle: false };
    }

    const projectDir = await resolveProjectDir(idStr);
    let copied = false;
    let persistedHandle = false;

    if (fileHandle && !copyIntoFolder) {
      // Persist ONLY the lightweight FileSystemFileHandle (a few bytes) — never duplicate giant MP4s!
      await idbSet(STORE_HANDLES, `${SOURCE_HANDLE_PREFIX}${idStr}`, fileHandle);
      mediaRecord.storage_mode = "handle";
      persistedHandle = true;
    } else if (resolvedFile) {
      // Copy in 4 MB chunks into '1 - Video Originale/' ONLY when requested or no persistable handle exists
      const mediaDir = await projectDir.getDirectoryHandle(SUB_MEDIA, { create: true });
      const fh = await mediaDir.getFileHandle(safeName, { create: true });
      await streamBlobToFileHandle(fh, resolvedFile);
      mediaRecord.storage_mode = "folder";
      mediaRecord.stored_path = `${SUB_MEDIA}/${safeName}`;
      copied = true;
    }

    if (resolvedFile) sessionFiles.set(idStr, resolvedFile);

    const doc = (await readJsonFromDir(projectDir, `${SUB_META}/project.json`)) || {
      schema_version: 2,
      id: idStr,
      name: projectDir.name,
      description: "",
      created_at: now,
      updated_at: now,
      source_media: [],
    };
    doc.source_media = [...(doc.source_media || []), mediaRecord];
    doc.updated_at = now;
    await writeJsonToDir(projectDir, `${SUB_META}/project.json`, doc);

    return { media: mediaRecord, copied, persistedHandle };
  }

  async function getSourceVideoFile(projectId) {
    const idStr = String(projectId || "").trim();
    if (sessionFiles.has(idStr)) return sessionFiles.get(idStr);
    const savedHandle = await idbGet(STORE_HANDLES, `${SOURCE_HANDLE_PREFIX}${idStr}`);
    if (savedHandle && typeof savedHandle.getFile === "function") {
      if (typeof savedHandle.queryPermission === "function") {
        const perm = await savedHandle.queryPermission({ mode: "read" });
        if (perm !== "granted" && typeof savedHandle.requestPermission === "function") {
          const reqPerm = await savedHandle.requestPermission({ mode: "read" });
          if (reqPerm !== "granted") return null;
        }
      }
      const f = await savedHandle.getFile();
      sessionFiles.set(idStr, f);
      return f;
    }
    if (supportsDirectoryPicker() && workspaceStatus === "ready") {
      try {
        const projectDir = await resolveProjectDir(idStr);
        const doc = await readJsonFromDir(projectDir, `${SUB_META}/project.json`);
        const lastMedia = doc?.source_media?.[doc.source_media.length - 1];
        if (lastMedia && lastMedia.stored_path) {
          const parts = splitSafeRelativePath(lastMedia.stored_path);
          const fn = parts.pop();
          const dir = await resolveDirPath(projectDir, parts, { create: false });
          const fh = await dir.getFileHandle(fn, { create: false });
          const f = await fh.getFile();
          sessionFiles.set(idStr, f);
          return f;
        }
      } catch { /* fall through */ }
    }
    return null;
  }

  /* ---------- 7. Streaming Render Writer & Renders History ('2 - Video Pronti/') ---------- */
  async function createRenderWritableStream(projectId, filename) {
    if (!supportsDirectoryPicker() || workspaceStatus !== "ready") {
      return null;
    }
    const projectDir = await resolveProjectDir(projectId);
    const rendersDir = await projectDir.getDirectoryHandle(SUB_RENDERS, { create: true });
    const safeName = sanitizeFileName(filename || "video.mp4", ".mp4");
    const fileHandle = await rendersDir.getFileHandle(safeName, { create: true });
    const writable = await fileHandle.createWritable();
    return {
      writable,
      filename: safeName,
      fileHandle,
      folder: SUB_RENDERS,
    };
  }

  async function saveRenderManifest(projectId, filename, meta = {}) {
    if (!supportsDirectoryPicker() || workspaceStatus !== "ready") return false;
    const safeName = sanitizeFileName(filename || "video.mp4", ".mp4");
    const manifestName = `${safeName.replace(/\.mp4$/i, "")}.json`;
    return writeJson(projectId, `${SUB_META}/${META_RENDER_MANIFESTS}/${manifestName}`, {
      source: "browser",
      output_filename: safeName,
      created_at: new Date().toISOString(),
      ...meta,
    });
  }

  async function listRenders(projectId) {
    if (!supportsDirectoryPicker() || workspaceStatus !== "ready") return [];
    const projectDir = await resolveProjectDir(projectId);
    const rendersDir = await projectDir.getDirectoryHandle(SUB_RENDERS, { create: true });
    const manifestsByName = new Map();
    try {
      const mDir = await resolveDirPath(projectDir, [SUB_META, META_RENDER_MANIFESTS], { create: false });
      for (const mEntry of await iterDirEntries(mDir)) {
        if (mEntry.handle.kind !== "file" || !mEntry.name.endsWith(".json")) continue;
        const parsed = await readJsonFromDir(mDir, mEntry.name);
        if (parsed && parsed.output_filename) manifestsByName.set(parsed.output_filename, parsed);
      }
    } catch { /* optional manifests */ }

    const items = [];
    for (const entry of await iterDirEntries(rendersDir)) {
      if (entry.handle.kind !== "file" || !entry.name.toLowerCase().endsWith(".mp4") || entry.name.startsWith(".")) {
        continue;
      }
      const file = await entry.handle.getFile();
      const meta = manifestsByName.get(entry.name) || {};
      items.push({
        filename: entry.name,
        size_bytes: file.size,
        created_at: meta.created_at || new Date(file.lastModified).toISOString(),
        aspect_ratio: meta.aspect_ratio || (entry.name.includes("16x9") ? "16:9" : "9:16"),
        quality_preset: meta.quality_preset || "balanced",
        output_mode: meta.output_mode || null,
        source: "browser",
        fileHandle: entry.handle,
      });
    }
    items.sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
    return items;
  }

  async function deleteRender(projectId, filename) {
    const safeName = sanitizeFileName(filename || "", ".mp4");
    if (!safeName || !supportsDirectoryPicker() || workspaceStatus !== "ready") return false;
    const projectDir = await resolveProjectDir(projectId);
    try {
      const rendersDir = await projectDir.getDirectoryHandle(SUB_RENDERS, { create: false });
      await rendersDir.removeEntry(safeName);
    } catch {
      return false;
    }
    try {
      const manifestName = `${safeName.replace(/\.mp4$/i, "")}.json`;
      const mDir = await resolveDirPath(projectDir, [SUB_META, META_RENDER_MANIFESTS], { create: false });
      await mDir.removeEntry(manifestName);
    } catch { /* optional manifest */ }
    return true;
  }

  /* ---------- 8. Readable Text Exports ('3 - Testi/'), Music, Fonts, Audio & Prefs ---------- */
  async function writeTextExports(projectId, baseName, txtContent, srtContent) {
    const safeBase = sanitizeFolderName(baseName || "Testi", "Testi").replace(/\s+/g, "_");
    const txtName = `${safeBase}.txt`;
    const srtName = `${safeBase}.srt`;
    if (!supportsDirectoryPicker() || workspaceStatus !== "ready") {
      await idbSet(STORE_META, `text:${projectId}:${txtName}`, String(txtContent ?? ""));
      await idbSet(STORE_META, `text:${projectId}:${srtName}`, String(srtContent ?? ""));
      return { txtName, srtName, folder: SUB_TEXTS, fallback: true };
    }
    const projectDir = await resolveProjectDir(projectId);
    const textsDir = await projectDir.getDirectoryHandle(SUB_TEXTS, { create: true });
    if (txtContent != null) {
      await writeTextToDir(textsDir, txtName, String(txtContent));
    }
    if (srtContent != null) {
      const srtBody = String(srtContent);
      const withBom = srtBody.startsWith("\uFEFF") ? srtBody : `\uFEFF${srtBody}`;
      await writeTextToDir(textsDir, srtName, withBom);
    }
    return { txtName, srtName, folder: SUB_TEXTS, fallback: false };
  }

  async function saveMusic(file) {
    if (!file) throw new Error("Seleziona un file musicale.");
    const safeName = sanitizeFileName(file.name || "musica.mp3");
    if (!supportsDirectoryPicker() || workspaceStatus !== "ready") {
      sessionFiles.set(`music:${safeName}`, file);
      return { id: safeName, filename: safeName, original_name: file.name || safeName, size_bytes: file.size };
    }
    const root = requireReadyRoot();
    const musicDir = await root.getDirectoryHandle(DIR_MUSIC, { create: true });
    const fh = await musicDir.getFileHandle(safeName, { create: true });
    await streamBlobToFileHandle(fh, file);
    return { id: safeName, filename: safeName, original_name: file.name || safeName, size_bytes: file.size, fileHandle: fh };
  }

  async function listMusic() {
    if (!supportsDirectoryPicker() || workspaceStatus !== "ready") {
      const out = [];
      for (const [k, f] of sessionFiles.entries()) {
        if (!k.startsWith("music:") || !f) continue;
        const name = k.slice("music:".length);
        out.push({ id: name, filename: name, original_name: f.name || name, size_bytes: f.size || 0, file: f });
      }
      return out;
    }
    const root = requireReadyRoot();
    const musicDir = await root.getDirectoryHandle(DIR_MUSIC, { create: true });
    const out = [];
    for (const entry of await iterDirEntries(musicDir)) {
      if (entry.handle.kind !== "file" || entry.name.startsWith(".")) continue;
      if (!/\.(mp3|wav|m4a|aac|ogg)$/i.test(entry.name)) continue;
      const f = await entry.handle.getFile();
      out.push({ id: entry.name, filename: entry.name, original_name: entry.name, size_bytes: f.size, fileHandle: entry.handle });
    }
    return out;
  }

  async function saveFont(file) {
    if (!file) throw new Error("Seleziona un file font (.ttf, .otf o .woff2).");
    const safeName = sanitizeFileName(file.name || "font.ttf");
    if (!/\.(ttf|otf|woff2)$/i.test(safeName)) throw new Error("Sono supportati solo file .ttf, .otf o .woff2.");
    if (!supportsDirectoryPicker() || workspaceStatus !== "ready") {
      sessionFiles.set(`font:${safeName}`, file);
      return { filename: safeName, size_bytes: file.size };
    }
    const root = requireReadyRoot();
    const fontsDir = await root.getDirectoryHandle(DIR_FONTS, { create: true });
    const fh = await fontsDir.getFileHandle(safeName, { create: true });
    await streamBlobToFileHandle(fh, file);
    return { filename: safeName, size_bytes: file.size, fileHandle: fh };
  }

  async function listFonts() {
    if (!supportsDirectoryPicker() || workspaceStatus !== "ready") {
      const out = [];
      for (const [k, f] of sessionFiles.entries()) {
        if (!k.startsWith("font:") || !f) continue;
        const name = k.slice("font:".length);
        out.push({ filename: name, file: f });
      }
      return out;
    }
    const root = requireReadyRoot();
    const fontsDir = await root.getDirectoryHandle(DIR_FONTS, { create: true });
    const out = [];
    for (const entry of await iterDirEntries(fontsDir)) {
      if (entry.handle.kind !== "file" || entry.name.startsWith(".")) continue;
      if (!/\.(ttf|otf|woff2)$/i.test(entry.name)) continue;
      out.push({ filename: entry.name, fileHandle: entry.handle });
    }
    return out;
  }

  async function saveAudioBlob(projectId, mediaId, blob, filename = "review.mp3") {
    const safeMedia = sanitizeFolderName(String(mediaId || "default"), "default");
    const safeFile = sanitizeFileName(filename);
    if (!supportsDirectoryPicker() || workspaceStatus !== "ready") {
      sessionFiles.set(`audio:${projectId}:${safeMedia}`, blob);
      return true;
    }
    const projectDir = await resolveProjectDir(projectId);
    const audioDir = await resolveDirPath(projectDir, [SUB_META, META_AUDIO, safeMedia], { create: true });
    const fh = await audioDir.getFileHandle(safeFile, { create: true });
    await streamBlobToFileHandle(fh, blob);
    return true;
  }

  async function readAudioBlob(projectId, mediaId, filename = "review.mp3") {
    const safeMedia = sanitizeFolderName(String(mediaId || "default"), "default");
    const safeFile = sanitizeFileName(filename);
    const memKey = `audio:${projectId}:${safeMedia}`;
    if (sessionFiles.has(memKey)) return sessionFiles.get(memKey);
    if (!supportsDirectoryPicker() || workspaceStatus !== "ready") return null;
    try {
      const projectDir = await resolveProjectDir(projectId);
      const audioDir = await resolveDirPath(projectDir, [SUB_META, META_AUDIO, safeMedia], { create: false });
      const fh = await audioDir.getFileHandle(safeFile, { create: false });
      return await fh.getFile();
    } catch {
      return null;
    }
  }

  async function saveCachedAsset(relativePath, blob) {
    if (!blob || !supportsDirectoryPicker() || workspaceStatus !== "ready") return false;
    try {
      const parts = splitSafeRelativePath(relativePath);
      const fileName = sanitizeFileName(parts.pop());
      const root = requireReadyRoot();
      const targetDir = await resolveDirPath(root, [DIR_ASSETS_CACHE, ...parts], { create: true });
      const fh = await targetDir.getFileHandle(fileName, { create: true });
      await streamBlobToFileHandle(fh, blob);
      return true;
    } catch {
      return false;
    }
  }

  async function readCachedAsset(relativePath) {
    if (!supportsDirectoryPicker() || workspaceStatus !== "ready") return null;
    try {
      const parts = splitSafeRelativePath(relativePath);
      const fileName = sanitizeFileName(parts.pop());
      const root = requireReadyRoot();
      const targetDir = await resolveDirPath(root, [DIR_ASSETS_CACHE, ...parts], { create: false });
      const fh = await targetDir.getFileHandle(fileName, { create: false });
      return await fh.getFile();
    } catch {
      return null;
    }
  }

  async function hasCachedAsset(relativePath) {
    if (!supportsDirectoryPicker() || workspaceStatus !== "ready") return false;
    try {
      const parts = splitSafeRelativePath(relativePath);
      const fileName = sanitizeFileName(parts.pop());
      const root = requireReadyRoot();
      const targetDir = await resolveDirPath(root, [DIR_ASSETS_CACHE, ...parts], { create: false });
      await targetDir.getFileHandle(fileName, { create: false });
      return true;
    } catch {
      return false;
    }
  }

  async function saveWorkspaceMetaJson(filename, obj) {
    const safeName = sanitizeFileName(filename, ".json");
    return writeJson("root", `${DIR_APP_DATA}/${safeName}`, obj);
  }

  async function readWorkspaceMetaJson(filename) {
    const safeName = sanitizeFileName(filename, ".json");
    return readJson("root", `${DIR_APP_DATA}/${safeName}`);
  }

  async function readPreferences() {
    return (await readJson("root", FILE_PREFERENCES)) || {
      language: "ar",
      theme: "light",
      custom_presets: [],
      default_preset_id: null,
      channel_name: "Chiesa di San Atanasio BO",
      last_view: "home",
      last_nav: null,
    };
  }

  async function writePreferences(prefs) {
    const lang = prefs?.language === "it" || prefs?.language === "en" ? prefs.language : "ar";
    const payload = {
      language: lang,
      theme: prefs?.theme === "dark" ? "dark" : "light",
      custom_presets: Array.isArray(prefs?.custom_presets) ? prefs.custom_presets.slice(0, 30) : [],
      default_preset_id: prefs?.default_preset_id ? String(prefs.default_preset_id).slice(0, 80) : null,
      channel_name: prefs?.channel_name ? String(prefs.channel_name).trim().slice(0, 80) : "Chiesa di San Atanasio BO",
      last_view: prefs?.last_view || "home",
      last_nav: prefs?.last_nav && typeof prefs.last_nav === "object" ? prefs.last_nav : null,
      updated_at: new Date().toISOString(),
    };
    await writeJson("root", FILE_PREFERENCES, payload);
    return payload;
  }

  function triggerDirectDownload(blob, filename = "clipflow-video.mp4") {
    if (!blob || typeof document === "undefined" || typeof URL === "undefined") return false;
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = sanitizeFileName(filename, ".mp4");
    document.body.appendChild(a);
    a.click();
    a.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 15000);
    return true;
  }

  function resetForTest() {
    rootHandle = null;
    workspaceStatus = "uninitialized";
    projectDirCache.clear();
    sessionFiles.clear();
    memoryFallbackMeta.clear();
  }

  window.ClipFlowFSStore = {
    IDB_NAME,
    DIR_PROJECTS,
    DIR_MUSIC,
    DIR_FONTS,
    DIR_ASSETS_CACHE,
    DIR_APP_DATA,
    SUB_MEDIA,
    SUB_RENDERS,
    SUB_TEXTS,
    SUB_META,
    supportsDirectoryPicker,
    isSupported: supportsDirectoryPicker,
    getFallbackNotice,
    getWorkspaceState,
    sanitizeFolderName,
    sanitizeFileName,
    pickWorkspaceFolder,
    restoreWorkspaceHandle,
    requestWorkspacePermission,
    createProjectFolder,
    attachSourceVideo,
    getSourceVideoFile,
    createRenderWritableStream,
    saveRenderManifest,
    writeTextExports,
    readJson,
    writeJson,
    listProjects,
    listRenders,
    deleteRender,
    deleteProject,
    saveMusic,
    listMusic,
    saveFont,
    listFonts,
    saveAudioBlob,
    readAudioBlob,
    saveCachedAsset,
    readCachedAsset,
    hasCachedAsset,
    saveWorkspaceMetaJson,
    readWorkspaceMetaJson,
    readPreferences,
    writePreferences,
    triggerDirectDownload,
    resetForTest,
  };
})();
