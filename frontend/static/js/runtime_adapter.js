/* ClipFlow — Runtime Mode Adapter ("local-python" default | "web-vercel")
   Isolates all Web/Vercel-only behavior so the local Python desktop app stays 100% untouched. */
(() => {
  "use strict";

  const MODE_LOCAL = "local-python";
  const MODE_WEB = "web-vercel";

  const DEFAULT_FEATURES = {
    [MODE_LOCAL]: {
      youtube: true,
      server_render: true,
      open_folder: true,
      login_auth: false,
    },
    [MODE_WEB]: {
      youtube: false,
      server_render: false,
      open_folder: false,
      login_auth: true,
    },
  };

  function normalizeMode(raw) {
    return raw === MODE_WEB ? MODE_WEB : MODE_LOCAL;
  }

  function mergeFeatures(mode, override) {
    const base = DEFAULT_FEATURES[mode] || DEFAULT_FEATURES[MODE_LOCAL];
    const src = override && typeof override === "object" ? override : {};
    const authFlag = typeof src.login_auth === "boolean"
      ? src.login_auth
      : (typeof src.pin_auth === "boolean" ? src.pin_auth : base.login_auth);
    return {
      youtube: typeof src.youtube === "boolean" ? src.youtube : base.youtube,
      server_render: typeof src.server_render === "boolean" ? src.server_render : base.server_render,
      open_folder: typeof src.open_folder === "boolean" ? src.open_folder : base.open_folder,
      login_auth: authFlag,
    };
  }

  let activeMode = normalizeMode(window.CLIPFLOW_MODE);
  let activeFeatures = mergeFeatures(activeMode, window.CLIPFLOW_FEATURES);
  let detectPromise = null;
  let hasDetected = window.CLIPFLOW_MODE === MODE_WEB || window.CLIPFLOW_MODE === MODE_LOCAL;

  function getMode() {
    if (window.CLIPFLOW_MODE === MODE_WEB && activeMode !== MODE_WEB) {
      activeMode = MODE_WEB;
      activeFeatures = mergeFeatures(MODE_WEB, window.CLIPFLOW_FEATURES);
    }
    return activeMode;
  }

  function isWeb() {
    return getMode() === MODE_WEB;
  }

  function isLocal() {
    return getMode() === MODE_LOCAL;
  }

  function supportsDirectoryPicker() {
    return typeof window.showDirectoryPicker === "function";
  }

  function getFeatures() {
    getMode();
    return { ...activeFeatures };
  }

  function setMode(mode, features) {
    activeMode = normalizeMode(mode);
    activeFeatures = mergeFeatures(activeMode, features);
    hasDetected = true;
    return { mode: activeMode, features: { ...activeFeatures }, detected: true };
  }

  async function detect({ force = false, fetchImpl } = {}) {
    if (!force && detectPromise) return detectPromise;
    if (!force && window.CLIPFLOW_MODE === MODE_WEB) {
      activeMode = MODE_WEB;
      activeFeatures = mergeFeatures(MODE_WEB, window.CLIPFLOW_FEATURES);
      hasDetected = true;
      return { mode: activeMode, features: { ...activeFeatures }, detected: true };
    }

    const doFetch = typeof fetchImpl === "function"
      ? fetchImpl
      : (typeof window.fetch === "function" ? window.fetch.bind(window) : (typeof fetch === "function" ? fetch : null));

    if (!doFetch) {
      hasDetected = true;
      return { mode: getMode(), features: getFeatures(), detected: true };
    }

    detectPromise = (async () => {
      try {
        const res = await doFetch("/api/runtime-info", {
          method: "GET",
          headers: { Accept: "application/json" },
          cache: "no-store",
        });
        if (res && res.ok) {
          const data = await res.json();
          if (data && typeof data === "object" && (data.mode === MODE_WEB || data.mode === MODE_LOCAL)) {
            activeMode = normalizeMode(data.mode);
            activeFeatures = mergeFeatures(activeMode, data.features);
            hasDetected = true;
            return { mode: activeMode, features: { ...activeFeatures }, detected: true };
          }
        }
      } catch {
        // Silent fallback to local-python when /api/runtime-info is absent or unreachable
      }
      if (window.CLIPFLOW_MODE === MODE_WEB) {
        activeMode = MODE_WEB;
        activeFeatures = mergeFeatures(MODE_WEB, window.CLIPFLOW_FEATURES);
      } else {
        activeMode = MODE_LOCAL;
        activeFeatures = mergeFeatures(MODE_LOCAL);
      }
      hasDetected = true;
      return { mode: activeMode, features: { ...activeFeatures }, detected: true };
    })();

    try {
      return await detectPromise;
    } finally {
      detectPromise = null;
    }
  }

  function resetForTest() {
    activeMode = normalizeMode(window.CLIPFLOW_MODE);
    activeFeatures = mergeFeatures(activeMode, window.CLIPFLOW_FEATURES);
    detectPromise = null;
    hasDetected = false;
  }

  window.ClipFlowRuntime = {
    MODE_LOCAL,
    MODE_WEB,
    getMode,
    isWeb,
    isLocal,
    isDetected: () => hasDetected,
    supportsDirectoryPicker,
    getFeatures,
    detect,
    setMode,
    resetForTest,
  };
})();
