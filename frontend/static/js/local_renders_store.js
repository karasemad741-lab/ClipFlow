/* ClipFlow — Local Browser Renders History Store (OPFS + IndexedDB Fallback)
   Persists WebCodecs-exported MP4 videos per project across F5 and browser restarts. */
(() => {
  "use strict";

  const DB_NAME = "clipflow_local_renders_v1";
  const DB_VERSION = 1;
  const STORE_NAME = "renders";
  const OPFS_DIR_NAME = "clipflow_renders";

  let dbPromise = null;

  function hasIndexedDb() {
    return typeof window !== "undefined" && typeof window.indexedDB !== "undefined" && window.indexedDB !== null;
  }

  function hasOpfs() {
    return (
      typeof navigator !== "undefined"
      && Boolean(navigator.storage && typeof navigator.storage.getDirectory === "function")
    );
  }

  function isSupported() {
    return hasIndexedDb();
  }

  function generateId() {
    if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
      return crypto.randomUUID();
    }
    return `lr-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  }

  function openDb() {
    if (!hasIndexedDb()) return Promise.reject(new Error("IndexedDB non disponibile."));
    if (dbPromise) return dbPromise;
    dbPromise = new Promise((resolve, reject) => {
      try {
        const req = window.indexedDB.open(DB_NAME, DB_VERSION);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains(STORE_NAME)) {
            const store = db.createObjectStore(STORE_NAME, { keyPath: "id" });
            store.createIndex("by_project", "project_id", { unique: false });
          }
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => {
          dbPromise = null;
          reject(req.error || new Error("Errore apertura IndexedDB."));
        };
      } catch (err) {
        dbPromise = null;
        reject(err);
      }
    });
    return dbPromise;
  }

  async function getOpfsDir() {
    if (!hasOpfs()) return null;
    try {
      const root = await navigator.storage.getDirectory();
      return await root.getDirectoryHandle(OPFS_DIR_NAME, { create: true });
    } catch {
      return null;
    }
  }

  async function writeOpfsBlob(fileName, blob) {
    const dir = await getOpfsDir();
    if (!dir) return false;
    try {
      const handle = await dir.getFileHandle(fileName, { create: true });
      if (typeof handle.createWritable !== "function") return false;
      const writable = await handle.createWritable();
      await writable.write(blob);
      await writable.close();
      return true;
    } catch {
      return false;
    }
  }

  async function readOpfsBlob(fileName) {
    const dir = await getOpfsDir();
    if (!dir) return null;
    try {
      const handle = await dir.getFileHandle(fileName);
      return await handle.getFile();
    } catch {
      return null;
    }
  }

  async function removeOpfsFile(fileName) {
    const dir = await getOpfsDir();
    if (!dir || !fileName) return;
    try {
      await dir.removeEntry(fileName);
    } catch { /* ignore if already removed */ }
  }

  function idbTx(mode, fn) {
    return openDb().then(
      (db) => new Promise((resolve, reject) => {
        const tx = db.transaction(STORE_NAME, mode);
        const store = tx.objectStore(STORE_NAME);
        let result;
        try {
          result = fn(store, tx);
        } catch (err) {
          reject(err);
          return;
        }
        tx.oncomplete = () => resolve(result && "result" in result ? result.result : result);
        tx.onerror = () => reject(tx.error || new Error("Errore transazione IndexedDB."));
        tx.onabort = () => reject(tx.error || new Error("Transazione IndexedDB interrotta."));
      }),
    );
  }

  function stripBlobField(rec) {
    if (!rec) return null;
    const { blob: _blob, ...meta } = rec;
    return meta;
  }

  /**
   * Saves a browser-rendered MP4 blob in OPFS (or IDB fallback) + metadata in IDB.
   * Never throws if storage is full or unavailable — returns null gracefully.
   */
  async function saveRender({
    projectId,
    projectName = "",
    filename,
    blob,
    durationSeconds = null,
    aspectRatio = "9:16",
    outputMode = "full",
    qualityPreset = "high",
    thumbnailDataUrl = null,
  } = {}) {
    if (!isSupported() || !projectId || !blob || !blob.size) return null;
    try {
      const id = generateId();
      const opfsName = `${id}.mp4`;
      const storedInOpfs = await writeOpfsBlob(opfsName, blob);

      const safeThumb = typeof thumbnailDataUrl === "string" && thumbnailDataUrl.startsWith("data:image/") && thumbnailDataUrl.length < 180_000
        ? thumbnailDataUrl
        : null;

      const record = {
        id,
        project_id: String(projectId),
        project_name: String(projectName || "").trim().slice(0, 120),
        filename: String(filename || "clipflow-video.mp4"),
        created_at: new Date().toISOString(),
        size_bytes: Number(blob.size || 0),
        duration_seconds: Number.isFinite(Number(durationSeconds)) ? Number(durationSeconds) : null,
        aspect_ratio: aspectRatio === "16:9" ? "16:9" : "9:16",
        output_mode: outputMode || "full",
        quality_preset: qualityPreset || "high",
        source: "browser",
        storage: storedInOpfs ? "opfs" : "idb",
        opfs_file: storedInOpfs ? opfsName : null,
        ...(safeThumb ? { thumbnail_data_url: safeThumb } : {}),
        ...(storedInOpfs ? {} : { blob }),
      };

      await idbTx("readwrite", (store) => store.put(record));
      return stripBlobField(record);
    } catch (err) {
      if (typeof console !== "undefined" && typeof console.warn === "function") {
        console.warn("[ClipFlowLocalRenders] Impossibile salvare render locale:", err);
      }
      return null;
    }
  }

  async function listRenders(projectId) {
    if (!isSupported() || !projectId) return [];
    try {
      const all = await idbTx("readonly", (store) => store.index("by_project").getAll(String(projectId)));
      const rows = Array.isArray(all) ? all.map(stripBlobField).filter(Boolean) : [];
      rows.sort((a, b) => String(b.created_at || "").localeCompare(String(a.created_at || "")));
      return rows;
    } catch {
      return [];
    }
  }

  async function listAllRenders() {
    if (!isSupported()) return [];
    try {
      const all = await idbTx("readonly", (store) => store.getAll());
      const rows = Array.isArray(all) ? all.map(stripBlobField).filter(Boolean) : [];
      rows.sort((a, b) => String(b.created_at || "").localeCompare(String(a.created_at || "")));
      return rows;
    } catch {
      return [];
    }
  }

  async function getTotalBytes() {
    const rows = await listAllRenders();
    return rows.reduce((sum, r) => sum + (Number(r.size_bytes) || 0), 0);
  }

  async function getRenderBlob(id) {
    if (!isSupported() || !id) return null;
    try {
      const rec = await idbTx("readonly", (store) => store.get(String(id)));
      if (!rec) return null;
      if (rec.storage === "opfs" && rec.opfs_file) {
        const file = await readOpfsBlob(rec.opfs_file);
        if (file) return file;
      }
      if (rec.blob instanceof Blob) return rec.blob;
      return null;
    } catch {
      return null;
    }
  }

  async function deleteRender(id) {
    if (!isSupported() || !id) return false;
    try {
      const rec = await idbTx("readonly", (store) => store.get(String(id)));
      if (rec && rec.opfs_file) {
        await removeOpfsFile(rec.opfs_file);
      }
      await idbTx("readwrite", (store) => store.delete(String(id)));
      return true;
    } catch {
      return false;
    }
  }

  async function deleteProjectRenders(projectId) {
    const items = await listRenders(projectId);
    for (const item of items) {
      await deleteRender(item.id);
    }
  }

  window.ClipFlowLocalRenders = {
    isSupported,
    saveRender,
    listRenders,
    listAllRenders,
    getTotalBytes,
    getRenderBlob,
    deleteRender,
    deleteProjectRenders,
  };
})();
