/* ClipFlow — Unified Bilingual Studio (Arabic RTL default + Italian LTR)
   Uses shared ClipFlowCompositor (canvas_compositor.js) and additive WebCodecs
   ClipFlowBrowserRenderer (browser_renderer.js) with guaranteed Server FFmpeg fallback. */
(() => {
  "use strict";

  const $ = (id) => document.getElementById(id);
  const sleep = (ms) => new Promise((resolve) => window.setTimeout(resolve, ms));
  const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => (
    { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]
  ));
  const safeCssFont = (v, fallback = "Cairo") => {
    const cleaned = String(v ?? "").replace(/['"\\;{}<>()\r\n]/g, "").trim();
    return cleaned || fallback;
  };
  const safeCssColor = (v, fallback = "#FFFFFF") => {
    const s = String(v ?? "").trim();
    if (s === "transparent" || /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/.test(s)) return s;
    return fallback;
  };
  const setPath = (obj, path, val) => {
    const keys = path.split(".");
    const last = keys.pop();
    let cur = obj;
    for (const k of keys) {
      if (cur[k] == null || typeof cur[k] !== "object") cur[k] = {};
      cur = cur[k];
    }
    cur[last] = val;
  };
  const parseVal = (raw, type) => {
    if (type === "num") {
      const n = Number(raw);
      return Number.isFinite(n) ? n : 0;
    }
    if (type === "pct") {
      const n = Number(raw);
      return Number.isFinite(n) ? n / 100 : 0;
    }
    if (type === "nullnum") {
      if (raw === "" || raw === "null" || raw == null) return null;
      const n = Number(raw);
      return Number.isFinite(n) ? n : null;
    }
    if (type === "bool") return raw === true || raw === "true";
    return raw;
  };

  const Compositor = () => window.ClipFlowCompositor;
  const BrowserRenderer = () => window.ClipFlowBrowserRenderer;
  const LocalRenders = () => window.ClipFlowLocalRenders;
  const Runtime = () => window.ClipFlowRuntime;
  const FSStore = () => window.ClipFlowFSStore;
  const Mp4Audio = () => window.ClipFlowMp4Audio;
  const WasmFallback = () => window.ClipFlowWasmFallback;
  const AudioExtractor = () => window.ClipFlowAudioExtractor;
  const isWebMode = () => Boolean(Runtime() && typeof Runtime().isWeb === "function" && Runtime().isWeb());
  const runtimeFeatures = () => (Runtime() && typeof Runtime().getFeatures === "function"
    ? Runtime().getFeatures()
    : { youtube: true, server_render: true, open_folder: true, login_auth: false });

  const WEB_VIDEO_ACCEPT = ".mp4,.mov,.m4v,.mkv,.webm,.avi,.wmv,.flv,.mts,.m2ts,.ts,.mxf,.mpg,.mpeg,.3gp,video/*";
  const WEB_VIDEO_EXT_RE = /\.(mp4|mov|m4v|mkv|webm|avi|wmv|flv|mts|m2ts|ts|mxf|mpg|mpeg|3gp)$/i;
  const WEB_VIDEO_PICKER_EXTS = [
    ".mp4", ".mov", ".m4v", ".mkv", ".webm", ".avi", ".wmv", ".flv", ".mts", ".m2ts", ".ts", ".mxf", ".mpg", ".mpeg", ".3gp",
  ];

  /* =====================================================================
     1. Bilingual i18n Dictionary (Arabic RTL default + Italian LTR)
     ===================================================================== */
  const LANG_KEY = "clipflow.ui.lang";
  const THEME_KEY = "clipflow.ui.theme";
  const PRESET_KEY = "clipflow.flow.presets";
  const DEFAULT_PRESET_KEY = "clipflow.flow.default_preset";
  const CHANNEL_KEY = "clipflow.preview.channel";
  const ASR_PROVIDER_KEY = "clipflow.web.asr.provider";
  const NAV_SESSION_KEY = "clipflow.nav.v1";
  const NAV_STORAGE_KEY = "clipflow.nav.persisted.v2";
  const LOGO_STORAGE_KEY = "clipflow.logo.v1";
  const OFFLINE_ASSETS_CACHE = "clipflow-offline-assets-v1";
  const OFFLINE_ASSETS_META_KEY = "clipflow.offline.assets.v1";
  const DEFAULT_CHANNEL_NAME = "Chiesa di San Atanasio BO";

  const TOTAL_STEPS = 8;
  const STEP_LOGO = 6;
  const STEP_MUSIC = 7;
  const STEP_EXPORT = 8;

  const I18N = {
    ar: {
      dir: "rtl",
      app_title: "ClipFlow — صانع الفيديوهات والترجمة",
      boot_loading: "جاري تحميل مشروعك…",
      where_home: "فيديوهاتك",
      where_new: "فيديو جديد",
      step_of: (x) => `الخطوة ${x} من 8`,
      btn_back: "السابق →",
      btn_next: "← التالي",
      btn_new_video: "+ فيديو جديد",
      home_title: "فيديوهاتك",
      home_sub: "افتح فيديو قديم أو ابدأ فيديو جديد بخطوات بسيطة.",
      home_loading: "جاري تحميل فيديوهاتك…",
      home_empty_title: "لا توجد فيديوهات بعد",
      home_empty_sub: "ابدأ أول فيديو الآن وسأساعدك خطوة بخطوة.",
      home_no_media: "لم يتم رفع فيديو بعد",
      home_updated: (d) => `آخر تعديل: ${d}`,
      home_ready_1: "فيديو واحد جاهز",
      home_ready_n: (n) => `${n} فيديوهات جاهزة`,
      home_in_progress: "قيد التحضير",
      btn_delete: "حذف",
      btn_open: "فتح",
      btn_rename: "تغيير الاسم",
      btn_download: "تحميل",
      btn_watch: "مشاهدة",
      btn_cancel: "إلغاء",
      btn_save: "حفظ الآن",
      btn_copy: "نسخ",
      btn_open_folder: "فتح المجلد",
      btn_open_renders_folder: "فتح مجلد الفيديوهات",
      toast_folder_opened: "تم فتح المجلد!",
      toast_saved_in_folder: "تم حفظ الفيديو في مجلد المشروع!",
      s7_br_saving: "جاري الحفظ في مجلد المشروع…",
      confirm_delete_project: (n) => `هل تريد حذف "${n}" وجميع ملفاته نهائياً؟`,
      confirm_delete_render: "هل تريد حذف هذا الفيديو الجاهز؟",
      prompt_rename: "اكتب الاسم الجديد للمشروع:",
      prompt_preset: "اكتب اسماً لهذا الشكل (مثال: بنفسجي كبير):",
      toast_deleted: "تم الحذف.",
      toast_copied: "تم النسخ!",
      toast_saved: "تم حفظ التعديلات!",
      toast_video_uploaded: "تم رفع الفيديو! بدأنا سماع الصوت تلقائياً في الخلفية.",
      toast_music_ready: "الموسيقى جاهزة!",
      toast_font_added: (f) => `تمت إضافة الخط «${f}»!`,
      toast_preset_saved: (n) => `تم حفظ الشكل «${n}»!`,
      toast_render_done: "الفيديو جاهز للتحميل!",
      toast_render_cancelled: "تم إلغاء إنشاء الفيديو.",
      toast_browser_fallback: "هذا الملف يحتاج السيرفر — جاري التصدير تلقائياً عبر FFmpeg.",
      toast_short_found: "تم العثور على مقطع قصير مميز!",
      toast_no_more_shorts: "لا توجد أجزاء أخرى متاحة بهذه المدة.",
      toast_write_name_first: "اكتب اسم المشروع أولاً قبل رفع الفيديو.",
      toast_pick_video_first: "اختر الفيديو أولاً للمتابعة.",
      toast_pick_short_first: "اختر مقطعاً قصيراً أو اضغط «ابحث عن شورت جديد».",
      toast_trim_invalid: "تأكد من وقت البداية والنهاية.",
      toast_only_mp4_mov: "يمكنك رفع ملفات فيديو MP4 أو MOV فقط.",
      toast_unsupported_video_format: "صيغة الفيديو غير مدعومة. الصيغ المدعومة: MP4, MOV, M4V, MKV, WebM, AVI, WMV, FLV, MTS, TS, MXF, MPG, 3GP.",
      toast_paste_manual: "الصق الرابط داخل الخانة بالضغط بالزر الأيمن ثم لصق.",
      toast_paste_link_first: "الصق رابط يوتيوب أولاً.",
      toast_pc_download_started: "بدأ التحميل على جهازك!",
      toast_saved_to_music: "تم حفظ الصوت في مكتبة الموسيقى!",
      toast_template_updated: (n) => `تم تحديث القالب «${n}»!`,
      toast_template_default: (n) => `أصبح «${n}» هو القالب الافتراضي!`,
      toast_template_name_req: "اكتب اسماً للقالب أولاً.",

      yt_label: "تحميل يوتيوب",
      yt_placeholder: "الصق رابط يوتيوب هنا...",
      yt_paste: "لصق",
      yt_go: "تحميل",
      yt_pc_mp4: "MP4 للجهاز",
      yt_pc_mp3: "MP3 للجهاز",
      yt_project: "لمشروع",
      yt_music: "كموسيقى",
      yt_starting: "جاري البدء…",
      yt_done: "تم!",
      yt_dl_again: "تحميل مرة أخرى",
      yt_save_music: "+ حفظ في الموسيقى",

      bg_extracting: (p) => `جاري تجهيز الصوت ${p}%`,
      bg_transcribing: (p) => `جاري سماع الفيديو ${p}%`,
      bg_transcribed: "تم سماع الصوت ✓",
      bg_translating: (p) => `جاري الترجمة ${p}%`,
      bg_approving: "اللمسات الأخيرة…",
      bg_ready: "النصوص جاهزة ✓",
      bg_error: "مشكلة في تجهيز النص",

      hub_back: "كل الفيديوهات →",
      hub_create_more: "+ اعمل فيديو / شورت جديد",
      hub_renders_title: "الفيديوهات الجاهزة",
      hub_renders_empty: "لم تصنع فيديو نهائياً هنا بعد.",
      hub_settings_title: "الإعدادات المحفوظة",
      hub_shorts_title: "المقاطع القصيرة (Shorts)",
      hub_shorts_empty: "لا توجد مقاطع قصيرة محفوظة بعد.",
      hub_show_social: "عرض النصوص",
      hub_social_title: "نصوص جاهزة للنشر",
      lbl_type: "النوع",
      lbl_format: "المقاس",
      lbl_lang: "لغة الكتابة",
      lbl_style: "شكل الكتابة",
      lbl_title_top: "العنوان بالأعلى",
      lbl_music: "الموسيقى",
      lbl_bgfill: "خلفية العرضي",
      hub_badge_browser: "المتصفح",
      hub_badge_server: "السيرفر",
      lbl_none: "بدون",
      lbl_active: "مفعّلة",
      mode_full: "فيديو كامل",
      mode_short: "شورت قصير",
      mode_trim: "قص يدوي",
      fmt_vertical: "عمودي (Reels / TikTok / Shorts)",
      fmt_horizontal: "عرضي (YouTube)",
      crop_left: "يسار",
      crop_center: "وسط",
      crop_right: "يمين",

      s1_title: "١. اكتب اسم المشروع وارفع الفيديو",
      s1_sub: "اكتب اسماً واضحاً أولاً، ثم اختر الفيديو من جهازك أو حمّله من شريط يوتيوب بالأعلى.",
      s1_name_label: "اسم المشروع / الفيديو",
      s1_name_ph: "مثال: وصفة اليوم أو فيديو جديد",
      s1_name_hint: "اكتب اسم المشروع أولاً ليتم فتح مكان رفع الفيديو.",
      s1_drop_title: "اختر الفيديو من جهازك",
      s1_drop_sub: "أو اسحب ملف الفيديو (MP4 أو MOV) وضعه هنا",
      s1_drop_sub_web: "MP4, MOV, M4V, MKV, WebM, AVI, MXF, MTS… — اسحب الفيديو وضعه هنا",
      s1_change_video: "تغيير الفيديو",
      s1_other_videos: "فيديوهات أخرى في هذا المشروع",
      s1_duration: (d) => `المدة: ${d}`,
      s1_uploading: (a, b) => `جاري الرفع: ${a} من ${b}`,
      s1_checking: "جاري فحص الفيديو…",

      s2_title: "٢. هل تريد الفيديو كاملاً أم شورت قصيراً؟",
      s2_sub: "يمكنك دائماً عمل شورت وعمل الفيديو الكامل من نفس الملف.",
      s2_full_title: "فيديو كامل",
      s2_full_sub: "يحتفظ بالفيديو كله من البداية للنهاية",
      s2_short_title: "اصنع شورت بالذكاء الاصطناعي",
      s2_short_sub: "يختار أفضل جزء تلقائياً بدون تكرار",
      s2_manual_link: "أو قص البداية والنهاية يدوياً",
      s2_manual_active: "القص اليدوي مفعّل",
      s2_start_sec: "ابدأ من الثانية",
      s2_end_sec: "انتهِ عند الثانية",
      s2_short_dur_q: "كم مدة الشورت؟",
      s2_topic_label: "موضوع مفضّل (اختياري)",
      s2_topic_ph: "مثال: الجزء الأهم في الشرح",
      s2_find_short: "ابحث عن شورت جديد",
      s2_shorts_list: "الشورتات التي تم العثور عليها",
      s2_shorts_empty: "لا توجد شورتات بعد: اضغط الزر بالأعلى للبحث.",
      s2_use_short: "استخدم هذا",
      s2_selected: "مختار ✓",
      s2_searching: "جاري البحث عن أفضل مقطع…",
      s2_listening: "جاري سماع الفيديو أولاً…",

      s3_title: "٣. هل تريد ترجمة الفيديو؟",
      s3_sub: "إذا اخترت اللغة الأصلية فقط ننتقل فوراً بدون انتظار.",
      s3_no_title: "لا، أبقِ اللغة الأصلية فقط",
      s3_no_sub: "يظهر الكلام العربي فقط بدون ترجمة",
      s3_no_badge: "فوري — بدون انتظار",
      s3_yes_title: "نعم، ترجم الفيديو",
      s3_yes_sub: "ترجمة سريعة إلى الإيطالية مع تنظيف العربي",
      s3_layout_title: "اختر شكل اللغات على الشاشة",
      s3_both_it_top: "إيطالي بالأعلى + عربي بالأسفل",
      s3_both_ar_top: "عربي بالأعلى + إيطالي بالأسفل",
      s3_it_only_opt: "إيطالي فقط",
      s3_both_title: "إيطالي + عربي",
      s3_ar_title: "عربي فقط",
      s3_it_title: "إيطالي فقط",
      s3_tr_status_busy: (p) => `جاري سماع الفيديو في الخلفية (${p}%) — يمكنك الاختيار والمتابعة الآن.`,
      s3_tr_status_done: "تم سماع الصوت بنجاح ✓",

      player_clip_badge: "المقطع المختار",
      player_play: "تشغيل",
      player_pause: "إيقاف مؤقت",

      s4_title: "٤. شكل الكتابة وتعديل النصوص",
      s4_sub: "اختر الشكل والخط بسهولة — كل تغيير يظهر مباشرة على الفيديو.",
      s4_wait_title: "جاري تجهيز النصوص للفيديو…",
      s4_wait_sub: "انتظر لحظات قليلة وسأفتح لك الفيديو تلقائياً.",
      s4_retry: "إعادة المحاولة",
      s4_mode_style: "الشكل والألوان",
      s4_mode_texts: "تعديل النصوص",
      s4_sec_presets: "أشكال جاهزة",
      s4_sec_font: "اختيار الخط",
      s4_sec_text: "الحجم والكلمات والمكان",
      s4_sec_look: "الخلفية والألوان",
      s4_save_style: "+ حفظ هذا الشكل",
      s4_font_label: "نوع الخط",
      s4_font_sample: "أهلاً • Ciao",
      s4_upload_font: "+ إضافة خط جديد (.ttf / .otf / .woff2)",
      s4_size_label: "حجم الكتابة",
      s4_size_sm: "صغير",
      s4_size_md: "متوسط",
      s4_size_lg: "كبير 100",
      s4_size_xl: "ضخم",
      s4_size_it: "حجم الإيطالي",
      s4_words_label: "عدد الكلمات على الشاشة",
      s4_words_n: (n) => `${n}`,
      s4_words_all: "جملة كاملة",
      s4_pos_label: "مكان الكتابة على الشاشة",
      s4_pos_low: "أسفل",
      s4_pos_mid: "وسط",
      s4_pos_high: "أعلى",
      s4_bg_label: "شكل الخلفية",
      s4_bg_none: "نص حر",
      s4_bg_word: "كبسولة للكلمة",
      s4_bg_line: "شريط للسطر",
      s4_bg_both: "شريط + كلمة",
      s4_box_color: "لون الخلفية",
      s4_highlight_color: "لون الكلمة المميزة",
      s4_line_color: "لون شريط السطر",
      s4_text_color: "لون الحروف",
      s4_opacity: "وضوح الخلفية",
      s4_roundness: "استدارة الزوايا",
      s4_bold: "خط عريض",
      s4_strip_punct: "إزالة الفواصل والنقط تلقائياً",
      s4_outline_w: "سماكة حد الحروف",
      s4_outline_c: "لون حد الحروف",
      s4_shadow: "قوة الظل",
      s4_pad_x: "مساحة جانبية",
      s4_pad_y: "مساحة علوية وسفلية",
      s4_title_size_label: "حجم العنوان الثابت",
      s4_tpl_title: "قوالب الأسلوب المحفوظة",
      s4_tpl_ph: "اسم القالب الجديد (مثال: بنفسجي كبير)...",
      s4_tpl_save_new: "حفظ كقالب جديد",
      s4_tpl_update: "تحديث القالب المحدد",
      s4_tpl_set_default: "تعيين كافتراضي",
      s4_tpl_default_badge: "افتراضي",
      s4_tpl_empty: "احفظ أسلوبك المفضّل هنا لتطبيقه بنقرة واحدة في أي فيديو.",
      s4_ov_label: "معاينة المشغّل",
      s4_ov_none: "بدون",
      s4_ov_yt: "YouTube Shorts",
      s4_ov_tt: "TikTok",
      s4_ov_channel_ph: "اسم القناة",
      s4_ov_yt_sub: "اشتراك",
      s4_ov_tt_following: "أتابع",
      s4_ov_tt_foryou: "لك",
      s4_ov_tt_more: "... المزيد",
      s4_ov_sound_prefix: "الصوت الأصلي -",
      s4_ov_yt_limit: (n) => `عنوان Shorts: ${n} / 100`,
      s4_ov_tt_limit: (n) => `وصف TikTok: ${n} / 2200`,
      s4_ov_tt_trunc_note: "سيظهر مختصراً مع «... المزيد»",
      s4_verify_ffmpeg: "تحقق بصورة FFmpeg",
      s4_back_live: "العودة للمعاينة الحية",
      s4_verifying: "جاري إنشاء صورة التحقق…",

      s4_editor_search: "ابحث عن كلمة في الفيديو...",
      s4_editor_saved: "تم الحفظ ✓",
      s4_editor_saving: "جاري الحفظ…",
      s4_editor_dirty: "تعديلات غير محفوظة",
      s4_editor_empty: "لا توجد جمل تطابق البحث.",
      s4_lbl_ar: "العربي",
      s4_lbl_it: "الإيطالي",
      s4_play_seg: "استمع فوراً لهذه الجملة",
      s4_stop_seg: "إيقاف الاستماع",
      s4_jump_hint: "اضغط ▶ لتشغيل الفيديو والصوت الأصلي فوراً من هذه الجملة، أو اضغط البطاقة للانتقال إليها.",

      p_reels_box: "بنفسجي ريلز",
      p_reels_box_n: "صندوق بنفسجي خلف الكلمة",
      p_reels_yellow: "أصفر ريلز",
      p_reels_yellow_n: "الكلمة المقروءة بالأصفر",
      p_single_word: "كلمة واحدة",
      p_single_word_n: "كلمة كبيرة واحدة كل مرة",
      p_classic: "كلاسيكي",
      p_classic_n: "جملة كاملة على شريط داكن",
      p_compact: "بسيط صغير",
      p_compact_n: "كتابة صغيرة وهادئة",

      s5_title: "٥. هل تريد عنواناً ثابتاً في أعلى الفيديو؟",
      s5_sub: "يظهر في أول الفيديو ليجذب انتباه المشاهد.",
      s5_no: "لا، بدون عنوان",
      s5_no_sub: "الكتابة بالأسفل فقط",
      s5_yes: "نعم، أضف عنواناً",
      s5_yes_sub: "جملة واضحة بالأعلى",
      s5_input_label: "اكتب العنوان",
      s5_input_ph: "مثال: اسمع هذه الكلمات...",
      s5_format_label: "اختر شكل العنوان",
      s5_dur_label: "كم ثانية يبقى على الشاشة؟",
      s5_dur_all: "طول الفيديو",
      s5_top_margin: "المسافة من الأعلى",
      tp_top_banner: "شريط أبيض",
      tp_reels_pill: "بنفسجي",
      tp_yellow_impact: "أصفر قوي",
      tp_dark_glass: "زجاج داكن",
      tp_minimal_bold: "أبيض بسيط",

      s6_title: "٦. هل تريد موسيقى هادئة في الخلفية؟",
      s6_sub: "تنخفض تلقائياً أثناء الكلام حتى يبقى الصوت واضحاً.",
      s6_no: "لا، الصوت الأصلي فقط",
      s6_no_sub: "بدون موسيقى",
      s6_yes: "نعم، أضف موسيقى",
      s6_yes_sub: "صوت هادئ ومتوازن تلقائياً",
      s6_choose: "اختر موسيقى",
      s6_empty: "لا توجد موسيقى بعد: ارفع ملفاً من جهازك أو حمّل MP3 من شريط يوتيوب بالأعلى.",
      s6_upload: "ارفع ملف موسيقى (MP3 / WAV)",
      s6_yt_tip: "يمكنك أيضاً تحميل أي موسيقى من يوتيوب من الشريط بالأعلى باختيار «كموسيقى».",
      s6_vol_label: "مستوى الصوت",
      s6_vol_low: "هادئ",
      s6_vol_med: "متوسط",
      s6_vol_high: "واضح",
      s6_duck_note: "ينخفض صوت الموسيقى تلقائياً عندما تتحدث.",
      s6_test_mix: "اسمع 12 ثانية تجربة",
      s6_play: "▶ استمع",
      s6_stop: "■ إيقاف",

      s7_title: "٧. أين ستنشر هذا الفيديو؟",
      s7_sub: "تأكد من الصورة ثم اضغط لإنشاء الفيديو النهائي.",
      s7_vert: "عمودي",
      s7_vert_sub: "Instagram Reels · TikTok · Shorts",
      s7_horiz: "عرضي",
      s7_horiz_sub: "YouTube · Facebook · TV",
      s7_crop_label: "تركيز الصورة",
      s7_pan_label: "تحريك الإطار أفقياً",
      s7_bgfill_label: "ملء خلفية الفيديو العرضي",
      s7_fill_blur: "خلفية ضبابية",
      s7_fill_blur_sub: "تملأ الشاشة بنفس الفيديو بشكل ناعم",
      s7_fill_black: "حواف سوداء",
      s7_fill_black_sub: "إطار أسود كلاسيكي على الجانبين",
      s7_hq_sub: "دقة أصلية كاملة بدون ضغط • صوت أصلي نقي",
      s7_est_size: (mb) => `~${mb} MB`,
      s7_engine_label: "طريقة التصدير",
      s7_eng_browser: "التصدير من المتصفح (سريع)",
      s7_eng_browser_sub: "مباشرة على جهازك بجودة عالية",
      s7_eng_browser_badge: "سريع GPU",
      s7_eng_server: "التصدير من السيرفر (FFmpeg)",
      s7_eng_server_sub: "يحفظ نسخة في سجل المشروع",
      s7_br_loading: "جاري قراءة الفيديو…",
      s7_br_audio: "جاري تجهيز الصوت والموسيقى…",
      s7_br_frames: (a, b) => `جاري تجهيز الإطارات ${a} / ${b}…`,
      s7_br_muxing: "جاري حفظ ملف MP4…",
      s7_create: "اصنع الفيديو الآن",
      s7_creating: "جاري صنع الفيديو…",
      s7_starting: "جاري التحضير…",
      s7_ready_badge: "✓ الفيديو جاهز!",
      s7_download_mp4: "تحميل الفيديو MP4",
      s7_another_short: "اصنع شورت آخر من نفس الفيديو",
      s7_back_home: "العودة لفيديوهاتك",

      soc_title: "العنوان",
      soc_desc: "الوصف والهاشتاج (عربي + إيطالي)",
      soc_tags: "كلمات يوتيوب (عربي + إيطالي)",
      soc_copy_title: "نسخ العنوان",
      soc_copy_desc: "نسخ الوصف والهاشتاج",
      soc_copy_tags: "نسخ كلمات يوتيوب",
      soc_copy_all: "نسخ الكل",
      theme_to_dark: "الوضع الداكن",
      theme_to_light: "الوضع الفاتح",
      s7_hq_badge: "جودة فائقة • 1080p",
      rem_time: (d) => `متبقي حوالي ${d}`,
      sec_short: "ث",
      min_short: "د",
      hr_short: "س",

      login_title: "تسجيل الدخول إلى ClipFlow",
      login_sub: "أدخل اسم المستخدم وكلمة المرور للمتابعة.",
      login_user_label: "اسم المستخدم",
      login_user_ph: "أدخل اسم المستخدم",
      login_pass_label: "كلمة المرور",
      login_pass_ph: "أدخل كلمة المرور",
      login_submit: "دخول",
      login_checking: "جاري التحقق…",
      login_show_pass: "إظهار كلمة المرور",
      login_hide_pass: "إخفاء كلمة المرور",
      login_logout: "خروج",
      login_logged_out: "تم تسجيل الخروج بنجاح.",

      sp_preview: "معاينة",
      sp_close: "إغلاق المعاينة",
      sp_loop: "تكرار",
      sp_mute: "كتم",
      sp_unmute: "تشغيل الصوت",
      sp_no_video: "أعد اختيار ملف الفيديو الأصلي للمعاينة.",
      font_cat_bilingual: "عربي + لاتيني",
      font_cat_arabic: "عربي",
      font_cat_latin: "لاتيني",

      web_ws_pick_title: "اختر مجلد الحفظ على جهازك",
      web_ws_pick_sub: "تُحفظ مشاريعك وفيديوهاتك الجاهزة مباشرة على جهازك داخل مجلد منظم، بدون رفع ملفاتك على أي خادم.",
      web_ws_pick_btn: "اختيار المجلد الآن",
      web_ws_reopen_title: (name) => `إعادة ربط المجلد «${name || "ClipFlow"}»`,
      web_ws_reopen_sub: "مجلدك محفوظ بالفعل. اضغط الزر لمنح الإذن بنقرة واحدة والمتابعة من حيث توقفت.",
      web_ws_reopen_btn: (name) => `إعادة ربط مجلد ${name || "ClipFlow"}`,
      web_ws_change_btn: "تغيير المجلد",
      web_ws_ready: (name) => `مجلد الحفظ: ${name}`,
      web_ws_pick_first: "اختر مجلد الحفظ على جهازك أولاً.",
      web_reselect_video: "أعد اختيار ملف الفيديو الأصلي من جهازك",
      web_reselect_video_sub: "النصوص والإعدادات محفوظة. اختر ملف الفيديو الأصلي مرة أخرى للمعاينة والتصدير.",
      web_tr_extracting: (p) => `استخراج الصوت (${p}%)…`,
      web_tr_chunk: (i, n) => `تفريغ الصوت (${i}/${n})…`,
      web_tl_batch: (done, tot) => `الترجمة (${done}/${tot})…`,
      web_mix_note: "ستُدمج الموسيقى تلقائياً مع خفض صوتها أثناء الكلام عند إنشاء الفيديو النهائي.",
      web_render_stream_saved: (fn) => `تم حفظ الفيديو مباشرة في مجلد «2 - Video Pronti»: ${fn}`,
      web_render_dl_ready: "الفيديو جاهز وتم بدء التحميل على جهازك!",
      web_short_analyzing: "جاري تحليل النصوص لاختيار أفضل لقطة…",
      web_no_browser_export: "متصفحك الحالي لا يدعم تصدير الفيديو المباشر (WebCodecs). استخدم Chrome أو Edge على الكمبيوتر.",
      web_wasm_preparing: (p) => `تجهيز صيغة الفيديو للمتصفح (${p}%)…`,
      web_wasm_transcode_notice: "هذا الملف يحتاج تحويل فيديو H.264 محلياً داخل المتصفح (قد يستغرق بضع دقائق)…",
      web_wasm_ready_remux: "تم تحويل الصيغة إلى MP4 متوافق بسرعة بدون فقدان الجودة!",
      web_wasm_ready_transcode: "تم تجهيز ملف MP4 متوافق بنجاح!",

      asr_widget_title: "محرك التفريغ الصوتي والحصة الشهرية",
      asr_badge_cohere: "Cohere 2.0 • WAV HQ",
      asr_badge_groq: "Groq Backup",
      asr_quota_label: "المتبقي هذا الشهر (Cohere)",
      asr_quota_used_of: (used, lim) => `المستخدم: ${used} / ${lim}`,
      asr_quota_of: (rem, lim) => `${rem} / ${lim} طلب`,
      asr_quota_est: (dur) => `≈ ${dur} فيديو (WAV 16kHz)`,
      asr_quota_rpm: (used, lim) => `السرعة الحالية: ${used}/${lim} طلب/دقيقة`,
      asr_quota_auto_note: "عداد حقيقي غير قابل لإعادة الضبط — يتجدد تلقائياً بداية كل شهر ميلادي (UTC).",
      asr_quota_dash_link: "فتح لوحة Cohere",
      seg_retranslate_it_title: "إعادة ترجمة هذه الجملة إلى الإيطالية (عربي → إيطالي)",
      seg_retranslating_it: "جاري تحديث الإيطالية…",
      seg_retranslate_err: "فشل التحديث — اضغط ↻ للمحاولة",
      seg_reset_title: "استعادة هذا المقطع إلى النص الأصلي",
      seg_reset_done: "تمت استعادة هذا المقطع إلى النص الأصلي.",
      steps_aria: "خطوات المشروع",
      s6_presets_title: "مكتبة موسيقى هادئة (بدون حقوق ملكية — CC0)",
      s6_custom_title: "ملفاتك الصوتية الخاصة",
      s6_none_opt: "بدون موسيقى",
      s6_vol_hint: "افتراضياً هادئ جداً (8%) حتى تبقى الكلمات واضحة دائماً.",
      s6_preview_btn: "استمع للمقطع",
      s6_pause_btn: "إيقاف المعاينة",
      s6_sync_hint: "شغّل الفيديو بجانبك لسماع الموسيقى مدمجة مع الصوت مباشرة.",
      s6_badge_cc0: "CC0 مجاني",
      s6_mood_piano: "بيانو",
      s6_mood_contemplative: "تأملي",
      s6_mood_warm_piano: "بيانو دافئ",
      s6_mood_deep_piano: "هادئ عميق",
      s6_mood_gentle_piano: "ناعم",
      s6_mood_hopeful_piano: "مشرق هادئ",
      s6_mood_intimate_piano: "سكون",
      s6_mood_strings: "وتريات",
      s6_mood_sacred: "روحي",
      s6_mood_acoustic: "أوتار هادئة",
      s6_mood_cello: "تشيللو",
      s6_search_ph: "ابحث باسم المقطوعة أو النمط…",
      s6_no_match: "لا توجد مقطوعة مطابقة للبحث.",
      font_group_ar: "الخطوط العربية (8 خطوط مختلفة)",
      font_group_it: "الخطوط الإيطالية واللاتينية (8 خطوط مختلفة)",
      font_group_custom: "خطوطك المضافة",
      font_kind_clean: "عادي واضح",
      font_kind_calligraphic: "خطاط",
      font_kind_artistic: "فني",
      font_kind_kufi: "كوفي",
      font_kind_handwritten: "خط يد",
      font_kind_display: "عريض مميز",
      font_kind_script: "مائل انسيابي",
      font_kind_serif: "كلاسيكي أنيق",
      font_kind_classic: "ملكي",
      font_sample_ar: "سلام ومحبة",
      font_sample_it: "Parole di luce",
      asr_engine_section: "محرك التفريغ النشط",
      asr_opt_cohere_title: "Cohere 2.0 (الرئيسي)",
      asr_opt_cohere_sub: "صوت WAV 16 kHz غير مضغوط • أدق تفريغ للعربية",
      asr_opt_cohere_tag: "WAV HQ",
      asr_opt_groq_title: "Groq (للطوارئ فقط)",
      asr_opt_groq_sub: "بديل يدوي فقط (whisper-large-v3) • لا يعمل تلقائياً أبداً",
      asr_opt_groq_tag: "احتياطي",
      asr_opt_not_configured: "غير مُعدّ",
      asr_lock_note: "قفل حماية مُفعّل: لن يتم التحويل إلى Groq تلقائياً أبداً عند أي خطأ.",
      asr_pacing_wait: (s) => `انتظار تلقائي لحد Cohere (${s} ث)…`,
      asr_retry_wait: (s, a, max) => `إعادة المحاولة مع Cohere بعد ${s} ث (${a}/${max})…`,
      asr_quota_exhausted_msg: "انتهت حصة Cohere الشهرية المجانية (1,000 طلب/شهر). لم يتم التحويل تلقائياً إلى Groq. يمكنك التبديل يدوياً إلى Groq الاحتياطي إذا أردت المتابعة الآن.",
      asr_switch_groq_btn: "التبديل إلى Groq (احتياطي)",
      asr_switched_cohere: "تم اختيار Cohere 2.0 (WAV HQ) كمحرك تفريغ رئيسي.",
      asr_switched_groq: "تم التبديل يدوياً إلى Groq Backup (whisper-large-v3).",
      s6_logo_title: "هل تريد إضافة شعارك (اللوجو)؟",
      s6_logo_sub: "احفظ شعارك مرة واحدة على الموقع وسيبقى جاهزاً للمشاريع القادمة مع معاينة مباشرة فوق الفيديو.",
      s6_logo_no: "لا، بدون شعار",
      s6_logo_no_sub: "فيديو نظيف بدون علامة مائية",
      s6_logo_yes: "نعم، أضف شعاري",
      s6_logo_yes_sub: "شعار ثابت يُدمج فعلياً في الفيديو",
      s6_logo_upload_title: "ارفع ملف الشعار",
      s6_logo_upload_sub: "PNG شفاف، WebP، SVG أو JPG — يُحفظ تلقائياً على الموقع",
      s6_logo_upload_btn: "اختيار ملف الشعار",
      s6_logo_saved_badge: "محفوظ على الموقع",
      s6_logo_change: "تغيير الشعار",
      s6_logo_remove: "حذف الشعار المحفوظ",
      s6_logo_pos_label: "مكان الشعار على الفيديو",
      s6_logo_pos_tl: "أعلى اليسار",
      s6_logo_pos_tr: "أعلى اليمين",
      s6_logo_pos_bl: "أسفل اليسار",
      s6_logo_pos_br: "أسفل اليمين",
      s6_logo_size_label: "حجم الشعار",
      s6_logo_opacity_label: "الشفافية",
      s6_logo_margin_label: "المسافة من الحواف",
      s6_logo_safezone_warn: "تنبيه: في الفيديوهات العمودية 9:16 قد تغطي أزرار YouTube Shorts أو TikTok الزوايا السفلية.",
      toast_logo_saved: "تم حفظ شعارك! سيبقى جاهزاً تلقائياً للمشاريع القادمة.",
      toast_logo_removed: "تم حذف الشعار المحفوظ.",
      toast_logo_invalid: "اختر صورة صالحة (PNG أو WebP أو SVG أو JPG بحجم أقل من 5 MB).",
      ed_count_segs: (vis, tot) => `عرض ${vis} من ${tot} جملة`,
      ed_mod_count: (n) => `${n} معدّلة`,
      ed_filter_all: "الكل",
      ed_filter_mod: "المعدّلة فقط",
      ed_fr_toggle: "بحث واستبدال",
      ed_fr_find_ph: "ابحث عن كلمة (عربي أو إيطالي)…",
      ed_fr_replace_ph: "استبدلها بـ…",
      ed_fr_scope_both: "عربي + إيطالي",
      ed_fr_scope_ar: "عربي فقط",
      ed_fr_scope_it: "إيطالي فقط",
      ed_fr_btn: "استبدال الكل",
      ed_fr_matches: (n) => `${n} مطابقة`,
      ed_fr_done: (n) => `تم استبدال ${n} موضع بنجاح.`,
      ed_fr_none: "لا توجد مطابقات للاستبدال.",
      player_speed_lbl: "السرعة",
      player_capture_cover: "حفظ الغلاف HD",
      toast_cover_saved: "تم حفظ صورة الغلاف بدقة عالية!",
      s8_summary_title: "ملخص المشروع قبل التصدير",
      s8_edit_step: "تعديل",
      s8_lbl_logo: "الشعار (اللوجو)",
      s8_logo_active: (pos, sz) => `${pos} · ${sz}%`,
      s8_sub_exports_title: "تحميل ملفات الترجمة والنص فوراً",
      s8_dl_srt_both: "SRT مزدوج",
      s8_dl_srt_ar: "SRT عربي",
      s8_dl_srt_it: "SRT إيطالي",
      s8_dl_vtt: "VTT",
      s8_dl_txt: "TXT نص",
      toast_sub_downloaded: (fn) => `تم تحميل ${fn}`,
      tags_chars_of: (n) => `${n} / 500 حرف`,
      tags_add_ph: "أضف وسماً جديداً واضغط Enter…",
      tags_add_btn: "إضافة",
      tags_copy_all: "نسخ جميع الوسوم",
      tags_limit_reached: "وصلت للحد الأقصى 500 حرف للوسوم.",
      tags_empty: "لا توجد وسوم بعد — أضف وسماً من الحقل أدناه.",
      old_renders_title: "تحميل الفيديوهات المُصدّرة سابقاً",
      old_renders_sub: "فيديوهاتك الجاهزة المحفوظة للمعاينة أو التحميل الفوري.",
      old_renders_empty_title: "لا توجد فيديوهات مُصدّرة بعد",
      old_renders_empty_sub: "عند تصدير أول فيديو، سيظهر هنا تلقائياً لتحميله في أي وقت.",
      old_renders_dl_mp4: "تحميل MP4",
      old_renders_preview: "معاينة",
      old_renders_close_prev: "إغلاق",
      old_renders_count: (n) => `${n} فيديو`,
      old_renders_unnamed: "مشروع ClipFlow",
      login_wrong_remaining: (rem, max) => `كلمة المرور غير صحيحة — متبقي ${rem} محاولة من ${max}.`,
      login_locked_msg: (mmss) => `تم حظر تسجيل الدخول مؤقتاً بعد 20 محاولة خاطئة. أعد المحاولة بعد ${mmss}.`,
      login_locked_btn: (mmss) => `مغلق (${mmss})`,
      s6_logo_pos_custom: "موضع حر",
      s6_logo_drag_hint: "اسحب الشعار مباشرة فوق معاينة الفيديو وضعه في أي مكان — يُحفظ موقعه وحجمه تلقائياً للمرات القادمة.",
      offline_assets_title: "تسريع التطبيق والعمل بدون إنترنت",
      offline_assets_sub: "احفظ الـ 22 مقطوعة موسيقية والـ 27 خطاً والملفات الأساسية محلياً لفتح فوري.",
      offline_assets_btn: "تحميل الموارد محلياً / تسريع التطبيق",
      offline_assets_refresh: "تحديث الموارد",
      offline_assets_ready: (n) => `الموارد جاهزة محلياً (${n} ملف)`,
      offline_assets_progress: (done, tot) => `جاري التحميل (${done} / ${tot})…`,
      offline_assets_done: (n) => `تم حفظ ${n} ملف محلياً بنجاح!`,
      offline_assets_err: "تعذر حفظ بعض الموارد محلياً.",
      meta_bg_generating: "جاري توليد العنوان والوسوم بالذكاء الاصطناعي في الخلفية…",
      meta_regen_btn: "توليد العنوان والوسوم بالذكاء الاصطناعي",
      meta_regen_busy: "جاري التوليد…",
      meta_regen_done: "تم تحديث العنوان والوصف والوسوم بنجاح!",
      meta_regen_err: "تعذر توليد الوسوم الآن — يمكنك المحاولة مجدداً.",
    },
    it: {
      dir: "ltr",
      app_title: "ClipFlow — Video e Sottotitoli",
      boot_loading: "Caricamento in corso…",
      where_home: "I tuoi video",
      where_new: "Nuovo video",
      step_of: (x) => `Passo ${x} di 8`,
      btn_back: "← Indietro",
      btn_next: "Avanti →",
      btn_new_video: "+ Nuovo video",
      home_title: "I tuoi video",
      home_sub: "Apri un progetto già iniziato oppure preparane uno nuovo.",
      home_loading: "Carico i tuoi video…",
      home_empty_title: "Nessun video ancora",
      home_empty_sub: "Inizia dal tuo primo video: ti guido passo dopo passo.",
      home_no_media: "Nessun video caricato",
      home_updated: (d) => `Aggiornato il ${d}`,
      home_ready_1: "1 video pronto",
      home_ready_n: (n) => `${n} video pronti`,
      home_in_progress: "In preparazione",
      btn_delete: "Elimina",
      btn_open: "Apri",
      btn_rename: "Rinomina",
      btn_download: "Scarica",
      btn_watch: "Guarda",
      btn_cancel: "Annulla",
      btn_save: "Salva ora",
      btn_copy: "Copia",
      btn_open_folder: "Apri cartella",
      btn_open_renders_folder: "Apri cartella video",
      toast_folder_opened: "Cartella aperta!",
      toast_saved_in_folder: "Video salvato nella cartella del progetto!",
      s7_br_saving: "Salvataggio nella cartella progetto…",
      confirm_delete_project: (n) => `Vuoi eliminare definitivamente "${n}" e tutti i suoi file?`,
      confirm_delete_render: "Vuoi eliminare questo video pronto?",
      prompt_rename: "Nuovo nome del progetto:",
      prompt_preset: "Dai un nome a questo stile (es. Viola grande):",
      toast_deleted: "Eliminato.",
      toast_copied: "Copiato!",
      toast_saved: "Modifiche salvate!",
      toast_video_uploaded: "Video caricato! La trascrizione è già partita in background.",
      toast_music_ready: "Musica pronta!",
      toast_font_added: (f) => `Font «${f}» aggiunto!`,
      toast_preset_saved: (n) => `Stile «${n}» salvato!`,
      toast_render_done: "Video pronto per il download!",
      toast_render_cancelled: "Creazione video annullata.",
      toast_browser_fallback: "Formato non compatibile col browser: passo automaticamente al server FFmpeg.",
      toast_short_found: "Short trovato e selezionato!",
      toast_no_more_shorts: "Non ci sono altri pezzi liberi di questa durata.",
      toast_write_name_first: "Scrivi prima il nome del progetto.",
      toast_pick_video_first: "Carica prima un video per continuare.",
      toast_pick_short_first: "Scegli uno Short o clicca «Trova uno Short nuovo».",
      toast_trim_invalid: "Controlla i secondi di inizio e fine.",
      toast_only_mp4_mov: "Puoi caricare solo file video MP4 o MOV.",
      toast_unsupported_video_format: "Formato video non supportato. Formati ammessi: MP4, MOV, M4V, MKV, WebM, AVI, WMV, FLV, MTS, TS, MXF, MPG, 3GP.",
      toast_paste_manual: "Incolla il link con tasto destro → Incolla.",
      toast_paste_link_first: "Incolla prima un link YouTube.",
      toast_pc_download_started: "Download sul PC avviato!",
      toast_saved_to_music: "Brano salvato nella libreria musica!",
      toast_template_updated: (n) => `Template «${n}» aggiornato!`,
      toast_template_default: (n) => `«${n}» impostato come predefinito!`,
      toast_template_name_req: "Scrivi prima un nome per il template.",

      yt_label: "Scarica YouTube",
      yt_placeholder: "Link YouTube...",
      yt_paste: "Incolla",
      yt_go: "Scarica",
      yt_pc_mp4: "MP4 sul PC",
      yt_pc_mp3: "MP3 sul PC",
      yt_project: "Nel progetto",
      yt_music: "Come musica",
      yt_starting: "Avvio…",
      yt_done: "Pronto!",
      yt_dl_again: "Scarica ancora",
      yt_save_music: "+ Salva nella musica",

      bg_extracting: (p) => `Estrazione audio ${p}%`,
      bg_transcribing: (p) => `Trascrizione ${p}%`,
      bg_transcribed: "Trascrizione pronta ✓",
      bg_translating: (p) => `Traduzione ${p}%`,
      bg_approving: "Ultimi ritocchi…",
      bg_ready: "Testi pronti ✓",
      bg_error: "Errore nei testi",

      hub_back: "← Tutti i video",
      hub_create_more: "+ Crea un altro video / Short",
      hub_renders_title: "Video già creati",
      hub_renders_empty: "Non hai ancora creato nessun video finale qui.",
      hub_settings_title: "Impostazioni salvate",
      hub_shorts_title: "Short trovati",
      hub_shorts_empty: "Nessuno Short salvato in questo progetto.",
      hub_show_social: "Mostra testi",
      hub_social_title: "Testi pronti da incollare",
      lbl_type: "Tipo",
      lbl_format: "Formato",
      lbl_lang: "Lingua scritte",
      lbl_style: "Stile scritte",
      lbl_title_top: "Titolo in cima",
      lbl_music: "Musica",
      lbl_bgfill: "Sfondo 16:9",
      hub_badge_browser: "Browser",
      hub_badge_server: "Server",
      lbl_none: "Nessuno",
      lbl_active: "Attiva",
      mode_full: "Video intero",
      mode_short: "Short breve",
      mode_trim: "Taglio manuale",
      fmt_vertical: "Verticale (Reels / TikTok / Shorts)",
      fmt_horizontal: "Orizzontale (YouTube)",
      crop_left: "Sinistra",
      crop_center: "Centro",
      crop_right: "Destra",

      s1_title: "1. Dai un nome al progetto e carica il video",
      s1_sub: "Scrivi prima il nome del progetto, poi scegli il video dal PC o scaricalo da YouTube in alto.",
      s1_name_label: "Nome del progetto / video",
      s1_name_ph: "Es. Ricetta di oggi",
      s1_name_hint: "Scrivi prima il nome del progetto per attivare il caricamento del video.",
      s1_drop_title: "Scegli un video dal computer",
      s1_drop_sub: "Oppure trascina qui il file MP4 o MOV",
      s1_drop_sub_web: "MP4, MOV, M4V, MKV, WebM, AVI, MXF, MTS… — trascina qui il video",
      s1_change_video: "Cambia video",
      s1_other_videos: "Altri video in questo progetto",
      s1_duration: (d) => `Durata: ${d}`,
      s1_uploading: (a, b) => `Caricamento: ${a} di ${b}`,
      s1_checking: "Controllo il video…",

      s2_title: "2. Vuoi tenere tutto il video o creare uno Short?",
      s2_sub: "Puoi sempre creare sia uno Short sia il video intero dallo stesso file.",
      s2_full_title: "Video intero",
      s2_full_sub: "Tiene tutto il video dall'inizio alla fine",
      s2_short_title: "Crea uno Short (AI)",
      s2_short_sub: "Trova da solo il momento migliore senza ripetizioni",
      s2_manual_link: "Oppure taglia inizio e fine a mano",
      s2_manual_active: "Taglio manuale attivo",
      s2_start_sec: "Inizia al secondo",
      s2_end_sec: "Finisci al secondo",
      s2_short_dur_q: "Quanto deve durare lo Short?",
      s2_topic_label: "Argomento preferito (facoltativo)",
      s2_topic_ph: "Es. il consiglio più importante",
      s2_find_short: "Trova uno Short nuovo",
      s2_shorts_list: "Short trovati",
      s2_shorts_empty: "Nessuno Short ancora: clicca il pulsante sopra per cercarne uno.",
      s2_use_short: "Usa questo",
      s2_selected: "Selezionato ✓",
      s2_searching: "Cerco il momento migliore…",
      s2_listening: "Sto ascoltando il video…",

      s3_title: "3. Vuoi tradurre il video?",
      s3_sub: "Se scegli solo la lingua originale passi subito avanti senza nessuna attesa.",
      s3_no_title: "No, tieni solo la lingua originale",
      s3_no_sub: "Mostra solo le parole parlate in arabo",
      s3_no_badge: "Istantaneo — 0s",
      s3_yes_title: "Sì, traduci il video",
      s3_yes_sub: "Traduzione veloce in italiano + arabo pulito",
      s3_layout_title: "Come vuoi mostrare le lingue sul video?",
      s3_both_it_top: "Italiano + Arabo (IT sopra)",
      s3_both_ar_top: "Arabo + Italiano (AR sopra)",
      s3_it_only_opt: "Solo Italiano",
      s3_both_title: "Italiano + Arabo",
      s3_ar_title: "Solo Arabo",
      s3_it_title: "Solo Italiano",
      s3_tr_status_busy: (p) => `Trascrizione in corso in sottofondo (${p}%) — puoi scegliere e proseguire subito.`,
      s3_tr_status_done: "Trascrizione pronta ✓",

      player_clip_badge: "Clip attiva",
      player_play: "Riproduci",
      player_pause: "Pausa",

      s4_title: "4. Stile sottotitoli & Modifica testi",
      s4_sub: "Scegli font e colori guardando le anteprime — ogni clic aggiorna il video all'istante.",
      s4_wait_title: "Sto preparando i testi del video…",
      s4_wait_sub: "Appena finisce, l'anteprima dal vivo si apre da sola.",
      s4_retry: "Riprova",
      s4_mode_style: "Stile",
      s4_mode_texts: "Modifica Testi",
      s4_sec_presets: "Stili pronti",
      s4_sec_font: "Carattere (Font)",
      s4_sec_text: "Grandezza, parole e posizione",
      s4_sec_look: "Sfondo e Colori",
      s4_save_style: "+ Salva stile",
      s4_font_label: "Carattere (Font)",
      s4_font_sample: "أهلاً • Ciao",
      s4_upload_font: "+ Carica un nuovo font (.ttf / .otf / .woff2)",
      s4_size_label: "Grandezza testo",
      s4_size_sm: "Piccolo",
      s4_size_md: "Medio",
      s4_size_lg: "Grande 100",
      s4_size_xl: "Extra",
      s4_size_it: "Grandezza Italiano",
      s4_words_label: "Parole sullo schermo",
      s4_words_n: (n) => `${n}`,
      s4_words_all: "Frase intera",
      s4_pos_label: "Posizione verticale",
      s4_pos_low: "Basso",
      s4_pos_mid: "Centro",
      s4_pos_high: "Alto",
      s4_bg_label: "Stile sfondo / box",
      s4_bg_none: "Testo libero",
      s4_bg_word: "Pillola parola",
      s4_bg_line: "Barra riga",
      s4_bg_both: "Barra + Parola",
      s4_box_color: "Colore sfondo",
      s4_highlight_color: "Colore evidenziazione",
      s4_line_color: "Colore barra riga",
      s4_text_color: "Colore testo",
      s4_opacity: "Opacità sfondo",
      s4_roundness: "Arrotondamento",
      s4_bold: "Grassetto",
      s4_strip_punct: "Rimuovi punteggiatura",
      s4_outline_w: "Bordo lettere",
      s4_outline_c: "Colore bordo",
      s4_shadow: "Ombra",
      s4_pad_x: "Spazio laterale",
      s4_pad_y: "Spazio verticale",
      s4_title_size_label: "Grandezza Titolo Fisso",
      s4_tpl_title: "Template di stile salvati",
      s4_tpl_ph: "Nome nuovo template (es. Viola grande)...",
      s4_tpl_save_new: "Salva nuovo",
      s4_tpl_update: "Aggiorna selezionato",
      s4_tpl_set_default: "Imposta predefinito",
      s4_tpl_default_badge: "Predefinito",
      s4_tpl_empty: "Salva qui i tuoi stili preferiti per riapplicarli in 1 clic su qualsiasi video.",
      s4_ov_label: "Anteprima player",
      s4_ov_none: "Nessuno",
      s4_ov_yt: "YouTube Shorts",
      s4_ov_tt: "TikTok",
      s4_ov_channel_ph: "Nome canale",
      s4_ov_yt_sub: "Iscriviti",
      s4_ov_tt_following: "Seguiti",
      s4_ov_tt_foryou: "Per te",
      s4_ov_tt_more: "... altro",
      s4_ov_sound_prefix: "Suono originale -",
      s4_ov_yt_limit: (n) => `Titolo Shorts: ${n} / 100`,
      s4_ov_tt_limit: (n) => `Descrizione TikTok: ${n} / 2200`,
      s4_ov_tt_trunc_note: "Troncato visivamente con «... altro»",
      s4_verify_ffmpeg: "Verifica frame FFmpeg",
      s4_back_live: "Torna all'anteprima live",
      s4_verifying: "Genero immagine di verifica…",

      s4_editor_search: "Cerca una parola nel video...",
      s4_editor_saved: "Salvato ✓",
      s4_editor_saving: "Salvataggio…",
      s4_editor_dirty: "Modifiche non salvate",
      s4_editor_empty: "Nessuna frase trovata per questa ricerca.",
      s4_lbl_ar: "Arabo",
      s4_lbl_it: "Italiano",
      s4_play_seg: "Ascolta subito questa frase",
      s4_stop_seg: "Ferma ascolto",
      s4_jump_hint: "Premi ▶ per riprodurre subito video e audio originali da questa frase, oppure clicca una card per saltarci.",

      p_reels_box: "Reels Box",
      p_reels_box_n: "Pillola viola dietro la parola",
      p_reels_yellow: "Reels Giallo",
      p_reels_yellow_n: "Parola attiva in giallo",
      p_single_word: "Parola Singola",
      p_single_word_n: "Una parola grande alla volta",
      p_classic: "Classico",
      p_classic_n: "Frase intera su fascia scura",
      p_compact: "Compatto",
      p_compact_n: "Scritte piccole e discrete",

      s5_title: "5. Vuoi un titolo fisso in cima al video?",
      s5_sub: "Appare all'inizio del video per attirare l'attenzione.",
      s5_no: "No, niente titolo",
      s5_no_sub: "Solo sottotitoli in basso",
      s5_yes: "Sì, aggiungi un titolo",
      s5_yes_sub: "Una frase chiara in alto",
      s5_input_label: "Scrivi il titolo",
      s5_input_ph: "Es. Senti queste parole...",
      s5_format_label: "Scegli il formato",
      s5_dur_label: "Per quanto tempo resta visibile?",
      s5_dur_all: "Tutto il video",
      s5_top_margin: "Distanza dall'alto",
      tp_top_banner: "Banner Bianco",
      tp_reels_pill: "Pill Viola",
      tp_yellow_impact: "Giallo Impatto",
      tp_dark_glass: "Glass Scuro",
      tp_minimal_bold: "Minimal",

      s6_title: "6. Vuoi una musica leggera di sottofondo?",
      s6_sub: "Si abbassa automaticamente mentre parli così la voce resta chiara.",
      s6_no: "No, lascia solo la voce",
      s6_no_sub: "Nessuna musica",
      s6_yes: "Sì, aggiungi una musica",
      s6_yes_sub: "Volume regolato sulla voce",
      s6_choose: "Scegli un brano",
      s6_empty: "Nessuna musica ancora: carica un file o scaricala da YouTube in alto.",
      s6_upload: "Carica file audio (MP3 / WAV)",
      s6_yt_tip: "Puoi anche scaricare un brano da YouTube dalla barra in alto scegliendo «Come musica».",
      s6_vol_label: "Volume musica",
      s6_vol_low: "Bassa",
      s6_vol_med: "Media",
      s6_vol_high: "Alta",
      s6_duck_note: "La musica si abbassa automaticamente mentre parli.",
      s6_test_mix: "Ascolta 12 secondi di prova",
      s6_play: "▶ Ascolta",
      s6_stop: "■ Ferma",

      s7_title: "7. Dove pubblicherai questo video?",
      s7_sub: "Controlla l'inquadratura dal vivo e crea il video finale.",
      s7_vert: "Verticale",
      s7_vert_sub: "Instagram Reels · TikTok · Shorts",
      s7_horiz: "Orizzontale",
      s7_horiz_sub: "YouTube · Facebook · TV",
      s7_crop_label: "Inquadratura",
      s7_pan_label: "Posizione orizzontale",
      s7_bgfill_label: "Sfondo laterale (16:9)",
      s7_fill_blur: "Sfondo sfocato",
      s7_fill_blur_sub: "Riempie i lati in modo elegante",
      s7_fill_black: "Bande nere",
      s7_fill_black_sub: "Classiche bande nere laterali",
      s7_hq_sub: "Risoluzione nativa senza compressione • Audio originale",
      s7_est_size: (mb) => `~${mb} MB`,
      s7_engine_label: "Motore di esportazione",
      s7_eng_browser: "Rendering nel Browser (Veloce)",
      s7_eng_browser_sub: "Elaborazione locale sul tuo PC",
      s7_eng_browser_badge: "Veloce GPU",
      s7_eng_server: "Rendering su Server (FFmpeg)",
      s7_eng_server_sub: "Salva anche nello storico del progetto",
      s7_br_loading: "Lettura video sorgente…",
      s7_br_audio: "Preparazione audio…",
      s7_br_frames: (a, b) => `Rendering frame ${a}/${b}…`,
      s7_br_muxing: "Creazione MP4…",
      s7_create: "Crea il mio video",
      s7_creating: "Sto creando il tuo video…",
      s7_starting: "Preparazione in corso…",
      s7_ready_badge: "✓ Video pronto!",
      s7_download_mp4: "Scarica Video MP4",
      s7_another_short: "Crea un altro Short da questo video",
      s7_back_home: "Torna ai tuoi video",

      soc_title: "Titolo",
      soc_desc: "Descrizione e #Hashtag (AR + IT)",
      soc_tags: "YouTube Tags (AR + IT)",
      soc_copy_title: "Copia Titolo",
      soc_copy_desc: "Copia Descrizione + #Hashtag",
      soc_copy_tags: "Copia YouTube Tags",
      soc_copy_all: "Copia Tutto",
      theme_to_dark: "Tema scuro",
      theme_to_light: "Tema chiaro",
      s7_hq_badge: "Alta Qualità • 1080p",
      rem_time: (d) => `Circa ${d} rimasti`,
      sec_short: "sec",
      min_short: "min",
      hr_short: "h",

      login_title: "Accedi a ClipFlow",
      login_sub: "Inserisci username e password per continuare.",
      login_user_label: "Username",
      login_user_ph: "Inserisci username",
      login_pass_label: "Password",
      login_pass_ph: "Inserisci password",
      login_submit: "Accedi",
      login_checking: "Verifica in corso…",
      login_show_pass: "Mostra password",
      login_hide_pass: "Nascondi password",
      login_logout: "Esci",
      login_logged_out: "Sessione chiusa.",

      sp_preview: "Anteprima",
      sp_close: "Chiudi anteprima",
      sp_loop: "Loop",
      sp_mute: "Muto",
      sp_unmute: "Audio",
      sp_no_video: "Riseleziona il file video originale per l'anteprima.",
      font_cat_bilingual: "AR + IT",
      font_cat_arabic: "Arabo",
      font_cat_latin: "Latino",

      web_ws_pick_title: "Scegli la cartella sul tuo PC",
      web_ws_pick_sub: "I tuoi progetti e i video pronti vengono salvati direttamente sul tuo PC in una cartella ordinata, senza salvare file su alcun server.",
      web_ws_pick_btn: "Scegli la cartella",
      web_ws_reopen_title: (name) => `Riconnetti cartella «${name || "ClipFlow"}»`,
      web_ws_reopen_sub: "La tua cartella è già salvata. Clicca qui per riaprirla in 1 clic e riprendere esattamente da dove eri.",
      web_ws_reopen_btn: (name) => `Riconnetti cartella ${name || "ClipFlow"}`,
      web_ws_change_btn: "Cambia cartella",
      web_ws_ready: (name) => `Cartella: ${name}`,
      web_ws_pick_first: "Scegli prima la cartella sul tuo PC.",
      web_reselect_video: "Riseleziona il file video originale dal PC",
      web_reselect_video_sub: "Testi e impostazioni sono già salvati. Riseleziona il video originale per anteprima ed export.",
      web_tr_extracting: (p) => `Estrazione audio (${p}%)…`,
      web_tr_chunk: (i, n) => `Trascrizione parte ${i}/${n}…`,
      web_tl_batch: (done, tot) => `Traduzione (${done}/${tot})…`,
      web_mix_note: "La musica verrà mixata automaticamente con riduzione durante la voce quando crei il video finale.",
      web_render_stream_saved: (fn) => `Video salvato direttamente in «2 - Video Pronti»: ${fn}`,
      web_render_dl_ready: "Video pronto: download avviato sul tuo PC!",
      web_short_analyzing: "Analisi AI del momento migliore…",
      web_no_browser_export: "Il browser attuale non supporta l'export video diretto (WebCodecs). Usa Chrome o Edge desktop.",
      web_wasm_preparing: (p) => `Conversione compatibile del video (${p}%)…`,
      web_wasm_transcode_notice: "Questo formato richiede ricodifica H.264 nel browser (può richiedere qualche minuto)…",
      web_wasm_ready_remux: "Video convertito rapidamente in MP4 compatibile senza perdita di qualità!",
      web_wasm_ready_transcode: "Video convertito in MP4 compatibile!",

      asr_widget_title: "Motore Trascrizione & Quota Mensile",
      asr_badge_cohere: "Cohere 2.0 • WAV HQ",
      asr_badge_groq: "Groq Backup",
      asr_quota_label: "Richieste rimanenti (mese)",
      asr_quota_used_of: (used, lim) => `Usate: ${used} / ${lim}`,
      asr_quota_of: (rem, lim) => `${rem} / ${lim} req`,
      asr_quota_est: (dur) => `≈ ${dur} di video (WAV 16kHz)`,
      asr_quota_rpm: (used, lim) => `Finestra live: ${used}/${lim} req/min`,
      asr_quota_auto_note: "Contatore fedele non resettabile — si azzera automaticamente al cambio mese (UTC).",
      asr_quota_dash_link: "Apri dashboard Cohere",
      seg_retranslate_it_title: "Ri-traduci questa frase in italiano (AR → IT)",
      seg_retranslating_it: "Aggiornamento italiano…",
      seg_retranslate_err: "Errore — premi ↻ per riprovare",
      seg_reset_title: "Ripristina questo riquadro all'originale",
      seg_reset_done: "Riquadro ripristinato al testo originale.",
      steps_aria: "Passaggi guidati",
      s6_presets_title: "Libreria musica rilassante (100% No-Copyright CC0)",
      s6_custom_title: "I tuoi file audio caricati",
      s6_none_opt: "Nessuna musica",
      s6_vol_hint: "Predefinito leggerissimo (8%) così la voce resta sempre in primo piano.",
      s6_preview_btn: "Ascolta anteprima",
      s6_pause_btn: "Ferma anteprima",
      s6_sync_hint: "Premi Play sul video a fianco per sentire la musica sincronizzata live.",
      s6_badge_cc0: "CC0 Free",
      s6_mood_piano: "Piano",
      s6_mood_contemplative: "Contemplativo",
      s6_mood_warm_piano: "Piano caldo",
      s6_mood_deep_piano: "Profondo",
      s6_mood_gentle_piano: "Delicato",
      s6_mood_hopeful_piano: "Luminoso",
      s6_mood_intimate_piano: "Intimo",
      s6_mood_strings: "Archi",
      s6_mood_sacred: "Spirituale",
      s6_mood_acoustic: "Acustica",
      s6_mood_cello: "Violoncello",
      s6_search_ph: "Cerca brano o stile…",
      s6_no_match: "Nessun brano corrisponde alla ricerca.",
      font_group_ar: "Font Arabi (8 stili distinti)",
      font_group_it: "Font Italiani / Latini (8 stili distinti)",
      font_group_custom: "I tuoi font caricati",
      font_kind_clean: "Pulito",
      font_kind_calligraphic: "Calligrafico",
      font_kind_artistic: "Artistico",
      font_kind_kufi: "Kufi",
      font_kind_handwritten: "Manoscritto",
      font_kind_display: "Display",
      font_kind_script: "Corsivo",
      font_kind_serif: "Elegante",
      font_kind_classic: "Classico",
      font_sample_ar: "سلام ومحبة",
      font_sample_it: "Parole di luce",
      asr_engine_section: "Motore di trascrizione",
      asr_opt_cohere_title: "Cohere 2.0 (Principale)",
      asr_opt_cohere_sub: "Audio WAV 16 kHz non compresso • massima qualità",
      asr_opt_cohere_tag: "WAV HQ",
      asr_opt_groq_title: "Groq (Solo emergenza)",
      asr_opt_groq_sub: "Backup manuale (whisper-large-v3) • mai automatico",
      asr_opt_groq_tag: "Backup",
      asr_opt_not_configured: "Non configurato",
      asr_lock_note: "Blocco anti-Groq attivo: nessun fallback silenzioso verso Groq in caso di errore.",
      asr_pacing_wait: (s) => `Pausa limite Cohere (${s}s)…`,
      asr_retry_wait: (s, a, max) => `Nuovo tentativo Cohere tra ${s}s (${a}/${max})…`,
      asr_quota_exhausted_msg: "Quota mensile Cohere esaurita (1.000 richieste/mese). Nessun passaggio automatico a Groq: clicca qui sotto solo se desideri usare Groq come backup manuale.",
      asr_switch_groq_btn: "Passa a Groq (backup)",
      asr_switched_cohere: "Motore impostato su Cohere 2.0 (WAV HQ).",
      asr_switched_groq: "Passato manualmente a Groq Backup (whisper-large-v3).",
      s6_logo_title: "Vuoi mettere il tuo logo?",
      s6_logo_sub: "Caricalo una sola volta: resta salvato sul sito per i progetti futuri, con anteprima live sopra il video.",
      s6_logo_no: "No, senza logo",
      s6_logo_no_sub: "Video pulito senza watermark",
      s6_logo_yes: "Sì, metti il mio logo",
      s6_logo_yes_sub: "Watermark persistente renderizzato nell'MP4",
      s6_logo_upload_title: "Carica il file del tuo logo",
      s6_logo_upload_sub: "PNG trasparente, WebP, SVG o JPG — salvato automaticamente sul sito",
      s6_logo_upload_btn: "Scegli file logo",
      s6_logo_saved_badge: "Salvato sul sito",
      s6_logo_change: "Cambia logo",
      s6_logo_remove: "Rimuovi logo salvato",
      s6_logo_pos_label: "Dove posizionare il logo",
      s6_logo_pos_tl: "In alto a sinistra",
      s6_logo_pos_tr: "In alto a destra",
      s6_logo_pos_bl: "In basso a sinistra",
      s6_logo_pos_br: "In basso a destra",
      s6_logo_size_label: "Grandezza logo",
      s6_logo_opacity_label: "Opacità",
      s6_logo_margin_label: "Margine dai bordi",
      s6_logo_safezone_warn: "Attenzione: in verticale 9:16 gli angoli in basso possono finire sotto i pulsanti di YouTube Shorts o TikTok.",
      toast_logo_saved: "Logo salvato! Sarà già pronto nei prossimi progetti.",
      toast_logo_removed: "Logo salvato rimosso.",
      toast_logo_invalid: "Scegli un'immagine valida (PNG, WebP, SVG o JPG sotto i 5 MB).",
      ed_count_segs: (vis, tot) => `${vis} di ${tot} segmenti`,
      ed_mod_count: (n) => `${n} modificati`,
      ed_filter_all: "Tutti",
      ed_filter_mod: "Solo modificati",
      ed_fr_toggle: "Trova e sostituisci",
      ed_fr_find_ph: "Trova testo (AR o IT)…",
      ed_fr_replace_ph: "Sostituisci con…",
      ed_fr_scope_both: "AR + IT",
      ed_fr_scope_ar: "Solo AR",
      ed_fr_scope_it: "Solo IT",
      ed_fr_btn: "Sostituisci tutti",
      ed_fr_matches: (n) => `${n} occorrenze`,
      ed_fr_done: (n) => `Sostituite ${n} occorrenze.`,
      ed_fr_none: "Nessuna occorrenza trovata.",
      player_speed_lbl: "Velocità",
      player_capture_cover: "Salva copertina HD",
      toast_cover_saved: "Copertina HD salvata!",
      s8_summary_title: "Riepilogo del progetto",
      s8_edit_step: "Modifica",
      s8_lbl_logo: "Logo / Watermark",
      s8_logo_active: (pos, sz) => `${pos} · ${sz}%`,
      s8_sub_exports_title: "Scarica sottotitoli e testo in 1 clic",
      s8_dl_srt_both: "SRT Bilingue",
      s8_dl_srt_ar: "SRT Arabo",
      s8_dl_srt_it: "SRT Italiano",
      s8_dl_vtt: "VTT",
      s8_dl_txt: "TXT Testo",
      toast_sub_downloaded: (fn) => `Scaricato ${fn}`,
      tags_chars_of: (n) => `${n} / 500 caratteri`,
      tags_add_ph: "Aggiungi tag e premi Invio…",
      tags_add_btn: "Aggiungi",
      tags_copy_all: "Copia tutti i tag",
      tags_limit_reached: "Limite massimo di 500 caratteri raggiunto.",
      tags_empty: "Nessun tag ancora — aggiungine uno qui sotto.",
      old_renders_title: "Scarica render vecchi",
      old_renders_sub: "I tuoi video esportati pronti per anteprima rapida o download immediato.",
      old_renders_empty_title: "Nessun render salvato ancora",
      old_renders_empty_sub: "Appena esporti un video apparirà qui, pronto da rivedere o scaricare in qualsiasi momento.",
      old_renders_dl_mp4: "Scarica MP4",
      old_renders_preview: "Anteprima",
      old_renders_close_prev: "Chiudi",
      old_renders_count: (n) => `${n} render`,
      old_renders_unnamed: "Progetto ClipFlow",
      login_wrong_remaining: (rem, max) => `Password errata — ${rem} tentativi rimasti su ${max}.`,
      login_locked_msg: (mmss) => `Accesso bloccato dopo 20 tentativi errati. Riprova tra ${mmss}.`,
      login_locked_btn: (mmss) => `Bloccato (${mmss})`,
      s6_logo_pos_custom: "Posizione libera",
      s6_logo_drag_hint: "Trascina il logo direttamente sull'anteprima video per posizionarlo dove vuoi — posizione e grandezza restano salvate per le prossime volte.",
      offline_assets_title: "Velocizza l'app (Risorse offline)",
      offline_assets_sub: "Scarica in locale le 22 musiche CC0, i 27 font e i moduli video per caricamenti istantanei.",
      offline_assets_btn: "Scarica risorse offline / Velocizza app",
      offline_assets_refresh: "Aggiorna cache",
      offline_assets_ready: (n) => `Risorse pronte offline (${n} file)`,
      offline_assets_progress: (done, tot) => `Download risorse (${done} / ${tot})…`,
      offline_assets_done: (n) => `${n} risorse salvate in locale! L'app ora è più veloce.`,
      offline_assets_err: "Impossibile scaricare alcune risorse offline.",
      meta_bg_generating: "Generazione titolo e tag AI in corso in background…",
      meta_regen_btn: "Rigenera metadati e tag",
      meta_regen_busy: "Rigenerazione in corso…",
      meta_regen_done: "Titolo, descrizione e tag aggiornati!",
      meta_regen_err: "Generazione metadati non riuscita — riprova tra poco.",
    },
    en: {
      dir: "ltr",
      app_title: "ClipFlow — Video & Subtitles Studio",
      boot_loading: "Loading your workspace…",
      where_home: "Your videos",
      where_new: "New video",
      step_of: (x) => `Step ${x} of 8`,
      btn_back: "← Back",
      btn_next: "Next →",
      btn_new_video: "+ New video",
      home_title: "Your videos",
      home_sub: "Open an existing project or create a new subtitled video step by step.",
      home_loading: "Loading your videos…",
      home_empty_title: "No videos yet",
      home_empty_sub: "Start your first video and we'll guide you step by step.",
      home_no_media: "No video uploaded yet",
      home_updated: (d) => `Updated ${d}`,
      home_ready_1: "1 video ready",
      home_ready_n: (n) => `${n} videos ready`,
      home_in_progress: "In progress",
      btn_delete: "Delete",
      btn_open: "Open",
      btn_rename: "Rename",
      btn_download: "Download",
      btn_watch: "Watch",
      btn_cancel: "Cancel",
      btn_save: "Save now",
      btn_copy: "Copy",
      btn_open_folder: "Open folder",
      btn_open_renders_folder: "Open renders folder",
      toast_folder_opened: "Folder opened!",
      toast_saved_in_folder: "Video saved into project folder!",
      s7_br_saving: "Saving to project folder…",
      confirm_delete_project: (n) => `Permanently delete "${n}" and all of its files?`,
      confirm_delete_render: "Delete this exported video?",
      prompt_rename: "New project name:",
      prompt_preset: "Name this style template (e.g. Big Purple):",
      toast_deleted: "Deleted.",
      toast_copied: "Copied!",
      toast_saved: "Changes saved!",
      toast_video_uploaded: "Video loaded! Transcription started automatically in the background.",
      toast_music_ready: "Music ready!",
      toast_font_added: (f) => `Font "${f}" added!`,
      toast_preset_saved: (n) => `Template "${n}" saved!`,
      toast_render_done: "Video ready to download!",
      toast_render_cancelled: "Video export cancelled.",
      toast_browser_fallback: "Codec requires server rendering — switching automatically to FFmpeg.",
      toast_short_found: "Short found and selected!",
      toast_no_more_shorts: "No more free segments available for this duration.",
      toast_write_name_first: "Enter a project name before selecting a video.",
      toast_pick_video_first: "Select a video first to continue.",
      toast_pick_short_first: "Pick a Short or click \"Find a new Short\".",
      toast_trim_invalid: "Check your start and end times.",
      toast_only_mp4_mov: "Only MP4 or MOV video files are supported.",
      toast_unsupported_video_format: "Unsupported video format. Supported: MP4, MOV, M4V, MKV, WebM, AVI, WMV, FLV, MTS, TS, MXF, MPG, 3GP.",
      toast_paste_manual: "Paste the link manually using right-click → Paste.",
      toast_paste_link_first: "Paste a YouTube link first.",
      toast_pc_download_started: "Download started on your PC!",
      toast_saved_to_music: "Track saved to your music library!",
      toast_template_updated: (n) => `Template "${n}" updated!`,
      toast_template_default: (n) => `"${n}" set as default template!`,
      toast_template_name_req: "Enter a template name first.",

      yt_label: "YouTube Download",
      yt_placeholder: "YouTube link...",
      yt_paste: "Paste",
      yt_go: "Download",
      yt_pc_mp4: "MP4 to PC",
      yt_pc_mp3: "MP3 to PC",
      yt_project: "To project",
      yt_music: "As music",
      yt_starting: "Starting…",
      yt_done: "Done!",
      yt_dl_again: "Download again",
      yt_save_music: "+ Save to music",

      bg_extracting: (p) => `Extracting audio ${p}%`,
      bg_transcribing: (p) => `Transcribing ${p}%`,
      bg_transcribed: "Transcript ready ✓",
      bg_translating: (p) => `Translating ${p}%`,
      bg_approving: "Finalizing…",
      bg_ready: "Texts ready ✓",
      bg_error: "Text preparation error",

      hub_back: "← All videos",
      hub_create_more: "+ Create another video / Short",
      hub_renders_title: "Exported videos",
      hub_renders_empty: "No exported videos in this project yet.",
      hub_settings_title: "Saved settings",
      hub_shorts_title: "Found Shorts",
      hub_shorts_empty: "No Shorts saved in this project yet.",
      hub_show_social: "Show texts",
      hub_social_title: "Ready-to-post copy & tags",
      lbl_type: "Mode",
      lbl_format: "Aspect ratio",
      lbl_lang: "Subtitle language",
      lbl_style: "Subtitle style",
      lbl_title_top: "Top title",
      lbl_music: "Music",
      lbl_bgfill: "16:9 background",
      hub_badge_browser: "Browser",
      hub_badge_server: "Server",
      lbl_none: "None",
      lbl_active: "Enabled",
      mode_full: "Full video",
      mode_short: "AI Short",
      mode_trim: "Manual trim",
      fmt_vertical: "Vertical (Reels / TikTok / Shorts)",
      fmt_horizontal: "Horizontal (YouTube)",
      crop_left: "Left",
      crop_center: "Center",
      crop_right: "Right",

      s1_title: "1. Name your project and choose a video",
      s1_sub: "Enter a clear project name first, then select your video file from your computer.",
      s1_name_label: "Project / video name",
      s1_name_ph: "e.g. Sunday Homily or Today's Video",
      s1_name_hint: "Enter a project name first to unlock video selection.",
      s1_drop_title: "Choose a video from your computer",
      s1_drop_sub: "Or drag and drop an MP4 or MOV file here",
      s1_drop_sub_web: "MP4, MOV, M4V, MKV, WebM, AVI, MXF, MTS… — drag and drop here",
      s1_change_video: "Change video",
      s1_other_videos: "Other videos in this project",
      s1_duration: (d) => `Duration: ${d}`,
      s1_uploading: (a, b) => `Uploading: ${a} of ${b}`,
      s1_checking: "Checking video…",

      s2_title: "2. Full video or AI Short?",
      s2_sub: "You can always export both Shorts and the full video from the same source file.",
      s2_full_title: "Full video",
      s2_full_sub: "Keeps the entire video from start to finish",
      s2_short_title: "Create an AI Short",
      s2_short_sub: "Automatically picks the best moment without repeats",
      s2_manual_link: "Or trim start and end manually",
      s2_manual_active: "Manual trim active",
      s2_start_sec: "Start at (seconds)",
      s2_end_sec: "End at (seconds)",
      s2_short_dur_q: "How long should the Short be?",
      s2_topic_label: "Preferred topic (optional)",
      s2_topic_ph: "e.g. the main takeaway",
      s2_find_short: "Find a new Short",
      s2_shorts_list: "Found Shorts",
      s2_shorts_empty: "No Shorts yet — click the button above to find one.",
      s2_use_short: "Use this",
      s2_selected: "Selected ✓",
      s2_searching: "Searching for the best moment…",
      s2_listening: "Listening to the video first…",

      s3_title: "3. Do you want to translate the video?",
      s3_sub: "Keeping the original language skips translation with zero waiting.",
      s3_no_title: "No, keep original language only",
      s3_no_sub: "Shows the original Arabic speech only",
      s3_no_badge: "Instant — 0s",
      s3_yes_title: "Yes, translate the video",
      s3_yes_sub: "Fast Italian translation + cleaned Egyptian Arabic",
      s3_layout_title: "How should languages appear on screen?",
      s3_both_it_top: "Italian + Arabic (IT on top)",
      s3_both_ar_top: "Arabic + Italian (AR on top)",
      s3_it_only_opt: "Italian only",
      s3_both_title: "Italian + Arabic",
      s3_ar_title: "Arabic only",
      s3_it_title: "Italian only",
      s3_tr_status_busy: (p) => `Transcribing in the background (${p}%) — you can pick and continue now.`,
      s3_tr_status_done: "Transcription ready ✓",

      player_clip_badge: "Active clip",
      player_play: "Play",
      player_pause: "Pause",

      s4_title: "4. Subtitle style & Text editor",
      s4_sub: "Pick fonts, sizes, and colors with instant live video preview.",
      s4_wait_title: "Preparing video texts…",
      s4_wait_sub: "The live preview will open automatically as soon as texts are ready.",
      s4_retry: "Retry",
      s4_mode_style: "Style",
      s4_mode_texts: "Edit Texts",
      s4_sec_presets: "Ready presets",
      s4_sec_font: "Font family",
      s4_sec_text: "Size, words & position",
      s4_sec_look: "Background & colors",
      s4_save_style: "+ Save style",
      s4_font_label: "Font family",
      s4_font_sample: "أهلاً • Ciao",
      s4_upload_font: "+ Add custom font (.ttf / .otf / .woff2)",
      s4_size_label: "Subtitle size",
      s4_size_sm: "Small",
      s4_size_md: "Medium",
      s4_size_lg: "Large 100",
      s4_size_xl: "Extra",
      s4_size_it: "Italian font size",
      s4_words_label: "Words on screen",
      s4_words_n: (n) => `${n}`,
      s4_words_all: "Full line",
      s4_pos_label: "Vertical position",
      s4_pos_low: "Bottom",
      s4_pos_mid: "Middle",
      s4_pos_high: "Top",
      s4_bg_label: "Box / pill style",
      s4_bg_none: "No box",
      s4_bg_word: "Word pill",
      s4_bg_line: "Line bar",
      s4_bg_both: "Bar + Word",
      s4_box_color: "Box color",
      s4_highlight_color: "Highlight color",
      s4_line_color: "Line bar color",
      s4_text_color: "Text color",
      s4_opacity: "Box opacity",
      s4_roundness: "Corner radius",
      s4_bold: "Bold",
      s4_strip_punct: "Strip punctuation",
      s4_outline_w: "Outline width",
      s4_outline_c: "Outline color",
      s4_shadow: "Shadow",
      s4_pad_x: "Horizontal padding",
      s4_pad_y: "Vertical padding",
      s4_title_size_label: "Fixed Title Size",
      s4_tpl_title: "Saved style templates",
      s4_tpl_ph: "New template name (e.g. Purple Bold)...",
      s4_tpl_save_new: "Save new",
      s4_tpl_update: "Update selected",
      s4_tpl_set_default: "Set as default",
      s4_tpl_default_badge: "Default",
      s4_tpl_empty: "Save your favorite style templates here to apply them in 1 click on any video.",
      s4_ov_label: "Player preview",
      s4_ov_none: "None",
      s4_ov_yt: "YouTube Shorts",
      s4_ov_tt: "TikTok",
      s4_ov_channel_ph: "Channel name",
      s4_ov_yt_sub: "Subscribe",
      s4_ov_tt_following: "Following",
      s4_ov_tt_foryou: "For You",
      s4_ov_tt_more: "... more",
      s4_ov_sound_prefix: "Original sound -",
      s4_ov_yt_limit: (n) => `Shorts title: ${n} / 100`,
      s4_ov_tt_limit: (n) => `TikTok caption: ${n} / 2200`,
      s4_ov_tt_trunc_note: "Visually truncated with \"... more\"",
      s4_verify_ffmpeg: "Verify FFmpeg frame",
      s4_back_live: "Back to live preview",
      s4_verifying: "Generating check frame…",

      s4_editor_search: "Search a word in transcripts...",
      s4_editor_saved: "Saved ✓",
      s4_editor_saving: "Saving…",
      s4_editor_dirty: "Unsaved changes",
      s4_editor_empty: "No lines match your search.",
      s4_lbl_ar: "Arabic",
      s4_lbl_it: "Italian",
      s4_play_seg: "Listen instantly to this line",
      s4_stop_seg: "Stop listening",
      s4_jump_hint: "Click ▶ to play the original video & audio from this line, or click any card to jump to it.",

      p_reels_box: "Reels Purple",
      p_reels_box_n: "Purple pill behind active word",
      p_reels_yellow: "Reels Yellow",
      p_reels_yellow_n: "Active word in bright yellow",
      p_single_word: "Single Word",
      p_single_word_n: "One big word at a time",
      p_classic: "Classic",
      p_classic_n: "Full line on a dark band",
      p_compact: "Compact",
      p_compact_n: "Clean smaller subtitles",

      s5_title: "5. Add a fixed title at the top?",
      s5_sub: "Appears at the top of the video to hook viewers right away.",
      s5_no: "No title",
      s5_no_sub: "Subtitles only",
      s5_yes: "Yes, add a top title",
      s5_yes_sub: "Bold headline at the top",
      s5_input_label: "Title text",
      s5_input_ph: "e.g. Listen to these words...",
      s5_format_label: "Title style",
      s5_dur_label: "How long should it stay on screen?",
      s5_dur_all: "Entire video",
      s5_top_margin: "Distance from top",
      tp_top_banner: "White banner",
      tp_reels_pill: "Purple pill",
      tp_yellow_impact: "Yellow impact",
      tp_dark_glass: "Dark glass",
      tp_minimal_bold: "Minimal white",

      s6_title: "6. Add soft background music?",
      s6_sub: "Volume ducks automatically while speaking so the voice stays crystal clear.",
      s6_no: "No, original voice only",
      s6_no_sub: "No background music",
      s6_yes: "Yes, add music",
      s6_yes_sub: "Balanced with automatic voice ducking",
      s6_choose: "Choose a music track",
      s6_empty: "No music tracks yet — upload an MP3 or WAV file from your computer.",
      s6_upload: "Upload music file (MP3 / WAV)",
      s6_yt_tip: "You can also grab MP3 music from YouTube using the bar above.",
      s6_vol_label: "Music volume",
      s6_vol_low: "Soft",
      s6_vol_med: "Medium",
      s6_vol_high: "Bold",
      s6_duck_note: "Music automatically lowers whenever someone speaks.",
      s6_test_mix: "Listen to 12s mix preview",
      s6_play: "▶ Listen",
      s6_stop: "■ Stop",

      s7_title: "7. Where will you publish this video?",
      s7_sub: "Check the framing and export your high-quality MP4 video.",
      s7_vert: "Vertical",
      s7_vert_sub: "Instagram Reels · TikTok · Shorts",
      s7_horiz: "Horizontal",
      s7_horiz_sub: "YouTube · Facebook · TV",
      s7_crop_label: "Framing position",
      s7_pan_label: "Horizontal pan",
      s7_bgfill_label: "16:9 side background",
      s7_fill_blur: "Blurred fill",
      s7_fill_blur_sub: "Fills the sides smoothly with blurred video",
      s7_fill_black: "Black bars",
      s7_fill_black_sub: "Classic black side bars",
      s7_hq_sub: "Full native resolution • Original uncompressed audio",
      s7_est_size: (mb) => `~${mb} MB`,
      s7_engine_label: "Export engine",
      s7_eng_browser: "Browser Export (Fast)",
      s7_eng_browser_sub: "Processed locally on your computer",
      s7_eng_browser_badge: "Fast GPU",
      s7_eng_server: "Server Export (FFmpeg)",
      s7_eng_server_sub: "Also saves into project history",
      s7_br_loading: "Reading source video…",
      s7_br_audio: "Preparing audio & music…",
      s7_br_frames: (a, b) => `Rendering frame ${a} / ${b}…`,
      s7_br_muxing: "Saving MP4 file…",
      s7_create: "Export High-Quality MP4",
      s7_creating: "Creating your video…",
      s7_starting: "Preparing…",
      s7_ready_badge: "✓ Video ready!",
      s7_download_mp4: "Download MP4 Video",
      s7_another_short: "Create another Short from this video",
      s7_back_home: "Back to your videos",

      soc_title: "Title",
      soc_desc: "Description & #Hashtags (AR + IT)",
      soc_tags: "YouTube Tags (AR + IT)",
      soc_copy_title: "Copy Title",
      soc_copy_desc: "Copy Description + #Hashtags",
      soc_copy_tags: "Copy YouTube Tags",
      soc_copy_all: "Copy All",
      theme_to_dark: "Dark mode",
      theme_to_light: "Light mode",
      s7_hq_badge: "High Quality • 1080p",
      rem_time: (d) => `About ${d} remaining`,
      sec_short: "sec",
      min_short: "min",
      hr_short: "h",

      login_title: "Sign in to ClipFlow",
      login_sub: "Enter your username and password to continue.",
      login_user_label: "Username",
      login_user_ph: "Enter username",
      login_pass_label: "Password",
      login_pass_ph: "Enter password",
      login_submit: "Sign in",
      login_checking: "Signing in…",
      login_show_pass: "Show password",
      login_hide_pass: "Hide password",
      login_logout: "Log out",
      login_logged_out: "Signed out.",

      sp_preview: "Preview",
      sp_close: "Close preview",
      sp_loop: "Loop",
      sp_mute: "Mute",
      sp_unmute: "Unmute",
      sp_no_video: "Re-select the original video file to preview.",
      font_cat_bilingual: "AR + Latin",
      font_cat_arabic: "Arabic",
      font_cat_latin: "Latin",

      web_ws_pick_title: "Choose your local save folder",
      web_ws_pick_sub: "Your projects and finished videos are saved directly inside a clean folder on your computer — nothing is stored on any server.",
      web_ws_pick_btn: "Choose folder",
      web_ws_reopen_title: (name) => `Reconnect folder "${name || "ClipFlow"}"`,
      web_ws_reopen_sub: "Your folder is already remembered. Click once to restore access and continue right where you left off.",
      web_ws_reopen_btn: (name) => `Reconnect folder ${name || "ClipFlow"}`,
      web_ws_change_btn: "Change folder",
      web_ws_ready: (name) => `Workspace folder: ${name}`,
      web_ws_pick_first: "Choose your local workspace folder first.",
      web_reselect_video: "Re-select original video file from PC",
      web_reselect_video_sub: "Texts and settings are saved. Pick the source video file again for live preview and export.",
      web_tr_extracting: (p) => `Extracting audio (${p}%)…`,
      web_tr_chunk: (i, n) => `Transcribing part ${i}/${n}…`,
      web_tl_batch: (done, tot) => `Translating (${done}/${tot})…`,
      web_mix_note: "Music will be mixed automatically with voice ducking when exporting your final video.",
      web_render_stream_saved: (fn) => `Video saved directly to "2 - Video Pronti": ${fn}`,
      web_render_dl_ready: "Video ready — download started on your computer!",
      web_short_analyzing: "AI analyzing the best moment…",
      web_no_browser_export: "Your browser doesn't support WebCodecs video export. Please use Chrome or Edge on desktop.",
      web_wasm_preparing: (p) => `Preparing compatible MP4 (${p}%)…`,
      web_wasm_transcode_notice: "This format requires local H.264 video transcoding in the browser (may take a few minutes)…",
      web_wasm_ready_remux: "Fast lossless remux into compatible MP4 completed!",
      web_wasm_ready_transcode: "Compatible MP4 ready!",

      asr_widget_title: "Transcription Engine & Monthly Quota",
      asr_badge_cohere: "Cohere 2.0 • WAV HQ",
      asr_badge_groq: "Groq Backup",
      asr_quota_label: "Remaining this month (Cohere)",
      asr_quota_used_of: (used, lim) => `Used: ${used} / ${lim}`,
      asr_quota_of: (rem, lim) => `${rem} / ${lim} req`,
      asr_quota_est: (dur) => `≈ ${dur} video (WAV 16kHz)`,
      asr_quota_rpm: (used, lim) => `Live window: ${used}/${lim} req/min`,
      asr_quota_auto_note: "Faithful non-resettable counter — resets automatically at the start of each UTC month.",
      asr_quota_dash_link: "Open Cohere Dashboard",
      seg_retranslate_it_title: "Re-translate this line to Italian (AR → IT)",
      seg_retranslating_it: "Updating Italian…",
      seg_retranslate_err: "Failed — press ↻ to retry",
      seg_reset_title: "Reset this segment to original",
      seg_reset_done: "Segment restored to original.",
      steps_aria: "Guided steps",
      s6_presets_title: "Calm Music Library (100% No-Copyright CC0)",
      s6_custom_title: "Your uploaded audio files",
      s6_none_opt: "No music",
      s6_vol_hint: "Ultra-gentle default (8%) so speech always stays crystal clear.",
      s6_preview_btn: "Preview track",
      s6_pause_btn: "Stop preview",
      s6_sync_hint: "Press Play on the video preview to hear the music synced live.",
      s6_badge_cc0: "CC0 Free",
      s6_mood_piano: "Piano",
      s6_mood_contemplative: "Contemplative",
      s6_mood_warm_piano: "Warm Piano",
      s6_mood_deep_piano: "Deep Calm",
      s6_mood_gentle_piano: "Gentle",
      s6_mood_hopeful_piano: "Uplifting",
      s6_mood_intimate_piano: "Intimate",
      s6_mood_strings: "Strings",
      s6_mood_sacred: "Sacred",
      s6_mood_acoustic: "Acoustic",
      s6_mood_cello: "Cello",
      s6_search_ph: "Search track or mood…",
      s6_no_match: "No tracks match your search.",
      font_group_ar: "Arabic Fonts (8 distinct styles)",
      font_group_it: "Italian / Latin Fonts (8 distinct styles)",
      font_group_custom: "Your uploaded fonts",
      font_kind_clean: "Clean",
      font_kind_calligraphic: "Calligraphic",
      font_kind_artistic: "Artistic",
      font_kind_kufi: "Kufi",
      font_kind_handwritten: "Handwritten",
      font_kind_display: "Display",
      font_kind_script: "Script",
      font_kind_serif: "Elegant",
      font_kind_classic: "Classic",
      font_sample_ar: "سلام ومحبة",
      font_sample_it: "Parole di luce",
      asr_engine_section: "Active transcription engine",
      asr_opt_cohere_title: "Cohere 2.0 (Primary)",
      asr_opt_cohere_sub: "Uncompressed 16 kHz Mono WAV • highest Arabic accuracy",
      asr_opt_cohere_tag: "WAV HQ",
      asr_opt_groq_title: "Groq (Emergency backup)",
      asr_opt_groq_sub: "Manual backup only (whisper-large-v3) • never auto-enabled",
      asr_opt_groq_tag: "Backup",
      asr_opt_not_configured: "Not configured",
      asr_lock_note: "Strict anti-Groq lock: ClipFlow will NEVER silently switch to Groq on errors.",
      asr_pacing_wait: (s) => `Cohere rate pacing (${s}s)…`,
      asr_retry_wait: (s, a, max) => `Retrying Cohere in ${s}s (${a}/${max})…`,
      asr_quota_exhausted_msg: "Monthly Cohere quota exhausted (1,000 requests/month). ClipFlow did not auto-switch to Groq. Click below only if you want to switch manually to Groq Backup.",
      asr_switch_groq_btn: "Switch to Groq (backup)",
      asr_switched_cohere: "Engine set to Cohere 2.0 (WAV HQ).",
      asr_switched_groq: "Manually switched to Groq Backup (whisper-large-v3).",
      s6_logo_title: "Want to add your logo?",
      s6_logo_sub: "Upload it once: it stays saved on the site for future projects with live video preview.",
      s6_logo_no: "No logo",
      s6_logo_no_sub: "Clean video with no watermark",
      s6_logo_yes: "Yes, add my logo",
      s6_logo_yes_sub: "Persistent watermark burned into MP4",
      s6_logo_upload_title: "Upload your logo file",
      s6_logo_upload_sub: "Transparent PNG, WebP, SVG or JPG — saved automatically on the site",
      s6_logo_upload_btn: "Choose logo file",
      s6_logo_saved_badge: "Saved on site",
      s6_logo_change: "Change logo",
      s6_logo_remove: "Remove saved logo",
      s6_logo_pos_label: "Logo position",
      s6_logo_pos_tl: "Top left",
      s6_logo_pos_tr: "Top right",
      s6_logo_pos_bl: "Bottom left",
      s6_logo_pos_br: "Bottom right",
      s6_logo_size_label: "Logo size",
      s6_logo_opacity_label: "Opacity",
      s6_logo_margin_label: "Edge margin",
      s6_logo_safezone_warn: "Heads up: in 9:16 vertical videos, bottom corners can be covered by YouTube Shorts or TikTok buttons.",
      toast_logo_saved: "Logo saved! It will stay ready for future projects.",
      toast_logo_removed: "Saved logo removed.",
      toast_logo_invalid: "Choose a valid image (PNG, WebP, SVG, or JPG under 5 MB).",
      ed_count_segs: (vis, tot) => `${vis} of ${tot} segments`,
      ed_mod_count: (n) => `${n} edited`,
      ed_filter_all: "All",
      ed_filter_mod: "Edited only",
      ed_fr_toggle: "Find & Replace",
      ed_fr_find_ph: "Find text (AR or IT)…",
      ed_fr_replace_ph: "Replace with…",
      ed_fr_scope_both: "AR + IT",
      ed_fr_scope_ar: "AR only",
      ed_fr_scope_it: "IT only",
      ed_fr_btn: "Replace all",
      ed_fr_matches: (n) => `${n} matches`,
      ed_fr_done: (n) => `Replaced ${n} occurrences.`,
      ed_fr_none: "No matches found.",
      player_speed_lbl: "Speed",
      player_capture_cover: "Save HD Cover",
      toast_cover_saved: "HD cover image saved!",
      s8_summary_title: "Project summary",
      s8_edit_step: "Edit",
      s8_lbl_logo: "Logo / Watermark",
      s8_logo_active: (pos, sz) => `${pos} · ${sz}%`,
      s8_sub_exports_title: "Quick 1-click subtitle & text downloads",
      s8_dl_srt_both: "SRT Bilingual",
      s8_dl_srt_ar: "SRT Arabic",
      s8_dl_srt_it: "SRT Italian",
      s8_dl_vtt: "VTT",
      s8_dl_txt: "TXT Transcript",
      toast_sub_downloaded: (fn) => `Downloaded ${fn}`,
      tags_chars_of: (n) => `${n} / 500 chars`,
      tags_add_ph: "Add tag and press Enter…",
      tags_add_btn: "Add",
      tags_copy_all: "Copy all tags",
      tags_limit_reached: "Maximum 500-character tag limit reached.",
      tags_empty: "No tags yet — add one below.",
      old_renders_title: "Download past renders",
      old_renders_sub: "All your previously exported videos ready to preview or download instantly.",
      old_renders_empty_title: "No saved renders yet",
      old_renders_empty_sub: "Once you export a video it will appear here, ready to preview or download anytime.",
      old_renders_dl_mp4: "Download MP4",
      old_renders_preview: "Preview",
      old_renders_close_prev: "Close",
      old_renders_count: (n) => `${n} renders`,
      old_renders_unnamed: "ClipFlow Project",
      login_wrong_remaining: (rem, max) => `Wrong password — ${rem} attempts left out of ${max}.`,
      login_locked_msg: (mmss) => `Login temporarily locked after 20 failed attempts. Try again in ${mmss}.`,
      login_locked_btn: (mmss) => `Locked (${mmss})`,
      s6_logo_pos_custom: "Free position",
      s6_logo_drag_hint: "Drag the logo directly on the video preview to place it anywhere — position and size are saved automatically for next time.",
      offline_assets_title: "Speed up app (Offline resources)",
      offline_assets_sub: "Pre-download all 22 CC0 tracks, 27 fonts, and runtime files locally for instant loading.",
      offline_assets_btn: "Download offline resources / Speed up app",
      offline_assets_refresh: "Refresh cache",
      offline_assets_ready: (n) => `Offline resources ready (${n} files)`,
      offline_assets_progress: (done, tot) => `Downloading resources (${done} / ${tot})…`,
      offline_assets_done: (n) => `Saved ${n} resources locally! ClipFlow is now faster.`,
      offline_assets_err: "Some offline resources could not be saved.",
      meta_bg_generating: "Generating AI title & tags in background…",
      meta_regen_btn: "Regenerate metadata & tags",
      meta_regen_busy: "Regenerating…",
      meta_regen_done: "Title, description, and tags updated!",
      meta_regen_err: "Metadata generation failed — please try again.",
    },
  };

  function getSavedLang() {
    try {
      const v = window.localStorage.getItem(LANG_KEY);
      if (v === "ar" || v === "it" || v === "en") return v;
      const nav = String((typeof navigator !== "undefined" && navigator.language) || "").toLowerCase();
      if (nav.startsWith("ar")) return "ar";
      if (nav.startsWith("en")) return "en";
      return "it";
    } catch { return "it"; }
  }

  function syncDocumentLanguage(lang, doc = document) {
    const normalized = lang === "ar" || lang === "en" ? lang : "it";
    const dir = normalized === "ar" ? "rtl" : "ltr";
    if (!doc || !doc.documentElement) return { lang: normalized, dir };
    doc.documentElement.lang = normalized;
    doc.documentElement.dir = dir;
    if (doc.documentElement.dataset) doc.documentElement.dataset.lang = normalized;
    doc.documentElement.setAttribute("translate", "no");
    if (doc.documentElement.classList) doc.documentElement.classList.add("notranslate");
    const meta = typeof doc.querySelector === "function"
      ? doc.querySelector('meta[http-equiv="Content-Language"]')
      : null;
    if (meta && typeof meta.setAttribute === "function") {
      meta.setAttribute("content", normalized);
    }
    return { lang: normalized, dir };
  }
  function getSavedTheme() {
    try {
      const v = window.localStorage.getItem(THEME_KEY);
      return v === "dark" ? "dark" : "light";
    } catch { return "light"; }
  }
  function getSavedChannelName() {
    try {
      const v = String(window.localStorage.getItem(CHANNEL_KEY) || "").trim();
      return v || DEFAULT_CHANNEL_NAME;
    } catch { return DEFAULT_CHANNEL_NAME; }
  }
  function getSavedDefaultPresetId() {
    try {
      return window.localStorage.getItem(DEFAULT_PRESET_KEY) || null;
    } catch { return null; }
  }
  const T = (key, ...args) => {
    const dict = I18N[S.lang] || I18N.ar;
    const entry = dict[key];
    return typeof entry === "function" ? entry(...args) : (entry ?? key);
  };

  /* ---------- Formatters ---------- */
  const fmtDuration = (sec) => {
    const s = Math.max(0, Math.round(Number(sec) || 0));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const r = s % 60;
    if (h) return m ? `${h} ${T("hr_short")} ${m} ${T("min_short")}` : `${h} ${T("hr_short")}`;
    if (m) return r ? `${m} ${T("min_short")} ${r} ${T("sec_short")}` : `${m} ${T("min_short")}`;
    return `${r} ${T("sec_short")}`;
  };
  const fmtClock = (sec) => {
    const s = Math.max(0, Math.round(Number(sec) || 0));
    return `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
  };
  const fmtDate = (iso) => {
    try {
      const loc = S.lang === "ar" ? "ar-EG" : S.lang === "en" ? "en-US" : "it-IT";
      return new Intl.DateTimeFormat(loc, { dateStyle: "medium", timeStyle: "short" }).format(new Date(iso));
    } catch { return ""; }
  };
  const fmtMB = (bytes) => `${(Number(bytes || 0) / 1048576).toFixed(1)} MB`;
  const fmtRemaining = (job) => {
    const eta = Math.round(Number(job?.eta_seconds));
    return Number.isFinite(eta) && eta > 0 ? T("rem_time", fmtDuration(eta)) : "";
  };

  /* =====================================================================
     2. Network Helpers
     ===================================================================== */
  async function errorFrom(res) {
    let detail = "";
    try {
      const body = await res.json();
      detail = Array.isArray(body.detail)
        ? body.detail.map((i) => String(i.msg).replace(/^Value error,\s*/, "")).join(" ")
        : body.detail;
    } catch { /* ignore */ }
    const err = new Error(detail || (S.lang === "ar" ? "حدث خطأ بسيط، حاول مرة أخرى." : S.lang === "en" ? "Something went wrong, please try again." : "Qualcosa non ha funzionato, riprova."));
    err.status = res.status;
    return err;
  }
  async function api(path, options = {}) {
    const headers = { ...(options.headers || {}) };
    if (options.body && !(options.body instanceof FormData)) headers["Content-Type"] = "application/json";
    const res = await fetch(path, { ...options, headers });
    if (!res.ok) throw await errorFrom(res);
    return (res.headers.get("content-type") || "").includes("json") ? res.json() : res;
  }
  const post = (path, body) => api(path, { method: "POST", body: JSON.stringify(body ?? {}) });
  async function apiBlob(path, body) {
    const res = await fetch(path, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!res.ok) throw await errorFrom(res);
    return res.blob();
  }
  function uploadWithProgress(url, formData, onProgress) {
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open("POST", url);
      xhr.upload.onprogress = (ev) => {
        if (ev.lengthComputable && onProgress) {
          onProgress({ pct: Math.round((ev.loaded / ev.total) * 100), loaded: ev.loaded, total: ev.total });
        }
      };
      xhr.onload = () => {
        let payload = null;
        try { payload = JSON.parse(xhr.responseText); } catch { /* ignore */ }
        if (xhr.status >= 200 && xhr.status < 300) { resolve(payload); return; }
        const detail = payload && (Array.isArray(payload.detail) ? payload.detail.map((i) => i.msg).join(" ") : payload.detail);
        const err = new Error(detail || "Upload failed");
        err.status = xhr.status;
        reject(err);
      };
      xhr.onerror = () => reject(new Error(
        S.lang === "ar" ? "انقطع الاتصال أثناء الرفع."
          : S.lang === "en" ? "Connection lost during upload."
            : "Connessione interrotta durante il caricamento.",
      ));
      xhr.send(formData);
    });
  }
  async function pollJob(url, onTick, interval = 800) {
    for (;;) {
      const job = await api(url);
      if (onTick) onTick(job);
      if (job.status === "completed") return job;
      if (["failed", "cancelled", "interrupted"].includes(job.status)) {
        const err = new Error(job.error || job.message || "Job failed");
        err.job = job;
        throw err;
      }
      await sleep(interval);
    }
  }

  function extractLocalFrame(file) {
    return new Promise((resolve) => {
      const url = URL.createObjectURL(file);
      const vid = document.createElement("video");
      vid.muted = true; vid.playsInline = true; vid.preload = "metadata";
      const done = (val) => { URL.revokeObjectURL(url); resolve(val); };
      const timer = window.setTimeout(() => done(null), 4000);
      vid.onerror = () => { window.clearTimeout(timer); done(null); };
      vid.onloadedmetadata = () => { vid.currentTime = Math.min(1.5, Math.max(0.1, (vid.duration || 1) * 0.15)); };
      vid.onseeked = () => {
        window.clearTimeout(timer);
        try {
          const c = document.createElement("canvas");
          c.width = 320;
          c.height = Math.max(120, Math.round((vid.videoHeight / Math.max(1, vid.videoWidth)) * 320));
          c.getContext("2d").drawImage(vid, 0, 0, c.width, c.height);
          done(c.toDataURL("image/jpeg", 0.82));
        } catch { done(null); }
      };
      vid.src = url;
    });
  }

  /* =====================================================================
     3. Application State, Defaults & Deterministic URL/Session Persistence
     ===================================================================== */
  /* ---------- Calibrated Background Music Helpers (Default 8%, Range 0%–35%) ---------- */
  const MUSIC_DEFAULT_VOLUME_PCT = 8;
  const MUSIC_MIN_VOLUME_PCT = 0;
  const MUSIC_MAX_VOLUME_PCT = 35;

  function clampMusicVolumePercent(val) {
    const n = Number(val);
    if (!Number.isFinite(n)) return MUSIC_DEFAULT_VOLUME_PCT;
    return Math.min(MUSIC_MAX_VOLUME_PCT, Math.max(MUSIC_MIN_VOLUME_PCT, Math.round(n)));
  }

  function musicPercentToGain(pct) {
    return Number((clampMusicVolumePercent(pct) / 100).toFixed(4));
  }

  function gainToMusicPercent(gain) {
    const g = Number(gain);
    if (!Number.isFinite(g)) return MUSIC_DEFAULT_VOLUME_PCT;
    return clampMusicVolumePercent(Math.round(g * 100));
  }

  function createExclusiveAudioPreviewController({ previewAudio, getStageVideo, onStopStageMusic, onStateChange } = {}) {
    let playingTrackId = null;

    function stopPreview({ notify = true } = {}) {
      if (previewAudio && typeof previewAudio.pause === "function") {
        try { previewAudio.pause(); } catch { /* ignore */ }
      }
      const had = playingTrackId !== null;
      playingTrackId = null;
      if (notify && had && typeof onStateChange === "function") onStateChange(null);
    }

    function setVolumePercent(pct) {
      const gain = musicPercentToGain(pct);
      if (previewAudio) {
        try { previewAudio.volume = gain; } catch { /* ignore */ }
      }
      return gain;
    }

    async function toggleTrack(track, { resolveUrl, volumePercent = MUSIC_DEFAULT_VOLUME_PCT } = {}) {
      const id = track && track.id ? String(track.id) : null;
      if (!id || !previewAudio) return { playing: false, trackId: null };

      if (playingTrackId === id && !previewAudio.paused) {
        stopPreview({ notify: true });
        return { playing: false, trackId: null };
      }

      // Stop main stage video & synced background music so audio previews never overlap!
      const vid = typeof getStageVideo === "function" ? getStageVideo() : null;
      if (vid && !vid.paused && typeof vid.pause === "function") {
        try { vid.pause(); } catch { /* ignore */ }
      }
      if (typeof onStopStageMusic === "function") onStopStageMusic();
      try { previewAudio.pause(); } catch { /* ignore */ }

      const url = typeof resolveUrl === "function" ? await resolveUrl(track) : (track.url || "");
      if (!url) {
        stopPreview({ notify: true });
        return { playing: false, trackId: null };
      }

      const startSec = Math.max(0, Number(track.previewStartSec ?? 0) || 0);
      playingTrackId = id;
      previewAudio.volume = musicPercentToGain(volumePercent);
      const changed = previewAudio.src !== url;
      if (changed) {
        previewAudio.src = url;
      }

      const seekToStart = () => {
        try {
          const dur = Number(previewAudio.duration);
          const target = Number.isFinite(dur) && dur > 1 ? Math.min(startSec, Math.max(0, dur - 1)) : startSec;
          if (target > 0) previewAudio.currentTime = target;
        } catch { /* ignore seek before metadata */ }
      };

      if (previewAudio.readyState >= 1) {
        seekToStart();
      } else if (typeof previewAudio.addEventListener === "function") {
        previewAudio.addEventListener("loadedmetadata", seekToStart, { once: true });
      }
      if (typeof onStateChange === "function") onStateChange(playingTrackId);

      try {
        await previewAudio.play();
        if (startSec > 0 && Number(previewAudio.currentTime || 0) < 0.2) seekToStart();
      } catch {
        playingTrackId = null;
        if (typeof onStateChange === "function") onStateChange(null);
        return { playing: false, trackId: null };
      }
      return { playing: true, trackId: playingTrackId, startSec };
    }

    return {
      getPlayingId: () => playingTrackId,
      stopPreview,
      setVolumePercent,
      toggleTrack,
    };
  }

  function createStageMusicSyncController({
    stageMusicAudio,
    getStageVideo,
    getSettings,
    getTrimWindow,
    findTrack,
    resolveUrl,
    onStopStandalonePreview,
    onEnsureCanvasActive,
    onEnsureFontReady,
    onClearOverlay,
    isReviewSegmentActive,
    canPlayOnCurrentStep,
  } = {}) {
    let loadedTrackId = null;
    let syncSeq = 0;
    let pendingMetaHandler = null;

    function clearPendingMeta() {
      if (pendingMetaHandler && stageMusicAudio && typeof stageMusicAudio.removeEventListener === "function") {
        try { stageMusicAudio.removeEventListener("loadedmetadata", pendingMetaHandler); } catch { /* ignore */ }
      }
      pendingMetaHandler = null;
    }

    function stop() {
      syncSeq += 1;
      clearPendingMeta();
      if (stageMusicAudio && typeof stageMusicAudio.pause === "function") {
        try { stageMusicAudio.pause(); } catch { /* ignore */ }
      }
    }

    function alignTime(forceSeek = false) {
      const video = typeof getStageVideo === "function" ? getStageVideo() : null;
      if (!video || !stageMusicAudio) return;
      const win = typeof getTrimWindow === "function" ? getTrimWindow() : { lo: 0 };
      const clipRel = Math.max(0, (Number(video.currentTime) || 0) - (Number(win.lo) || 0));
      const dur = Number(stageMusicAudio.duration);
      if (Number.isFinite(dur) && dur > 0.25) {
        const target = clipRel % dur;
        if (forceSeek || Math.abs((Number(stageMusicAudio.currentTime) || 0) - target) > 0.35) {
          try { stageMusicAudio.currentTime = target; } catch { /* ignore */ }
        }
      }
    }

    async function sync({ forceSeek = false, wantPlay = false } = {}) {
      const seq = ++syncSeq;
      const st = typeof getSettings === "function" ? getSettings() : null;
      const m = st && st.background_music;
      const video = typeof getStageVideo === "function" ? getStageVideo() : null;
      const reviewing = typeof isReviewSegmentActive === "function" && isReviewSegmentActive();
      const stepAllowed = typeof canPlayOnCurrentStep === "function" ? Boolean(canPlayOnCurrentStep()) : true;
      const volPct = m ? gainToMusicPercent(m.music_volume) : 0;
      const gain = musicPercentToGain(volPct);
      const userChosen = m && m.user_selected !== false;
      const active = Boolean(m && m.enabled && m.track_id && userChosen && gain > 0 && stepAllowed);

      if (!active || !video || !stageMusicAudio || reviewing) {
        clearPendingMeta();
        if (stageMusicAudio && typeof stageMusicAudio.pause === "function") {
          try { stageMusicAudio.pause(); } catch { /* ignore */ }
        }
        return { active: false, playing: false };
      }

      const tr = typeof findTrack === "function" ? findTrack(m.track_id) : null;
      if (!tr) {
        clearPendingMeta();
        try { stageMusicAudio.pause(); } catch { /* ignore */ }
        return { active: false, playing: false };
      }

      stageMusicAudio.volume = gain;
      stageMusicAudio.muted = Boolean(video.muted);

      if (loadedTrackId !== String(tr.id)) {
        clearPendingMeta();
        // Keep synchronous path for built-in static presets to preserve user-gesture autoplay token!
        const immediateUrl = tr.isPreset && tr.url ? tr.url : null;
        const url = immediateUrl || (typeof resolveUrl === "function" ? await resolveUrl(tr) : (tr.url || null));
        if (seq !== syncSeq) return { active: true, stale: true, playing: false };
        if (!url) {
          try { stageMusicAudio.pause(); } catch { /* ignore */ }
          return { active: false, playing: false };
        }
        loadedTrackId = String(tr.id);
        stageMusicAudio.src = url;
        if (typeof stageMusicAudio.load === "function") {
          try { stageMusicAudio.load(); } catch { /* ignore */ }
        }
      }

      const onMeta = () => {
        if (seq !== syncSeq) return;
        pendingMetaHandler = null;
        alignTime(true);
      };
      if (Number(stageMusicAudio.readyState || 0) >= 1) {
        alignTime(forceSeek);
      } else if (typeof stageMusicAudio.addEventListener === "function") {
        clearPendingMeta();
        pendingMetaHandler = onMeta;
        stageMusicAudio.addEventListener("loadedmetadata", onMeta, { once: true });
      }

      const shouldPlay = wantPlay || !video.paused;
      if (shouldPlay) {
        if (typeof onStopStandalonePreview === "function") onStopStandalonePreview();
        try {
          await stageMusicAudio.play();
        } catch {
          return { active: true, playing: false, trackId: loadedTrackId, volume: gain };
        }
        return { active: true, playing: !stageMusicAudio.paused, trackId: loadedTrackId, volume: gain };
      }
      try { stageMusicAudio.pause(); } catch { /* ignore */ }
      return { active: true, playing: false, trackId: loadedTrackId, volume: gain };
    }

    async function selectTrackAndPlay(trackId) {
      const st = typeof getSettings === "function" ? getSettings() : null;
      if (!st || !trackId) return { started: false };
      st.background_music.enabled = true;
      st.background_music.track_id = String(trackId);
      st.background_music.user_selected = true;
      st.background_music.fade_in_seconds = 1.2;
      st.background_music.fade_out_seconds = 1.5;
      if (!Number.isFinite(Number(st.background_music.music_volume))) {
        st.background_music.music_volume = musicPercentToGain(MUSIC_DEFAULT_VOLUME_PCT);
      }

      if (typeof onStopStandalonePreview === "function") onStopStandalonePreview();
      if (typeof onClearOverlay === "function") onClearOverlay();
      if (typeof onEnsureFontReady === "function") onEnsureFontReady();
      if (typeof onEnsureCanvasActive === "function") onEnsureCanvasActive();

      const video = typeof getStageVideo === "function" ? getStageVideo() : null;
      if (!video) return { started: false, trackId: String(trackId) };

      const win = typeof getTrimWindow === "function" ? getTrimWindow() : { lo: 0, hi: 60 };
      const lo = Number(win.lo) || 0;
      const hi = Number(win.hi) || 60;
      const cur = Number.isFinite(video.currentTime) ? video.currentTime : lo;

      if (video.paused) {
        if (cur < lo || cur >= hi - 0.15) {
          try { video.currentTime = lo; } catch { /* ignore */ }
        }
        // Kick off music sync + video play in the same user click gesture for instant combined playback!
        const musicPromise = sync({ forceSeek: true, wantPlay: true });
        try { await video.play(); } catch { /* ignore autoplay block */ }
        const musicRes = await musicPromise;
        if (typeof onEnsureCanvasActive === "function") onEnsureCanvasActive();
        return { started: true, hotSwapped: false, videoPlaying: !video.paused, music: musicRes };
      }

      // Already playing -> hot-swap music on the fly without pausing/resetting video or Canvas!
      const musicRes = await sync({ forceSeek: true, wantPlay: true });
      if (typeof onEnsureCanvasActive === "function") onEnsureCanvasActive();
      return { started: true, hotSwapped: true, videoPlaying: !video.paused, music: musicRes };
    }

    function clearMusic() {
      const st = typeof getSettings === "function" ? getSettings() : null;
      if (st && st.background_music) {
        st.background_music.enabled = false;
        st.background_music.track_id = null;
        st.background_music.user_selected = false;
      }
      loadedTrackId = null;
      stop();
      if (typeof onStopStandalonePreview === "function") onStopStandalonePreview();
      if (typeof onEnsureCanvasActive === "function") onEnsureCanvasActive();
    }

    function updateVolumePercent(pct) {
      const clamped = clampMusicVolumePercent(pct);
      const gain = musicPercentToGain(clamped);
      const st = typeof getSettings === "function" ? getSettings() : null;
      if (st && st.background_music) st.background_music.music_volume = gain;
      if (stageMusicAudio) stageMusicAudio.volume = gain;
      const video = typeof getStageVideo === "function" ? getStageVideo() : null;
      if (clamped === 0) {
        stop();
      } else if (video && !video.paused && st?.background_music?.enabled && st.background_music.track_id) {
        sync({ forceSeek: stageMusicAudio ? stageMusicAudio.paused : false, wantPlay: true });
      }
      return { pct: clamped, gain };
    }

    return {
      sync,
      stop,
      alignTime,
      selectTrackAndPlay,
      clearMusic,
      updateVolumePercent,
      getLoadedTrackId: () => loadedTrackId,
    };
  }

  /* ---------- Persistent Logo Store (IndexedDB + localStorage + ClipFlow Folder Sync) ---------- */
  function createPersistentLogoStore({
    indexedDBRef = typeof window !== "undefined" ? window.indexedDB : null,
    storage = (() => { try { return typeof window !== "undefined" ? window.localStorage : null; } catch { return null; } })(),
    storageKey = "clipflow.logo.v1",
    dbName = "clipflow_logo_store_v1",
    onPersistWorkspace = null,
    onLoadWorkspace = null,
    onRemoveWorkspace = null,
  } = {}) {
    const STORE = "logo";
    const RECORD_KEY = "active_logo";
    let dbPromise = null;

    function openDb() {
      if (!indexedDBRef || typeof indexedDBRef.open !== "function") return Promise.resolve(null);
      if (dbPromise) return dbPromise;
      dbPromise = new Promise((resolve) => {
        try {
          const req = indexedDBRef.open(dbName, 1);
          req.onupgradeneeded = () => {
            const db = req.result;
            if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE);
          };
          req.onsuccess = () => resolve(req.result);
          req.onerror = () => { dbPromise = null; resolve(null); };
        } catch {
          dbPromise = null;
          resolve(null);
        }
      });
      return dbPromise;
    }

    function normalizeOptPct(v) {
      if (v === null || v === undefined || v === "") return null;
      const n = Number(v);
      return Number.isFinite(n) ? Math.round(Math.min(1, Math.max(0, n)) * 10000) / 10000 : null;
    }

    function normalizeRecord(rec) {
      if (!rec || typeof rec !== "object") return null;
      const dataUrl = String(rec.dataUrl || "");
      if (!dataUrl.startsWith("data:image/")) return null;
      const rawPos = String(rec.position || "top_right");
      const position = ["top_left", "top_right", "bottom_left", "bottom_right", "custom"].includes(rawPos)
        ? rawPos
        : "top_right";
      const xPct = normalizeOptPct(rec.xPct ?? rec.x_pct);
      const yPct = normalizeOptPct(rec.yPct ?? rec.y_pct);
      const sizePercent = Number.isFinite(Number(rec.sizePercent ?? rec.size_percent))
        ? Math.min(32, Math.max(6, Math.round(Number(rec.sizePercent ?? rec.size_percent))))
        : 14;
      const opacity = Number.isFinite(Number(rec.opacity))
        ? Math.min(100, Math.max(20, Math.round(Number(rec.opacity))))
        : 90;
      const marginPercent = Number.isFinite(Number(rec.marginPercent ?? rec.margin_percent))
        ? Math.min(10, Math.max(2, Math.round(Number(rec.marginPercent ?? rec.margin_percent))))
        : 4;
      return {
        dataUrl,
        name: String(rec.name || "logo.png").slice(0, 120),
        mimeType: String(rec.mimeType || "image/png").slice(0, 60),
        width: Math.max(0, Number(rec.width) || 0),
        height: Math.max(0, Number(rec.height) || 0),
        position,
        xPct,
        yPct,
        sizePercent,
        opacity,
        marginPercent,
        updatedAt: String(rec.updatedAt || new Date().toISOString()),
      };
    }

    async function load() {
      const db = await openDb();
      if (db) {
        const fromIdb = await new Promise((resolve) => {
          try {
            const tx = db.transaction(STORE, "readonly");
            const req = tx.objectStore(STORE).get(RECORD_KEY);
            req.onsuccess = () => resolve(normalizeRecord(req.result));
            req.onerror = () => resolve(null);
          } catch { resolve(null); }
        });
        if (fromIdb) return fromIdb;
      }
      if (storage && typeof storage.getItem === "function") {
        try {
          const raw = storage.getItem(storageKey);
          if (raw) {
            const norm = normalizeRecord(JSON.parse(raw));
            if (norm) return norm;
          }
        } catch { /* ignore */ }
      }
      if (typeof onLoadWorkspace === "function") {
        try {
          const wsRec = normalizeRecord(await onLoadWorkspace());
          if (wsRec) return wsRec;
        } catch { /* ignore */ }
      }
      return null;
    }

    async function save(record) {
      const clean = normalizeRecord(record);
      if (!clean) throw new Error("Logo non valido.");
      const db = await openDb();
      if (db) {
        await new Promise((resolve) => {
          try {
            const tx = db.transaction(STORE, "readwrite");
            tx.objectStore(STORE).put(clean, RECORD_KEY);
            tx.oncomplete = () => resolve(true);
            tx.onerror = () => resolve(false);
            tx.onabort = () => resolve(false);
          } catch { resolve(false); }
        });
      }
      if (storage && typeof storage.setItem === "function") {
        try {
          if (clean.dataUrl.length <= 360_000) {
            storage.setItem(storageKey, JSON.stringify(clean));
          } else {
            storage.removeItem(storageKey);
          }
        } catch { /* ignore quota */ }
      }
      if (typeof onPersistWorkspace === "function") {
        try { await onPersistWorkspace(clean); } catch { /* ignore */ }
      }
      return clean;
    }

    async function updatePlacement(patch = {}) {
      const existing = await load();
      if (!existing) return null;
      return save({
        ...existing,
        position: patch.position ?? existing.position,
        xPct: patch.xPct !== undefined ? patch.xPct : (patch.x_pct !== undefined ? patch.x_pct : existing.xPct),
        yPct: patch.yPct !== undefined ? patch.yPct : (patch.y_pct !== undefined ? patch.y_pct : existing.yPct),
        sizePercent: patch.sizePercent ?? patch.size_percent ?? existing.sizePercent,
        opacity: patch.opacity ?? existing.opacity,
        marginPercent: patch.marginPercent ?? patch.margin_percent ?? existing.marginPercent,
        updatedAt: new Date().toISOString(),
      });
    }

    async function remove() {
      const db = await openDb();
      if (db) {
        await new Promise((resolve) => {
          try {
            const tx = db.transaction(STORE, "readwrite");
            tx.objectStore(STORE).delete(RECORD_KEY);
            tx.oncomplete = () => resolve(true);
            tx.onerror = () => resolve(false);
          } catch { resolve(false); }
        });
      }
      if (storage && typeof storage.removeItem === "function") {
        try { storage.removeItem(storageKey); } catch { /* ignore */ }
      }
      if (typeof onRemoveWorkspace === "function") {
        try { await onRemoveWorkspace(); } catch { /* ignore */ }
      }
      return true;
    }

    return { load, save, updatePlacement, remove };
  }

  /* ---------- Offline Assets Pre-Downloader & Cache-First Loader (Cache API + ClipFlow Folder) ---------- */
  function createOfflineAssetsManager({
    cacheName = OFFLINE_ASSETS_CACHE,
    metaKey = OFFLINE_ASSETS_META_KEY,
    cachesRef = typeof window !== "undefined" ? window.caches : null,
    fetchRef = typeof window !== "undefined" && typeof window.fetch === "function" ? window.fetch.bind(window) : null,
    storage = (() => { try { return typeof window !== "undefined" ? window.localStorage : null; } catch { return null; } })(),
    fsStoreGetter = () => FSStore(),
  } = {}) {
    const RUNTIME_ASSET_URLS = [
      "/static/css/style.css",
      "/static/js/vendor/mp4box.all.min.js",
      "/static/js/vendor/mp4-muxer.js",
      "/static/js/canvas_compositor.js",
      "/static/js/browser_renderer.js",
      "/static/js/browser_audio_extractor.js",
      "/static/js/wasm_media_fallback.js",
    ];

    function urlToCacheRelPath(url) {
      const clean = String(url || "").split("?")[0].replace(/^https?:\/\/[^/]+/i, "").replace(/^\/+/, "");
      if (!clean || clean.includes("..")) return null;
      return clean;
    }

    function readMeta() {
      try {
        const raw = storage && typeof storage.getItem === "function" ? storage.getItem(metaKey) : null;
        if (!raw) return null;
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === "object" && Number(parsed.savedCount) > 0) return parsed;
      } catch { /* ignore */ }
      return null;
    }

    function writeMeta(meta) {
      try {
        if (storage && typeof storage.setItem === "function") {
          storage.setItem(metaKey, JSON.stringify(meta));
        }
      } catch { /* ignore */ }
      const fs = typeof fsStoreGetter === "function" ? fsStoreGetter() : null;
      if (fs && typeof fs.saveWorkspaceMetaJson === "function") {
        fs.saveWorkspaceMetaJson("offline_assets.json", meta).catch(() => {});
      }
    }

    async function hydrateMetaFromWorkspace() {
      const local = readMeta();
      if (local) return local;
      const fs = typeof fsStoreGetter === "function" ? fsStoreGetter() : null;
      if (fs && typeof fs.readWorkspaceMetaJson === "function") {
        try {
          const ext = await fs.readWorkspaceMetaJson("offline_assets.json");
          if (ext && Number(ext.savedCount) > 0) {
            writeMeta(ext);
            return ext;
          }
        } catch { /* ignore */ }
      }
      return null;
    }

    async function readAssetBlob(url) {
      if (!url) return null;
      const rel = urlToCacheRelPath(url);
      const fs = typeof fsStoreGetter === "function" ? fsStoreGetter() : null;
      if (rel && fs && typeof fs.readCachedAsset === "function") {
        try {
          const file = await fs.readCachedAsset(rel);
          if (file && file.size > 0) return file;
        } catch { /* fallback to Cache API */ }
      }
      if (cachesRef && typeof cachesRef.open === "function") {
        try {
          const cache = await cachesRef.open(cacheName);
          const match = await cache.match(url);
          if (match && match.ok) {
            const blob = await match.blob();
            if (blob && blob.size > 0) return blob;
          }
        } catch { /* fallback to network */ }
      }
      return null;
    }

    async function readAssetArrayBuffer(url) {
      const blob = await readAssetBlob(url);
      if (!blob || typeof blob.arrayBuffer !== "function") return null;
      try {
        return await blob.arrayBuffer();
      } catch {
        return null;
      }
    }

    async function readAssetJson(url) {
      const blob = await readAssetBlob(url);
      if (!blob || typeof blob.text !== "function") return null;
      try {
        return JSON.parse(await blob.text());
      } catch {
        return null;
      }
    }

    async function collectAllAssetUrls() {
      const urls = new Set([
        "/static/audio/presets/manifest.json",
        "/static/fonts/manifest.json",
        "/api/fonts",
        ...RUNTIME_ASSET_URLS,
      ]);
      if (!fetchRef) return Array.from(urls);

      // 1) Collect all 22 CC0 audio tracks
      try {
        const res = await fetchRef("/static/audio/presets/manifest.json", { cache: "no-cache" });
        if (res && res.ok) {
          const tracks = await res.json();
          if (Array.isArray(tracks)) {
            for (const tr of tracks) {
              if (!tr || !tr.file) continue;
              urls.add(tr.url || `/static/audio/presets/${encodeURIComponent(tr.file)}`);
            }
          }
        }
      } catch { /* ignore */ }

      // 2) Collect all curated & API OFL fonts
      try {
        const res = await fetchRef("/static/fonts/manifest.json", { cache: "no-cache" });
        if (res && res.ok) {
          const fonts = await res.json();
          if (Array.isArray(fonts)) {
            for (const f of fonts) {
              if (f && f.url) urls.add(f.url);
              else if (f && f.filename) urls.add(`/static/fonts/${encodeURIComponent(f.filename)}`);
            }
          }
        }
      } catch { /* ignore */ }
      try {
        const res = await fetchRef("/api/fonts", { cache: "no-cache" });
        if (res && res.ok) {
          const apiFonts = await res.json();
          if (Array.isArray(apiFonts)) {
            for (const f of apiFonts) {
              if (f && f.url) urls.add(f.url);
              else if (f && f.filename) urls.add(`/api/fonts/files/${encodeURIComponent(f.filename)}`);
            }
          }
        }
      } catch { /* ignore */ }

      return Array.from(urls);
    }

    async function downloadAll({ onProgress = null, concurrency = 4 } = {}) {
      if (!fetchRef) throw new Error("Fetch API non disponibile.");
      const urls = await collectAllAssetUrls();
      const total = urls.length;
      const cache = cachesRef && typeof cachesRef.open === "function"
        ? await cachesRef.open(cacheName).catch(() => null)
        : null;
      const fs = typeof fsStoreGetter === "function" ? fsStoreGetter() : null;
      const canSaveFs = Boolean(fs && typeof fs.saveCachedAsset === "function" && fs.getWorkspaceState?.().status === "ready");

      let done = 0;
      let savedCount = 0;
      let nextIdx = 0;
      const emit = (currentUrl = "") => {
        if (typeof onProgress === "function") {
          onProgress({
            done,
            total,
            savedCount,
            pct: total ? Math.round((done / total) * 100) : 100,
            currentUrl,
          });
        }
      };
      emit("");

      const worker = async () => {
        while (nextIdx < urls.length) {
          const url = urls[nextIdx];
          nextIdx += 1;
          try {
            const res = await fetchRef(url, { cache: "reload" });
            if (res && res.ok) {
              const cloneForBlob = canSaveFs ? res.clone() : null;
              if (cache) {
                await cache.put(url, res.clone()).catch(() => {});
              }
              if (canSaveFs && cloneForBlob) {
                const rel = urlToCacheRelPath(url);
                if (rel) {
                  const blob = await cloneForBlob.blob().catch(() => null);
                  if (blob && blob.size > 0) {
                    await fs.saveCachedAsset(rel, blob).catch(() => {});
                  }
                }
              }
              savedCount += 1;
            }
          } catch { /* continue remaining files */ }
          done += 1;
          emit(url);
        }
      };

      const workers = Math.max(1, Math.min(Number(concurrency) || 4, total || 1));
      await Promise.all(Array.from({ length: workers }, () => worker()));

      // Also mirror saved Logo into ClipFlow workspace folder if present
      if (S.savedLogo && fs && typeof fs.saveWorkspaceMetaJson === "function") {
        await fs.saveWorkspaceMetaJson("saved_logo.json", S.savedLogo).catch(() => {});
      }

      const meta = {
        version: cacheName,
        savedCount,
        totalCount: total,
        updatedAt: new Date().toISOString(),
      };
      writeMeta(meta);
      return meta;
    }

    return {
      cacheName,
      readMeta,
      hydrateMetaFromWorkspace,
      readAssetBlob,
      readAssetArrayBuffer,
      readAssetJson,
      collectAllAssetUrls,
      downloadAll,
    };
  }

  /* ---------- Strict <= 500-Char Tag Manager & Subtitle Export Helpers ---------- */
  const YT_TAGS_MAX_CHARS = 500;

  function parseTagTokens(rawInput) {
    const items = Array.isArray(rawInput)
      ? rawInput.flatMap((x) => String(x ?? "").split(/[,\n;]+/))
      : String(rawInput ?? "").split(/[,\n;]+/);
    const seen = new Set();
    const out = [];
    for (const raw of items) {
      const tag = String(raw || "").replace(/^#+/, "").replace(/\s+/g, " ").trim().slice(0, 60);
      if (!tag) continue;
      const key = tag.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(tag);
    }
    return out;
  }

  function packTagsWithinLimit(rawInput, maxChars = YT_TAGS_MAX_CHARS) {
    const clean = parseTagTokens(rawInput);
    const list = [];
    let len = 0;
    for (const tag of clean) {
      const add = list.length ? tag.length + 2 : tag.length;
      if (len + add > maxChars) continue;
      list.push(tag);
      len += add;
    }
    const text = list.join(", ");
    return { list, text, length: text.length };
  }

  function addTagsWithinLimit(currentTags, rawInput, maxChars = YT_TAGS_MAX_CHARS) {
    const base = packTagsWithinLimit(currentTags, maxChars);
    const incoming = parseTagTokens(rawInput);
    const seen = new Set(base.list.map((t) => t.toLowerCase()));
    const list = [...base.list];
    let len = base.length;
    let addedCount = 0;
    let rejectedLimit = false;
    for (const tag of incoming) {
      const key = tag.toLowerCase();
      if (seen.has(key)) continue;
      const add = list.length ? tag.length + 2 : tag.length;
      if (len + add > maxChars) {
        rejectedLimit = true;
        continue;
      }
      seen.add(key);
      list.push(tag);
      len += add;
      addedCount += 1;
    }
    const text = list.join(", ");
    return { list, text, length: text.length, addedCount, rejectedLimit };
  }

  function applyFindReplaceSegments(segments, { find = "", replace = "", scope = "both" } = {}) {
    const needle = String(find || "");
    if (!needle || !Array.isArray(segments) || !segments.length) {
      return { totalMatches: 0, touchedIds: [] };
    }
    const escaped = needle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const re = new RegExp(escaped, "gi");
    let totalMatches = 0;
    const touchedIds = [];
    const fields = scope === "ar" ? ["ar"] : scope === "it" ? ["it"] : ["ar", "it"];
    for (const seg of segments) {
      if (!seg) continue;
      let changed = false;
      for (const f of fields) {
        const cur = String(seg[f] || "");
        const matches = cur.match(re);
        if (matches && matches.length) {
          totalMatches += matches.length;
          seg[f] = cur.replace(re, String(replace ?? ""));
          changed = true;
        }
      }
      if (changed) touchedIds.push(seg.id);
    }
    return { totalMatches, touchedIds };
  }

  function fmtSrtTime(sec, vtt = false) {
    const s = Math.max(0, Number(sec) || 0);
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const secs = Math.floor(s % 60);
    const ms = Math.round((s - Math.floor(s)) * 1000);
    const sep = vtt ? "." : ",";
    return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(secs).padStart(2, "0")}${sep}${String(Math.min(999, ms)).padStart(3, "0")}`;
  }

  function buildSubtitleFileText(segments, { format = "srt", mode = "both", offsetSec = 0 } = {}) {
    const list = (Array.isArray(segments) ? segments : []).filter((s) => s && (String(s.ar || "").trim() || String(s.it || "").trim()));
    const fmt = String(format || "srt").toLowerCase();
    const lines = [];
    if (fmt === "vtt") lines.push("WEBVTT", "");
    let idx = 0;
    for (const seg of list) {
      const ar = String(seg.ar || "").trim();
      const it = String(seg.it || "").trim();
      const textParts = mode === "ar"
        ? (ar ? [ar] : [])
        : mode === "it"
          ? (it ? [it] : [])
          : [it, ar].filter(Boolean);
      if (!textParts.length) continue;
      idx += 1;
      if (fmt === "txt") {
        lines.push(textParts.join("\n"));
        lines.push("");
        continue;
      }
      const st = Math.max(0, (Number(seg.start) || 0) - offsetSec);
      const en = Math.max(st + 0.1, (Number(seg.end) || (st + 1)) - offsetSec);
      if (fmt === "srt") lines.push(String(idx));
      lines.push(`${fmtSrtTime(st, fmt === "vtt")} --> ${fmtSrtTime(en, fmt === "vtt")}`);
      lines.push(...textParts);
      lines.push("");
    }
    return lines.join("\n").trim() + "\n";
  }

  const DEFAULT_TITLE = { enabled: false, text: "", preset: "top_banner", duration_seconds: 5, top_margin_percent: 12, title_font_size: 62 };
  const DEFAULT_LOGO = { enabled: false, position: "top_right", x_pct: null, y_pct: null, size_percent: 14, opacity: 90, margin_percent: 4 };
  const DEFAULT_MUSIC = {
    enabled: false, track_id: null, user_selected: false, music_volume: 0.08, ducking_enabled: true,
    ducking_strength: "medium", fade_in_seconds: 1.2, fade_out_seconds: 1.5,
  };
  const DEFAULT_STYLE = {
    font_family: "Cairo",
    arabic_font_size: 100,
    italian_font_size: 100,
    bold: true,
    text_color: "#FFFFFF",
    highlight_color: "#FFE600",
    outline_color: "#101010",
    outline_width: 2,
    background_enabled: false,
    background_color: "#000000",
    background_opacity: 55,
    vertical_position: 10,
    language_mode: "both_it_top",
    max_words_per_cue: 3,
    highlight_mode: "none",
    highlight_target: "ar",
    strip_punctuation: true,
    box_mode: "per_word",
    box_color: "#B061FF",
    box_line_color: "#14141A",
    box_opacity: 100,
    box_padding_x: 10,
    box_padding_y: 4,
    box_radius: 10,
    shadow_opacity: 65,
    shadow_distance: 2.0,
  };

  const S = {
    booted: false,
    lang: getSavedLang(),
    theme: getSavedTheme(),
    view: "home",
    projects: [],
    projectId: null,
    project: null,
    draftName: "",
    mediaId: null,
    media: null,
    localFile: null, // kept in memory when uploaded for zero-fetch WebCodecs render
    localThumb: null,
    step: 1,
    maxStep: 1,
    settings: null,
    shorts: [],
    activeClip: null,
    shortDuration: 60,
    topic: "",
    textsDoc: null,
    canvasCues: [],
    step4Mode: "style", // "style" | "texts"
    textSearch: "",
    editorFilter: "all", // "all" | "modified"
    frOpen: false,
    frFind: "",
    frReplace: "",
    frScope: "both", // "both" | "ar" | "it"
    stagePlaybackRate: 1,
    savedLogo: null, // { dataUrl, name, mimeType, width, height, updatedAt }
    logoImage: null, // pre-decoded HTMLImageElement for 60fps Canvas preview
    homeRenders: [],
    homeRenderPreviewKey: null,
    homeRenderPreviewUrl: "",
    textSaveState: "saved",
    reviewSegId: null,
    reviewSegEnd: null,
    reviewAudioUrl: "",
    reviewAudioReady: false,
    social: null,
    fontFiles: [],
    presetTracks: [],
    tracks: [],
    musicSearch: "",
    previewOverlay: "none", // "none" | "youtube_shorts" | "tiktok"
    channelName: getSavedChannelName(),
    selectedTemplateId: null,
    defaultPresetId: getSavedDefaultPresetId(),
    newTemplateName: "",
    ffmpegCheckUrl: null,
    ffmpegChecking: false,
    jobUi: {},
    busy: null,
    browserCaps: { supported: false, checked: false },
    renderEngine: "server", // auto-switched to "browser" once browserCaps.supported === true
    browserAbort: null,
    renderJob: null,
    renderResult: null, // { mode: "server", filename } | { mode: "browser", blobUrl, filename, sizeBytes }
    mixUrl: null,
    playingTrack: null,
    hub: null,
    hubBlobUrl: null,
    stageAutoSeekKey: "",
    ytDest: "pc_mp4",
    ytBusy: false,
    uploadUi: null,
    webAuth: { checked: false, authenticated: false, username: "", locked: false, failedAttempts: 0, remainingAttempts: 20, maxAttempts: 20, lockUntilMs: 0 },
    webWorkspace: { status: "uninitialized", folderName: "", fallback: false },
    offlineAssets: { status: "idle", done: 0, total: 0, pct: 0, savedCount: 0, updatedAt: null },
    metaGenState: "idle", // "idle" | "running" | "ready" | "fallback" | "error"
    pendingNavRestore: null,
    diskLastNav: null,
    shortPreviewClipId: null,
    shortPreviewLoop: true,
    shortPreviewMuted: false,
    shortPreviewVol: 1,
    webStageObjectUrl: null,
    webReviewObjectUrl: null,
    webMusicObjectUrl: null,
    webPreferredModel: null,
    asrProvider: "cohere",
    lastUsedAsrProvider: null,
    lastUsedAsrModel: null,
    asrPopoverOpen: false,
    asrConfig: { has_cohere: true, has_groq: false, default_asr_provider: "cohere", cohere_model: "cohere-transcribe-2.0", groq_model: "whisper-large-v3", loaded: false },
  };

  let cohereQuotaTracker = null;
  function getCohereQuota() {
    if (!cohereQuotaTracker && AudioExtractor() && typeof AudioExtractor().createCohereQuotaTracker === "function") {
      cohereQuotaTracker = AudioExtractor().createCohereQuotaTracker({
        onPersistExternal: (rec) => {
          if (isWebMode() && FSStore() && typeof FSStore().saveWorkspaceMetaJson === "function") {
            FSStore().saveWorkspaceMetaJson("cohere_quota.json", rec).catch(() => {});
          }
        },
      });
    }
    return cohereQuotaTracker;
  }

  async function hydrateCohereQuotaFromStores() {
    const quota = getCohereQuota();
    if (!quota) return;
    try {
      if (typeof quota.hydrateFromIndexedDb === "function") {
        await quota.hydrateFromIndexedDb();
      }
      if (isWebMode() && FSStore() && typeof FSStore().readWorkspaceMetaJson === "function") {
        const ext = await FSStore().readWorkspaceMetaJson("cohere_quota.json").catch(() => null);
        if (ext && typeof quota.hydrateFromExternal === "function") {
          quota.hydrateFromExternal(ext);
        }
      }
      renderAsrWidget();
    } catch { /* ignore */ }
  }

  const offlineAssetsManager = createOfflineAssetsManager();
  if (typeof window !== "undefined") {
    window.ClipFlowOfflineAssets = offlineAssetsManager;
  }

  const persistentLogoStore = createPersistentLogoStore({
    storageKey: LOGO_STORAGE_KEY,
    onPersistWorkspace: async (rec) => {
      if (isWebMode() && FSStore() && typeof FSStore().saveWorkspaceMetaJson === "function") {
        await FSStore().saveWorkspaceMetaJson("saved_logo.json", rec);
      }
    },
    onLoadWorkspace: async () => {
      if (isWebMode() && FSStore() && typeof FSStore().readWorkspaceMetaJson === "function") {
        return FSStore().readWorkspaceMetaJson("saved_logo.json");
      }
      return null;
    },
    onRemoveWorkspace: async () => {
      if (isWebMode() && FSStore() && typeof FSStore().saveWorkspaceMetaJson === "function") {
        await FSStore().saveWorkspaceMetaJson("saved_logo.json", { removed: true });
      }
    },
  });

  function decodeLogoDataUrlToImage(dataUrl) {
    if (!dataUrl || typeof window.Image !== "function") return Promise.resolve(null);
    return new Promise((resolve) => {
      const img = new window.Image();
      img.onload = () => resolve(img);
      img.onerror = () => resolve(null);
      img.src = dataUrl;
    });
  }

  function applySavedLogoPlacementToSettings(logoOverlay, savedRec) {
    if (!logoOverlay || !savedRec) return;
    if (savedRec.xPct != null && savedRec.yPct != null && Number.isFinite(Number(savedRec.xPct)) && Number.isFinite(Number(savedRec.yPct))) {
      logoOverlay.x_pct = Number(savedRec.xPct);
      logoOverlay.y_pct = Number(savedRec.yPct);
    }
    if (savedRec.position) logoOverlay.position = savedRec.position;
    if (Number.isFinite(Number(savedRec.sizePercent))) {
      logoOverlay.size_percent = Math.min(32, Math.max(6, Math.round(Number(savedRec.sizePercent))));
    }
    if (Number.isFinite(Number(savedRec.opacity))) {
      logoOverlay.opacity = Math.min(100, Math.max(20, Math.round(Number(savedRec.opacity))));
    }
    if (Number.isFinite(Number(savedRec.marginPercent))) {
      logoOverlay.margin_percent = Math.min(10, Math.max(2, Math.round(Number(savedRec.marginPercent))));
    }
  }

  let logoPlacementSaveTimer = null;
  function persistLogoPlacementDebounced() {
    if (!S.savedLogo || !S.settings?.logo_overlay) return;
    window.clearTimeout(logoPlacementSaveTimer);
    logoPlacementSaveTimer = window.setTimeout(async () => {
      const lg = S.settings?.logo_overlay;
      if (!lg || !S.savedLogo) return;
      try {
        const updated = await persistentLogoStore.updatePlacement({
          position: lg.position,
          xPct: lg.x_pct,
          yPct: lg.y_pct,
          sizePercent: lg.size_percent,
          opacity: lg.opacity,
          marginPercent: lg.margin_percent,
        });
        if (updated) S.savedLogo = updated;
      } catch { /* ignore */ }
    }, 250);
  }

  async function hydrateSavedLogo() {
    try {
      const rec = await persistentLogoStore.load();
      S.savedLogo = rec || null;
      S.logoImage = rec && rec.dataUrl ? await decodeLogoDataUrlToImage(rec.dataUrl) : null;
      if (S.view === "survey" && S.step >= 4) CanvasLoop.markDirty();
    } catch {
      S.savedLogo = null;
      S.logoImage = null;
    }
    return S.savedLogo;
  }

  function getSavedAsrProvider() {
    try {
      const v = window.localStorage.getItem(ASR_PROVIDER_KEY);
      return v === "groq" || v === "cohere" ? v : null;
    } catch { return null; }
  }

  function setActiveAsrProvider(provider, { persist = true, notify = false } = {}) {
    const clean = provider === "groq" ? "groq" : "cohere";
    S.asrProvider = clean;
    if (persist) {
      try { window.localStorage.setItem(ASR_PROVIDER_KEY, clean); } catch { /* ignore */ }
    }
    renderAsrWidget();
    if (notify) toast(T(clean === "cohere" ? "asr_switched_cohere" : "asr_switched_groq"), true);
  }

  function fmtQuotaMinutes(totalMinutes) {
    const mins = Math.max(0, Math.round(Number(totalMinutes) || 0));
    const h = Math.floor(mins / 60);
    const m = mins % 60;
    if (h > 0) return m ? `${h}${T("hr_short")} ${m}${T("min_short")}` : `${h}${T("hr_short")}`;
    return `${m} ${T("min_short")}`;
  }

  const musicPreviewAudio = new Audio();
  const stageMusicAudio = new Audio();
  stageMusicAudio.loop = true;
  stageMusicAudio.preload = "auto";
  let stageVideo = null;
  let stageSrc = "";
  let isScrubbing = false;
  let lastActiveSegId = null;
  let textSaveTimer = null;
  let textSaveInFlight = Promise.resolve();

  /* ---------- Single-Source-of-Truth Navigation State (Hash + localStorage + Disk Prefs) ---------- */
  const STEP_TO_TAB = {
    1: "video",
    2: "shorts",
    3: "translate",
    4: "style",
    5: "title",
    6: "logo",
    7: "music",
    8: "export",
  };
  const TAB_TO_STEP = {
    video: { step: 1, step4Mode: "style" },
    shorts: { step: 2, step4Mode: "style" },
    mode: { step: 2, step4Mode: "style" },
    translate: { step: 3, step4Mode: "style" },
    style: { step: 4, step4Mode: "style" },
    texts: { step: 4, step4Mode: "texts" },
    review: { step: 4, step4Mode: "texts" },
    title: { step: 5, step4Mode: "style" },
    logo: { step: 6, step4Mode: "style" },
    music: { step: 7, step4Mode: "style" },
    export: { step: 8, step4Mode: "style" },
  };

  function getActiveTabSlug(step = S.step, step4Mode = S.step4Mode) {
    if (step === 4 && step4Mode === "texts") return "texts";
    return STEP_TO_TAB[step] || "video";
  }

  function buildHashRoute(nav) {
    if (nav.view === "hub" && nav.projectId) {
      return `#/project/${encodeURIComponent(nav.projectId)}`;
    }
    if (nav.view === "survey") {
      const tab = getActiveTabSlug(nav.step, nav.step4Mode);
      if (nav.projectId) {
        return `#/project/${encodeURIComponent(nav.projectId)}/${tab}`;
      }
      return `#/new/${tab}`;
    }
    return "#/home";
  }

  function parseHashRoute(hashStr = window.location.hash) {
    const clean = String(hashStr || "").replace(/^#\/?/, "").trim();
    if (!clean) return null;
    const parts = clean.split("/").filter(Boolean).map((p) => {
      try { return decodeURIComponent(p); } catch { return p; }
    });
    if (parts[0] === "home") return { view: "home" };
    if (parts[0] === "new") {
      const mapped = TAB_TO_STEP[parts[1]] || { step: 1, step4Mode: "style" };
      return { view: "survey", projectId: null, step: mapped.step, step4Mode: mapped.step4Mode };
    }
    if (parts[0] === "project" && parts[1]) {
      if (!parts[2] || parts[2] === "hub") {
        return { view: "hub", projectId: parts[1] };
      }
      const mapped = TAB_TO_STEP[parts[2]];
      if (mapped) {
        return { view: "survey", projectId: parts[1], step: mapped.step, step4Mode: mapped.step4Mode };
      }
      return { view: "hub", projectId: parts[1] };
    }
    return null;
  }

  function readNavSession() {
    try { return JSON.parse(window.sessionStorage.getItem(NAV_SESSION_KEY) || "{}"); }
    catch { return {}; }
  }
  function readNavPersisted() {
    try { return JSON.parse(window.localStorage.getItem(NAV_STORAGE_KEY) || "{}"); }
    catch { return {}; }
  }

  let navPrefsTimer = null;

  function saveNavState({ push = false } = {}) {
    if (!S.booted) return;
    const prev = readNavSession();
    const activeJobs = { ...(prev.activeJobs || {}) };
    for (const [key, entry] of BG_JOBS.entries()) {
      activeJobs[key] = {
        trJobId: entry.trStatus === "running" ? entry.trJobId : null,
        tlJobId: entry.tlStatus === "running" ? entry.tlJobId : null,
      };
    }
    const navCore = {
      view: S.view,
      projectId: S.projectId,
      mediaId: S.mediaId,
      step: S.step,
      maxStep: S.maxStep,
      step4Mode: S.step4Mode,
      activeShortId: S.activeClip ? S.activeClip.id : null,
      tab: S.view === "survey" ? getActiveTabSlug(S.step, S.step4Mode) : S.view,
    };
    const payload = {
      ...navCore,
      renderJobId: S.renderJob && S.busy === "render" ? S.renderJob.id : null,
      activeJobs,
    };
    try { window.sessionStorage.setItem(NAV_SESSION_KEY, JSON.stringify(payload)); } catch { /* ignore */ }
    try { window.localStorage.setItem(NAV_STORAGE_KEY, JSON.stringify(navCore)); } catch { /* ignore */ }
    S.diskLastNav = navCore;

    const hash = buildHashRoute(navCore);
    const targetUrl = `${window.location.pathname}${hash}`;
    try {
      if (push && window.location.hash !== hash) window.history.pushState(payload, "", targetUrl);
      else if (window.location.hash !== hash || window.location.search) window.history.replaceState(payload, "", targetUrl);
    } catch { /* ignore */ }

    window.clearTimeout(navPrefsTimer);
    navPrefsTimer = window.setTimeout(() => {
      persistPreferencesToDisk();
    }, 600);
  }

  function toast(msg, ok = false) {
    const el = $("flow-toast");
    el.textContent = msg;
    el.classList.toggle("is-ok", Boolean(ok));
    el.hidden = false;
    window.clearTimeout(toast.t);
    toast.t = window.setTimeout(() => { el.hidden = true; }, 4200);
  }

  /* ---------- Settings Persistence (400ms Debounce + AbortController + saveSeq) ---------- */
  function normalizeSettings(raw, { fresh = false } = {}) {
    const s = raw && typeof raw === "object" ? JSON.parse(JSON.stringify(raw)) : {};
    s.subtitle_style = { ...DEFAULT_STYLE, ...(s.subtitle_style || {}) };
    s.title_overlay = { ...DEFAULT_TITLE, ...(s.title_overlay || {}) };
    if (s.title_overlay.title_font_size == null || !Number.isFinite(Number(s.title_overlay.title_font_size))) {
      s.title_overlay.title_font_size = DEFAULT_TITLE.title_font_size;
    } else {
      s.title_overlay.title_font_size = Math.min(130, Math.max(28, Math.round(Number(s.title_overlay.title_font_size))));
    }
    const rawLogo = s.logo_overlay && typeof s.logo_overlay === "object" ? s.logo_overlay : {};
    const validPos = ["top_left", "top_right", "bottom_left", "bottom_right", "custom"].includes(rawLogo.position)
      ? rawLogo.position
      : DEFAULT_LOGO.position;
    const rawLx = rawLogo.x_pct ?? rawLogo.xPct;
    const rawLy = rawLogo.y_pct ?? rawLogo.yPct;
    const xPct = (rawLx !== null && rawLx !== undefined && rawLx !== "" && Number.isFinite(Number(rawLx)))
      ? Math.round(Math.min(1, Math.max(0, Number(rawLx))) * 10000) / 10000
      : null;
    const yPct = (rawLy !== null && rawLy !== undefined && rawLy !== "" && Number.isFinite(Number(rawLy)))
      ? Math.round(Math.min(1, Math.max(0, Number(rawLy))) * 10000) / 10000
      : null;
    s.logo_overlay = {
      enabled: Boolean(rawLogo.enabled),
      position: validPos,
      x_pct: xPct,
      y_pct: yPct,
      size_percent: Math.min(32, Math.max(6, Math.round(Number(rawLogo.size_percent) || DEFAULT_LOGO.size_percent))),
      opacity: Math.min(100, Math.max(20, Math.round(Number(rawLogo.opacity) || DEFAULT_LOGO.opacity))),
      margin_percent: Math.min(10, Math.max(2, Math.round(Number(rawLogo.margin_percent) || DEFAULT_LOGO.margin_percent))),
    };
    const rawMusic = s.background_music && typeof s.background_music === "object" ? s.background_music : {};
    s.background_music = { ...DEFAULT_MUSIC, ...rawMusic };
    s.background_music.music_volume = musicPercentToGain(gainToMusicPercent(s.background_music.music_volume));
    s.background_music.fade_in_seconds = Number.isFinite(Number(s.background_music.fade_in_seconds)) ? Number(s.background_music.fade_in_seconds) : 1.2;
    s.background_music.fade_out_seconds = Number.isFinite(Number(s.background_music.fade_out_seconds)) ? Number(s.background_music.fade_out_seconds) : 1.5;
    // STRICT NEVER-AUTOMATIC MUSIC RULE:
    // Music is only active if the user explicitly enabled & selected a track inside Step 7 (Music).
    if (!s.background_music.enabled || !s.background_music.track_id || s.background_music.user_selected !== true) {
      s.background_music.enabled = false;
      s.background_music.track_id = null;
      s.background_music.user_selected = false;
    }
    s.aspect_ratio = s.aspect_ratio || "9:16";
    s.crop_position = s.crop_position || "center";
    if (s.crop_offset_percent !== null && s.crop_offset_percent !== undefined && s.crop_offset_percent !== "") {
      const n = Number(s.crop_offset_percent);
      s.crop_offset_percent = Number.isFinite(n) ? Math.min(100, Math.max(0, Math.round(n))) : null;
    } else {
      s.crop_offset_percent = null;
    }
    s.background_fill_mode = s.background_fill_mode === "black" ? "black" : "blur";
    // Always lock export to maximum quality
    s.quality_preset = "high";
    s.output_mode = s.output_mode || "full";
    if (typeof s.translate_enabled !== "boolean") {
      s.translate_enabled = s.subtitle_style.language_mode !== "ar_only";
    }
    if (!s.translate_enabled) s.subtitle_style.language_mode = "ar_only";
    if (fresh) {
      // Apply user's starred default style template automatically on new projects
      const defTpl = S.defaultPresetId ? loadCustom().find((x) => x.id === S.defaultPresetId) : null;
      if (defTpl) {
        if (defTpl.style) Object.assign(s.subtitle_style, defTpl.style);
        if (defTpl.title) {
          Object.assign(s.title_overlay, {
            preset: defTpl.title.preset || s.title_overlay.preset,
            duration_seconds: defTpl.title.duration_seconds !== undefined ? defTpl.title.duration_seconds : s.title_overlay.duration_seconds,
            top_margin_percent: defTpl.title.top_margin_percent ?? s.title_overlay.top_margin_percent,
            title_font_size: defTpl.title.title_font_size ?? s.title_overlay.title_font_size,
          });
        }
        if (defTpl.background_fill_mode === "black" || defTpl.background_fill_mode === "blur") {
          s.background_fill_mode = defTpl.background_fill_mode;
        }
        S.selectedTemplateId = defTpl.id;
      }
      s.output_mode = "full";
      s.trim_start_seconds = null;
      s.trim_end_seconds = null;
      s.title_overlay.enabled = false;
      s.title_overlay.text = "";
      s.logo_overlay.enabled = false;
      if (S.savedLogo) {
        applySavedLogoPlacementToSettings(s.logo_overlay, S.savedLogo);
      }
      // NEVER inherit or auto-select background music on a fresh project!
      s.background_music = {
        ...DEFAULT_MUSIC,
        enabled: false,
        track_id: null,
        user_selected: false,
      };
      s.subtitle_style.strip_punctuation = true;
    }
    return s;
  }
  async function loadLastSettings() {
    if (isWebMode() && FSStore()) {
      try {
        const ws = FSStore().getWorkspaceState();
        if (ws.status === "ready" || ws.status === "fallback") {
          const saved = await FSStore().readJson("root", "last_settings.json");
          if (saved) return normalizeSettings(saved, { fresh: true });
        }
      } catch { /* fallback defaults */ }
      return normalizeSettings({}, { fresh: true });
    }
    try { return normalizeSettings(await api("/api/settings/last"), { fresh: true }); }
    catch { return normalizeSettings({}, { fresh: true }); }
  }
  function buildSettingsPayload({ forGlobalLast = false } = {}) {
    const s = JSON.parse(JSON.stringify(S.settings));
    if (s.title_overlay.enabled && !String(s.title_overlay.text || "").trim()) s.title_overlay.enabled = false;
    if (!s.background_music || !s.background_music.enabled || !s.background_music.track_id || s.background_music.user_selected !== true) {
      s.background_music = { ...DEFAULT_MUSIC, enabled: false, track_id: null, user_selected: false };
    }
    if (forGlobalLast) {
      // Never persist active music or enabled logo into global last_settings.json
      s.background_music = { ...DEFAULT_MUSIC, enabled: false, track_id: null, user_selected: false };
      if (s.logo_overlay) s.logo_overlay.enabled = false;
    }
    if (s.trim_end_seconds != null && (s.trim_end_seconds <= 0 || (s.trim_start_seconds != null && s.trim_end_seconds <= s.trim_start_seconds))) {
      s.trim_end_seconds = null;
    }
    s.translate_enabled = Boolean(s.translate_enabled && s.subtitle_style.language_mode !== "ar_only");
    return s;
  }

  let saveTimer = null;
  let settingsAbort = null;
  let saveSeq = 0;

  function saveSettings() {
    if (!S.settings) return;
    window.clearTimeout(saveTimer);
    const pid = S.projectId;
    const seq = ++saveSeq;
    saveTimer = window.setTimeout(() => {
      if (seq !== saveSeq) return;
      if (settingsAbort) {
        try { settingsAbort.abort(); } catch { /* ignore */ }
      }
      settingsAbort = typeof window.AbortController === "function" ? new window.AbortController() : null;
      const signal = settingsAbort ? settingsAbort.signal : undefined;
      // Never overwrite local S.settings with the PUT response!
      if (isWebMode() && FSStore()) {
        const ws = FSStore().getWorkspaceState();
        if (ws.status === "ready" || ws.status === "fallback") {
          FSStore().writeJson("root", "last_settings.json", buildSettingsPayload({ forGlobalLast: true })).catch(() => {});
          if (pid) FSStore().writeJson(pid, "_dati_app/settings.json", buildSettingsPayload({ forGlobalLast: false })).catch(() => {});
        }
        return;
      }
      api(pid ? `/api/projects/${pid}/settings` : "/api/settings/last", {
        method: "PUT",
        body: JSON.stringify(buildSettingsPayload({ forGlobalLast: !pid })),
        signal,
      }).catch(() => {});
    }, 400);
  }

  /* ---------- Distinct Curated Arabic (8) + Italian/Latin (8) Font Catalog ---------- */
  const CURATED_STUDIO_FONTS = [
    // Arabic (2 clean + 6 calligraphic/cursive/artistic)
    { filename: "Cairo-Regular.ttf", name: "Cairo", family: "Cairo", script: "ar", category: "arabic", kind: "clean", weight: "400", bold: false, url: "/static/fonts/Cairo-Regular.ttf" },
    { filename: "Cairo-Bold.ttf", name: "Cairo", family: "Cairo", script: "ar", category: "arabic", kind: "clean", weight: "700", bold: true, url: "/static/fonts/Cairo-Bold.ttf" },
    { filename: "Tajawal-Regular.ttf", name: "Tajawal", family: "Tajawal", script: "ar", category: "arabic", kind: "clean", weight: "400", bold: false, url: "/static/fonts/Tajawal-Regular.ttf" },
    { filename: "Tajawal-Bold.ttf", name: "Tajawal", family: "Tajawal", script: "ar", category: "arabic", kind: "clean", weight: "700", bold: true, url: "/static/fonts/Tajawal-Bold.ttf" },
    { filename: "ArefRuqaa-Bold.ttf", name: "Aref Ruqaa", family: "Aref Ruqaa", script: "ar", category: "arabic", kind: "calligraphic", weight: "400 700", bold: true, url: "/static/fonts/ArefRuqaa-Bold.ttf" },
    { filename: "Amiri-Bold.ttf", name: "Amiri", family: "Amiri", script: "ar", category: "arabic", kind: "calligraphic", weight: "400 700", bold: true, url: "/static/fonts/Amiri-Bold.ttf" },
    { filename: "Rakkas-Regular.ttf", name: "Rakkas", family: "Rakkas", script: "ar", category: "arabic", kind: "artistic", weight: "400 700", bold: false, url: "/static/fonts/Rakkas-Regular.ttf" },
    { filename: "ReemKufi-Variable.ttf", name: "Reem Kufi", family: "Reem Kufi", script: "ar", category: "arabic", kind: "kufi", weight: "400 700", bold: false, url: "/static/fonts/ReemKufi-Variable.ttf" },
    { filename: "Marhey-Variable.ttf", name: "Marhey", family: "Marhey", script: "ar", category: "arabic", kind: "handwritten", weight: "300 700", bold: false, url: "/static/fonts/Marhey-Variable.ttf" },
    { filename: "Lalezar-Regular.ttf", name: "Lalezar", family: "Lalezar", script: "ar", category: "arabic", kind: "display", weight: "400 700", bold: false, url: "/static/fonts/Lalezar-Regular.ttf" },
    // Italian / Latin (2 clean + 6 cursive/handwritten/elegant)
    { filename: "Inter-Variable.ttf", name: "Inter", family: "Inter", script: "latin", category: "latin", kind: "clean", weight: "100 900", bold: false, url: "/static/fonts/Inter-Variable.ttf" },
    { filename: "Montserrat-Variable.ttf", name: "Montserrat", family: "Montserrat", script: "latin", category: "latin", kind: "clean", weight: "100 900", bold: false, url: "/static/fonts/Montserrat-Variable.ttf" },
    { filename: "DancingScript-Variable.ttf", name: "Dancing Script", family: "Dancing Script", script: "latin", category: "latin", kind: "script", weight: "400 700", bold: false, url: "/static/fonts/DancingScript-Variable.ttf" },
    { filename: "GreatVibes-Regular.ttf", name: "Great Vibes", family: "Great Vibes", script: "latin", category: "latin", kind: "calligraphic", weight: "400 700", bold: false, url: "/static/fonts/GreatVibes-Regular.ttf" },
    { filename: "Caveat-Variable.ttf", name: "Caveat", family: "Caveat", script: "latin", category: "latin", kind: "handwritten", weight: "400 700", bold: false, url: "/static/fonts/Caveat-Variable.ttf" },
    { filename: "PlayfairDisplay-Variable.ttf", name: "Playfair Display", family: "Playfair Display", script: "latin", category: "latin", kind: "serif", weight: "400 900", bold: false, url: "/static/fonts/PlayfairDisplay-Variable.ttf" },
    { filename: "CormorantGaramond-Variable.ttf", name: "Cormorant Garamond", family: "Cormorant Garamond", script: "latin", category: "latin", kind: "serif", weight: "300 700", bold: false, url: "/static/fonts/CormorantGaramond-Variable.ttf" },
    { filename: "Cinzel-Variable.ttf", name: "Cinzel", family: "Cinzel", script: "latin", category: "latin", kind: "classic", weight: "400 900", bold: false, url: "/static/fonts/Cinzel-Variable.ttf" },
  ];

  /* ---------- Stable FontFace Cache (loadedFontsCache Map + fontLoadSeq) ---------- */
  const loadedFontsCache = new Map(); // key "family|filename" -> Promise<boolean>
  let fontLoadSeq = 0;

  function inferFontFamilyFromFilename(filename) {
    const stem = String(filename || "").replace(/\.[^.]+$/, "");
    const cleaned = stem
      .replace(/[-_ ]+(?:regular|bold|italic|bolditalic|medium|semibold|extrabold|light|thin|black|heavy|variablefont.*)$/i, "")
      .replace(/[-_ ]+$/g, "")
      .trim();
    return cleaned || stem || "Cairo";
  }

  async function loadFontsList() {
    let baseList = [];
    try {
      const res = await fetch("/static/fonts/manifest.json", { cache: "no-cache" });
      if (res && res.ok) {
        const manifest = await res.json();
        if (Array.isArray(manifest) && manifest.length) baseList = manifest.map((f) => ({ ...f, legacy: false }));
      }
    } catch { /* fallback to built-in curated catalog */ }
    if (!baseList.length) {
      baseList = CURATED_STUDIO_FONTS.map((f) => ({ ...f, legacy: false }));
    }

    // Merge /api/fonts for custom desktop uploads or legacy project fallback (keeping lookalikes flagged legacy)
    try {
      const apiList = await api("/api/fonts");
      if (Array.isArray(apiList)) {
        const seenFam = new Set(baseList.map((f) => String(f.family || "").toLowerCase()));
        const seenFile = new Set(baseList.map((f) => String(f.filename || "").toLowerCase()));
        for (const af of apiList) {
          if (!af || !af.filename) continue;
          const fnLow = String(af.filename).toLowerCase();
          const fam = af.family || inferFontFamilyFromFilename(af.filename);
          const famLow = String(fam).toLowerCase();
          if (seenFile.has(fnLow) || seenFam.has(famLow)) continue;
          seenFile.add(fnLow);
          baseList.push({
            ...af,
            family: fam,
            name: af.name || fam,
            script: af.script || (af.category === "latin" ? "latin" : "ar"),
            kind: af.kind || "clean",
            legacy: af.legacy === true,
          });
        }
      }
    } catch { /* static manifest already loaded */ }

    if (isWebMode() && FSStore()) {
      try {
        const ws = FSStore().getWorkspaceState();
        if (ws.status === "ready" || ws.status === "fallback") {
          const localFonts = await FSStore().listFonts();
          const seen = new Set(baseList.map((f) => String(f.filename || "").toLowerCase()));
          for (const lf of (localFonts || [])) {
            if (!lf || !lf.filename || seen.has(lf.filename.toLowerCase())) continue;
            seen.add(lf.filename.toLowerCase());
            const fam = inferFontFamilyFromFilename(lf.filename);
            baseList.push({
              filename: lf.filename,
              name: fam,
              family: fam,
              script: "custom",
              category: "custom",
              kind: "clean",
              custom: true,
              legacy: false,
              localHandle: lf.fileHandle || null,
              localFile: lf.file || null,
            });
          }
        }
      } catch { /* ignore local font scan errors */ }
    }

    S.fontFiles = baseList;
    if (S.settings?.subtitle_style?.font_family) {
      ensureFontFaceLoaded(S.settings.subtitle_style.font_family);
    }
  }

  function loadSingleFontEntry(item) {
    if (!item || typeof window.FontFace !== "function") return Promise.resolve(false);
    const key = `${item.family}|${item.filename}|${item.localHandle || item.localFile ? "local" : "remote"}`;
    if (loadedFontsCache.has(key)) return loadedFontsCache.get(key);
    const isBold = Boolean(item.bold) || /bold|700|800|heavy|black/i.test(item.filename || "");
    const weight = item.weight || (isBold ? "700" : "400");
    const promise = (async () => {
      try {
        let source;
        if (item.localHandle && typeof item.localHandle.getFile === "function") {
          const f = await item.localHandle.getFile();
          source = await f.arrayBuffer();
        } else if (item.localFile && typeof item.localFile.arrayBuffer === "function") {
          source = await item.localFile.arrayBuffer();
        } else {
          const remoteUrl = item.url || `/api/fonts/files/${encodeURIComponent(item.filename)}`;
          const cachedAb = await offlineAssetsManager.readAssetArrayBuffer(remoteUrl).catch(() => null);
          source = cachedAb || `url("${remoteUrl}")`;
        }
        const ff = new window.FontFace(item.family, source, { weight });
        await ff.load();
        document.fonts.add(ff);
        return true;
      } catch {
        return false;
      }
    })();
    loadedFontsCache.set(key, promise);
    return promise;
  }

  async function ensureFontFaceLoaded(family) {
    if (!family || typeof window.FontFace !== "function") return;
    const seq = ++fontLoadSeq;
    const matches = S.fontFiles.filter((f) => f.family === family);
    const results = matches.length ? await Promise.all(matches.map(loadSingleFontEntry)) : [];
    const comp = Compositor();
    let docLoaded = false;
    if (comp && typeof comp.ensureCanvasFontReady === "function") {
      docLoaded = await comp.ensureCanvasFontReady(family, {
        bold: Boolean(S.settings?.subtitle_style?.bold),
        sizePx: S.settings?.subtitle_style?.arabic_font_size || 80,
      }).catch(() => false);
    }
    // Only redraw if this font is STILL the latest requested font (anti-race!)
    if (seq === fontLoadSeq && (docLoaded || results.some(Boolean))) {
      CanvasLoop.markDirty();
    }
  }

  function loadFontFamilyLazy(family) {
    if (!family || typeof window.FontFace !== "function") return Promise.resolve(false);
    const matches = S.fontFiles.filter((f) => f.family === family);
    if (!matches.length) return Promise.resolve(false);
    return Promise.all(matches.map(loadSingleFontEntry)).then((r) => r.some(Boolean));
  }

  let fontCardObserver = null;
  function observeLazyFontCards() {
    if (fontCardObserver) {
      try { fontCardObserver.disconnect(); } catch { /* ignore */ }
      fontCardObserver = null;
    }
    const cards = document.querySelectorAll(".flow-font-card[data-font-family]");
    if (!cards.length) return;
    if (S.settings?.subtitle_style?.font_family) {
      loadFontFamilyLazy(S.settings.subtitle_style.font_family);
    }
    if (typeof window.IntersectionObserver === "function") {
      fontCardObserver = new window.IntersectionObserver((entries, obs) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          const fam = entry.target.dataset.fontFamily;
          if (fam) loadFontFamilyLazy(fam);
          obs.unobserve(entry.target);
        }
      }, { rootMargin: "120px" });
      cards.forEach((c) => fontCardObserver.observe(c));
    } else {
      // Fallback for environments without IntersectionObserver: load only first 4 visible cards lazily
      Array.from(cards).slice(0, 4).forEach((c) => {
        if (c.dataset.fontFamily) loadFontFamilyLazy(c.dataset.fontFamily);
      });
    }
  }

  /* =====================================================================
     4. Uncompressed Original-Video Segment Review (Moving Video + Native Audio!)
     ===================================================================== */
  let reviewPlaySeq = 0;

  function reviewAudioEl() {
    return $("flow-review-audio");
  }

  function preloadReviewAudio(projectId, mediaId) {
    // In web-vercel we NEVER load compressed 32 kbps Whisper audio for playback —
    // Text Review plays directly from the original local <video> (sourceFile ObjectURL) at 100% native quality!
    if (isWebMode()) return;
    const el = reviewAudioEl();
    if (!el || !projectId || !mediaId) return;
    const url = `/api/projects/${projectId}/source-media/${mediaId}/audio`;
    if (S.reviewAudioUrl === url && S.reviewAudioReady) return;
    S.reviewAudioUrl = url;
    S.reviewAudioReady = false;
  }

  function syncReviewPlayButtons() {
    document.querySelectorAll("[data-action='play-seg']").forEach((btn) => {
      const playing = Boolean(S.reviewSegId && btn.dataset.segId === S.reviewSegId);
      btn.classList.toggle("is-playing", playing);
      btn.textContent = playing ? "⏹" : "▶";
      btn.title = playing ? T("s4_stop_seg") : T("s4_play_seg");
      btn.setAttribute("aria-label", playing ? T("s4_stop_seg") : T("s4_play_seg"));
    });
  }

  function stopReviewAudio({ pauseVideo = true } = {}) {
    reviewPlaySeq += 1;
    const el = reviewAudioEl();
    if (el && !el.paused) {
      try { el.pause(); } catch { /* ignore */ }
    }
    const wasReviewPlaying = Boolean(S.reviewSegId);
    S.reviewSegId = null;
    S.reviewSegEnd = null;
    if (pauseVideo && wasReviewPlaying && stageVideo && !stageVideo.paused) {
      try { stageVideo.pause(); } catch { /* ignore */ }
    }
    syncReviewPlayButtons();
  }

  async function playReviewSegment(seg) {
    if (!seg) return;
    // Clicking the currently-playing segment toggles Stop/Pause cleanly
    if (S.reviewSegId === seg.id && stageVideo && !stageVideo.paused) {
      stopReviewAudio({ pauseVideo: true });
      return;
    }

    ShortPreview.stop();
    const el = reviewAudioEl();
    if (el && !el.paused) {
      try { el.pause(); } catch { /* ignore */ }
    }
    clearFfmpegOverlayDom();

    if (!stageVideo) {
      mountLiveStageIfPresent();
    }
    if (!stageVideo || !stageVideo.src) {
      toast(T("sp_no_video"));
      return;
    }

    const seq = ++reviewPlaySeq;
    const startSec = Math.max(0, Number(seg.start) || 0);
    const endSec = Math.max(startSec + 0.15, Number(seg.end) || (startSec + 2));

    S.reviewSegId = seg.id;
    S.reviewSegEnd = endSec;
    syncReviewPlayButtons();

    // Play directly on the original <video> element with full uncompressed native audio + moving frames!
    stageVideo.muted = false;
    const muteBtn = document.querySelector("[data-stage-mute-btn]");
    if (muteBtn) muteBtn.textContent = "🔊";
    try {
      stageVideo.currentTime = startSec;
    } catch { /* metadata loading */ }
    CanvasLoop.markDirty();

    try {
      await stageVideo.play();
      if (seq !== reviewPlaySeq) return;
      syncStagePlayBtn();
      syncReviewPlayButtons();
    } catch {
      if (seq === reviewPlaySeq) {
        stopReviewAudio({ pauseVideo: false });
      }
    }
  }

  /* =====================================================================
     5. Decoupled Background Job Manager (Survives Step Changes & Refresh)
     ===================================================================== */
  const BG_JOBS = new Map();

  function bgKey(projectId, mediaId) {
    return `${projectId}:${mediaId}`;
  }
  function getBgEntry(projectId, mediaId) {
    if (!projectId || !mediaId) return null;
    const key = bgKey(projectId, mediaId);
    if (!BG_JOBS.has(key)) {
      BG_JOBS.set(key, {
        key, projectId, mediaId,
        trStatus: "idle", trPhase: "transcribing", trPct: 0, trEta: "", trJobId: null, trError: "", trQuotaExhausted: false,
        tlStatus: "idle", tlPct: 0, tlEta: "", tlJobId: null, tlError: "",
        ready: false, readyMode: null, wantAction: null, trimStart: null, trimEnd: null,
        trPromise: null, tlPromise: null,
      });
    }
    return BG_JOBS.get(key);
  }
  function activeBg() {
    return S.projectId && S.mediaId ? getBgEntry(S.projectId, S.mediaId) : null;
  }

  function updateBgUi() {
    const pill = $("flow-bg-pill");
    const entry = activeBg();
    if (!entry || S.view === "home") {
      pill.hidden = true;
      return;
    }

    let text = "";
    let cls = "";
    if (entry.trStatus === "running") {
      const p = Math.round(entry.trPct || 0);
      text = entry.trPhase === "extracting_audio" ? T("bg_extracting", p) : T("bg_transcribing", p);
    } else if (entry.tlStatus === "running") {
      text = T("bg_translating", Math.round(entry.tlPct || 0));
    } else if (entry.tlStatus === "approving") {
      text = T("bg_approving");
    } else if (entry.trStatus === "error" || entry.tlStatus === "error") {
      text = T("bg_error");
      cls = "is-err";
    } else if (entry.ready) {
      text = T("bg_ready");
      cls = "is-ok";
    } else if (entry.trStatus === "completed") {
      text = T("bg_transcribed");
      cls = "is-ok";
    }

    pill.hidden = !text;
    const bgIco = cls === "is-ok" ? ICONS.checkCircle : cls === "is-err" ? ICONS.alertCircle : ICONS.loader;
    pill.innerHTML = text ? `${bgIco}<span>${esc(text)}</span>` : "";
    pill.classList.remove("is-ok", "is-err");
    if (cls) pill.classList.add(cls);

    const s3Note = document.querySelector("[data-s3-tr-status]");
    if (s3Note) {
      if (entry.trStatus === "running") {
        s3Note.textContent = T("s3_tr_status_busy", Math.round(entry.trPct || 0));
        s3Note.className = "flow-muted";
      } else if (entry.trStatus === "completed") {
        s3Note.textContent = T("s3_tr_status_done");
        s3Note.className = "flow-badge-instant";
      } else {
        s3Note.textContent = "";
      }
    }

    const waitBox = document.querySelector("[data-bg-wait]");
    if (waitBox) {
      const lbl = waitBox.querySelector("[data-bg-wait-label]");
      const pctEl = waitBox.querySelector("[data-bg-wait-pct]");
      const bar = waitBox.querySelector("[data-bg-wait-bar]");
      const meta = waitBox.querySelector("[data-bg-wait-meta]");
      let pct = 0;
      let eta = "";
      if (entry.wantAction === "skip") {
        pct = entry.trStatus === "running" ? Math.round(entry.trPct * 0.95) : entry.ready ? 100 : 96;
        eta = entry.trEta;
      } else {
        if (entry.trStatus === "running") { pct = Math.round(entry.trPct * 0.45); eta = entry.trEta; }
        else if (entry.tlStatus === "running") { pct = Math.round(45 + entry.tlPct * 0.5); eta = entry.tlEta; }
        else if (entry.tlStatus === "approving") pct = 97;
        else if (entry.ready) pct = 100;
        else if (entry.trStatus === "completed") pct = 45;
      }
      if (lbl) lbl.textContent = text || T("s4_wait_title");
      if (pctEl) pctEl.textContent = `${Math.max(0, Math.min(100, pct))}%`;
      if (bar) bar.style.width = `${Math.max(2, Math.min(100, pct))}%`;
      if (meta) meta.textContent = eta || "";
    }
  }

  async function approveAllGroups(projectId, mediaId) {
    const base = `/api/projects/${projectId}/source-media/${mediaId}/translation`;
    const doc = await api(base);
    for (const item of ["transcript", "translation", "metadata"]) {
      const cur = (doc.approvals || {})[item] || "ai_draft";
      if (cur === "approved") continue;
      if (cur !== "reviewed") {
        await api(`${base}/approvals`, { method: "PUT", body: JSON.stringify({ item, status: "reviewed" }) });
      }
      await api(`${base}/approvals`, { method: "PUT", body: JSON.stringify({ item, status: "approved" }) });
    }
    return api(base);
  }

  function rebuildCanvasCues() {
    if (!S.textsDoc || !S.settings || !Compositor()) { S.canvasCues = []; return; }
    S.canvasCues = Compositor().buildCanvasCues(S.textsDoc.segments || [], S.settings.subtitle_style);
    CanvasLoop.markDirty();
  }

  /* =====================================================================
     5b. Web/Vercel Mode Orchestrator (Username+Password Auth + Local Folder + Client AI)
     ===================================================================== */
  let loginLockTimer = null;

  function clearLoginLockTimer() {
    if (loginLockTimer) {
      window.clearInterval(loginLockTimer);
      loginLockTimer = null;
    }
  }

  function formatCountdownMmSs(sec) {
    const s = Math.max(0, Math.ceil(Number(sec) || 0));
    const m = Math.floor(s / 60);
    const rem = s % 60;
    return `${String(m).padStart(2, "0")}:${String(rem).padStart(2, "0")}`;
  }

  function applyLoginLockoutUi() {
    const modal = document.querySelector("[data-web-login-modal]");
    if (!modal) {
      clearLoginLockTimer();
      return;
    }
    const errEl = modal.querySelector("[data-web-login-error]");
    const btn = modal.querySelector("[data-web-login-submit]");
    const userEl = modal.querySelector("[data-web-login-user]");
    const passEl = modal.querySelector("[data-web-login-pass]");
    const remSec = Math.ceil((Number(S.webAuth.lockUntilMs) - Date.now()) / 1000);
    if (remSec > 0) {
      S.webAuth.locked = true;
      const mmss = formatCountdownMmSs(remSec);
      if (errEl) {
        errEl.textContent = T("login_locked_msg", mmss);
        errEl.hidden = false;
      }
      if (btn) {
        btn.disabled = true;
        btn.innerHTML = `${ICONS.lock}<span>${esc(T("login_locked_btn", mmss))}</span>`;
      }
      if (userEl) userEl.disabled = true;
      if (passEl) passEl.disabled = true;
    } else {
      clearLoginLockTimer();
      S.webAuth.locked = false;
      S.webAuth.lockUntilMs = 0;
      if (btn) {
        btn.disabled = false;
        btn.innerHTML = `${ICONS.lock}<span>${esc(T("login_submit"))}</span>`;
      }
      if (userEl) userEl.disabled = false;
      if (passEl) passEl.disabled = false;
      if (errEl && errEl.textContent) {
        errEl.hidden = true;
        errEl.textContent = "";
      }
    }
  }

  function startLoginLockoutCountdown(retryAfterSeconds) {
    const sec = Math.max(1, Math.ceil(Number(retryAfterSeconds) || 1200));
    S.webAuth.locked = true;
    S.webAuth.remainingAttempts = 0;
    S.webAuth.lockUntilMs = Date.now() + sec * 1000;
    clearLoginLockTimer();
    applyLoginLockoutUi();
    loginLockTimer = window.setInterval(applyLoginLockoutUi, 1000);
  }

  async function checkWebAuthStatus() {
    if (!isWebMode() || !runtimeFeatures().login_auth) {
      S.webAuth = { checked: true, authenticated: true, username: "", locked: false, failedAttempts: 0, remainingAttempts: 20, maxAttempts: 20, lockUntilMs: 0 };
      renderWebTopbarControls();
      return S.webAuth;
    }
    try {
      const res = await fetch("/api/auth", {
        method: "GET",
        credentials: "same-origin",
        cache: "no-store",
      });
      if (res.ok) {
        const data = await res.json();
        const locked = Boolean(data && data.locked && Number(data.retry_after_seconds) > 0);
        S.webAuth = {
          checked: true,
          authenticated: Boolean(data && data.authenticated),
          username: String(data?.username || ""),
          locked,
          failedAttempts: Number(data?.failed_attempts) || 0,
          remainingAttempts: data?.remaining_attempts != null ? Number(data.remaining_attempts) : 20,
          maxAttempts: Number(data?.max_attempts) || 20,
          lockUntilMs: locked ? (Date.now() + Number(data.retry_after_seconds) * 1000) : 0,
        };
      } else {
        S.webAuth = { checked: true, authenticated: false, username: "", locked: false, failedAttempts: 0, remainingAttempts: 20, maxAttempts: 20, lockUntilMs: 0 };
      }
    } catch {
      S.webAuth = { checked: true, authenticated: false, username: "", locked: false, failedAttempts: 0, remainingAttempts: 20, maxAttempts: 20, lockUntilMs: 0 };
    }
    renderWebTopbarControls();
    return S.webAuth;
  }

  function positionAsrPopover() {
    const toggleBtn = $("flow-asr-toggle");
    const pop = $("flow-asr-popover");
    if (!toggleBtn || !pop || pop.hidden) return;
    if (typeof toggleBtn.getBoundingClientRect !== "function") return;
    const rect = toggleBtn.getBoundingClientRect();
    const vw = window.innerWidth || 1280;
    const vh = window.innerHeight || 800;
    const margin = vw <= 480 ? 10 : 12;
    const popW = Math.min(352, Math.max(240, vw - margin * 2));
    const isRtl = document.documentElement.dir === "rtl";
    // Center on narrow mobile screens; otherwise align trailing edge with trigger button and clamp inside viewport
    let left = vw <= 540
      ? (vw - popW) / 2
      : (isRtl ? rect.left : (rect.right - popW));
    left = Math.max(margin, Math.min(vw - popW - margin, left));
    const top = Math.max(margin, Math.min(vh - 140, rect.bottom + 8));
    pop.style.width = `${Math.round(popW)}px`;
    pop.style.left = `${Math.round(left)}px`;
    pop.style.right = "auto";
    pop.style.top = `${Math.round(top)}px`;
    pop.style.maxHeight = `${Math.max(220, Math.round(vh - top - margin))}px`;
  }

  function renderAsrWidget() {
    const widget = $("flow-asr-widget");
    const toggleBtn = $("flow-asr-toggle");
    const pop = $("flow-asr-popover");
    if (!widget || !toggleBtn || !pop) return;
    if (!isWebMode()) {
      widget.hidden = true;
      pop.hidden = true;
      return;
    }
    widget.hidden = false;
    const quota = getCohereQuota();
    const snap = quota ? quota.getSnapshot() : {
      limit: 1000, used: 0, remaining: 1000, pctUsed: 0, pctRemaining: 100,
      estRemainingMinutes: 1800, rpmUsed: 0, rpmLimit: 20, rpmSafeCap: 19,
    };
    const displayProv = S.asrProvider === "groq" ? "groq" : "cohere";
    const isCohere = displayProv === "cohere";
    const remTone = snap.remaining <= 0 ? " is-low" : snap.remaining <= 150 ? " is-warn" : "";
    const badgeCls = isCohere ? "is-cohere" : "is-groq";
    const shortName = isCohere ? "Cohere 2.0" : "Groq";
    const badgeLbl = isCohere ? T("asr_badge_cohere") : T("asr_badge_groq");
    const estShort = fmtQuotaMinutes(snap.estRemainingMinutes);

    // Ultra-compact single-row pill in the topbar (zero overflow/overlap);
    // full WAV HQ badge, progress bar, estimated hours, live RPM & engine controls live inside the popover.
    toggleBtn.classList.toggle("is-cohere", isCohere);
    toggleBtn.classList.toggle("is-groq", !isCohere);
    toggleBtn.setAttribute("aria-expanded", String(Boolean(S.asrPopoverOpen)));
    toggleBtn.title = `${badgeLbl} · ${snap.remaining}/${snap.limit} (~${estShort})`;
    toggleBtn.innerHTML = `<span class="flow-asr-pill-eng ${badgeCls}"><i class="flow-asr-dot" aria-hidden="true"></i><span>${esc(shortName)}</span></span>`
      + `<span class="flow-asr-sep" aria-hidden="true"></span>`
      + `<span class="flow-quota-chip${remTone}"><b>${snap.remaining}</b><span>/${snap.limit}</span></span>`;

    pop.hidden = !S.asrPopoverOpen;
    if (!S.asrPopoverOpen) return;

    const cfg = S.asrConfig || {};
    const cohereConfigured = cfg.loaded ? Boolean(cfg.has_cohere) : true;
    const groqConfigured = cfg.loaded ? Boolean(cfg.has_groq) : true;
    const monthDisplay = snap.month || (snap.monthKey || "").replace("clipflow_cohere_quota_", "");

    // FAITHFUL & NON-RESETTABLE COHERE QUOTA POPOVER (read-only stats + Cohere Dashboard link)
    pop.innerHTML = `<div class="flow-asr-pop-head">
        <div class="flow-asr-pop-head-meta">
          <h3 class="flow-asr-pop-title">${esc(T("asr_widget_title"))}</h3>
          <span class="flow-asr-badge ${badgeCls}"><i class="flow-asr-dot" aria-hidden="true"></i>${esc(badgeLbl)}</span>
        </div>
        <button type="button" class="flow-asr-pop-close" data-action="asr-pop-close" aria-label="×">×</button>
      </div>
      <div class="flow-quota-card">
        <div class="flow-quota-row">
          <span class="flow-quota-sub">${esc(T("asr_quota_label"))}</span>
          <span class="flow-quota-big">${esc(T("asr_quota_of", snap.remaining, snap.limit))}</span>
        </div>
        <div class="flow-quota-track${remTone}"><i style="width:${snap.pctRemaining}%"></i></div>
        <div class="flow-quota-row">
          <span class="flow-quota-sub">${esc(T("asr_quota_used_of", snap.used, snap.limit))}</span>
          <span class="flow-asr-rpm-chip">${esc(T("asr_quota_rpm", snap.rpmUsed, snap.rpmLimit))}</span>
        </div>
        <div class="flow-quota-row">
          <span class="flow-quota-sub">${esc(T("asr_quota_est", estShort))}</span>
          <span class="flow-quota-month">${esc(monthDisplay)} UTC</span>
        </div>
        <div class="flow-quota-meta">
          <span class="flow-quota-readonly-note">${esc(T("asr_quota_auto_note"))}</span>
          <a class="flow-quota-dash-link" href="https://dashboard.cohere.com" target="_blank" rel="noopener noreferrer">${ICONS.globe}<span>${esc(T("asr_quota_dash_link"))}</span></a>
        </div>
      </div>
      <div class="flow-asr-engines">
        <span class="flow-asr-engines-lbl">${esc(T("asr_engine_section"))}</span>
        <button type="button" class="flow-asr-eng-opt${isCohere ? " is-active" : ""}" data-action="asr-pick-provider" data-provider="cohere">
          <div>
            <strong>${esc(T("asr_opt_cohere_title"))}</strong>
            <small>${esc(T("asr_opt_cohere_sub"))}</small>
          </div>
          <span class="flow-asr-eng-tag is-cohere">${esc(cohereConfigured ? T("asr_opt_cohere_tag") : T("asr_opt_not_configured"))}</span>
        </button>
        <button type="button" class="flow-asr-eng-opt${!isCohere ? " is-active is-groq" : ""}" data-action="asr-pick-provider" data-provider="groq">
          <div>
            <strong>${esc(T("asr_opt_groq_title"))}</strong>
            <small>${esc(T("asr_opt_groq_sub"))}</small>
          </div>
          <span class="flow-asr-eng-tag is-groq">${esc(groqConfigured ? T("asr_opt_groq_tag") : T("asr_opt_not_configured"))}</span>
        </button>
      </div>
      <p class="flow-asr-lock-note">${esc(T("asr_lock_note"))}</p>`;
    positionAsrPopover();
  }

  function renderWebTopbarControls() {
    renderAsrWidget();
    const rightEl = document.querySelector(".flow-topbar-controls") || document.querySelector(".flow-topbar-end");
    if (!rightEl) return;
    let btn = rightEl.querySelector("[data-web-logout-btn]");
    const showLogout = isWebMode() && runtimeFeatures().login_auth && S.webAuth.authenticated;
    if (!showLogout) {
      if (btn) btn.remove();
      return;
    }
    if (!btn) {
      btn = document.createElement("button");
      btn.type = "button";
      btn.className = "flow-web-logout-btn";
      btn.dataset.webLogoutBtn = "1";
      btn.dataset.action = "web-logout";
      rightEl.appendChild(btn);
    }
    btn.innerHTML = `${ICONS.logOut}<span class="flow-logout-lbl">${esc(T("login_logout"))}</span>`;
    btn.title = S.webAuth.username ? `${T("login_logout")} (${S.webAuth.username})` : T("login_logout");
  }

  function closeWebLoginModal() {
    clearLoginLockTimer();
    const modal = document.querySelector("[data-web-login-modal]");
    if (modal) modal.remove();
  }

  function showWebLoginModal(errMsg = "") {
    if (!isWebMode() || !runtimeFeatures().login_auth) return;
    const prevUser = document.querySelector("[data-web-login-user]")?.value || "";
    closeWebLoginModal();
    const wrap = document.createElement("div");
    wrap.className = "flow-login-backdrop";
    wrap.dataset.webLoginModal = "1";
    wrap.innerHTML = `<div class="flow-login-card" role="dialog" aria-modal="true" aria-labelledby="flow-login-heading">
      <div class="flow-login-head">
        ${iconBadge("lock")}
        <h2 id="flow-login-heading">${esc(T("login_title"))}</h2>
        <p>${esc(T("login_sub"))}</p>
      </div>
      <form class="flow-login-form" data-web-login-form novalidate>
        <label class="flow-field">
          <span>${esc(T("login_user_label"))}</span>
          <input type="text" data-web-login-user autocomplete="username" placeholder="${esc(T("login_user_ph"))}" value="${esc(prevUser)}" required>
        </label>
        <label class="flow-field">
          <span>${esc(T("login_pass_label"))}</span>
          <div class="flow-pass-wrap">
            <input type="password" data-web-login-pass autocomplete="current-password" placeholder="${esc(T("login_pass_ph"))}" required>
            <button type="button" class="flow-pass-toggle" data-action="toggle-login-pass" aria-label="${esc(T("login_show_pass"))}" title="${esc(T("login_show_pass"))}">${ICONS.eye}</button>
          </div>
        </label>
        <p class="flow-login-err" data-web-login-error ${errMsg ? "" : "hidden"}>${esc(errMsg)}</p>
        <button type="submit" class="flow-btn flow-btn-primary flow-btn-lg flow-btn-full" data-web-login-submit>${ICONS.lock}<span>${esc(T("login_submit"))}</span></button>
      </form>
    </div>`;
    document.body.appendChild(wrap);
    const remLockSec = Math.ceil((Number(S.webAuth.lockUntilMs) - Date.now()) / 1000);
    if (S.webAuth.locked && remLockSec > 0) {
      startLoginLockoutCountdown(remLockSec);
      return;
    }
    const focusEl = prevUser
      ? wrap.querySelector("[data-web-login-pass]")
      : wrap.querySelector("[data-web-login-user]");
    if (focusEl) window.setTimeout(() => focusEl.focus(), 20);
  }

  async function submitWebLogin(username, password) {
    if (S.webAuth.locked && Number(S.webAuth.lockUntilMs) > Date.now()) {
      applyLoginLockoutUi();
      return false;
    }
    const errEl = document.querySelector("[data-web-login-error]");
    const btn = document.querySelector("[data-web-login-submit]");
    if (errEl) { errEl.hidden = true; errEl.textContent = ""; }
    if (btn) {
      btn.disabled = true;
      btn.innerHTML = `${ICONS.loader}<span>${esc(T("login_checking"))}</span>`;
    }
    try {
      const res = await fetch("/api/auth", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username: String(username || "").trim(), password: String(password || "") }),
      });
      const data = await res.json().catch(() => ({}));
      if (res.status === 429 || data.locked) {
        const hdrRetry = Number(res.headers.get("Retry-After"));
        const retrySec = Number(data.retry_after_seconds) || (Number.isFinite(hdrRetry) && hdrRetry > 0 ? hdrRetry : 1200);
        startLoginLockoutCountdown(retrySec);
        return false;
      }
      if (!res.ok || !data.authenticated) {
        const maxAtt = Number(data.max_attempts) || 20;
        const hasRem = data.remaining_attempts !== undefined && data.remaining_attempts !== null && Number.isFinite(Number(data.remaining_attempts));
        S.webAuth.failedAttempts = Number(data.failed_attempts) || (S.webAuth.failedAttempts + 1);
        S.webAuth.remainingAttempts = hasRem ? Math.max(0, Number(data.remaining_attempts)) : Math.max(0, maxAtt - S.webAuth.failedAttempts);
        S.webAuth.maxAttempts = maxAtt;
        if (errEl) {
          errEl.textContent = hasRem
            ? T("login_wrong_remaining", S.webAuth.remainingAttempts, maxAtt)
            : (data.detail || (S.lang === "ar" ? "بيانات الدخول غير صحيحة." : S.lang === "en" ? "Invalid username or password." : "Username o password non corretti."));
          errEl.hidden = false;
        }
        if (btn) {
          btn.disabled = false;
          btn.innerHTML = `${ICONS.lock}<span>${esc(T("login_submit"))}</span>`;
        }
        return false;
      }
      clearLoginLockTimer();
      S.webAuth = {
        checked: true,
        authenticated: true,
        username: String(data.username || username || "").trim(),
        locked: false,
        failedAttempts: 0,
        remainingAttempts: Number(data.max_attempts) || 20,
        maxAttempts: Number(data.max_attempts) || 20,
        lockUntilMs: 0,
      };
      closeWebLoginModal();
      renderWebTopbarControls();
      return true;
    } catch {
      if (errEl) {
        errEl.textContent = S.lang === "ar" ? "تعذر الاتصال بالخادم." : S.lang === "en" ? "Unable to reach server." : "Impossibile contattare il server.";
        errEl.hidden = false;
      }
      if (btn) {
        btn.disabled = false;
        btn.innerHTML = `${ICONS.lock}<span>${esc(T("login_submit"))}</span>`;
      }
      return false;
    }
  }

  async function webLogout() {
    CanvasLoop.stop();
    ShortPreview.stop();
    stopReviewAudio();
    stopStageMusic();
    exclusiveMusicPreview.stopPreview({ notify: false });
    if (stageVideo && !stageVideo.paused) {
      try { stageVideo.pause(); } catch { /* ignore */ }
    }
    try {
      await fetch("/api/auth", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "logout" }),
      });
    } catch { /* ignore */ }
    S.webAuth = { checked: true, authenticated: false, username: "" };
    renderWebTopbarControls();
    toast(T("login_logged_out"));
    showWebLoginModal();
  }

  async function syncWebWorkspaceState() {
    if (!isWebMode() || !FSStore()) return { status: "ready", folderName: "" };
    const ws = FSStore().getWorkspaceState();
    S.webWorkspace = {
      status: ws.status || "uninitialized",
      folderName: ws.folderName || "",
      fallback: ws.status === "fallback",
    };
    return S.webWorkspace;
  }

  function renderWebReconnectBar() {
    const mainEl = document.querySelector(".flow-main");
    if (!mainEl) return;
    let bar = mainEl.querySelector("[data-ws-top-bar]");
    if (!isWebMode() || !FSStore() || S.webWorkspace.status !== "needs-permission") {
      if (bar) bar.remove();
      return;
    }
    if (!bar) {
      bar = document.createElement("div");
      bar.className = "flow-ws-top-bar";
      bar.dataset.wsTopBar = "1";
      mainEl.insertBefore(bar, mainEl.firstChild);
    }
    const folderName = S.webWorkspace.folderName || "ClipFlow";
    bar.innerHTML = `<div class="flow-ws-banner-body" style="align-items:center">
      ${iconBadge("folderOpen", { small: true })}
      <div>
        <strong style="font-size:14.5px;display:block">${esc(T("web_ws_reopen_title", folderName))}</strong>
        <span class="flow-muted" style="font-size:13px">${esc(T("web_ws_reopen_sub"))}</span>
      </div>
    </div>
    <div class="flow-ws-banner-actions">
      <button type="button" class="flow-btn flow-btn-primary flow-btn-sm" data-action="web-reopen-workspace">${ICONS.folderOpen}<span>${esc(T("web_ws_reopen_btn", folderName))}</span></button>
      <button type="button" class="flow-link" data-action="web-pick-workspace">${esc(T("web_ws_change_btn"))}</button>
    </div>`;
  }

  async function ensureWebWorkspaceReadyFromGesture() {
    if (!isWebMode() || !FSStore()) return true;
    const ws = await syncWebWorkspaceState();
    if (ws.status === "ready" || ws.status === "fallback") return true;
    if (ws.status === "needs-permission") {
      const req = await FSStore().requestWorkspacePermission();
      await syncWebWorkspaceState();
      renderWebReconnectBar();
      return req.status === "ready";
    }
    try {
      await FSStore().pickWorkspaceFolder();
      await syncWebWorkspaceState();
      await loadPreferencesFromDisk();
      applyTheme(S.theme, { persist: false });
      applyStaticLabels();
      return true;
    } catch (err) {
      if (err && err.name === "AbortError") return false;
      toast(err.message || T("web_ws_pick_first"));
      return false;
    }
  }

  function formatSrtTimestamp(sec) {
    const totalMs = Math.max(0, Math.round((Number(sec) || 0) * 1000));
    const h = Math.floor(totalMs / 3600000);
    const m = Math.floor((totalMs % 3600000) / 60000);
    const s = Math.floor((totalMs % 60000) / 1000);
    const ms = totalMs % 1000;
    return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")},${String(ms).padStart(3, "0")}`;
  }

  function buildReadableTextAndSrt(segments, field) {
    const txtLines = [];
    const srtBlocks = [];
    let idx = 0;
    for (const seg of (segments || [])) {
      const text = String(seg?.[field] ?? seg?.text ?? "").trim();
      if (!text) continue;
      idx += 1;
      txtLines.push(text);
      srtBlocks.push(
        `${idx}\n${formatSrtTimestamp(seg.start)} --> ${formatSrtTimestamp(seg.end)}\n${text}\n`,
      );
    }
    return { txt: txtLines.join("\n"), srt: srtBlocks.join("\n") };
  }

  async function writeWebReadableTextExports(projectId, doc, { includeOriginal = false } = {}) {
    if (!isWebMode() || !FSStore() || !projectId || !doc) return;
    const segs = Array.isArray(doc.segments) ? doc.segments : [];
    if (!segs.length) return;
    try {
      if (includeOriginal) {
        const orig = buildReadableTextAndSrt(segs, "text");
        await FSStore().writeTextExports(projectId, "Trascrizione_Originale", orig.txt, orig.srt);
        return;
      }
      const arOut = buildReadableTextAndSrt(segs, "ar");
      await FSStore().writeTextExports(projectId, "Testo_Arabo", arOut.txt, arOut.srt);
      if (doc.model !== "passthrough-original") {
        const itOut = buildReadableTextAndSrt(segs, "it");
        await FSStore().writeTextExports(projectId, "Traduzione_Italiano", itOut.txt, itOut.srt);
      }
    } catch { /* non-fatal readable export */ }
  }

  async function webFetchJson(url, options = {}, { max429Retries = 4 } = {}) {
    for (let attempt = 0; attempt <= max429Retries; attempt += 1) {
      const headers = { ...(options.headers || {}) };
      if (options.body && !(options.body instanceof FormData)) {
        headers["Content-Type"] = "application/json";
      }
      const res = await fetch(url, { ...options, headers, credentials: "same-origin" });
      if (res.status === 401) {
        S.webAuth = { ...S.webAuth, checked: true, authenticated: false, username: "" };
        renderWebTopbarControls();
        showWebLoginModal();
        throw await errorFrom(res);
      }
      if (res.status === 429 && attempt < max429Retries) {
        let waitSec = 3 * (2 ** attempt);
        const hdr = res.headers.get("Retry-After");
        if (hdr && Number.isFinite(Number(hdr))) {
          waitSec = Math.max(1, Math.min(35, Number(hdr)));
        } else {
          try {
            const payload = await res.json();
            if (payload && Number.isFinite(Number(payload.retry_after_seconds))) {
              waitSec = Math.max(1, Math.min(35, Number(payload.retry_after_seconds)));
            }
          } catch { /* ignore */ }
        }
        await sleep(waitSec * 1000);
        continue;
      }
      if (!res.ok) throw await errorFrom(res);
      return res.json();
    }
    throw new Error(S.lang === "ar" ? "الخدمة مشغولة حالياً، حاول بعد لحظات." : S.lang === "en" ? "AI service temporarily busy, please try again shortly." : "Servizio AI temporaneamente occupato, riprova tra poco.");
  }

  function probeLocalVideoMetadata(file) {
    return new Promise((resolve) => {
      if (!file || typeof URL === "undefined") {
        resolve({ duration_seconds: 0, width: 0, height: 0 });
        return;
      }
      const url = URL.createObjectURL(file);
      const vid = document.createElement("video");
      vid.preload = "metadata";
      vid.muted = true;
      const done = (meta) => {
        try { URL.revokeObjectURL(url); } catch { /* ignore */ }
        resolve(meta);
      };
      const timer = window.setTimeout(() => done({ duration_seconds: 0, width: 0, height: 0 }), 5000);
      vid.onerror = () => { window.clearTimeout(timer); done({ duration_seconds: 0, width: 0, height: 0 }); };
      vid.onloadedmetadata = () => {
        window.clearTimeout(timer);
        done({
          duration_seconds: Number.isFinite(vid.duration) ? Number(vid.duration.toFixed(2)) : 0,
          width: Number(vid.videoWidth) || 0,
          height: Number(vid.videoHeight) || 0,
        });
      };
      vid.src = url;
    });
  }

  function probeLocalAudioDuration(file) {
    return new Promise((resolve) => {
      if (!file || typeof URL === "undefined") { resolve(0); return; }
      const url = URL.createObjectURL(file);
      const au = document.createElement("audio");
      au.preload = "metadata";
      const done = (d) => { try { URL.revokeObjectURL(url); } catch { /* ignore */ } resolve(d); };
      const timer = window.setTimeout(() => done(0), 4000);
      au.onerror = () => { window.clearTimeout(timer); done(0); };
      au.onloadedmetadata = () => {
        window.clearTimeout(timer);
        done(Number.isFinite(au.duration) ? Number(au.duration.toFixed(2)) : 0);
      };
      au.src = url;
    });
  }

  function attachWordsToSegments(segments, words) {
    const wordList = Array.isArray(words) ? words : [];
    return (segments || []).map((seg) => {
      if (Array.isArray(seg.words) && seg.words.length) {
        return { ...seg, words: seg.words.map((w) => ({ word: w.word, start: w.start, end: w.end })) };
      }
      const segWords = wordList.filter((w) => {
        const mid = ((Number(w.start) || 0) + (Number(w.end) || 0)) / 2;
        return mid >= (Number(seg.start) || 0) - 0.08 && mid <= (Number(seg.end) || 0) + 0.08;
      });
      return { ...seg, words: segWords };
    });
  }

  async function waitWithLiveCountdown(totalSeconds, onTick) {
    let rem = Math.max(1, Math.ceil(Number(totalSeconds) || 1));
    while (rem > 0) {
      if (typeof onTick === "function") onTick(rem);
      await sleep(1000);
      rem -= 1;
    }
  }

  /**
   * Sends ONE audio chunk to /api/transcribe-chunk with EXPLICIT provider lock.
   * STRICT ANTI-GROQ RULE: When provider === "cohere", NEVER falls back to Groq on ANY error
   * (429 temp rate limit, 429 monthly quota_exhausted, 503, 5xx, timeout).
   */
  async function postWebAsrChunk(chunk, { provider, language = "ar", entry = null, chunkId = "" } = {}) {
    const lockedProvider = provider === "groq" ? "groq" : "cohere";
    const quota = lockedProvider === "cohere" ? getCohereQuota() : null;
    const maxAttempts = 3;

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      // Automatic 20 req/min sliding-window pacing on Cohere (pauses before hitting 20/min)
      if (lockedProvider === "cohere" && quota) {
        let waitMs = quota.getPacingWaitMs();
        while (waitMs > 0) {
          const secs = Math.max(1, Math.ceil(waitMs / 1000));
          await waitWithLiveCountdown(secs, (s) => {
            if (entry) {
              entry.trEta = T("asr_pacing_wait", s);
              updateBgUi();
            }
            renderAsrWidget();
          });
          waitMs = quota.getPacingWaitMs();
        }
      }

      const fd = new FormData();
      const defaultName = lockedProvider === "cohere" ? "chunk.wav" : "chunk.m4a";
      fd.append("file", chunk.blob, chunk.filename || defaultName);
      fd.append("language", language || "ar");
      fd.append("provider", lockedProvider);
      if (chunkId) fd.append("chunk_id", String(chunkId).slice(0, 96));

      const res = await fetch("/api/transcribe-chunk", {
        method: "POST",
        body: fd,
        credentials: "same-origin",
      });

      if (res.status === 401) {
        S.webAuth = { ...S.webAuth, checked: true, authenticated: false, username: "" };
        renderWebTopbarControls();
        showWebLoginModal();
        throw await errorFrom(res);
      }

      const data = await res.json().catch(() => ({}));

      if (res.ok) {
        // FAITHFUL COUNTER: increment ONLY when backend explicitly confirms a real Cohere 2.0 call
        if (lockedProvider === "cohere" && quota) {
          const callsUsed = Number(data.cohere_calls_used ?? 0);
          if (callsUsed > 0) {
            if (typeof quota.recordConfirmedCall === "function") {
              quota.recordConfirmedCall({
                cohereCallsUsed: callsUsed,
                cohereMonth: data.cohere_month || null,
                callId: data.cohere_call_id || chunkId || null,
                rateLimit: data.rate_limit || null,
              });
            } else {
              quota.recordRequest({ rateLimit: data.rate_limit || null });
            }
          }
        }
        S.lastUsedAsrProvider = data.provider || lockedProvider;
        S.lastUsedAsrModel = data.model || null;
        renderAsrWidget();
        return data;
      }

      if (res.status === 429) {
        if (lockedProvider === "cohere" && data && data.quota_exhausted === true) {
          if (quota) quota.markExhausted();
          renderAsrWidget();
          const err = new Error(T("asr_quota_exhausted_msg"));
          err.status = 429;
          err.quotaExhausted = true;
          err.provider = "cohere";
          throw err;
        }
        if (attempt < maxAttempts) {
          const hdr = res.headers.get("Retry-After");
          const rawWait = Number(data?.retry_after ?? data?.retry_after_seconds ?? hdr);
          const waitSec = Number.isFinite(rawWait) && rawWait > 0
            ? Math.max(2, Math.min(65, Math.ceil(rawWait)))
            : (10 + attempt * 5);
          await waitWithLiveCountdown(waitSec, (s) => {
            if (entry) {
              entry.trEta = T("asr_retry_wait", s, attempt + 1, maxAttempts);
              updateBgUi();
            }
            renderAsrWidget();
          });
          continue;
        }
      }

      const err = new Error((data && data.detail) || `HTTP ${res.status}`);
      err.status = res.status;
      err.provider = lockedProvider;
      err.code = data?.code || null;
      throw err;
    }

    throw new Error(T("asr_quota_exhausted_msg"));
  }

  async function startWebBackgroundTranscription(projectId, mediaId, entry) {
    if (!FSStore() || !AudioExtractor()) {
      throw new Error("Moduli Web/Vercel non disponibili.");
    }
    const trRelPath = `_dati_app/transcripts/${mediaId}/original.json`;
    const existing = await FSStore().readJson(projectId, trRelPath).catch(() => null);
    if (existing && Array.isArray(existing.segments) && existing.segments.length) {
      entry.trStatus = "completed";
      entry.trPct = 100;
      entry.trEta = "";
      entry.trQuotaExhausted = false;
      if (existing.asr_provider) S.lastUsedAsrProvider = existing.asr_provider;
      if (existing.asr_model) S.lastUsedAsrModel = existing.asr_model;
      preloadReviewAudio(projectId, mediaId);
      updateBgUi();
      renderAsrWidget();
      return;
    }

    const sourceFile = (S.projectId === projectId && S.localFile)
      ? S.localFile
      : await FSStore().getSourceVideoFile(projectId);
    if (!sourceFile) {
      throw new Error(T("web_reselect_video"));
    }

    const activeProvider = S.asrProvider === "groq" ? "groq" : "cohere";
    const useUncompressedWav = activeProvider === "cohere";

    entry.trStatus = "running";
    entry.trPhase = "extracting_audio";
    entry.trPct = 3;
    entry.trEta = "";
    entry.trQuotaExhausted = false;
    updateBgUi();
    renderAsrWidget();

    const extracted = await AudioExtractor().extractAudioChunks(sourceFile, {
      lang: S.lang,
      outputFormat: useUncompressedWav ? "wav" : "aac",
      preferUncompressedWav: useUncompressedWav,
      targetSampleRate: 16000,
      maxChunkBytes: AudioExtractor().DEFAULT_MAX_CHUNK_BYTES,
      overlapSeconds: AudioExtractor().DEFAULT_OVERLAP_SECONDS,
      onProgress: (p) => {
        entry.trPhase = "extracting_audio";
        entry.trPct = Math.max(3, Math.round((p.pct || 0) * 0.35));
        if (p.message) entry.trEta = p.message;
        updateBgUi();
      },
    });

    const chunks = extracted.chunks || [];
    if (!chunks.length) {
      throw new Error(S.lang === "ar" ? "لم يتم العثور على صوت داخل هذا الفيديو." : S.lang === "en" ? "No audio track detected in this video." : "Nessuna traccia audio rilevata nel video.");
    }

    const chunkResults = [];
    let resolvedProvider = activeProvider;
    let resolvedModel = activeProvider === "cohere"
      ? (S.asrConfig?.cohere_model || "cohere-transcribe-2.0")
      : (S.asrConfig?.groq_model || "whisper-large-v3");

    try {
      for (let i = 0; i < chunks.length; i += 1) {
        const ch = chunks[i];
        entry.trPhase = "transcribing";
        entry.trPct = Math.round(35 + (i / chunks.length) * 58);
        entry.trEta = T("web_tr_chunk", i + 1, chunks.length);
        updateBgUi();

        const chunkId = `${projectId}:${mediaId}:c${i}:${Math.round((Number(ch.startOffset) || 0) * 10)}`;
        const resp = await postWebAsrChunk(ch, {
          provider: activeProvider,
          language: "ar",
          entry,
          chunkId,
        });
        if (resp.provider) resolvedProvider = resp.provider;
        if (resp.model) resolvedModel = resp.model;
        chunkResults.push({
          startOffset: ch.startOffset,
          endOffset: ch.endOffset,
          segments: resp.segments || [],
          words: resp.words || [],
          language: resp.language || "ar",
          duration: resp.duration || ch.duration,
        });
        // Release temporary ASR chunk immediately — NEVER saved or reused for playback/export!
        ch.blob = null;
      }
    } catch (err) {
      if (err && err.quotaExhausted) {
        entry.trQuotaExhausted = true;
      }
      throw err;
    } finally {
      for (const ch of chunks) ch.blob = null;
      extracted.chunks = [];
    }

    entry.trPct = 96;
    updateBgUi();
    const merged = AudioExtractor().mergeChunkTranscripts(
      chunkResults,
      AudioExtractor().DEFAULT_OVERLAP_SECONDS,
    );
    const originalDoc = {
      media_id: mediaId,
      asr_provider: resolvedProvider,
      asr_model: resolvedModel,
      language: merged.language || "ar",
      duration_seconds: merged.duration || (S.media ? Number(S.media.duration_seconds) || 0 : 0),
      text: merged.text || "",
      segments: merged.segments || [],
      words: merged.words || [],
      created_at: new Date().toISOString(),
    };
    await FSStore().writeJson(projectId, trRelPath, originalDoc);
    await writeWebReadableTextExports(projectId, originalDoc, { includeOriginal: true });

    entry.trStatus = "completed";
    entry.trPct = 100;
    entry.trEta = "";
    entry.trQuotaExhausted = false;
    updateBgUi();
    renderAsrWidget();
  }

  async function ensureWebTextsReady(projectId, mediaId, entry, { translate = true, trimStart = null, trimEnd = null } = {}) {
    await startBackgroundTranscription(projectId, mediaId);

    const origRel = `_dati_app/transcripts/${mediaId}/original.json`;
    const trRel = `_dati_app/transcripts/${mediaId}/translated.json`;
    const originalDoc = await FSStore().readJson(projectId, origRel);
    if (!originalDoc || !Array.isArray(originalDoc.segments) || !originalDoc.segments.length) {
      throw new Error(
        S.lang === "ar" ? "التفريغ الصوتي فارغ."
          : S.lang === "en" ? "Transcription contains no segments."
            : "La trascrizione non contiene segmenti.",
      );
    }

    const withWords = attachWordsToSegments(originalDoc.segments, originalDoc.words);
    const existingDoc = await FSStore().readJson(projectId, trRel).catch(() => null);

    if (!translate) {
      entry.tlStatus = "approving";
      entry.tlPct = 95;
      updateBgUi();
      const doc = (existingDoc && existingDoc.segments && existingDoc.segments.length)
        ? existingDoc
        : {
            media_id: mediaId,
            model: "passthrough-original",
            provider: "local",
            segments: withWords.map((s) => {
              const initWords = cloneWordTimings(s.words);
              return {
                id: s.id,
                start: s.start,
                end: s.end,
                ar: s.text,
                it: s.text,
                words: initWords,
                originalAr: s.text,
                originalIt: s.text,
                originalWords: cloneWordTimings(initWords),
              };
            }),
            metadata: {
              title: (S.project && S.project.name) || "Video",
              description: String(originalDoc.text || "").slice(0, 350) || "Video",
              tags: ["video"],
            },
            approvals: { transcript: "approved", translation: "approved", metadata: "approved" },
            failed_segment_ids: [],
            updated_at: new Date().toISOString(),
          };
      seedOriginalSegmentSnapshots(doc.segments, { projectId, mediaId });
      await FSStore().writeJson(projectId, trRel, doc);
      await writeWebReadableTextExports(projectId, doc);
      return doc;
    }

    // Reuse any already-translated segments
    const prevById = new Map();
    if (existingDoc && Array.isArray(existingDoc.segments)) {
      for (const s of existingDoc.segments) {
        if (s && s.id) prevById.set(s.id, s);
      }
    }

    const arRe = Compositor() ? Compositor().ARABIC_CHAR_RE : /[\u0600-\u06FF]/;
    const lo = trimStart != null ? Math.max(0, Number(trimStart) - 2) : -1;
    const hi = trimEnd != null && Number(trimEnd) > 0 ? Number(trimEnd) + 2 : 1e9;

    const pending = [];
    for (const seg of withWords) {
      const inWindow = (trimStart == null && trimEnd == null) || (seg.end >= lo && seg.start <= hi);
      if (!inWindow) continue;
      const prev = prevById.get(seg.id);
      const alreadyTranslated = prev && prev.it && prev.ar && (prev.it !== prev.ar || !arRe.test(prev.ar));
      if (!alreadyTranslated) {
        pending.push({ id: seg.id, text: seg.text });
      }
    }

    let finalModel = (existingDoc && existingDoc.model && existingDoc.model !== "passthrough-original")
      ? existingDoc.model
      : "web-vercel";
    let finalProvider = (existingDoc && existingDoc.provider) || "groq";
    let finalMeta = (existingDoc && existingDoc.metadata && existingDoc.model !== "passthrough-original")
      ? existingDoc.metadata
      : null;

    if (pending.length) {
      entry.tlStatus = "running";
      entry.tlPct = 5;
      updateBgUi();

      // Optimized smaller batches (10 segments) + controlled concurrency of 3 (auto-throttles to 1 on 429)
      const BATCH_SIZE = 10;
      const batches = [];
      for (let i = 0; i < pending.length; i += BATCH_SIZE) {
        batches.push(pending.slice(i, i + BATCH_SIZE));
      }

      let doneCount = 0;
      let nextIdx = 0;
      let concurrencyCap = Math.min(3, batches.length);
      let activeWorkers = 0;
      let rateLimitUntil = 0;

      const fetchBatchWithAdaptiveThrottle = async (myBatch) => {
        for (let attempt = 0; attempt < 4; attempt += 1) {
          const waitNow = rateLimitUntil - Date.now();
          if (waitNow > 0) await sleep(waitNow);
          const ctrl = typeof window.AbortController === "function" ? new window.AbortController() : null;
          const timer = ctrl ? window.setTimeout(() => ctrl.abort(), 28000) : null;
          try {
            const res = await fetch("/api/translate-batch", {
              method: "POST",
              credentials: "same-origin",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                mode: "batch",
                segments: myBatch,
                preferred_model: S.webPreferredModel,
              }),
              signal: ctrl ? ctrl.signal : undefined,
            });
            if (res.status === 401) {
              S.webAuth = { checked: true, authenticated: false, username: "" };
              renderWebTopbarControls();
              showWebLoginModal();
              throw await errorFrom(res);
            }
            if (res.status === 429 && attempt < 3) {
              concurrencyCap = 1;
              const hdr = Number(res.headers.get("Retry-After"));
              const body429 = await res.json().catch(() => ({}));
              const retrySec = Number(body429?.retry_after_seconds) || (Number.isFinite(hdr) && hdr > 0 ? hdr : (3 + attempt * 3));
              const waitMs = Math.max(1500, Math.min(20000, retrySec * 1000));
              rateLimitUntil = Math.max(rateLimitUntil, Date.now() + waitMs);
              await sleep(waitMs);
              continue;
            }
            if (!res.ok) throw await errorFrom(res);
            return await res.json();
          } catch (err) {
            if (err && err.name === "AbortError" && attempt < 2) {
              concurrencyCap = 1;
              await sleep(1200);
              continue;
            }
            throw err;
          } finally {
            if (timer) window.clearTimeout(timer);
          }
        }
        throw new Error(S.lang === "ar" ? "الخدمة مشغولة حالياً، حاول بعد لحظات." : S.lang === "en" ? "AI service temporarily busy, please try again shortly." : "Servizio AI temporaneamente occupato, riprova tra poco.");
      };

      const runWorker = async () => {
        while (true) {
          while (activeWorkers >= concurrencyCap && nextIdx < batches.length) {
            await sleep(80);
          }
          if (nextIdx >= batches.length) break;
          const myBatch = batches[nextIdx];
          nextIdx += 1;
          activeWorkers += 1;
          try {
            const resp = await fetchBatchWithAdaptiveThrottle(myBatch);
            if (resp.provider && resp.model) {
              finalProvider = resp.provider;
              finalModel = resp.model;
              S.webPreferredModel = `${resp.provider}:${resp.model}`;
            }
            for (const item of (resp.segments || [])) {
              prevById.set(item.id, { ...(prevById.get(item.id) || {}), id: item.id, it: item.it, ar: item.ar });
            }
            doneCount += myBatch.length;
            entry.tlPct = Math.round(5 + (doneCount / pending.length) * 90);
            entry.tlEta = T("web_tl_batch", doneCount, pending.length);
            updateBgUi();
          } finally {
            activeWorkers = Math.max(0, activeWorkers - 1);
          }
        }
      };

      await Promise.all(Array.from({ length: concurrencyCap }, () => runWorker()));
    }

    // ZERO 92% BLOCK: Unlock Step 4 IMMEDIATELY with instant lightweight metadata;
    // generate full AI title/description/22-35 bilingual tags asynchronously in the background!
    const needBgMeta = !finalMeta;
    const sampleText = (pending.length ? pending : withWords).slice(0, 60).map((s) => s.text || s.ar || "").join(" ").slice(0, 4500);
    const instantMeta = finalMeta || {
      title: (S.project && S.project.name) || "Video",
      description: sampleText.slice(0, 320) || "Video",
      tags: ["فيديو", "video", "تأملات", "riflessioni", "شورتس", "shorts"],
      _pending_ai: true,
    };

    entry.tlStatus = "approving";
    entry.tlPct = 98;
    updateBgUi();

    const mergedSegments = withWords.map((seg) => {
      const tr = prevById.get(seg.id);
      const arVal = (tr && tr.ar) || seg.text;
      const itVal = (tr && tr.it) || seg.text;
      const wVal = cloneWordTimings(seg.words);
      const origAr = (tr && tr.originalAr !== undefined) ? tr.originalAr : arVal;
      const origIt = (tr && tr.originalIt !== undefined) ? tr.originalIt : itVal;
      const origWords = (tr && Array.isArray(tr.originalWords)) ? cloneWordTimings(tr.originalWords) : cloneWordTimings(wVal);
      return {
        id: seg.id,
        start: seg.start,
        end: seg.end,
        ar: arVal,
        it: itVal,
        words: wVal,
        originalAr: origAr,
        originalIt: origIt,
        originalWords: origWords,
      };
    });

    const doc = {
      media_id: mediaId,
      model: finalModel,
      provider: finalProvider,
      segments: mergedSegments,
      metadata: instantMeta,
      approvals: { transcript: "approved", translation: "approved", metadata: "approved" },
      failed_segment_ids: [],
      updated_at: new Date().toISOString(),
    };
    seedOriginalSegmentSnapshots(doc.segments, { projectId, mediaId });
    await FSStore().writeJson(projectId, trRel, doc);
    await writeWebReadableTextExports(projectId, doc);

    if (needBgMeta && sampleText) {
      generateWebMetadataInBackground(projectId, mediaId, doc, { sampleText }).catch(() => {});
    }
    return doc;
  }

  let bgMetaSeq = 0;
  async function generateWebMetadataInBackground(projectId, mediaId, targetDoc, { sampleText = "", notify = false } = {}) {
    if (!isWebMode() || !projectId || !mediaId) return null;
    const seq = ++bgMetaSeq;
    const doc = targetDoc || S.textsDoc;
    const textForMeta = String(sampleText || "").trim()
      || ((doc && Array.isArray(doc.segments))
        ? doc.segments.slice(0, 60).map((s) => s.it || s.ar || s.text || "").join(" ").slice(0, 4500)
        : "");
    if (!textForMeta) return null;

    S.metaGenState = "running";
    refreshSocialSectionDom();

    const ctrl = typeof window.AbortController === "function" ? new window.AbortController() : null;
    const timer = ctrl ? window.setTimeout(() => ctrl.abort(), 20000) : null;
    try {
      const metaResp = await webFetchJson("/api/translate-batch", {
        method: "POST",
        body: JSON.stringify({
          mode: "metadata",
          source_text: textForMeta,
          preferred_model: S.webPreferredModel,
        }),
        signal: ctrl ? ctrl.signal : undefined,
      }, { max429Retries: 1 });

      if (seq !== bgMetaSeq) return null;
      if (metaResp && metaResp.metadata) {
        const cleanMeta = { ...metaResp.metadata };
        delete cleanMeta._pending_ai;
        S.metaGenState = metaResp.fallback ? "fallback" : "ready";
        if (doc) {
          doc.metadata = cleanMeta;
          doc.updated_at = new Date().toISOString();
          if (FSStore()) {
            const trRel = `_dati_app/transcripts/${mediaId}/translated.json`;
            FSStore().writeJson(projectId, trRel, doc).catch(() => {});
          }
        }
        if (S.projectId === projectId && S.mediaId === mediaId) {
          if (S.textsDoc) S.textsDoc.metadata = cleanMeta;
          if (!S.activeClip) S.social = socialFromDoc(S.textsDoc || doc);
          refreshSocialSectionDom();
        }
        if (notify) toast(T("meta_regen_done"), true);
        return cleanMeta;
      }
      S.metaGenState = "error";
      refreshSocialSectionDom();
      if (notify) toast(T("meta_regen_err"));
      return null;
    } catch {
      if (seq === bgMetaSeq) {
        S.metaGenState = "error";
        refreshSocialSectionDom();
        if (notify) toast(T("meta_regen_err"));
      }
      return null;
    } finally {
      if (timer) window.clearTimeout(timer);
    }
  }

  function refreshSocialSectionDom() {
    const host = document.querySelector("[data-social-panel-body]");
    if (host && S.social) {
      host.innerHTML = socialHtml();
    }
  }

  /**
   * Deterministic hydration on F5 boot BEFORE rendering Step 4/5/6/7:
   * reads transcript, translation, render-readiness and active-jobs from backend.
   */
  async function hydrateMediaState(projectId, mediaId) {
    const entry = getBgEntry(projectId, mediaId);
    if (!entry) return;
    preloadReviewAudio(projectId, mediaId);

    if (isWebMode() && FSStore()) {
      const [origDoc, trDoc] = await Promise.all([
        FSStore().readJson(projectId, `_dati_app/transcripts/${mediaId}/original.json`).catch(() => null),
        FSStore().readJson(projectId, `_dati_app/transcripts/${mediaId}/translated.json`).catch(() => null),
      ]);
      if (origDoc && Array.isArray(origDoc.segments) && origDoc.segments.length) {
        entry.trStatus = "completed";
        entry.trPct = 100;
        if (origDoc.asr_provider) {
          S.lastUsedAsrProvider = origDoc.asr_provider;
          S.lastUsedAsrModel = origDoc.asr_model || null;
        }
      }
      if (trDoc && Array.isArray(trDoc.segments) && trDoc.segments.length) {
        seedOriginalSegmentSnapshots(trDoc.segments, { projectId, mediaId });
        entry.tlStatus = "completed";
        entry.tlPct = 100;
        entry.ready = true;
        entry.readyMode = trDoc.model === "passthrough-original" ? "skip" : "translate";
        S.textsDoc = trDoc;
        rebuildCanvasCues();
        if (!S.social) S.social = socialFromDoc(trDoc);
      }
      return;
    }

    const [trRes, tlRes, readyRes, activeRes] = await Promise.all([
      api(`/api/projects/${projectId}/source-media/${mediaId}/transcript`).then((d) => ({ ok: true, d })).catch((e) => ({ ok: false, e })),
      api(`/api/projects/${projectId}/source-media/${mediaId}/translation`).then((d) => ({ ok: true, d })).catch((e) => ({ ok: false, e })),
      api(`/api/projects/${projectId}/source-media/${mediaId}/render-readiness`).then((d) => ({ ok: true, d })).catch((e) => ({ ok: false, e })),
      api(`/api/projects/${projectId}/source-media/${mediaId}/active-jobs`).then((d) => ({ ok: true, d })).catch(() => ({ ok: false, d: null })),
    ]);

    if (trRes.ok) {
      entry.trStatus = "completed";
      entry.trPct = 100;
    } else if (activeRes.ok && activeRes.d && activeRes.d.transcription) {
      entry.trStatus = "running";
      entry.trJobId = activeRes.d.transcription.id;
      entry.trPct = activeRes.d.transcription.progress || 5;
      entry.trPhase = activeRes.d.transcription.status || "transcribing";
    }

    if (tlRes.ok && tlRes.d && readyRes.ok && readyRes.d && readyRes.d.ready) {
      entry.tlStatus = "completed";
      entry.tlPct = 100;
      entry.ready = true;
      entry.readyMode = tlRes.d.model === "passthrough-original" ? "skip" : "translate";
      S.textsDoc = tlRes.d;
      rebuildCanvasCues();
      if (!S.social) S.social = socialFromDoc(tlRes.d);
    } else if (activeRes.ok && activeRes.d && activeRes.d.translation) {
      entry.tlStatus = "running";
      entry.tlJobId = activeRes.d.translation.id;
      entry.tlPct = activeRes.d.translation.progress || 5;
    }
  }

  async function startBackgroundTranscription(projectId, mediaId) {
    const entry = getBgEntry(projectId, mediaId);
    if (!entry) return;
    if (entry.trStatus === "completed") {
      preloadReviewAudio(projectId, mediaId);
      updateBgUi();
      return;
    }
    if (entry.trPromise) {
      updateBgUi();
      return entry.trPromise;
    }

    const promise = (async () => {
      entry.trError = "";
      try {
        if (isWebMode()) {
          await startWebBackgroundTranscription(projectId, mediaId, entry);
          return;
        }
        try {
          await api(`/api/projects/${projectId}/source-media/${mediaId}/transcript`);
          entry.trStatus = "completed";
          entry.trPct = 100;
          entry.trEta = "";
          preloadReviewAudio(projectId, mediaId);
          updateBgUi();
          return;
        } catch (err) {
          if (err.status !== 409 && err.status !== 404) throw err;
        }

        entry.trStatus = "running";
        entry.trPct = Math.max(entry.trPct, 2);
        updateBgUi();

        let jobId = entry.trJobId || null;
        if (!jobId) {
          try {
            const active = await api(`/api/projects/${projectId}/source-media/${mediaId}/active-jobs`);
            if (active && active.transcription && active.transcription.id) {
              jobId = active.transcription.id;
              entry.trPct = active.transcription.progress || 2;
              entry.trPhase = active.transcription.status || "transcribing";
            }
          } catch { /* start fresh */ }
        }
        if (!jobId) {
          const saved = readNavSession().activeJobs?.[entry.key];
          if (saved && saved.trJobId) {
            try {
              const existing = await api(`/api/projects/${projectId}/transcriptions/${saved.trJobId}`);
              if (existing && existing.status !== "failed") jobId = existing.id;
            } catch { /* stale */ }
          }
        }
        if (!jobId) {
          try {
            const trJob = await post(`/api/projects/${projectId}/transcriptions`, {
              source_media_id: mediaId,
              language: "ar",
            });
            jobId = trJob.id;
          } catch (err) {
            if (err.status === 409) {
              const active = await api(`/api/projects/${projectId}/source-media/${mediaId}/active-jobs`).catch(() => null);
              if (active?.transcription?.id) jobId = active.transcription.id;
              else throw err;
            } else {
              throw err;
            }
          }
        }

        entry.trJobId = jobId;
        saveNavState();

        await pollJob(`/api/projects/${projectId}/transcriptions/${jobId}`, (j) => {
          entry.trStatus = "running";
          entry.trPhase = j.status || "transcribing";
          entry.trPct = Number(j.progress || 0);
          entry.trEta = fmtRemaining(j);
          updateBgUi();
        }, 750);

        entry.trStatus = "completed";
        entry.trPct = 100;
        entry.trEta = "";
        entry.trJobId = null;
        preloadReviewAudio(projectId, mediaId);
        saveNavState();
        updateBgUi();
      } catch (err) {
        entry.trStatus = "error";
        entry.trError = err.message;
        entry.trJobId = null;
        updateBgUi();
        if (S.projectId === projectId && S.mediaId === mediaId && S.view === "survey" && S.step === 4) {
          renderSurvey();
        }
        throw err;
      } finally {
        entry.trPromise = null;
      }
    })();

    entry.trPromise = promise;
    promise.then(() => {
      if (entry.wantAction && !entry.ready) {
        ensureTextsReady(projectId, mediaId, {
          translate: entry.wantAction === "translate",
          trimStart: entry.trimStart,
          trimEnd: entry.trimEnd,
        }).catch(() => {});
      }
    }).catch(() => {});
    return promise;
  }

  function docNeedsTranslation(doc, { trimStart, trimEnd }) {
    if (!doc || !doc.segments || !doc.segments.length) return true;
    if (doc.model === "passthrough-original") return true;
    if ((doc.failed_segment_ids || []).length > 0) return true;
    const arRe = Compositor().ARABIC_CHAR_RE;
    if (trimStart == null && trimEnd == null) {
      return doc.segments.some((s) => s.it === s.ar && arRe.test(s.ar));
    }
    const lo = Math.max(0, (trimStart || 0) - 2);
    const hi = trimEnd != null ? trimEnd + 2 : 1e9;
    return doc.segments.some((s) => s.end >= lo && s.start <= hi && s.it === s.ar && arRe.test(s.ar));
  }

  async function ensureTextsReady(projectId, mediaId, { translate = true, trimStart = null, trimEnd = null } = {}) {
    const entry = getBgEntry(projectId, mediaId);
    if (!entry) return null;

    const desiredMode = translate ? "translate" : "skip";
    entry.wantAction = desiredMode;
    entry.trimStart = trimStart;
    entry.trimEnd = trimEnd;

    if (entry.ready && (desiredMode === "skip" || entry.readyMode === "translate")) {
      if (S.projectId === projectId && S.mediaId === mediaId) {
        if (!S.textsDoc) {
          S.textsDoc = isWebMode() && FSStore()
            ? await FSStore().readJson(projectId, `_dati_app/transcripts/${mediaId}/translated.json`).catch(() => null)
            : await api(`/api/projects/${projectId}/source-media/${mediaId}/translation`).catch(() => null);
          rebuildCanvasCues();
        }
        if (desiredMode === "translate" && S.textsDoc && docNeedsTranslation(S.textsDoc, { trimStart, trimEnd })) {
          entry.ready = false;
          entry.readyMode = null;
        } else {
          updateBgUi();
          return S.textsDoc;
        }
      } else {
        return null;
      }
    }

    if (entry.tlPromise) {
      updateBgUi();
      return entry.tlPromise;
    }

    const promise = (async () => {
      entry.tlError = "";
      try {
        if (isWebMode()) {
          const doc = await ensureWebTextsReady(projectId, mediaId, entry, { translate, trimStart, trimEnd });
          entry.tlStatus = "completed";
          entry.tlPct = 100;
          entry.tlEta = "";
          entry.ready = true;
          entry.readyMode = doc.model === "passthrough-original" ? "skip" : "translate";
          if (S.projectId === projectId && S.mediaId === mediaId) {
            S.textsDoc = doc;
            rebuildCanvasCues();
            if (!S.social) S.social = socialFromDoc(doc);
          }
          updateBgUi();
          if (S.projectId === projectId && S.mediaId === mediaId && S.view === "survey" && [4, 5, 6, 7, 8].includes(S.step)) {
            renderSurvey();
          }
          return doc;
        }
        await startBackgroundTranscription(projectId, mediaId);

        if (!translate) {
          entry.tlStatus = "approving";
          entry.tlPct = 95;
          updateBgUi();
          const doc = await post(`/api/projects/${projectId}/source-media/${mediaId}/skip-translation`, {});
          entry.tlStatus = "completed";
          entry.tlPct = 100;
          entry.ready = true;
          entry.readyMode = doc.model === "passthrough-original" ? "skip" : "translate";
          if (S.projectId === projectId && S.mediaId === mediaId) {
            S.textsDoc = doc;
            rebuildCanvasCues();
            if (!S.social) S.social = socialFromDoc(doc);
          }
          updateBgUi();
          if (S.projectId === projectId && S.mediaId === mediaId && S.view === "survey" && [4, 5, 6, 7, 8].includes(S.step)) {
            renderSurvey();
          }
          return doc;
        }

        let existingDoc = null;
        try {
          existingDoc = await api(`/api/projects/${projectId}/source-media/${mediaId}/translation`);
        } catch (err) {
          if (err.status !== 409) throw err;
        }

        if (docNeedsTranslation(existingDoc, { trimStart, trimEnd })) {
          entry.tlStatus = "running";
          entry.tlPct = Math.max(entry.tlPct, 3);
          updateBgUi();

          let jobId = entry.tlJobId || null;
          if (!jobId) {
            try {
              const active = await api(`/api/projects/${projectId}/source-media/${mediaId}/active-jobs`);
              if (active && active.translation && active.translation.id) {
                jobId = active.translation.id;
                entry.tlPct = active.translation.progress || 3;
              }
            } catch { /* start fresh */ }
          }
          if (!jobId) {
            const body = { source_media_id: mediaId };
            if (trimStart != null) body.trim_start_seconds = Number(trimStart);
            if (trimEnd != null && Number(trimEnd) > 0) body.trim_end_seconds = Number(trimEnd);
            try {
              const tlJob = await post(`/api/projects/${projectId}/translations`, body);
              jobId = tlJob.id;
            } catch (err) {
              if (err.status === 409) {
                const active = await api(`/api/projects/${projectId}/source-media/${mediaId}/active-jobs`).catch(() => null);
                if (active?.translation?.id) jobId = active.translation.id;
                else throw err;
              } else {
                throw err;
              }
            }
          }

          entry.tlJobId = jobId;
          saveNavState();

          await pollJob(`/api/projects/${projectId}/translations/${jobId}`, (j) => {
            entry.tlStatus = "running";
            entry.tlPct = Number(j.progress || 0);
            entry.tlEta = fmtRemaining(j);
            updateBgUi();
          }, 800);
          entry.tlJobId = null;
          saveNavState();
        }

        entry.tlStatus = "approving";
        entry.tlPct = 97;
        updateBgUi();
        const doc = await approveAllGroups(projectId, mediaId);
        entry.tlStatus = "completed";
        entry.tlPct = 100;
        entry.tlEta = "";
        entry.ready = true;
        entry.readyMode = "translate";
        if (S.projectId === projectId && S.mediaId === mediaId) {
          S.textsDoc = doc;
          rebuildCanvasCues();
          if (!S.social) S.social = socialFromDoc(doc);
        }
        updateBgUi();
        if (S.projectId === projectId && S.mediaId === mediaId && S.view === "survey" && [4, 5, 7].includes(S.step)) {
          renderSurvey();
        }
        return doc;
      } catch (err) {
        entry.tlStatus = "error";
        entry.tlError = err.message;
        entry.tlJobId = null;
        updateBgUi();
        if (S.projectId === projectId && S.mediaId === mediaId && S.view === "survey" && S.step === 4) {
          renderSurvey();
        }
        throw err;
      } finally {
        entry.tlPromise = null;
      }
    })();

    entry.tlPromise = promise;
    return promise;
  }

  /* =====================================================================
     6. Unified Lucide SVG Icon System, Visual Badges & Style Presets
     ===================================================================== */
  const svg = (inner, size = 50, cls = "flow-art") => `<svg class="${cls}" width="${size}" height="${size}" viewBox="0 0 64 64" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${inner}</svg>`;
  const ico = (inner, extraCls = "") => `<svg class="flow-ico${extraCls ? ` ${extraCls}` : ""}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${inner}</svg>`;

  const ICONS = {
    home: ico('<path d="M3 10.5 12 3l9 7.5"/><path d="M5 9.5V20a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V9.5"/>'),
    globe: ico('<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18"/>'),
    youtube: ico('<rect x="2.5" y="5" width="19" height="14" rx="4"/><path d="m10 9 5 3-5 3z" fill="currentColor" stroke="none"/>'),
    clipboard: ico('<rect x="8" y="3" width="8" height="4" rx="1"/><path d="M16 5h2a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2h2"/>'),
    download: ico('<path d="M12 3v12m-5-5 5 5 5-5M4 20h16"/>'),
    upload: ico('<path d="M12 16V4m-5 5 5-5 5 5M4 20h16"/>'),
    music: ico('<path d="M9 18V6l11-2v12"/><circle cx="6.5" cy="18" r="2.5"/><circle cx="17.5" cy="16" r="2.5"/>'),
    volumeX: ico('<path d="M11 5 6 9H2v6h4l5 4V5zM22 9l-6 6M16 9l6 6"/>'),
    folderPlus: ico('<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7z"/><path d="M12 11v6M9 14h6"/>'),
    folderOpen: ico('<path d="M2 8a2 2 0 0 1 2-2h4.5l2 2H20a2 2 0 0 1 2 2v1"/><path d="M2 11h17.5a2 2 0 0 1 1.9 2.6l-1.6 5A2 2 0 0 1 17.9 20H4a2 2 0 0 1-2-2v-7z"/>'),
    checkCircle: ico('<circle cx="12" cy="12" r="9"/><path d="m8.5 12.5 2.5 2.5 4.5-5"/>'),
    alertCircle: ico('<circle cx="12" cy="12" r="9"/><path d="M12 8v5M12 16.5h.01"/>'),
    loader: ico('<path d="M21 12a9 9 0 1 1-6.2-8.56"/>', "flow-ico-spin"),
    plus: ico('<path d="M12 5v14M5 12h14"/>'),
    calendar: ico('<rect x="3" y="5" width="18" height="16" rx="2"/><path d="M16 3v4M8 3v4M3 10h18"/>'),
    clock: ico('<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>'),
    film: ico('<rect x="3" y="4" width="18" height="16" rx="2.5"/><path d="M7 4v16M17 4v16M3 12h18M3 8h4M17 8h4M3 16h4M17 16h4"/>'),
    sparkles: ico('<path d="m12 3 1.8 4.7L18.5 9.5l-4.7 1.8L12 16l-1.8-4.7-4.7-1.8 4.7-1.8L12 3z"/><path d="M19 15l.8 2 2 .8-2 .8-.8 2-.8-2-2-.8 2-.8.8-2z"/>'),
    sliders: ico('<path d="M4 7h16M4 17h16M9 4v6M15 14v6"/>'),
    copy: ico('<rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>'),
    tag: ico('<path d="M20.6 13.4 13.4 20.6a2 2 0 0 1-2.8 0L3 13V4a1 1 0 0 1 1-1h9l7.6 7.6a2 2 0 0 1 0 2.8z"/><circle cx="7.5" cy="7.5" r="1.2" fill="currentColor"/>'),
    trash: ico('<path d="M4 7h16M9 7V4h6v3M6 7l1 13a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-13M10 11v6M14 11v6"/>'),
    arrowBack: ico('<path d="M19 12H5M12 19l-7-7 7-7"/>'),
    arrowForward: ico('<path d="M5 12h14M12 5l7 7-7 7"/>'),
    play: ico('<path d="m7 4 13 8-13 8V4z"/>'),
    pause: ico('<rect x="6" y="4" width="4" height="16" rx="1"/><rect x="14" y="4" width="4" height="16" rx="1"/>'),
    square: ico('<rect x="5" y="5" width="14" height="14" rx="2"/>'),
    edit: ico('<path d="M12 20h9M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z"/>'),
    scissors: ico('<circle cx="6" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><path d="M20 4 8.1 15.9M14.5 14.5 20 20M8.1 8.1 12 12"/>'),
    languages: ico('<path d="M5 8h10M10 5v3M6 18c4-1.5 6.5-5 7.5-10M8 10c1 3 3 5.5 6 7"/><path d="m14 19 3.5-8L21 19M15.2 16.5h4.6"/>'),
    palette: ico('<circle cx="12" cy="12" r="9"/><circle cx="9" cy="10" r="1.2" fill="currentColor"/><circle cx="14.5" cy="9" r="1.2" fill="currentColor"/><circle cx="16" cy="13.5" r="1.2" fill="currentColor"/>'),
    heading: ico('<path d="M6 5v14M18 5v14M6 12h12"/>'),
    headingOff: ico('<path d="M6 5v14M18 5v9M6 12h8M3 3l18 18"/>'),
    rocket: ico('<path d="M4.5 16.5c-1.5 1.3-2 4.5-2 4.5s3.2-.5 4.5-2a2.5 2.5 0 0 0-2.5-2.5z"/><path d="M12 15l-3-3a22 22 0 0 1 2-4 13 13 0 0 1 9-5 13 13 0 0 1-5 9 22 22 0 0 1-4 2z"/>'),
    border: ico('<rect x="4" y="4" width="16" height="16" rx="3" stroke-dasharray="3 2"/>'),
    shadow: ico('<rect x="4" y="4" width="12" height="12" rx="2.5"/><path d="M9 20h9a2 2 0 0 0 2-2V9"/>'),
    punct: ico('<path d="M8 6v7m0 4h.01M14 8a2.5 2.5 0 0 1 4.5 1.5c0 2-2.5 2.2-2.5 4m0 3.5h.01"/>'),
    font: ico('<path d="M4 20 10 4l6 16M6.2 14h7.6M17 12h4m-2-2v10"/>'),
    search: ico('<circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/>'),
    headphones: ico('<path d="M4 13v-1a8 8 0 0 1 16 0v1"/><rect x="3" y="13" width="4" height="6" rx="1.5"/><rect x="17" y="13" width="4" height="6" rx="1.5"/>'),
    save: ico('<path d="M5 4h11l4 4v12a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1z"/><path d="M8 4v5h7V4M8 20v-6h8v6"/>'),
    refresh: ico('<path d="M21 12a9 9 0 0 1-15.4 6.3L3 16M3 12a9 9 0 0 1 15.4-6.3L21 8"/><path d="M3 20v-4h4M21 4v4h-4"/>'),
    smartphone: ico('<rect x="6" y="2.5" width="12" height="19" rx="2.5"/><path d="M11 18h2"/>'),
    monitor: ico('<rect x="2.5" y="4" width="19" height="13" rx="2"/><path d="M8 21h8M12 17v4"/>'),
    moveHorizontal: ico('<path d="M4 12h16M8 8l-4 4 4 4M16 8l4 4-4 4"/>'),
    zap: ico('<path d="M13 2 4 14h7l-1 8 9-12h-7l1-8z"/>'),
    server: ico('<rect x="3" y="4" width="18" height="6" rx="2"/><rect x="3" y="14" width="18" height="6" rx="2"/><circle cx="7" cy="7" r="1" fill="currentColor"/><circle cx="7" cy="17" r="1" fill="currentColor"/>'),
    feather: ico('<path d="M20.2 12.2a6 6 0 0 0-8.5-8.5L5 10.5V19h8.5l6.7-6.8zM16 8 2 22M17.5 15H9"/>'),
    gauge: ico('<path d="M12 14l4-4"/><path d="M3.3 17a10 10 0 1 1 17.4 0"/>'),
    gem: ico('<path d="M6 3h12l4 6-10 12L2 9l4-6z"/><path d="M2 9h20M12 21 8 9l4-6 4 6-4 12z"/>'),
    check: ico('<path d="m5 12 5 5L20 7"/>'),
    video: ico('<rect x="2.5" y="6" width="14" height="12" rx="2"/><path d="m16.5 10 5-3v10l-5-3z"/>'),
    sun: ico('<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M4.93 19.07l1.41-1.41M17.66 6.34l1.41-1.41"/>'),
    moon: ico('<path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9z"/>'),
    star: ico('<polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/>'),
    starFill: ico('<polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2" fill="currentColor"/>'),
    minus: ico('<path d="M5 12h14"/>'),
    layers: ico('<polygon points="12 2 2 7 12 12 22 7 12 2"/><polyline points="2 17 12 22 22 17"/><polyline points="2 12 12 17 22 12"/>'),
    thumbsUp: ico('<path d="M7 10v12"/><path d="M15 5.88 14 10h5.83a2 2 0 0 1 1.92 2.56l-2.33 8A2 2 0 0 1 17.5 22H4a2 2 0 0 1-2-2v-8a2 2 0 0 1 2-2h2.76a2 2 0 0 0 1.79-1.11L12 2a3.13 3.13 0 0 1 3 3.88Z"/>'),
    thumbsDown: ico('<path d="M17 14V2"/><path d="M9 18.12 10 14H4.17a2 2 0 0 1-1.92-2.56l2.33-8A2 2 0 0 1 6.5 2H20a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-2.76a2 2 0 0 0-1.79 1.11L12 22a3.13 3.13 0 0 1-3-3.88Z"/>'),
    heart: ico('<path d="M19 14c1.49-1.46 3-3.21 3-5.5A5.5 5.5 0 0 0 16.5 3c-1.76 0-3 .5-4.5 2-1.5-1.5-2.74-2-4.5-2A5.5 5.5 0 0 0 2 8.5c0 2.3 1.5 4.05 3 5.5l7 7Z" fill="currentColor"/>'),
    messageCircle: ico('<path d="M7.9 20A9 9 0 1 0 4 16.1L2 22Z"/>'),
    share: ico('<path d="M4 12v8a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-8"/><polyline points="16 6 12 2 8 6"/><line x1="12" y1="2" x2="12" y2="15"/>'),
    bookmark: ico('<path d="m19 21-7-4-7 4V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2v16z"/>'),
    moreVertical: ico('<circle cx="12" cy="5" r="1.2" fill="currentColor"/><circle cx="12" cy="12" r="1.2" fill="currentColor"/><circle cx="12" cy="19" r="1.2" fill="currentColor"/>'),
    lock: ico('<rect x="3" y="11" width="18" height="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/>'),
    logOut: ico('<path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><polyline points="16 17 21 12 16 7"/><line x1="21" y1="12" x2="9" y2="12"/>'),
    eye: ico('<path d="M2 12s3-7 10-7 10 7 10 7-3 7-10 7-10-7-10-7Z"/><circle cx="12" cy="12" r="3"/>'),
    eyeOff: ico('<path d="M9.88 9.88a3 3 0 1 0 4.24 4.24"/><path d="M10.73 5.08A10.43 10.43 0 0 1 12 5c7 0 10 7 10 7a13.16 13.16 0 0 1-1.67 2.68"/><path d="M6.61 6.61A13.526 13.526 0 0 0 2 12s3 7 10 7a9.74 9.74 0 0 0 5.39-1.61"/><line x1="2" y1="2" x2="22" y2="22"/>'),
    repeat: ico('<path d="m17 2 4 4-4 4"/><path d="M3 11v-1a4 4 0 0 1 4-4h14"/><path d="m7 22-4-4 4-4"/><path d="M21 13v1a4 4 0 0 1-4 4H3"/>'),
    volume2: ico('<polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M15.54 8.46a5 5 0 0 1 0 7.07"/><path d="M19.07 4.93a10 10 0 0 1 0 14.14"/>'),
    image: ico('<rect x="3" y="4" width="18" height="16" rx="2.5"/><circle cx="8.5" cy="9.5" r="1.5"/><path d="m21 15-5-5L5 20"/>'),
    camera: ico('<path d="M14.5 4h-5L7.5 7H4a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V9a2 2 0 0 0-2-2h-3.5l-2-3z"/><circle cx="12" cy="13" r="3.5"/>'),
    fileText: ico('<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="8" y1="13" x2="16" y2="13"/><line x1="8" y1="17" x2="13" y2="17"/>'),
    x: ico('<line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/>'),
  };
  const ICO = ICONS;
  const STEP_ICONS = {
    1: ICONS.upload,
    2: ICONS.scissors,
    3: ICONS.languages,
    4: ICONS.palette,
    5: ICONS.heading,
    6: ICONS.image,
    7: ICONS.music,
    8: ICONS.rocket,
  };
  const iconBadge = (name, { indigo = true, small = false } = {}) => `<span class="flow-icon-badge${indigo ? " is-indigo" : ""}${small ? " flow-icon-badge-sm" : ""}">${ICONS[name] || ""}</span>`;
  const stepHead = (stepNum, titleKey, subKey) => `<div class="flow-q-head">
    <div class="flow-q-title"><span class="flow-q-icon">${STEP_ICONS[stepNum] || ""}</span><h1>${esc(T(titleKey))}</h1></div>
    <p class="flow-lead">${esc(T(subKey))}</p>
  </div>`;

  function wordsIconSvg(n) {
    if (n === null) {
      return svg('<rect x="8" y="20" width="48" height="8" rx="4" fill="currentColor" opacity=".75"/><rect x="14" y="36" width="36" height="8" rx="4" fill="currentColor" opacity=".45"/>', 28, "flow-art");
    }
    const gap = 5;
    const totalW = 52;
    const barW = Math.max(6, Math.floor((totalW - gap * (n - 1)) / n));
    const startX = Math.round((64 - (barW * n + gap * (n - 1))) / 2);
    const rects = Array.from({ length: n }, (_, i) => {
      const x = startX + i * (barW + gap);
      const fill = i === Math.floor(n / 2) ? "#4F46E5" : "currentColor";
      return `<rect x="${x}" y="25" width="${barW}" height="14" rx="4" fill="${fill}" stroke="none" opacity="${i === Math.floor(n / 2) ? "1" : ".55"}"/>`;
    }).join("");
    return svg(rects, 28, "flow-art");
  }

  function posIconSvg(where) {
    const y = where === "high" ? 14 : where === "mid" ? 29 : 44;
    return svg(`<rect x="18" y="6" width="28" height="52" rx="6" stroke="currentColor" stroke-width="2.2"/><rect x="23" y="${y}" width="18" height="6" rx="3" fill="#4F46E5" stroke="none"/>`, 28, "flow-art");
  }

  const ART = {
    empty: svg('<rect x="10" y="16" width="44" height="32" rx="6"/><path d="M27 26l12 6-12 6z" stroke="#4F46E5"/>', 64),
    upload: svg('<rect x="10" y="14" width="44" height="36" rx="6"/><path d="M32 40V25m-6 6l6-6 6 6" stroke="#4F46E5"/>', 54),
    full: svg('<rect x="8" y="16" width="48" height="32" rx="5"/><path d="M14 40h36" stroke="#4F46E5" stroke-width="2.5"/><circle cx="14" cy="40" r="2.5" fill="#4F46E5"/>'),
    short: svg('<rect x="8" y="20" width="48" height="24" rx="5" opacity=".4"/><rect x="22" y="12" width="20" height="40" rx="4" stroke="#4F46E5" fill="#EEF2FF"/><path d="M30 28l6 4-6 4z" stroke="#4F46E5"/>'),
    wave: svg('<path d="M10 32h4M18 24v16M26 16v32M34 26v12M42 14v36M50 22v20" stroke="#4F46E5"/>'),
    nomusic: svg('<path d="M24 44V18l20-4v26" opacity=".45"/><circle cx="20" cy="44" r="4" opacity=".45"/><circle cx="40" cy="40" r="4" opacity=".45"/><path d="M12 12l40 40" stroke="#6B7280"/>'),
    notitle: svg('<rect x="12" y="12" width="40" height="40" rx="6" opacity=".45"/><path d="M14 14l36 36" stroke="#6B7280"/>'),
    title: svg('<rect x="12" y="10" width="40" height="44" rx="6"/><rect x="18" y="16" width="28" height="9" rx="3" stroke="#4F46E5" fill="#EEF2FF"/>'),
    vertical: svg('<rect x="20" y="6" width="24" height="52" rx="5" stroke="#4F46E5" fill="#EEF2FF"/><path d="M26 44h12M28 50h8" stroke="#4F46E5" opacity=".6"/>', 54),
    horizontal: svg('<rect x="6" y="18" width="52" height="28" rx="5" stroke="#4F46E5" fill="#EEF2FF"/><path d="M16 38h22" stroke="#4F46E5" opacity=".6"/>', 54),
    browser: svg('<rect x="8" y="12" width="48" height="36" rx="6" stroke="#4F46E5" fill="#EEF2FF"/><path d="M8 22h48M28 31l10 5-10 5z" stroke="#4F46E5"/>', 44),
    server: svg('<rect x="12" y="12" width="40" height="16" rx="4"/><rect x="12" y="34" width="40" height="16" rx="4"/><circle cx="20" cy="20" r="2" fill="#4F46E5"/><circle cx="20" cy="42" r="2" fill="#4F46E5"/>', 44),
  };

  const PRESETS = {
    reels_box: {
      style: {
        max_words_per_cue: 3, box_mode: "per_word", box_color: "#B061FF", text_color: "#FFFFFF",
        bold: true, strip_punctuation: true, highlight_mode: "none", arabic_font_size: 100, italian_font_size: 100, outline_width: 2,
      },
    },
    reels_yellow: {
      style: {
        max_words_per_cue: 3, box_mode: "none", highlight_mode: "reels_type_highlight", highlight_color: "#FFE600",
        text_color: "#FFFFFF", bold: true, strip_punctuation: true, arabic_font_size: 100, italian_font_size: 100, outline_color: "#000000", outline_width: 4,
      },
    },
    single_word: {
      style: {
        max_words_per_cue: 1, box_mode: "per_word", box_color: "#B061FF", text_color: "#FFFFFF",
        bold: true, strip_punctuation: true, highlight_mode: "none", arabic_font_size: 130, italian_font_size: 130, outline_width: 2,
      },
    },
    classic: {
      style: {
        max_words_per_cue: null, box_mode: "none", highlight_mode: "none", text_color: "#FFFFFF",
        bold: false, strip_punctuation: true, background_enabled: true, background_color: "#000000", background_opacity: 55, arabic_font_size: 56, italian_font_size: 48, outline_width: 2,
      },
    },
    compact: {
      style: {
        max_words_per_cue: null, box_mode: "none", highlight_mode: "none", text_color: "#FFFFFF",
        bold: false, strip_punctuation: true, background_enabled: false, arabic_font_size: 44, italian_font_size: 36, outline_width: 3, outline_color: "#000000",
      },
    },
  };
  const TITLE_PRESETS = ["top_banner", "reels_pill", "yellow_impact", "dark_glass", "minimal_bold"];
  const SWATCHES = ["#B061FF", "#4F46E5", "#FFE600", "#16A34A", "#EF4444", "#111827", "#FFFFFF"];
  const loadCustomLocal = () => { try { return JSON.parse(window.localStorage.getItem(PRESET_KEY) || "[]"); } catch { return []; } };
  let cachedCustomPresets = loadCustomLocal();
  const loadCustom = () => cachedCustomPresets;

  async function persistPreferencesToDisk() {
    const validLang = S.lang === "it" || S.lang === "en" ? S.lang : "ar";
    const lastNav = {
      view: S.view || "home",
      projectId: S.projectId || null,
      mediaId: S.mediaId || null,
      step: S.step || 1,
      step4Mode: S.step4Mode || "style",
      activeShortId: S.activeClip ? S.activeClip.id : null,
      updatedAt: new Date().toISOString(),
    };
    const payload = {
      language: validLang,
      theme: S.theme === "dark" ? "dark" : "light",
      custom_presets: cachedCustomPresets.slice(0, 30),
      default_preset_id: S.defaultPresetId || null,
      channel_name: S.channelName || DEFAULT_CHANNEL_NAME,
      last_view: S.view || "home",
      last_nav: lastNav,
    };
    if (isWebMode() && FSStore()) {
      try {
        const ws = FSStore().getWorkspaceState();
        if (ws.status === "ready" || ws.status === "fallback") {
          await FSStore().writePreferences(payload);
        }
      } catch { /* ignore */ }
      return;
    }
    try {
      await api("/api/preferences", {
        method: "PUT",
        body: JSON.stringify(payload),
      });
    } catch { /* secondary cache in localStorage already saved */ }
  }

  async function loadPreferencesFromDisk() {
    try {
      let prefs = null;
      if (isWebMode() && FSStore()) {
        const ws = FSStore().getWorkspaceState();
        if (ws.status === "ready" || ws.status === "fallback") {
          prefs = await FSStore().readPreferences();
        }
      } else {
        prefs = await api("/api/preferences");
      }
      if (!prefs || typeof prefs !== "object") return;
      if (prefs.language === "it" || prefs.language === "ar" || prefs.language === "en") {
        S.lang = prefs.language;
        try { window.localStorage.setItem(LANG_KEY, S.lang); } catch { /* ignore */ }
      }
      if (prefs.theme === "dark" || prefs.theme === "light") {
        S.theme = prefs.theme;
        applyTheme(S.theme, { persist: false });
      }
      if (Array.isArray(prefs.custom_presets) && prefs.custom_presets.length) {
        cachedCustomPresets = prefs.custom_presets.slice(0, 30);
        try { window.localStorage.setItem(PRESET_KEY, JSON.stringify(cachedCustomPresets)); } catch { /* ignore */ }
      } else if (cachedCustomPresets.length) {
        persistPreferencesToDisk();
      }
      if (prefs.default_preset_id !== undefined) {
        S.defaultPresetId = prefs.default_preset_id || null;
        try {
          if (S.defaultPresetId) window.localStorage.setItem(DEFAULT_PRESET_KEY, S.defaultPresetId);
          else window.localStorage.removeItem(DEFAULT_PRESET_KEY);
        } catch { /* ignore */ }
      }
      if (typeof prefs.channel_name === "string" && prefs.channel_name.trim()) {
        S.channelName = prefs.channel_name.trim();
        try { window.localStorage.setItem(CHANNEL_KEY, S.channelName); } catch { /* ignore */ }
      }
      if (prefs.last_nav && typeof prefs.last_nav === "object") {
        S.diskLastNav = prefs.last_nav;
      }
    } catch { /* fallback to localStorage cache */ }
  }

  const saveCustom = (list) => {
    cachedCustomPresets = Array.isArray(list) ? list.slice(0, 30) : [];
    try { window.localStorage.setItem(PRESET_KEY, JSON.stringify(cachedCustomPresets)); } catch { /* ignore */ }
    persistPreferencesToDisk();
  };

  function applyTheme(theme, { persist = true } = {}) {
    S.theme = theme === "dark" ? "dark" : "light";
    document.documentElement.dataset.theme = S.theme;
    try { window.localStorage.setItem(THEME_KEY, S.theme); } catch { /* ignore */ }
    const btn = $("flow-theme-btn");
    if (btn) {
      const label = T(S.theme === "dark" ? "theme_to_light" : "theme_to_dark");
      btn.innerHTML = S.theme === "dark" ? ICONS.sun : ICONS.moon;
      btn.setAttribute("title", label);
      btn.setAttribute("aria-label", label);
      btn.setAttribute("aria-pressed", String(S.theme === "dark"));
    }
    if (persist) persistPreferencesToDisk();
  }

  function toggleTheme() {
    applyTheme(S.theme === "dark" ? "light" : "dark", { persist: true });
  }

  const jobBox = (id) => `<div class="flow-job" data-job="${esc(id)}" hidden><div class="flow-job-top"><span data-job-label></span><b data-job-pct>0%</b></div><div class="flow-progress"><i data-job-bar></i></div><small data-job-meta></small></div>`;
  function applyJob(id) {
    const o = S.jobUi[id];
    document.querySelectorAll(`[data-job="${id}"]`).forEach((box) => {
      box.hidden = !o;
      if (!o) return;
      box.querySelector("[data-job-label]").textContent = o.label || "";
      box.querySelector("[data-job-pct]").textContent = `${Math.round(o.pct || 0)}%`;
      box.querySelector("[data-job-bar]").style.width = `${Math.max(0, Math.min(100, o.pct || 0))}%`;
      box.querySelector("[data-job-meta]").textContent = o.meta || "";
    });
  }
  function setJob(id, patch) {
    S.jobUi[id] = patch === null ? null : { ...(S.jobUi[id] || {}), ...patch };
    applyJob(id);
  }
  const applyAllJobs = () => Object.keys(S.jobUi).forEach(applyJob);

  /* =====================================================================
     7. Language Switch & Static Shell Text Application
     ===================================================================== */
  function applyStaticLabels() {
    syncDocumentLanguage(S.lang);
    document.title = T("app_title");
    const dotsNav = $("flow-survey-dots");
    if (dotsNav) dotsNav.setAttribute("aria-label", T("steps_aria"));

    $("flow-boot-text").textContent = T("boot_loading");
    $("flow-logo-btn").innerHTML = `${ICONS.home}<span>ClipFlow</span>`;
    $("flow-lang-ar").innerHTML = `<span>AR</span>`;
    $("flow-lang-ar").title = "العربية";
    $("flow-lang-ar").classList.toggle("is-active", S.lang === "ar");
    $("flow-lang-ar").setAttribute("aria-pressed", String(S.lang === "ar"));
    $("flow-lang-it").innerHTML = `<span>IT</span>`;
    $("flow-lang-it").title = "Italiano";
    $("flow-lang-it").classList.toggle("is-active", S.lang === "it");
    $("flow-lang-it").setAttribute("aria-pressed", String(S.lang === "it"));
    $("flow-lang-en").innerHTML = `<span>EN</span>`;
    $("flow-lang-en").title = "English";
    $("flow-lang-en").classList.toggle("is-active", S.lang === "en");
    $("flow-lang-en").setAttribute("aria-pressed", String(S.lang === "en"));
    applyTheme(S.theme, { persist: false });

    $("flow-yt-label").innerHTML = `${ICONS.youtube}<span>${esc(T("yt_label"))}</span>`;
    $("flow-yt-url").placeholder = T("yt_placeholder");
    $("flow-yt-paste").innerHTML = `${ICONS.clipboard}<span>${esc(T("yt_paste"))}</span>`;
    $("flow-yt-go").innerHTML = `${ICONS.download}<span>${esc(T("yt_go"))}</span>`;
    $("flow-yt-mode-pc-mp4").innerHTML = `${ICONS.download}<span>${esc(T("yt_pc_mp4"))}</span>`;
    $("flow-yt-mode-pc-mp3").innerHTML = `${ICONS.music}<span>${esc(T("yt_pc_mp3"))}</span>`;
    $("flow-yt-mode-project").innerHTML = `${ICONS.folderPlus}<span>${esc(T("yt_project"))}</span>`;
    $("flow-yt-mode-music").innerHTML = `${ICONS.music}<span>${esc(T("yt_music"))}</span>`;

    $("flow-home-title").textContent = T("home_title");
    $("flow-home-subtitle").textContent = T("home_sub");
    $("flow-new-btn").innerHTML = `${ICONS.plus}<span>${esc(T("btn_new_video").replace(/^\+\s*/, ""))}</span>`;
    $("flow-survey-back").textContent = T("btn_back");
    $("flow-survey-next").textContent = T("btn_next");
    renderWebReconnectBar();
    renderWebTopbarControls();
    if (document.querySelector("[data-web-login-modal]")) {
      const curErr = document.querySelector("[data-web-login-error]");
      const msg = curErr && !curErr.hidden ? curErr.textContent : "";
      showWebLoginModal(msg);
    }
  }

  function applyLanguage() {
    applyStaticLabels();
    if (!S.booted) return;
    updateWhere();
    updateBgUi();
    if (S.view === "home") renderHomeCards();
    else if (S.view === "hub" && S.hub) renderHub();
    else if (S.view === "survey") renderSurvey();
  }

  function setLanguage(lang) {
    S.lang = lang === "it" || lang === "en" ? lang : "ar";
    try { window.localStorage.setItem(LANG_KEY, S.lang); } catch { /* ignore */ }
    persistPreferencesToDisk();
    applyLanguage();
  }

  function updateWhere() {
    if (S.view === "home") $("flow-where").textContent = T("where_home");
    else if (S.view === "hub") $("flow-where").textContent = S.project ? S.project.name : "";
    else $("flow-where").textContent = S.project ? S.project.name : (S.draftName.trim() || T("where_new"));
  }

  function hideBootLoader() {
    $("flow-boot-loader").hidden = true;
  }

  function showView(name, { push = false } = {}) {
    CanvasLoop.stop();
    ShortPreview.stop();
    stopReviewAudio();
    stopStageMusic();
    exclusiveMusicPreview.stopPreview({ notify: false });
    if (name !== "survey" && stageVideo && !stageVideo.paused) {
      try { stageVideo.pause(); } catch { /* ignore */ }
    }
    if (name !== "hub") clearHubBlobUrl();
    if (name === "home") {
      clearRenderResult();
      clearFfmpegCheck();
      clearMixUrl();
      S.localFile = null;
      S.shortPreviewClipId = null;
    }
    hideBootLoader();
    S.view = name;
    $("flow-home-view").hidden = name !== "home";
    $("flow-project-hub-view").hidden = name !== "hub";
    $("flow-survey-view").hidden = name !== "survey";
    $("flow-topbar-progress").hidden = name !== "survey";
    updateWhere();
    updateBgUi();
    saveNavState({ push });
    window.scrollTo({ top: 0 });
  }

  /* =====================================================================
     8. Home View
     ===================================================================== */
  function offlineAssetsStripHtml() {
    if (!isWebMode()) return "";
    const oa = S.offlineAssets || {};
    const meta = oa.savedCount > 0 ? oa : (offlineAssetsManager.readMeta() || null);
    if (oa.status === "downloading") {
      return `<div class="flow-offline-strip is-busy" data-offline-strip>
        <div class="flow-offline-top">
          <span class="flow-lbl-with-icon">${ICONS.loader}<span>${esc(T("offline_assets_progress", oa.done || 0, oa.total || 0))}</span></span>
          <b>${Math.max(0, Math.min(100, oa.pct || 0))}%</b>
        </div>
        <div class="flow-progress"><i style="width:${Math.max(3, Math.min(100, oa.pct || 0))}%"></i></div>
      </div>`;
    }
    if (meta && Number(meta.savedCount) > 0) {
      return `<div class="flow-offline-strip is-ready" data-offline-strip>
        <span class="flow-badge-ready">${ICONS.checkCircle}<span>${esc(T("offline_assets_ready", meta.savedCount))}</span></span>
        <button type="button" class="flow-btn flow-btn-ghost flow-btn-sm" data-action="download-offline-assets">${ICONS.refresh}<span>${esc(T("offline_assets_refresh"))}</span></button>
      </div>`;
    }
    return `<div class="flow-offline-strip" data-offline-strip>
      <div class="flow-offline-info">
        <strong class="flow-lbl-with-icon">${ICONS.zap}<span>${esc(T("offline_assets_title"))}</span></strong>
        <small class="flow-muted">${esc(T("offline_assets_sub"))}</small>
      </div>
      <button type="button" class="flow-btn flow-btn-primary flow-btn-sm" data-action="download-offline-assets">${ICONS.download}<span>${esc(T("offline_assets_btn"))}</span></button>
    </div>`;
  }

  async function downloadOfflineAssetsNow() {
    if (S.offlineAssets.status === "downloading") return;
    S.offlineAssets = { status: "downloading", done: 0, total: 50, pct: 2, savedCount: 0, updatedAt: null };
    if (S.view === "home") renderHomeCards();
    try {
      const meta = await offlineAssetsManager.downloadAll({
        onProgress: (p) => {
          S.offlineAssets = {
            status: "downloading",
            done: p.done,
            total: p.total,
            pct: p.pct,
            savedCount: p.savedCount,
            updatedAt: null,
          };
          const el = document.querySelector("[data-offline-strip]");
          if (el) el.outerHTML = offlineAssetsStripHtml();
        },
      });
      S.offlineAssets = {
        status: "ready",
        done: meta.totalCount,
        total: meta.totalCount,
        pct: 100,
        savedCount: meta.savedCount,
        updatedAt: meta.updatedAt,
      };
      if (S.view === "home") renderHomeCards();
      toast(T("offline_assets_done", meta.savedCount), true);
    } catch {
      S.offlineAssets.status = "idle";
      if (S.view === "home") renderHomeCards();
      toast(T("offline_assets_err"));
    }
  }

  function webWorkspaceBannerHtml() {
    if (!isWebMode() || !FSStore()) return "";
    const ws = S.webWorkspace || { status: "uninitialized", folderName: "", fallback: false };
    const offlineStrip = offlineAssetsStripHtml();
    if (ws.status === "uninitialized") {
      return `<div class="flow-ws-stack">
        <div class="flow-ws-banner is-cta">
          <div class="flow-ws-banner-body">
            ${iconBadge("folderOpen")}
            <div>
              <h2>${esc(T("web_ws_pick_title"))}</h2>
              <p>${esc(T("web_ws_pick_sub"))}</p>
            </div>
          </div>
          <div class="flow-ws-banner-actions">
            <button type="button" class="flow-btn flow-btn-primary flow-btn-lg" data-action="web-pick-workspace">${ICONS.folderOpen}<span>${esc(T("web_ws_pick_btn"))}</span></button>
          </div>
        </div>
        ${offlineStrip}
      </div>`;
    }
    if (ws.status === "needs-permission") {
      const folder = ws.folderName || "ClipFlow";
      return `<div class="flow-ws-stack">
        <div class="flow-ws-banner is-cta">
          <div class="flow-ws-banner-body">
            ${iconBadge("folderOpen")}
            <div>
              <h2>${esc(T("web_ws_reopen_title", folder))}</h2>
              <p>${esc(T("web_ws_reopen_sub"))}</p>
            </div>
          </div>
          <div class="flow-ws-banner-actions">
            <button type="button" class="flow-btn flow-btn-primary flow-btn-lg" data-action="web-reopen-workspace">${ICONS.folderOpen}<span>${esc(T("web_ws_reopen_btn", folder))}</span></button>
            <button type="button" class="flow-link" data-action="web-pick-workspace">${esc(T("web_ws_change_btn"))}</button>
          </div>
        </div>
        ${offlineStrip}
      </div>`;
    }
    if (ws.status === "fallback") {
      const notice = FSStore().getFallbackNotice(S.lang);
      const noticeText = typeof notice === "string" ? notice : String(notice?.body || notice?.title || "");
      return `<div class="flow-ws-stack">
        <div class="flow-ws-banner is-warn">
          <div class="flow-ws-banner-body">
            ${iconBadge("alertCircle", { indigo: false, small: true })}
            <div>
              <p style="margin:0;color:var(--f-text);font-weight:500">${esc(noticeText)}</p>
            </div>
          </div>
        </div>
        ${offlineStrip}
      </div>`;
    }
    return `<div class="flow-ws-stack">
      <div class="flow-ws-banner is-compact">
        <span class="flow-ws-chip">${ICONS.folderOpen}<span>${esc(T("web_ws_ready", ws.folderName || "ClipFlow"))}</span></span>
        <button type="button" class="flow-btn flow-btn-ghost flow-btn-sm" data-action="web-pick-workspace">${esc(T("web_ws_change_btn"))}</button>
      </div>
      ${offlineStrip}
    </div>`;
  }

  function clearHomeRenderPreviewUrl() {
    if (S.homeRenderPreviewUrl && S.homeRenderPreviewUrl.startsWith("blob:")) {
      try { URL.revokeObjectURL(S.homeRenderPreviewUrl); } catch { /* ignore */ }
    }
    S.homeRenderPreviewUrl = "";
    S.homeRenderPreviewKey = null;
  }

  async function loadHomePastRenders() {
    const items = [];
    const seenKeys = new Set();
    const projNameById = new Map((S.projects || []).map((p) => [String(p.id), p.name]));

    if (LocalRenders()) {
      try {
        const localAll = typeof LocalRenders().listAllRenders === "function"
          ? await LocalRenders().listAllRenders()
          : [];
        for (const r of (localAll || [])) {
          const key = `br:${r.id}`;
          if (seenKeys.has(key)) continue;
          seenKeys.add(key);
          items.push({
            ...r,
            project_name: r.project_name || projNameById.get(String(r.project_id)) || T("old_renders_unnamed"),
            source: "browser",
            storage: "opfs",
            key,
          });
        }
      } catch { /* ignore */ }
    }

    if (isWebMode() && FSStore()) {
      try {
        const ws = FSStore().getWorkspaceState();
        if (ws.status === "ready") {
          for (const p of (S.projects || []).slice(0, 24)) {
            const fsList = await FSStore().listRenders(p.id).catch(() => []);
            for (const r of (fsList || [])) {
              const key = `fs:${p.id}:${r.filename}`;
              if (seenKeys.has(key)) continue;
              seenKeys.add(key);
              items.push({
                ...r,
                project_id: p.id,
                project_name: p.name || T("old_renders_unnamed"),
                source: "browser",
                storage: "fs",
                key,
              });
            }
          }
        }
      } catch { /* ignore */ }
    }

    items.sort((a, b) => String(b.created_at || "").localeCompare(String(a.created_at || "")));
    S.homeRenders = items;
    return items;
  }

  function renderPastRendersCardsHtml(renders, { context = "hub", previewKey = null, previewUrl = "" } = {}) {
    if (!Array.isArray(renders) || !renders.length) {
      return `<div class="flow-renders-empty">
        <span class="flow-renders-empty-ico">${ICONS.film}</span>
        <strong>${esc(T("old_renders_empty_title"))}</strong>
        <p class="flow-muted">${esc(T("old_renders_empty_sub"))}</p>
      </div>`;
    }
    const isHome = context === "home";
    const playAct = isHome ? "home-render-preview" : "hub-play";
    const delAct = isHome ? "home-render-delete" : "hub-delete-render";

    const cards = renders.map((r) => {
      const isPrev = Boolean(previewKey && previewKey === r.key);
      const isBrowser = r.source === "browser";
      const isOpfs = r.storage === "opfs";
      const isFs = r.storage === "fs";
      const isWide = r.aspect_ratio === "16:9";
      const fmtBadge = isWide ? "16:9" : "9:16";
      const modeTag = (r.trim_end_seconds || r.output_mode === "short") ? T("mode_short") : (r.output_mode === "trim" ? T("mode_trim") : T("mode_full"));
      const srcBadge = isBrowser
        ? `<span class="flow-browser-badge">${ICONS.zap}<span>${esc(T("hub_badge_browser"))}</span></span>`
        : `<span class="flow-server-badge">${ICONS.server}<span>${esc(T("hub_badge_server"))}</span></span>`;
      const durText = Number.isFinite(Number(r.duration_seconds)) && Number(r.duration_seconds) > 0
        ? fmtDuration(r.duration_seconds)
        : "";
      const safeThumb = typeof r.thumbnail_data_url === "string" && r.thumbnail_data_url.startsWith("data:image/")
        ? r.thumbnail_data_url
        : "";
      const titleText = isHome
        ? (r.project_name || String(r.filename || T("old_renders_unnamed")).replace(/\.mp4$/i, ""))
        : String(r.filename || fmtDate(r.created_at)).replace(/\.mp4$/i, "");
      const dlControl = isFs
        ? `<button type="button" class="flow-btn flow-btn-success flow-btn-sm flow-rc-dl" data-action="${isHome ? "home-render-download-fs" : "hub-download-fs"}" data-key="${esc(r.key)}" data-fn="${esc(r.filename)}">${ICONS.download}<span>${esc(T("old_renders_dl_mp4"))}</span></button>`
        : isOpfs
          ? `<button type="button" class="flow-btn flow-btn-success flow-btn-sm flow-rc-dl" data-action="hub-download-local" data-id="${esc(r.id)}" data-fn="${esc(r.filename)}">${ICONS.download}<span>${esc(T("old_renders_dl_mp4"))}</span></button>`
          : `<a class="flow-btn flow-btn-success flow-btn-sm flow-rc-dl" href="${esc(r.download_url)}" download="${esc(r.filename || "clipflow.mp4")}">${ICONS.download}<span>${esc(T("old_renders_dl_mp4"))}</span></a>`;
      const delAttrs = isFs
        ? `data-storage="fs" data-project-id="${esc(r.project_id || S.projectId || "")}" data-fn="${esc(r.filename)}" data-key="${esc(r.key)}"`
        : isOpfs
          ? `data-storage="opfs" data-id="${esc(r.id)}" data-key="${esc(r.key)}"`
          : `data-storage="disk" data-fn="${esc(r.filename)}" data-key="${esc(r.key)}"`;

      return `<article class="flow-render-card${isPrev ? " is-active" : ""}">
        <div class="flow-rc-media${isWide ? " is-wide" : ""}">
          ${isPrev && previewUrl
            ? `<video class="flow-rc-video" controls autoplay playsinline src="${esc(previewUrl)}"></video>`
            : (safeThumb
              ? `<img class="flow-rc-thumb" src="${esc(safeThumb)}" alt="" loading="lazy">`
              : `<div class="flow-rc-placeholder">${ICONS.film}<span>${esc(fmtBadge)}</span></div>`)}
          <span class="flow-rc-ratio">${esc(fmtBadge)}</span>
        </div>
        <div class="flow-rc-body">
          <div class="flow-rc-head">
            <strong class="flow-rc-title" title="${esc(r.filename || titleText)}">${esc(titleText)}</strong>
            ${srcBadge}
          </div>
          <div class="flow-rc-meta">
            <span>${ICONS.calendar} ${esc(fmtDate(r.created_at))}</span>
            ${durText ? `<span>${ICONS.clock} ${esc(durText)}</span>` : ""}
            <span>${esc(fmtMB(r.size_bytes))}</span>
            <span class="flow-rc-pill">${esc(modeTag)}</span>
          </div>
          <div class="flow-rc-actions">
            ${dlControl}
            <button type="button" class="flow-btn flow-btn-ghost flow-btn-sm" data-action="${playAct}" data-key="${esc(r.key)}">${isPrev ? ICONS.square : ICONS.play}<span>${esc(isPrev ? T("old_renders_close_prev") : T("old_renders_preview"))}</span></button>
            <button type="button" class="flow-btn flow-btn-danger flow-btn-sm" data-action="${delAct}" ${delAttrs} title="${esc(T("btn_delete"))}" aria-label="${esc(T("btn_delete"))}">${ICONS.trash}</button>
          </div>
        </div>
      </article>`;
    }).join("");

    return `<div class="flow-renders-grid">${cards}</div>`;
  }

  async function loadHome({ push = false } = {}) {
    clearHomeRenderPreviewUrl();
    S.projectId = null; S.project = null; S.mediaId = null; S.media = null; S.hub = null;
    showView("home", { push });
    $("flow-home-grid").innerHTML = `<p class="flow-muted">${esc(T("home_loading"))}</p>`;
    try {
      if (isWebMode() && FSStore()) {
        const ws = await syncWebWorkspaceState();
        S.projects = (ws.status === "ready" || ws.status === "fallback")
          ? await FSStore().listProjects()
          : [];
      } else {
        S.projects = await api("/api/projects");
      }
      await loadHomePastRenders();
      renderHomeCards();
    } catch (err) {
      $("flow-home-grid").innerHTML = `<p class="flow-error">${esc(err.message)}</p>`;
    }
  }
  function renderHomeCards() {
    const banner = webWorkspaceBannerHtml();
    const pastRendersSection = `<section class="flow-old-renders-sec">
      <div class="flow-old-renders-head">
        <div>
          <h2 class="flow-lbl-with-icon">${ICONS.download}<span>${esc(T("old_renders_title"))}</span></h2>
          <p class="flow-muted">${esc(T("old_renders_sub"))}</p>
        </div>
        ${S.homeRenders.length ? `<span class="flow-val-pill">${esc(T("old_renders_count", S.homeRenders.length))}</span>` : ""}
      </div>
      ${renderPastRendersCardsHtml(S.homeRenders, {
        context: "home",
        previewKey: S.homeRenderPreviewKey,
        previewUrl: S.homeRenderPreviewUrl,
      })}
    </section>`;

    if (isWebMode() && (S.webWorkspace.status === "uninitialized" || S.webWorkspace.status === "needs-permission")) {
      $("flow-home-grid").innerHTML = banner + (S.homeRenders.length ? pastRendersSection : "");
      return;
    }
    if (!S.projects.length) {
      $("flow-home-grid").innerHTML = `${banner}<div class="flow-empty">${ART.empty}<h2>${esc(T("home_empty_title"))}</h2><p class="flow-muted">${esc(T("home_empty_sub"))}</p><button class="flow-btn flow-btn-primary flow-btn-lg" data-action="new-video">${ICONS.plus}<span>${esc(T("btn_new_video").replace(/^\+\s*/, ""))}</span></button></div>${pastRendersSection}`;
      return;
    }
    $("flow-home-grid").innerHTML = banner + S.projects.map((p) => {
      const dur = p.active_media_duration ? fmtDuration(p.active_media_duration) : T("home_no_media");
      const countText = p.render_count > 1 ? T("home_ready_n", p.render_count) : p.render_count === 1 ? T("home_ready_1") : T("home_in_progress");
      const badge = p.render_count > 0
        ? `<span class="flow-badge-ready">${ICONS.film}<span>${esc(countText)}</span></span>`
        : `<span class="flow-badge-draft">${ICONS.clock}<span>${esc(countText)}</span></span>`;
      const shortsChip = p.shorts_count > 0 ? `<span class="flow-meta-item">${ICONS.sparkles}<span>${p.shorts_count}</span></span>` : "";
      return `<article class="flow-card" data-action="open-project" data-id="${esc(p.id)}" tabindex="0">
        <h3>${esc(p.name)}</h3>
        <div class="flow-meta-row">
          <span class="flow-meta-item">${ICONS.clock}<span>${esc(dur)}</span></span>
          ${shortsChip}
        </div>
        <div class="flow-meta-row">
          <span class="flow-meta-item">${ICONS.calendar}<span>${esc(T("home_updated", fmtDate(p.updated_at)))}</span></span>
        </div>
        <div class="flow-card-foot">
          ${badge}
          <button type="button" class="flow-btn flow-btn-danger flow-btn-sm" data-action="delete-project" data-id="${esc(p.id)}">${ICONS.trash}<span>${esc(T("btn_delete"))}</span></button>
        </div>
      </article>`;
    }).join("") + pastRendersSection;
  }
  async function deleteProject(id) {
    const p = S.projects.find((x) => x.id === id);
    if (!window.confirm(T("confirm_delete_project", p ? p.name : ""))) return;
    try {
      if (isWebMode() && FSStore()) {
        await FSStore().deleteProject(id);
      } else {
        await api(`/api/projects/${id}`, { method: "DELETE", body: JSON.stringify({ confirm: true }) });
        if (LocalRenders()) await LocalRenders().deleteProjectRenders(id).catch(() => {});
      }
      toast(T("toast_deleted"));
      await loadHome();
    } catch (err) { toast(err.message); }
  }

  /* =====================================================================
     9. Project Hub View (Unified Server + Local Browser OPFS/IDB Renders)
     ===================================================================== */
  function clearHubBlobUrl() {
    if (S.hubBlobUrl) {
      URL.revokeObjectURL(S.hubBlobUrl);
      S.hubBlobUrl = null;
    }
  }

  async function resolveHubSelectedUrl(entry) {
    clearHubBlobUrl();
    if (!entry) return "";
    if (entry.storage === "fs" && entry.fileHandle && typeof entry.fileHandle.getFile === "function") {
      try {
        const f = await entry.fileHandle.getFile();
        if (!f) return "";
        S.hubBlobUrl = URL.createObjectURL(f);
        return S.hubBlobUrl;
      } catch {
        return "";
      }
    }
    if (entry.storage === "opfs") {
      if (!LocalRenders()) return "";
      const blob = await LocalRenders().getRenderBlob(entry.id);
      if (!blob) return "";
      S.hubBlobUrl = URL.createObjectURL(blob);
      return S.hubBlobUrl;
    }
    return entry.stream_url || "";
  }

  async function openHub(projectId, { push = false } = {}) {
    clearHubBlobUrl();
    try {
      let project;
      let settings;
      let unifiedRenders;
      let shorts;
      if (isWebMode() && FSStore()) {
        const ws = await syncWebWorkspaceState();
        if (ws.status !== "ready" && ws.status !== "fallback") {
          await loadHome({ push: false });
          return;
        }
        project = await FSStore().readJson(projectId, "_dati_app/project.json").catch(() => null);
        if (!project) {
          await loadHome({ push: false });
          return;
        }
        S.projectId = project.id; S.project = project; S.draftName = project.name;
        const media = (project.source_media || [])[project.source_media.length - 1] || null;
        S.mediaId = media ? media.id : null; S.media = media;
        S.localFile = FSStore() ? await FSStore().getSourceVideoFile(projectId).catch(() => null) : null;
        if (media) preloadReviewAudio(project.id, media.id);
        const [rawSettings, fsRenders, localRenders, rawShorts] = await Promise.all([
          FSStore().readJson(projectId, "_dati_app/settings.json").catch(() => null),
          FSStore().listRenders(projectId).catch(() => []),
          LocalRenders() ? LocalRenders().listRenders(projectId).catch(() => []) : Promise.resolve([]),
          FSStore().readJson(projectId, "_dati_app/shorts_history.json").catch(() => []),
        ]);
        settings = rawSettings;
        shorts = Array.isArray(rawShorts) ? rawShorts : [];
        const fsNames = new Set((fsRenders || []).map((r) => String(r.filename || "")));
        unifiedRenders = [
          ...(fsRenders || []).map((r) => ({
            ...r,
            project_id: project.id,
            project_name: project.name,
            source: "browser",
            storage: "fs",
            key: `fs:${r.filename}`,
          })),
          ...(localRenders || []).filter((r) => !fsNames.has(String(r.filename || ""))).map((r) => ({
            ...r,
            project_id: project.id,
            project_name: r.project_name || project.name,
            source: "browser",
            storage: "opfs",
            key: `br:${r.id}`,
          })),
        ].sort((a, b) => String(b.created_at || "").localeCompare(String(a.created_at || "")));
        S.social = null;
        if (media) {
          const trDoc = await FSStore().readJson(projectId, `_dati_app/transcripts/${media.id}/translated.json`).catch(() => null);
          if (trDoc) {
            S.textsDoc = trDoc;
            S.social = socialFromDoc(trDoc);
          }
        }
      } else {
        project = await api(`/api/projects/${projectId}`);
        S.projectId = project.id; S.project = project; S.draftName = project.name;
        const media = (project.source_media || [])[project.source_media.length - 1] || null;
        S.mediaId = media ? media.id : null; S.media = media;
        S.localFile = FSStore() ? await FSStore().getSourceVideoFile(projectId).catch(() => null) : null;
        if (media) preloadReviewAudio(project.id, media.id);
        const [rawSettings, serverRenders, localRenders, rawShorts] = await Promise.all([
          api(`/api/projects/${projectId}/settings`).catch(() => null),
          api(`/api/projects/${projectId}/renders`).catch(() => []),
          LocalRenders() ? LocalRenders().listRenders(projectId).catch(() => []) : Promise.resolve([]),
          media ? api(`/api/projects/${projectId}/source-media/${media.id}/shorts`).catch(() => []) : Promise.resolve([]),
        ]);
        settings = rawSettings;
        shorts = rawShorts;
        unifiedRenders = [
          ...(serverRenders || []).map((r) => ({
            ...r,
            source: r.source === "browser" ? "browser" : "server",
            storage: "disk",
            key: `srv:${r.filename}`,
          })),
          ...(localRenders || []).map((r) => ({
            ...r,
            source: "browser",
            storage: "opfs",
            key: `br:${r.id}`,
          })),
        ].sort((a, b) => String(b.created_at || "").localeCompare(String(a.created_at || "")));
        S.social = null;
        if (media) {
          try {
            const trDoc = await api(`/api/projects/${projectId}/source-media/${media.id}/translation`);
            S.textsDoc = trDoc;
            S.social = socialFromDoc(trDoc);
          }
          catch { /* not ready yet */ }
        }
      }

      S.hub = { settings: normalizeSettings(settings || {}), renders: unifiedRenders, shorts, selected: null, selectedUrl: "" };
      showView("hub", { push });
      renderHub();
    } catch (err) {
      if (err.status === 404) {
        await loadHome({ push: false });
        return;
      }
      showView("hub", { push: false });
      $("flow-hub-body").innerHTML = `<p class="flow-error">${esc(err.message)}</p>`;
    }
  }
  function logoPositionLabel(pos, lg = null) {
    if (pos === "custom") {
      if (lg && lg.x_pct != null && lg.y_pct != null) {
        return `${T("s6_logo_pos_custom")} (${Math.round(lg.x_pct * 100)}%, ${Math.round(lg.y_pct * 100)}%)`;
      }
      return T("s6_logo_pos_custom");
    }
    if (pos === "top_left") return T("s6_logo_pos_tl");
    if (pos === "bottom_left") return T("s6_logo_pos_bl");
    if (pos === "bottom_right") return T("s6_logo_pos_br");
    return T("s6_logo_pos_tr");
  }

  function subtitleQuickDownloadsHtml() {
    const segs = (S.textsDoc && Array.isArray(S.textsDoc.segments)) ? S.textsDoc.segments : [];
    if (!segs.length) return "";
    const hasIt = segs.some((s) => String(s?.it || "").trim());
    return `<div class="flow-sub-dl-strip">
      <div class="flow-sub-dl-head">${ICONS.fileText}<span>${esc(T("s8_sub_exports_title"))}</span></div>
      <div class="flow-sub-dl-btns">
        ${hasIt ? `<button type="button" class="flow-btn flow-btn-ghost flow-btn-sm" data-action="dl-subtitles" data-format="srt" data-mode="both">${ICONS.download}<span>${esc(T("s8_dl_srt_both"))}</span></button>` : ""}
        <button type="button" class="flow-btn flow-btn-ghost flow-btn-sm" data-action="dl-subtitles" data-format="srt" data-mode="ar">${ICONS.download}<span>${esc(T("s8_dl_srt_ar"))}</span></button>
        ${hasIt ? `<button type="button" class="flow-btn flow-btn-ghost flow-btn-sm" data-action="dl-subtitles" data-format="srt" data-mode="it">${ICONS.download}<span>${esc(T("s8_dl_srt_it"))}</span></button>` : ""}
        <button type="button" class="flow-btn flow-btn-ghost flow-btn-sm" data-action="dl-subtitles" data-format="vtt" data-mode="${hasIt ? "both" : "ar"}">${ICONS.download}<span>${esc(T("s8_dl_vtt"))}</span></button>
        <button type="button" class="flow-btn flow-btn-ghost flow-btn-sm" data-action="dl-subtitles" data-format="txt" data-mode="${hasIt ? "both" : "ar"}">${ICONS.download}<span>${esc(T("s8_dl_txt"))}</span></button>
      </div>
    </div>`;
  }

  function renderHub() {
    const { settings, renders, shorts, selected, selectedUrl } = S.hub;
    const st = settings.subtitle_style || {};
    const m = settings.background_music || {};
    const lg = settings.logo_overlay || {};
    const tr = findTrackById(m.track_id);
    const trackDisplayName = tr
      ? (tr.isPreset ? getPresetTrackTitle(tr) : String(tr.original_name || tr.filename).replace(/\.[^.]+$/, ""))
      : T("lbl_active");
    const modeName = T(`mode_${settings.output_mode || "full"}`);
    const cropPct = Compositor() ? Compositor().resolveCropOffsetPercent(settings.crop_position, settings.crop_offset_percent) : 50;
    const fmtName = settings.aspect_ratio === "16:9"
      ? `${T("fmt_horizontal")} (${settings.background_fill_mode === "black" ? T("s7_fill_black") : T("s7_fill_blur")})`
      : `${T("fmt_vertical")} (${Math.round(cropPct)}%)`;
    const langName = st.language_mode === "ar_only" ? T("s3_ar_title") : st.language_mode === "it_only" ? T("s3_it_title") : T("s3_both_title");
    const logoSummary = lg.enabled && S.savedLogo
      ? T("s8_logo_active", logoPositionLabel(lg.position, lg), lg.size_percent || 14)
      : T("lbl_none");
    const musicSummary = m.enabled && m.track_id && m.user_selected === true
      ? `${trackDisplayName} (${gainToMusicPercent(m.music_volume)}%)`
      : T("s6_none_opt");
    const summaryTiles = [
      { icon: "film", label: T("lbl_type"), val: modeName },
      { icon: settings.aspect_ratio === "16:9" ? "monitor" : "smartphone", label: T("lbl_format"), val: fmtName },
      { icon: "languages", label: T("lbl_lang"), val: langName },
      { icon: "palette", label: T("lbl_style"), val: `${st.font_family || "Cairo"} · ${st.arabic_font_size || 100}px` },
      { icon: "heading", label: T("lbl_title_top"), val: settings.title_overlay?.enabled && settings.title_overlay.text ? settings.title_overlay.text : T("lbl_none") },
      { icon: "image", label: T("s8_lbl_logo"), val: logoSummary },
      { icon: "music", label: T("lbl_music"), val: musicSummary },
    ];
    const canOpenFolder = Boolean(runtimeFeatures().open_folder);
    const rendersHtml = renderPastRendersCardsHtml(renders, {
      context: "hub",
      previewKey: selected ? selected.key : null,
      previewUrl: selectedUrl || "",
    });

    const shortsHtml = shorts.length
      ? shorts.map((c) => {
          const isPrev = S.shortPreviewClipId === c.id;
          return `<div class="flow-row${isPrev ? " is-active" : ""}">
            <div><strong>${fmtClock(c.start_seconds)} – ${fmtClock(c.end_seconds)}</strong> <span class="flow-muted">${esc(c.title_hook)}</span></div>
            <div class="flow-row-actions">
              <button type="button" class="flow-btn flow-btn-ghost flow-btn-sm" data-action="preview-short" data-id="${esc(c.id)}">${isPrev ? ICONS.square : ICONS.play}<span>${esc(isPrev ? T("sp_close") : T("sp_preview"))}</span></button>
              <button type="button" class="flow-btn flow-btn-ghost flow-btn-sm" data-action="hub-social" data-id="${esc(c.id)}">${ICONS.tag}<span>${esc(T("hub_show_social"))}</span></button>
            </div>
          </div>${isPrev ? shortPreviewPlayerHtml(c) : ""}`;
        }).join("")
      : `<p class="flow-muted">${esc(T("hub_shorts_empty"))}</p>`;

    const backIco = S.lang === "ar" ? ICONS.arrowForward : ICONS.arrowBack;
    $("flow-hub-body").innerHTML = `
      <div class="flow-hub-head">
        <button type="button" class="flow-btn flow-btn-ghost" data-action="home">${backIco}<span>${esc(T("hub_back").replace(/[←→]/g, "").trim())}</span></button>
        <div class="flow-hub-title">
          <h1>${esc(S.project.name)}</h1>
          <button type="button" class="flow-link" data-action="rename-project">${ICONS.edit}<span>${esc(T("btn_rename"))}</span></button>
          ${canOpenFolder ? `<button type="button" class="flow-link" data-action="open-folder" data-subfolder="root">${ICONS.folderOpen}<span>${esc(T("btn_open_folder"))}</span></button>` : ""}
        </div>
        <button type="button" class="flow-btn flow-btn-primary flow-btn-lg" data-action="survey-from-project">${ICONS.plus}<span>${esc(T("hub_create_more").replace(/^\+\s*/, ""))}</span></button>
      </div>
      <div class="flow-hub-grid">
        <div class="flow-hub-col">
          <div class="flow-panel">
            <div class="flow-old-renders-head" style="margin-bottom:14px">
              <h3 class="flow-lbl-with-icon" style="margin:0">${ICONS.download}<span>${esc(T("old_renders_title"))}</span></h3>
              <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
                ${renders.length ? `<span class="flow-val-pill">${esc(T("old_renders_count", renders.length))}</span>` : ""}
                ${canOpenFolder ? `<button type="button" class="flow-btn flow-btn-ghost flow-btn-sm" data-action="open-folder" data-subfolder="renders">${ICONS.folderOpen}<span>${esc(T("btn_open_folder"))}</span></button>` : ""}
              </div>
            </div>
            ${rendersHtml}
          </div>
          ${subtitleQuickDownloadsHtml() ? `<div class="flow-panel">${subtitleQuickDownloadsHtml()}</div>` : ""}
          ${S.social ? `<div class="flow-panel"><h3 class="flow-lbl-with-icon">${ICONS.tag}<span>${esc(T("hub_social_title"))}</span></h3><div data-social-panel-body>${socialHtml()}</div></div>` : ""}
        </div>
        <div class="flow-hub-col">
          <div class="flow-panel">
            <h3 class="flow-lbl-with-icon" style="margin-bottom:12px">${ICONS.sliders}<span>${esc(T("hub_settings_title"))}</span></h3>
            <div class="flow-summary-grid is-compact">
              ${summaryTiles.map((it) => `<div class="flow-sum-tile">
                <span class="flow-sum-ico">${ICONS[it.icon] || ""}</span>
                <div class="flow-sum-meta">
                  <small>${esc(it.label)}</small>
                  <strong>${esc(it.val)}</strong>
                </div>
              </div>`).join("")}
            </div>
          </div>
          <div class="flow-panel"><h3 class="flow-lbl-with-icon">${ICONS.sparkles}<span>${esc(T("hub_shorts_title"))}</span></h3>${shortsHtml}</div>
        </div>
      </div>`;
    ShortPreview.mount();
  }

  /* ---------- Social Pack & Interactive YouTube Tag Manager (Strict <= 500 Chars) ---------- */
  function buildYtTags(list) {
    return packTagsWithinLimit(list, YT_TAGS_MAX_CHARS).text;
  }
  function socialFromDoc(doc) {
    const md = (doc && doc.metadata) || {};
    const packed = packTagsWithinLimit(md.tags || [], YT_TAGS_MAX_CHARS);
    return {
      title: md.title || "",
      description: md.description || "",
      hashtags: packed.list.slice(0, 14).map((t) => `#${String(t).replace(/[\s#]+/g, "")}`),
      tagList: packed.list,
      tags: packed.text,
    };
  }
  const socialFromClip = (c) => {
    const packed = packTagsWithinLimit(String(c.youtube_tags || "").split(","), YT_TAGS_MAX_CHARS);
    return {
      title: c.social_title || c.title_hook || "",
      description: c.social_description || "",
      hashtags: c.hashtags || [],
      tagList: packed.list,
      tags: packed.text,
    };
  };
  function syncSocialTagList(nextList) {
    if (!S.social) return;
    const packed = packTagsWithinLimit(nextList, YT_TAGS_MAX_CHARS);
    S.social.tagList = packed.list;
    S.social.tags = packed.text;
    if (S.textsDoc) {
      if (!S.textsDoc.metadata || typeof S.textsDoc.metadata !== "object") {
        S.textsDoc.metadata = { title: S.social.title || S.project?.name || "Video", description: S.social.description || "", tags: packed.list };
      } else {
        S.textsDoc.metadata.tags = packed.list;
      }
      if (S.projectId && S.mediaId) {
        saveEditedTexts({ silent: true }).catch(() => {});
      }
    }
    const host = document.querySelector("[data-social-tag-manager]");
    if (host) {
      host.outerHTML = buildTagManagerHtml();
    } else if (S.view === "hub") {
      renderHub();
    } else if (S.view === "survey" && S.step === STEP_EXPORT) {
      renderSurvey();
    }
  }
  function buildTagManagerHtml() {
    const sc = S.social;
    if (!sc) return "";
    const packed = packTagsWithinLimit(Array.isArray(sc.tagList) ? sc.tagList : sc.tags, YT_TAGS_MAX_CHARS);
    sc.tagList = packed.list;
    sc.tags = packed.text;
    const len = packed.length;
    const pct = Math.min(100, Math.round((len / YT_TAGS_MAX_CHARS) * 100));
    const meterCls = len >= 490 ? " is-full" : len >= 440 ? " is-near" : "";
    const arRe = /[\u0600-\u06FF]/;
    const chipsHtml = packed.list.length
      ? `<div class="flow-tag-chips">${packed.list.map((tag, idx) => `<span class="flow-tag-chip${arRe.test(tag) ? " is-ar" : ""}" dir="auto"><span>${esc(tag)}</span><button type="button" class="flow-tag-chip-rm" data-action="remove-social-tag" data-idx="${idx}" aria-label="${esc(T("btn_delete"))}">${ICONS.x}</button></span>`).join("")}</div>`
      : `<p class="flow-muted" style="margin:6px 0;font-size:13px">${esc(T("tags_empty"))}</p>`;

    return `<div class="flow-tag-manager" data-social-tag-manager>
      <div class="flow-tm-head">
        <span class="flow-lbl-with-icon">${ICONS.tag}<span>${esc(T("soc_tags"))}</span></span>
        <b class="flow-val-pill flow-tm-counter${meterCls}" data-tags-counter>${esc(T("tags_chars_of", len))}</b>
      </div>
      <div class="flow-tm-bar${meterCls}"><i style="width:${pct}%"></i></div>
      ${chipsHtml}
      <div class="flow-tm-add-row">
        <input type="text" class="flow-tm-input" data-tag-add-input dir="auto" maxlength="120" placeholder="${esc(T("tags_add_ph"))}" ${len >= YT_TAGS_MAX_CHARS ? "disabled" : ""}>
        <button type="button" class="flow-btn flow-btn-ghost flow-btn-sm" data-action="add-social-tag" ${len >= YT_TAGS_MAX_CHARS ? "disabled" : ""}>${ICONS.plus}<span>${esc(T("tags_add_btn"))}</span></button>
        <button type="button" class="flow-btn flow-btn-primary flow-btn-sm" data-action="copy" data-kind="tags">${ICONS.copy}<span>${esc(T("tags_copy_all"))}</span></button>
      </div>
    </div>`;
  }
  function socialHtml() {
    const sc = S.social;
    if (!sc) return "";
    const arRe = /[\u0600-\u06FF]/;
    const pills = (sc.hashtags || []).length
      ? `<div class="flow-tag-pills">${sc.hashtags.map((h) => `<span class="flow-tag-pill${arRe.test(h) ? " is-ar" : ""}" dir="auto">${esc(h)}</span>`).join("")}</div>`
      : "";
    const descAll = [sc.description, (sc.hashtags || []).join(" ")].filter(Boolean).join("\n\n");
    const isRegenBusy = S.metaGenState === "running";
    const bgBanner = isRegenBusy
      ? `<div class="flow-meta-bg-note">${ICONS.loader}<span>${esc(T("meta_bg_generating"))}</span></div>`
      : "";
    const regenBtn = isWebMode() && S.textsDoc && !S.activeClip
      ? `<button type="button" class="flow-btn flow-btn-ghost flow-btn-sm" data-action="regenerate-metadata" ${isRegenBusy ? "disabled" : ""}>${isRegenBusy ? ICONS.loader : ICONS.sparkles}<span>${esc(isRegenBusy ? T("meta_regen_busy") : T("meta_regen_btn"))}</span></button>`
      : "";
    return `
      ${bgBanner}
      ${pills}
      <label class="flow-field"><span>${esc(T("soc_title"))}</span><textarea readonly rows="2" dir="auto">${esc(sc.title)}</textarea></label>
      <label class="flow-field"><span>${esc(T("soc_desc"))}</span><textarea readonly rows="4" dir="auto">${esc(descAll)}</textarea></label>
      ${buildTagManagerHtml()}
      <div class="flow-btn-row" style="margin-top:12px">
        <button type="button" class="flow-btn flow-btn-ghost flow-btn-sm" data-action="copy" data-kind="title">${ICONS.copy}<span>${esc(T("soc_copy_title"))}</span></button>
        <button type="button" class="flow-btn flow-btn-ghost flow-btn-sm" data-action="copy" data-kind="desc">${ICONS.copy}<span>${esc(T("soc_copy_desc"))}</span></button>
        <button type="button" class="flow-btn flow-btn-primary flow-btn-sm" data-action="copy" data-kind="all">${ICONS.copy}<span>${esc(T("soc_copy_all"))}</span></button>
        ${regenBtn}
      </div>`;
  }
  async function copyKind(kind) {
    const sc = S.social;
    if (!sc) return;
    const desc = [sc.description, (sc.hashtags || []).join(" ")].filter(Boolean).join("\n\n");
    const text = { title: sc.title, desc, tags: sc.tags, all: `${sc.title}\n\n${desc}\n\n${sc.tags}` }[kind];
    try { await navigator.clipboard.writeText(text); } catch {
      const ta = document.createElement("textarea");
      ta.value = text; document.body.append(ta); ta.select(); document.execCommand("copy"); ta.remove();
    }
    toast(T("toast_copied"), true);
  }

  /* =====================================================================
     10. Deterministic Boot Restore (F5 / Ctrl+R / Back) & Survey Entry
     ===================================================================== */
  async function startNewVideo({ push = true } = {}) {
    if (isWebMode() && FSStore()) {
      const ok = await ensureWebWorkspaceReadyFromGesture();
      if (!ok) return;
    }
    S.projectId = null; S.project = null; S.draftName = ""; S.mediaId = null; S.media = null;
    S.localFile = null; S.shorts = []; S.localThumb = null; S.textsDoc = null; S.canvasCues = [];
    S.settings = await loadLastSettings();
    resetSurveyState();
    S.step = 1; S.maxStep = 1;
    showView("survey", { push });
    renderSurvey();
    loadFontsList();
    loadTracks();
  }
  async function startSurveyFromProject({ push = true } = {}) {
    S.settings = normalizeSettings(JSON.parse(JSON.stringify((S.hub && S.hub.settings) || {})), { fresh: true });
    resetSurveyState();
    S.step = S.mediaId ? 2 : 1;
    S.maxStep = S.step;
    if (isWebMode() && FSStore() && S.projectId && !S.localFile) {
      S.localFile = await FSStore().getSourceVideoFile(S.projectId).catch(() => null);
    }
    if (S.mediaId) {
      await Promise.all([loadShorts(), hydrateMediaState(S.projectId, S.mediaId)]);
    }
    showView("survey", { push });
    renderSurvey();
    loadFontsList();
    loadTracks();
    if (S.mediaId) {
      startBackgroundTranscription(S.projectId, S.mediaId).catch(() => {});
    }
  }

  async function restoreSurveyState({ projectId, mediaId, step, step4Mode, activeShortId }) {
    if (!projectId) {
      await startNewVideo({ push: false });
      return;
    }
    let project;
    let rawSettings = null;
    if (isWebMode() && FSStore()) {
      const ws = await syncWebWorkspaceState();
      if (ws.status !== "ready" && ws.status !== "fallback") {
        S.pendingNavRestore = { view: "survey", projectId, mediaId, step, step4Mode, activeShortId };
        renderWebReconnectBar();
        await loadHome({ push: false });
        return;
      }
      project = await FSStore().readJson(projectId, "_dati_app/project.json").catch(() => null);
      if (!project) {
        await loadHome({ push: false });
        return;
      }
      S.projectId = project.id;
      S.project = project;
      S.draftName = project.name;
      const list = project.source_media || [];
      const media = list.find((m) => m.id === mediaId) || list[list.length - 1] || null;
      S.media = media;
      S.mediaId = media ? media.id : null;
      S.localFile = await FSStore().getSourceVideoFile(projectId).catch(() => null);
      [rawSettings] = await Promise.all([
        FSStore().readJson(projectId, "_dati_app/settings.json").catch(() => null),
        loadFontsList(),
        loadTracks(),
        loadShorts(),
      ]);
    } else {
      try {
        project = await api(`/api/projects/${projectId}`);
      } catch (err) {
        if (err.status === 404) {
          await loadHome({ push: false });
          return;
        }
        throw err;
      }
      S.projectId = project.id;
      S.project = project;
      S.draftName = project.name;
      const list = project.source_media || [];
      const media = list.find((m) => m.id === mediaId) || list[list.length - 1] || null;
      S.media = media;
      S.mediaId = media ? media.id : null;
      [rawSettings] = await Promise.all([
        api(`/api/projects/${projectId}/settings`).catch(() => null),
        loadFontsList(),
        loadTracks(),
        loadShorts(),
      ]);
    }
    S.settings = normalizeSettings(rawSettings || {});
    resetSurveyState();
    S.step4Mode = step4Mode === "texts" ? "texts" : "style";

    if (S.shorts.length) {
      if (activeShortId) {
        S.activeClip = S.shorts.find((c) => c.id === activeShortId) || null;
      }
      if (!S.activeClip && S.settings.output_mode === "short" && S.settings.trim_start_seconds != null) {
        S.activeClip = S.shorts.find((c) => Math.abs(c.start_seconds - S.settings.trim_start_seconds) < 0.5) || null;
      }
      if (S.activeClip) S.social = socialFromClip(S.activeClip);
    }

    // Hydrate transcript/translation/readiness/active-jobs BEFORE rendering exact step!
    if (S.mediaId) {
      await hydrateMediaState(S.projectId, S.mediaId);
    }

    const targetStep = S.media ? Math.max(1, Math.min(TOTAL_STEPS, Number(step) || 1)) : 1;
    S.step = targetStep;
    S.maxStep = Math.max(targetStep, readNavSession().maxStep || readNavPersisted().maxStep || targetStep);

    showView("survey", { push: false });
    renderSurvey();

    // Resume/attach active background work seamlessly without jumping steps!
    if (S.mediaId) {
      const entry = activeBg();
      if (!entry || entry.trStatus !== "completed") {
        startBackgroundTranscription(S.projectId, S.mediaId).catch(() => {});
      }
      if (S.step >= 4 && (!entry || !entry.ready)) {
        const { trimStart, trimEnd } = activeTrimBounds();
        ensureTextsReady(S.projectId, S.mediaId, {
          translate: Boolean(S.settings.translate_enabled),
          trimStart,
          trimEnd,
        }).catch(() => {});
      }
      const savedRenderId = readNavSession().renderJobId;
      if (savedRenderId && S.step === STEP_EXPORT) {
        reattachRenderJob(S.projectId, savedRenderId);
      }
    }
  }

  function resolveNavTarget() {
    const hashNav = parseHashRoute(window.location.hash);
    const params = new URLSearchParams(window.location.search);
    const sessionNav = readNavSession();
    const persistedNav = readNavPersisted();
    const diskNav = S.diskLastNav && typeof S.diskLastNav === "object" ? S.diskLastNav : {};
    const fallbackNav = persistedNav.projectId ? persistedNav : (sessionNav.projectId ? sessionNav : (diskNav.projectId ? diskNav : persistedNav));

    if (hashNav) {
      const sameProj = hashNav.projectId && fallbackNav.projectId === hashNav.projectId;
      return {
        view: hashNav.view === "hub" ? "project" : hashNav.view,
        projectId: hashNav.projectId || null,
        mediaId: sameProj ? (fallbackNav.mediaId || sessionNav.mediaId || null) : null,
        step: hashNav.step || 1,
        step4Mode: hashNav.step4Mode || "style",
        activeShortId: sameProj ? (fallbackNav.activeShortId || null) : null,
      };
    }
    if (params.has("view")) {
      const v = params.get("view") || "home";
      const pid = params.get("project") || null;
      const sameProj = pid && fallbackNav.projectId === pid;
      return {
        view: v === "hub" ? "project" : v,
        projectId: pid,
        mediaId: params.get("media") || (sameProj ? fallbackNav.mediaId : null),
        step: Number(params.get("step") || 1),
        step4Mode: sameProj ? (fallbackNav.step4Mode || "style") : "style",
        activeShortId: sameProj ? (fallbackNav.activeShortId || null) : null,
      };
    }
    const base = persistedNav.view ? persistedNav : (sessionNav.view ? sessionNav : diskNav);
    return {
      view: base.view === "hub" ? "project" : (base.view || "home"),
      projectId: base.projectId || null,
      mediaId: base.mediaId || null,
      step: Number(base.step || 1),
      step4Mode: base.step4Mode || "style",
      activeShortId: base.activeShortId || null,
    };
  }

  async function restoreTargetNav(target) {
    const t = target || resolveNavTarget();
    try {
      if (isWebMode() && FSStore() && t.projectId && S.webWorkspace.status === "needs-permission") {
        S.pendingNavRestore = t;
        renderWebReconnectBar();
        await loadHome({ push: false });
        return;
      }
      if ((t.view === "project" || t.view === "hub") && t.projectId) {
        await loadTracks();
        await openHub(t.projectId, { push: false });
      } else if (t.view === "survey") {
        await restoreSurveyState(t);
      } else {
        await loadHome({ push: false });
      }
    } catch (err) {
      hideBootLoader();
      toast(err.message);
      await loadHome({ push: false });
    }
  }

  async function restoreFromUrlOrSession() {
    await restoreTargetNav(resolveNavTarget());
  }

  function clearMixUrl() {
    if (S.mixUrl) {
      URL.revokeObjectURL(S.mixUrl);
      S.mixUrl = null;
    }
  }

  function clearRenderResult() {
    if (S.renderResult && S.renderResult.blobUrl) {
      URL.revokeObjectURL(S.renderResult.blobUrl);
    }
    S.renderResult = null;
  }

  function resetSurveyState() {
    clearFfmpegCheck();
    clearRenderResult();
    clearMixUrl();
    ShortPreview.stop();
    stopReviewAudio();
    S.activeClip = null; S.shortPreviewClipId = null; S.step4Mode = "style"; S.textSearch = ""; S.textSaveState = "saved";
    S.social = null; S.renderJob = null; S.jobUi = {}; S.uploadUi = null;
  }
  let audioPresetsLoaded = false;
  async function loadAudioPresets() {
    if (audioPresetsLoaded && S.presetTracks.length) return S.presetTracks;
    try {
      let list = await offlineAssetsManager.readAssetJson("/static/audio/presets/manifest.json").catch(() => null);
      if (!Array.isArray(list) || !list.length) {
        const res = await fetch("/static/audio/presets/manifest.json", { cache: "force-cache" });
        if (res.ok) list = await res.json();
      }
      if (Array.isArray(list) && list.length) {
        S.presetTracks = list
          .filter((item) => item && item.id && item.file)
          .map((item) => ({
            ...item,
            id: String(item.id),
            isPreset: true,
            url: item.url || `/static/audio/presets/${encodeURIComponent(item.file)}`,
            duration_seconds: Number(item.durationSec) || 68,
            previewStartSec: Math.max(0, Number(item.previewStartSec) || 0),
          }));
        audioPresetsLoaded = true;
      }
    } catch { /* ignore */ }
    return S.presetTracks;
  }

  function findTrackById(trackId) {
    if (!trackId) return null;
    const id = String(trackId);
    const preset = S.presetTracks.find((x) => x.id === id);
    if (preset) return preset;
    return S.tracks.find((x) => String(x.id) === id) || null;
  }

  function getPresetTrackTitle(tr) {
    if (!tr) return "";
    if (tr.title && typeof tr.title === "object") {
      return tr.title[S.lang] || tr.title.it || tr.title.en || tr.title.ar || tr.id;
    }
    return String(tr.title || tr.original_name || tr.filename || tr.id).replace(/\.[^.]+$/, "");
  }

  async function resolveTrackPlaybackUrl(tr) {
    if (!tr) return null;
    if (tr.isPreset && tr.url) {
      if (tr._cachedBlobUrl) return tr._cachedBlobUrl;
      const cachedBlob = await offlineAssetsManager.readAssetBlob(tr.url).catch(() => null);
      if (cachedBlob && typeof URL !== "undefined" && typeof URL.createObjectURL === "function") {
        tr._cachedBlobUrl = URL.createObjectURL(cachedBlob);
        return tr._cachedBlobUrl;
      }
      return tr.url;
    }
    if (isWebMode()) {
      let file = tr.file || null;
      if (!file && tr.fileHandle && typeof tr.fileHandle.getFile === "function") {
        try { file = await tr.fileHandle.getFile(); } catch { file = null; }
      }
      if (!file) return null;
      if (tr._objectUrl) return tr._objectUrl;
      tr._objectUrl = URL.createObjectURL(file);
      return tr._objectUrl;
    }
    return `/api/music/${encodeURIComponent(tr.id)}/stream`;
  }

  const stageMusicSync = createStageMusicSyncController({
    stageMusicAudio,
    getStageVideo: () => stageVideo,
    getSettings: () => S.settings,
    getTrimWindow: () => trimWindow(),
    findTrack: (id) => findTrackById(id),
    resolveUrl: (tr) => resolveTrackPlaybackUrl(tr),
    onStopStandalonePreview: () => {
      exclusiveMusicPreview.stopPreview({ notify: true });
      stopReviewAudio({ pauseVideo: false });
      ShortPreview.stop();
    },
    onEnsureCanvasActive: () => {
      if (!CanvasLoop.rafId && document.querySelector("[data-stage-canvas]")) {
        CanvasLoop.start();
      }
      CanvasLoop.markDirty();
    },
    onEnsureFontReady: () => {
      if (S.settings?.subtitle_style?.font_family) {
        ensureFontFaceLoaded(S.settings.subtitle_style.font_family);
      }
    },
    onClearOverlay: () => clearFfmpegOverlayDom(),
    isReviewSegmentActive: () => Boolean(S.reviewSegId),
    canPlayOnCurrentStep: () => S.view === "survey" && (S.step === STEP_MUSIC || S.step === STEP_EXPORT),
  });

  function stopStageMusic() {
    stageMusicSync.stop();
  }

  async function syncStageMusicState(opts = {}) {
    return stageMusicSync.sync(opts);
  }

  const exclusiveMusicPreview = createExclusiveAudioPreviewController({
    previewAudio: musicPreviewAudio,
    getStageVideo: () => stageVideo,
    onStopStageMusic: () => stopStageMusic(),
    onStateChange: (playingId) => {
      S.playingTrack = playingId;
      document.querySelectorAll('[data-action="play-track"]').forEach((btn) => {
        const on = playingId !== null && btn.dataset.id === playingId;
        btn.classList.toggle("is-playing", on);
        btn.textContent = on ? "⏸" : "▶";
        btn.title = on ? T("s6_pause_btn") : T("s6_preview_btn");
        btn.setAttribute("aria-label", on ? T("s6_pause_btn") : T("s6_preview_btn"));
      });
    },
  });

  function revokeCustomTrackUrls(trackList = S.tracks) {
    if (Array.isArray(trackList)) {
      for (const tr of trackList) {
        if (tr && tr._objectUrl) {
          try { URL.revokeObjectURL(tr._objectUrl); } catch { /* ignore */ }
          tr._objectUrl = null;
        }
      }
    }
    if (Array.isArray(S.presetTracks)) {
      for (const tr of S.presetTracks) {
        if (tr && tr._cachedBlobUrl) {
          try { URL.revokeObjectURL(tr._cachedBlobUrl); } catch { /* ignore */ }
          tr._cachedBlobUrl = null;
        }
      }
    }
  }

  async function loadTracks() {
    await loadAudioPresets();
    const prevTracks = Array.isArray(S.tracks) ? S.tracks : [];
    let nextTracks = [];
    if (isWebMode() && FSStore()) {
      try {
        const ws = FSStore().getWorkspaceState();
        nextTracks = (ws.status === "ready" || ws.status === "fallback") ? await FSStore().listMusic() : [];
      } catch { nextTracks = []; }
    } else {
      try { nextTracks = await api("/api/music"); } catch { nextTracks = []; }
    }
    const nextIds = new Set(nextTracks.map((t) => String(t && t.id)));
    for (const old of prevTracks) {
      if (old && old._objectUrl && !nextIds.has(String(old.id))) {
        try { URL.revokeObjectURL(old._objectUrl); } catch { /* ignore */ }
        old._objectUrl = null;
      }
    }
    S.tracks = nextTracks;
  }
  async function loadShorts() {
    if (!S.projectId || !S.mediaId) { S.shorts = []; return; }
    if (isWebMode() && FSStore()) {
      try {
        const list = await FSStore().readJson(S.projectId, "_dati_app/shorts_history.json");
        S.shorts = Array.isArray(list)
          ? list.filter((c) => !c.source_media_id || c.source_media_id === S.mediaId)
          : [];
      } catch { S.shorts = []; }
      return;
    }
    try { S.shorts = await api(`/api/projects/${S.projectId}/source-media/${S.mediaId}/shorts`); } catch { S.shorts = []; }
  }

  function activeTrimBounds() {
    const st = S.settings || {};
    if (st.output_mode === "full") return { trimStart: null, trimEnd: null };
    return {
      trimStart: st.trim_start_seconds != null ? Number(st.trim_start_seconds) : null,
      trimEnd: st.trim_end_seconds != null ? Number(st.trim_end_seconds) : null,
    };
  }

  /**
   * Patches ONLY the left control column on Steps 4..8 so <video> and <canvas>
   * are NEVER destroyed or detached from the DOM during fast clicks/drags!
   */
  function patchStepControls() {
    const host = document.querySelector("[data-step-controls]");
    if (!host || S.view !== "survey") {
      renderSurvey();
      return;
    }
    if (S.step === 4) {
      host.innerHTML = step4LeftColumnHtml();
      if (S.step4Mode === "texts") syncReviewPlayButtons();
      else observeLazyFontCards();
    } else if (S.step === 5) {
      host.innerHTML = step5LeftColumnHtml();
    } else if (S.step === STEP_LOGO) {
      host.innerHTML = step6LogoLeftColumnHtml();
    } else if (S.step === STEP_MUSIC) {
      host.innerHTML = step7MusicLeftColumnHtml();
    } else if (S.step === STEP_EXPORT) {
      host.innerHTML = step8ExportLeftColumnHtml();
      applyAllJobs();
    } else {
      renderSurvey();
      return;
    }
    CanvasLoop.markDirty();
  }

  function renderSurvey() {
    CanvasLoop.stop();
    ShortPreview.stop();
    $("flow-survey-label").textContent = T("step_of", S.step);
    $("flow-survey-bar").style.width = `${(S.step / TOTAL_STEPS) * 100}%`;
    $("flow-survey-dots").innerHTML = [1, 2, 3, 4, 5, 6, 7, 8].map((n) => {
      const cls = n === S.step ? "is-active" : n <= S.maxStep ? "is-done" : "";
      const dis = n > S.maxStep && n !== S.step ? "disabled" : "";
      return `<button type="button" class="flow-dot ${cls}" data-action="goto-step" data-step="${n}" title="${esc(T("step_of", n))}" ${dis}>${STEP_ICONS[n]}<span>${n}</span></button>`;
    }).join("");
    const activeDot = $("flow-survey-dots")?.querySelector(".flow-dot.is-active");
    if (activeDot && typeof activeDot.scrollIntoView === "function") {
      try { activeDot.scrollIntoView({ behavior: "smooth", inline: "nearest", block: "nearest" }); } catch { /* ignore */ }
    }
    updateWhere();

    const steps = [step1Video, step2Mode, step3Language, step4Style, step5Title, step6Logo, step7Music, step8Export];
    $("flow-survey-body").innerHTML = steps[S.step - 1]();

    $("flow-survey-back").hidden = S.step === 1;
    $("flow-survey-back").textContent = T("btn_back");
    $("flow-survey-next").hidden = S.step === TOTAL_STEPS;
    $("flow-survey-next").textContent = T("btn_next");
    updateNextButtonState();
    $("flow-survey-status").textContent = "";

    applyAllJobs();
    refreshUploadUi();
    updateBgUi();
    mountLiveStageIfPresent();
    if (S.step === 2) {
      ShortPreview.mount();
    }
    if (S.step === 4) {
      if (S.step4Mode === "texts") syncReviewPlayButtons();
      else observeLazyFontCards();
    }
  }

  function updateNextButtonState() {
    const nextBtn = $("flow-survey-next");
    if (!nextBtn) return;
    if (S.busy === "upload" || S.busy === "render") {
      nextBtn.disabled = true;
      return;
    }
    if (S.step === 1) {
      const hasName = Boolean(S.project || S.draftName.trim());
      nextBtn.disabled = !hasName || !S.mediaId;
      return;
    }
    nextBtn.disabled = false;
  }

  function validateBeforeAdvance(step) {
    const st = S.settings;
    if (step === 1) {
      if (!S.project && !S.draftName.trim()) { toast(T("toast_write_name_first")); return false; }
      if (!S.mediaId) { toast(T("toast_pick_video_first")); return false; }
    }
    if (step === 2) {
      if (st.output_mode === "short" && !S.activeClip) { toast(T("toast_pick_short_first")); return false; }
      if (st.output_mode === "trim") {
        const a = st.trim_start_seconds, b = st.trim_end_seconds;
        if ((a == null && b == null) || (a != null && b != null && b <= a)) {
          toast(T("toast_trim_invalid")); return false;
        }
      }
    }
    return true;
  }

  function gotoStep(target) {
    if (target < 1 || target > TOTAL_STEPS || target === S.step) return;
    if (target > S.step && !validateBeforeAdvance(S.step)) return;
    stopReviewAudio();
    exclusiveMusicPreview.stopPreview({ notify: true });
    if (target < STEP_MUSIC) {
      stopStageMusic();
    }
    if (target < 4 && stageVideo && !stageVideo.paused) {
      try { stageVideo.pause(); } catch { /* ignore */ }
    }
    if (S.step === 4 && S.textSaveState === "dirty") {
      saveEditedTexts({ silent: true });
    }
    if (target === STEP_MUSIC) {
      loadTracks().then(() => { if (S.view === "survey" && S.step === STEP_MUSIC) patchStepControls(); }).catch(() => {});
    }
    if (target >= 4 && S.projectId && S.mediaId) {
      const { trimStart, trimEnd } = activeTrimBounds();
      ensureTextsReady(S.projectId, S.mediaId, {
        translate: Boolean(S.settings.translate_enabled),
        trimStart,
        trimEnd,
      }).catch(() => {});
    }
    S.step = target;
    S.maxStep = Math.max(S.maxStep, target);
    clearFfmpegCheck();
    saveNavState({ push: true });
    renderSurvey();
    if (S.step === 5 && S.settings.title_overlay.enabled) seekStageToTitle(true);
    if (S.step === STEP_EXPORT && S.textsDoc && !S.social) {
      S.social = socialFromDoc(S.textsDoc);
      renderSurvey();
    }
  }

  /* =====================================================================
     11. Single CanvasLoop + Persistent LTR Video Player (-5s / +5s / Keys)
     ===================================================================== */
  function trimWindow() {
    const st = S.settings || {};
    const dur = S.media ? Number(S.media.duration_seconds) : (stageVideo && Number.isFinite(stageVideo.duration) ? stageVideo.duration : 60);
    const lo = st.output_mode !== "full" && st.trim_start_seconds != null ? Number(st.trim_start_seconds) : 0;
    const hi = st.output_mode !== "full" && st.trim_end_seconds != null ? Number(st.trim_end_seconds) : dur;
    return {
      lo: Math.max(0, lo),
      hi: Math.max(lo + 0.5, hi),
      dur,
      isTrimmed: st.output_mode !== "full" && (st.trim_start_seconds != null || st.trim_end_seconds != null),
    };
  }

  function formatSocialHandle(channelName, platform) {
    const base = String(channelName || DEFAULT_CHANNEL_NAME).trim() || DEFAULT_CHANNEL_NAME;
    const compact = base.replace(/\s+/g, "").replace(/[^\p{L}\p{N}._-]/gu, "");
    if (!compact) return platform === "tiktok" ? "@chiesadisanatanasiobo" : "@ChiesadiSanAtanasioBO";
    return platform === "tiktok" ? `@${compact.toLowerCase()}` : `@${compact}`;
  }

  function getChannelInitials(channelName) {
    const words = String(channelName || DEFAULT_CHANNEL_NAME).trim().split(/\s+/).filter(Boolean);
    if (!words.length) return "SA";
    const meaningful = words.filter((w) => !/^(di|de|da|del|della|of|the|in|al)$/i.test(w));
    const pick = meaningful.length >= 2 ? meaningful : words;
    if (pick.length === 1) return pick[0].slice(0, 2).toUpperCase();
    return `${pick[0][0] || ""}${pick[1][0] || ""}`.toUpperCase();
  }

  function getPreviewSocialContent() {
    const st = S.settings || {};
    const titleInput = String(st.title_overlay?.text || "").trim();
    const sc = S.social || (S.activeClip ? socialFromClip(S.activeClip) : null);
    const title = titleInput || (sc && sc.title) || (S.project && S.project.name) || (S.lang === "ar" ? "عنوان الفيديو القصير" : S.lang === "en" ? "Short video title" : "Titolo del video");
    const desc = (sc && sc.description) ? String(sc.description).trim() : "";
    const hashtags = (sc && Array.isArray(sc.hashtags) && sc.hashtags.length)
      ? sc.hashtags.slice(0, 6).join(" ")
      : "#Shorts #شورتس #ChiesaDiSanAtanasioBO";
    const ytTitle = title;
    const ttCaption = [title, desc, hashtags].filter(Boolean).join(" ");
    return { ytTitle, ttCaption, hashtags };
  }

  function truncateVisualCaption(text, maxChars, suffix) {
    const clean = String(text || "").replace(/\s+/g, " ").trim();
    if (clean.length <= maxChars) return { text: clean, truncated: false, suffix: "" };
    const cut = clean.slice(0, Math.max(12, maxChars - suffix.length)).trimEnd();
    return { text: cut, truncated: true, suffix };
  }

  function buildPreviewOverlayHtml() {
    const mode = S.previewOverlay || "none";
    if (mode === "none") return "";
    const chName = (S.channelName || DEFAULT_CHANNEL_NAME).trim() || DEFAULT_CHANNEL_NAME;
    const initials = getChannelInitials(chName);
    const { ytTitle, ttCaption } = getPreviewSocialContent();

    if (mode === "youtube_shorts") {
      const handle = formatSocialHandle(chName, "youtube_shorts");
      const trunc = truncateVisualCaption(ytTitle, 74, "...");
      return `<div class="flow-preview-ov flow-ov-yt" aria-hidden="true">
        <div class="flow-ov-head">
          <span>Shorts</span>
          <div class="flow-ov-head-icons">${ICONS.search}${ICONS.moreVertical}</div>
        </div>
        <div class="flow-ov-bottom">
          <div class="flow-ov-meta">
            <div class="flow-ov-channel-row">
              <span class="flow-ov-avatar">${esc(initials)}</span>
              <span class="flow-ov-handle">${esc(handle)}</span>
              <span class="flow-ov-sub-pill">${esc(T("s4_ov_yt_sub"))}</span>
            </div>
            <p class="flow-ov-caption" dir="auto">${esc(trunc.text)}${trunc.truncated ? `<span class="flow-ov-more">${esc(trunc.suffix)}</span>` : ""}</p>
            <div class="flow-ov-sound">${ICONS.music}<span>${esc(`${T("s4_ov_sound_prefix")} ${chName}`)}</span></div>
          </div>
          <div class="flow-ov-rail">
            <div class="flow-ov-act"><span class="flow-ov-act-ico">${ICONS.thumbsUp}</span><span>1.2K</span></div>
            <div class="flow-ov-act"><span class="flow-ov-act-ico">${ICONS.thumbsDown}</span><span></span></div>
            <div class="flow-ov-act"><span class="flow-ov-act-ico">${ICONS.messageCircle}</span><span>48</span></div>
            <div class="flow-ov-act"><span class="flow-ov-act-ico">${ICONS.share}</span><span>Share</span></div>
            <div class="flow-ov-audio-box">${esc(initials)}</div>
          </div>
        </div>
        <div class="flow-ov-yt-progress"><i></i></div>
      </div>`;
    }

    if (mode === "tiktok") {
      const handle = formatSocialHandle(chName, "tiktok");
      const trunc = truncateVisualCaption(ttCaption, 90, ` ${T("s4_ov_tt_more")}`);
      return `<div class="flow-preview-ov flow-ov-tt" aria-hidden="true">
        <div class="flow-ov-head">
          <span style="opacity:.85">LIVE</span>
          <div class="flow-ov-head-tabs"><span>${esc(T("s4_ov_tt_following"))}</span><span class="is-on">${esc(T("s4_ov_tt_foryou"))}</span></div>
          <div class="flow-ov-head-icons">${ICONS.search}</div>
        </div>
        <div class="flow-ov-bottom">
          <div class="flow-ov-meta">
            <div class="flow-ov-channel-row">
              <span class="flow-ov-handle">${esc(handle)}</span>
            </div>
            <p class="flow-ov-caption" dir="auto">${esc(trunc.text)}${trunc.truncated ? `<span class="flow-ov-more">${esc(trunc.suffix)}</span>` : ""}</p>
            <div class="flow-ov-sound">${ICONS.music}<span>${esc(`${T("s4_ov_sound_prefix")} ${chName}`)}</span></div>
          </div>
          <div class="flow-ov-rail">
            <div class="flow-ov-tt-avatar">${esc(initials)}<span class="flow-ov-tt-plus">+</span></div>
            <div class="flow-ov-act"><span class="flow-ov-act-ico">${ICONS.heart}</span><span>4.8K</span></div>
            <div class="flow-ov-act"><span class="flow-ov-act-ico">${ICONS.messageCircle}</span><span>126</span></div>
            <div class="flow-ov-act"><span class="flow-ov-act-ico">${ICONS.bookmark}</span><span>312</span></div>
            <div class="flow-ov-act"><span class="flow-ov-act-ico">${ICONS.share}</span><span>94</span></div>
            <div class="flow-ov-audio-box">${esc(initials)}</div>
          </div>
        </div>
      </div>`;
    }
    return "";
  }

  function buildPreviewCounterHtml() {
    const mode = S.previewOverlay || "none";
    if (mode === "none") return "";
    const { ytTitle, ttCaption } = getPreviewSocialContent();
    if (mode === "youtube_shorts") {
      const len = ytTitle.length;
      const cls = len > 100 ? " is-over" : len >= 85 ? " is-warn" : "";
      return `<span class="flow-ov-counter${cls}">${esc(T("s4_ov_yt_limit", len))}</span>`;
    }
    if (mode === "tiktok") {
      const len = ttCaption.length;
      const cls = len > 2200 ? " is-over" : len >= 1900 ? " is-warn" : "";
      const truncNote = len > 90 ? ` · ${T("s4_ov_tt_trunc_note")}` : "";
      return `<span class="flow-ov-counter${cls}">${esc(T("s4_ov_tt_limit", len))}${esc(truncNote)}</span>`;
    }
    return "";
  }

  function syncPreviewOverlayDom() {
    const slot = document.querySelector("[data-preview-ov-slot]");
    if (slot) slot.innerHTML = buildPreviewOverlayHtml();
    const ctr = document.querySelector("[data-ov-counter-wrap]");
    if (ctr) ctr.innerHTML = buildPreviewCounterHtml();
  }

  const logoDragState = {
    active: false,
    pointerId: null,
    offsetX: 0,
    offsetY: 0,
    rectW: 0,
    rectH: 0,
  };

  function isLogoDragModeActive() {
    return Boolean(
      S.view === "survey"
      && S.step === STEP_LOGO
      && S.settings?.logo_overlay?.enabled
      && S.logoImage,
    );
  }

  function canvasPointFromPointer(canvas, clientX, clientY) {
    const rect = canvas.getBoundingClientRect();
    const scaleX = canvas.width / Math.max(1, rect.width);
    const scaleY = canvas.height / Math.max(1, rect.height);
    return {
      cx: (clientX - rect.left) * scaleX,
      cy: (clientY - rect.top) * scaleY,
    };
  }

  function stageHtml() {
    const st = S.settings;
    const isWide = st.aspect_ratio === "16:9";
    const cropCls = !isWide && st.crop_position === "left" ? " crop-left" : !isWide && st.crop_position === "right" ? " crop-right" : "";
    const logoDragCls = isLogoDragModeActive() ? " is-logo-draggable" : "";
    const { lo, hi, isTrimmed } = trimWindow();
    const cur = stageVideo && Number.isFinite(stageVideo.currentTime) ? Math.min(hi, Math.max(lo, stageVideo.currentTime)) : lo;
    const pct = Math.max(0, Math.min(100, ((cur - lo) / Math.max(0.05, hi - lo)) * 100));
    const playing = Boolean(stageVideo && !stageVideo.paused);
    const ov = S.previewOverlay || "none";
    return `<div class="flow-stage-col">
      <div class="flow-stage notranslate${isWide ? " is-wide" : ""}${cropCls}${logoDragCls}" translate="no" data-stage-box>
        <div data-stage-video-slot></div>
        <canvas data-stage-canvas width="${isWide ? 1920 : 1080}" height="${isWide ? 1080 : 1920}"></canvas>
        ${S.ffmpegCheckUrl ? `<img class="flow-ffmpeg-img" src="${esc(S.ffmpegCheckUrl)}" alt="FFmpeg check">` : ""}
        <div data-preview-ov-slot>${buildPreviewOverlayHtml()}</div>
      </div>

      <div class="flow-player-bar" dir="ltr">
        <div class="flow-seek-wrap" data-seek-wrap role="slider" tabindex="0" aria-label="Video timeline" aria-valuemin="0" aria-valuemax="${Math.round(hi - lo)}" aria-valuenow="${Math.round(cur - lo)}">
          <div class="flow-seek-tip" data-seek-tip hidden>00:00</div>
          <div class="flow-seek-track">
            <div class="flow-seek-fill" data-seek-fill style="width:${pct.toFixed(2)}%"></div>
            <div class="flow-seek-thumb" data-seek-thumb style="left:${pct.toFixed(2)}%"></div>
          </div>
        </div>
        <div class="flow-transport">
          <div class="flow-transport-group">
            <button type="button" class="flow-skip-btn" data-action="stage-skip" data-delta="-5" title="-5s">-5s</button>
            <button type="button" class="flow-play-btn" data-action="stage-play" data-stage-play-btn aria-label="${esc(playing ? T("player_pause") : T("player_play"))}">${playing ? "⏸" : "▶"}</button>
            <button type="button" class="flow-skip-btn" data-action="stage-skip" data-delta="5" title="+5s">+5s</button>
          </div>
          <div class="flow-transport-group">
            ${isTrimmed ? `<span class="flow-stage-clip-badge">${esc(T("player_clip_badge"))}</span>` : ""}
            <span class="flow-stage-time" data-stage-time>${fmtClock(cur - lo)} / ${fmtClock(hi - lo)}</span>
            <button type="button" class="flow-skip-btn" data-action="stage-mute" data-stage-mute-btn>${stageVideo && stageVideo.muted ? "🔇" : "🔊"}</button>
          </div>
        </div>
        <div class="flow-player-extra">
          <div class="flow-speed-group" role="group" aria-label="${esc(T("player_speed_lbl"))}">
            ${[0.75, 1, 1.25, 1.5].map((r) => `<button type="button" class="flow-speed-btn${Number(S.stagePlaybackRate || 1) === r ? " is-active" : ""}" data-action="stage-speed" data-rate="${r}">${r}×</button>`).join("")}
          </div>
          <button type="button" class="flow-btn flow-btn-ghost flow-btn-sm flow-cover-btn" data-action="capture-cover-hd" title="${esc(T("player_capture_cover"))}">${ICONS.camera}<span>${esc(T("player_capture_cover"))}</span></button>
        </div>
      </div>

      <div class="flow-ov-controls">
        <div class="flow-ov-top-row">
          <span class="flow-lbl-with-icon" style="font-size:12.5px;font-weight:600;color:var(--f-muted)">${ICONS.layers}<span>${esc(T("s4_ov_label"))}</span></span>
          <div class="flow-seg-ctl">
            <button type="button" class="${ov === "none" ? "is-active" : ""}" data-action="pick-preview-overlay" data-ov="none">${esc(T("s4_ov_none"))}</button>
            <button type="button" class="${ov === "youtube_shorts" ? "is-active" : ""}" data-action="pick-preview-overlay" data-ov="youtube_shorts">${esc(T("s4_ov_yt"))}</button>
            <button type="button" class="${ov === "tiktok" ? "is-active" : ""}" data-action="pick-preview-overlay" data-ov="tiktok">${esc(T("s4_ov_tt"))}</button>
          </div>
        </div>
        ${ov !== "none" ? `<div class="flow-ov-meta-row">
          <input type="text" class="flow-ov-channel-input" data-ov-channel-input maxlength="60" value="${esc(S.channelName)}" placeholder="${esc(T("s4_ov_channel_ph"))}">
          <span data-ov-counter-wrap>${buildPreviewCounterHtml()}</span>
        </div>` : ""}
        ${runtimeFeatures().server_render
          ? `<div class="flow-stage-tools" style="padding:0">
              ${S.ffmpegCheckUrl
                ? `<button type="button" class="flow-link" data-action="clear-ffmpeg-check">${esc(T("s4_back_live"))}</button>`
                : `<button type="button" class="flow-link" data-action="verify-ffmpeg" ${S.ffmpegChecking ? "disabled" : ""}>${esc(S.ffmpegChecking ? T("s4_verifying") : T("s4_verify_ffmpeg"))}</button>`}
            </div>`
          : ""}
      </div>
      ${isWebMode() && !S.localFile ? `<div class="flow-reselect-box">
        <p class="flow-muted" style="margin:0">${esc(T("web_reselect_video_sub"))}</p>
        <button type="button" class="flow-btn flow-btn-ghost flow-btn-sm" data-action="web-reselect-video">${ICONS.upload}<span>${esc(T("web_reselect_video"))}</span></button>
      </div>` : ""}
    </div>`;
  }

  function clearFfmpegOverlayDom() {
    clearFfmpegCheck();
    const img = document.querySelector("img.flow-ffmpeg-img");
    if (img) img.remove();
  }

  function seekStageTo(targetSec, { play = false, silent = false } = {}) {
    if (!stageVideo) return;
    if (!silent) stopReviewAudio();
    clearFfmpegOverlayDom();
    const { lo, hi } = trimWindow();
    const clamped = Math.min(hi, Math.max(lo, Number(targetSec) || lo));
    try { stageVideo.currentTime = clamped; } catch { /* video metadata still loading */ }
    CanvasLoop.drawNow();
    if (play) {
      stageVideo.play().catch(() => {});
    }
  }

  function skipStageBy(deltaSec) {
    if (!stageVideo) return;
    const { lo, hi } = trimWindow();
    const cur = Number.isFinite(stageVideo.currentTime) ? stageVideo.currentTime : lo;
    seekStageTo(Math.min(hi, Math.max(lo, cur + deltaSec)));
  }

  function isCurrentMediaNarrow() {
    if (!Compositor()) return false;
    if (stageVideo && stageVideo.videoWidth > 0 && stageVideo.videoHeight > 0) {
      return Compositor().isNarrowFor16x9(stageVideo.videoWidth, stageVideo.videoHeight);
    }
    if (S.media && S.media.width > 0 && S.media.height > 0) {
      return Compositor().isNarrowFor16x9(S.media.width, S.media.height);
    }
    return false;
  }

  function applySmartInitialStageSeek() {
    if (!stageVideo || !S.projectId || !S.mediaId) return;
    const { lo, hi } = trimWindow();
    const key = `${S.projectId}|${S.mediaId}|${lo.toFixed(2)}`;
    if (S.stageAutoSeekKey === key) return;
    const cur = Number.isFinite(stageVideo.currentTime) ? stageVideo.currentTime : 0;
    if (cur > lo + 0.08 && cur < hi - 0.05) {
      S.stageAutoSeekKey = key;
      return;
    }
    const firstCue = (S.canvasCues || []).find((c) => c.end > lo + 0.05 && c.start < hi);
    const target = firstCue
      ? Math.min(hi - 0.1, Math.max(lo, firstCue.start + 0.2))
      : Math.min(hi - 0.1, lo + 1.5);
    S.stageAutoSeekKey = key;
    if (Number.isFinite(target) && target > cur + 0.05) {
      try { stageVideo.currentTime = target; } catch { /* wait for loadedmetadata */ }
    }
  }

  function mountLiveStageIfPresent() {
    const slot = document.querySelector("[data-stage-video-slot]");
    const canvas = document.querySelector("[data-stage-canvas]");
    if (!slot || !canvas || !S.projectId || !S.mediaId) return;

    let url = `/api/projects/${S.projectId}/source-media/${S.mediaId}/stream`;
    if (isWebMode()) {
      if (!S.localFile) {
        ensureFontFaceLoaded(S.settings.subtitle_style.font_family);
        rebuildCanvasCues();
        CanvasLoop.start();
        CanvasLoop.drawNow();
        return;
      }
      const key = `web-file:${S.projectId}:${S.mediaId}:${S.localFile.name}:${S.localFile.size}:${S.localFile.lastModified}`;
      if (stageSrc !== key || !S.webStageObjectUrl) {
        if (S.webStageObjectUrl) {
          try { URL.revokeObjectURL(S.webStageObjectUrl); } catch { /* ignore */ }
        }
        S.webStageObjectUrl = URL.createObjectURL(S.localFile);
      }
      url = S.webStageObjectUrl;
    }

    if (!stageVideo) {
      stageVideo = document.createElement("video");
      stageVideo.playsInline = true;
      stageVideo.preload = "auto";
      stageVideo.crossOrigin = "same-origin";
      stageVideo.addEventListener("play", () => {
        const el = reviewAudioEl();
        if (el && !el.paused) { try { el.pause(); } catch { /* ignore */ } }
        ShortPreview.stop();
        exclusiveMusicPreview.stopPreview({ notify: true });
        syncStageMusicState({ forceSeek: true });
        syncStagePlayBtn();
        CanvasLoop.markDirty();
      });
      stageVideo.addEventListener("pause", () => {
        stopStageMusic();
        if (S.reviewSegId) {
          S.reviewSegId = null;
          S.reviewSegEnd = null;
          syncReviewPlayButtons();
        }
        syncStagePlayBtn();
        CanvasLoop.markDirty();
      });
      stageVideo.addEventListener("ended", () => {
        stopStageMusic();
        syncStagePlayBtn();
      });
      stageVideo.addEventListener("waiting", () => {
        stopStageMusic();
      });
      stageVideo.addEventListener("playing", () => {
        syncStageMusicState({ forceSeek: false });
        syncStagePlayBtn();
        CanvasLoop.markDirty();
      });
      stageVideo.addEventListener("timeupdate", () => {
        if (S.reviewSegId && S.reviewSegEnd != null && !stageVideo.paused && stageVideo.currentTime >= S.reviewSegEnd) {
          try { stageVideo.pause(); } catch { /* ignore */ }
          S.reviewSegId = null;
          S.reviewSegEnd = null;
          syncReviewPlayButtons();
          syncStagePlayBtn();
        }
      });
      stageVideo.addEventListener("loadedmetadata", () => {
        applySmartInitialStageSeek();
        if (S.view === "survey" && S.step === STEP_EXPORT) patchStepControls();
        CanvasLoop.markDirty();
      });
      stageVideo.addEventListener("loadeddata", () => CanvasLoop.markDirty());
      stageVideo.addEventListener("seeked", () => {
        syncStageMusicState({ forceSeek: true });
        CanvasLoop.markDirty();
      });
    }
    const desiredKey = isWebMode()
      ? `web-file:${S.projectId}:${S.mediaId}:${S.localFile.name}:${S.localFile.size}:${S.localFile.lastModified}`
      : url;
    if (stageSrc !== desiredKey) {
      stageSrc = desiredKey;
      S.stageAutoSeekKey = "";
      stageVideo.src = url;
      stageVideo.load();
    }
    slot.replaceWith(stageVideo);
    try { stageVideo.playbackRate = Number(S.stagePlaybackRate) || 1; } catch { /* ignore */ }
    ensureFontFaceLoaded(S.settings.subtitle_style.font_family);
    if (Compositor() && typeof Compositor().preloadFontsForStyle === "function") {
      Compositor().preloadFontsForStyle(S.settings.subtitle_style).then(() => CanvasLoop.markDirty()).catch(() => {});
    }
    rebuildCanvasCues();
    if (stageVideo.readyState >= 1) applySmartInitialStageSeek();
    CanvasLoop.start();
    CanvasLoop.drawNow();
    if (!stageVideo.paused) {
      syncStageMusicState({ forceSeek: true });
    }
  }

  function syncStagePlayBtn() {
    const btn = document.querySelector("[data-stage-play-btn]");
    if (btn && stageVideo) {
      btn.textContent = stageVideo.paused ? "▶" : "⏸";
      btn.setAttribute("aria-label", stageVideo.paused ? T("player_play") : T("player_pause"));
    }
  }

  function seekStageToTitle(force = false) {
    if (!stageVideo) return;
    const { lo, hi } = trimWindow();
    const d = S.settings.title_overlay.duration_seconds;
    const maxV = d == null ? hi - lo : Math.min(Number(d), hi - lo);
    const cur = Number.isFinite(stageVideo.currentTime) ? stageVideo.currentTime : lo;
    const inVisibleWindow = cur >= lo + 0.15 && cur <= lo + Math.max(0.25, maxV - 0.1);
    if (force || !inVisibleWindow) {
      try { stageVideo.currentTime = lo + Math.min(1.5, Math.max(0.25, maxV * 0.4)); } catch { /* ignore */ }
    }
    CanvasLoop.markDirty();
  }

  function syncActiveTextCard(curTime) {
    if (S.view !== "survey" || S.step !== 4 || S.step4Mode !== "texts" || !S.textsDoc) return;
    const active = S.textsDoc.segments.find((s) => curTime >= s.start && curTime <= s.end);
    const nextId = active ? active.id : null;
    if (nextId === lastActiveSegId) return;
    lastActiveSegId = nextId;
    document.querySelectorAll("[data-text-card]").forEach((card) => {
      card.classList.toggle("is-current", card.dataset.textCard === nextId);
    });
  }

  /* Single-instance guarded CanvasLoop (ZERO duplicate RAFs, ZERO unhandled exceptions) */
  const CanvasLoop = {
    rafId: 0,
    needsRedraw: true,
    markDirty() {
      this.needsRedraw = true;
    },
    drawNow() {
      this.needsRedraw = false;
      const canvas = document.querySelector("[data-stage-canvas]");
      if (!canvas || !S.settings || !Compositor()) return;
      try {
        const isWide = S.settings.aspect_ratio === "16:9";
        const W = isWide ? 1920 : 1080;
        const H = isWide ? 1080 : 1920;
        if (canvas.width !== W || canvas.height !== H) {
          canvas.width = W;
          canvas.height = H;
        }
        const stageBox = document.querySelector("[data-stage-box]");
        const cropPct = Compositor().resolveCropOffsetPercent(S.settings.crop_position, S.settings.crop_offset_percent);
        const logoDragOn = isLogoDragModeActive();
        if (stageBox) {
          stageBox.classList.toggle("is-wide", isWide);
          stageBox.classList.toggle("crop-left", !isWide && cropPct <= 1);
          stageBox.classList.toggle("crop-right", !isWide && cropPct >= 99);
          stageBox.classList.toggle("is-logo-draggable", logoDragOn);
          stageBox.classList.toggle("is-dragging-logo", logoDragOn && logoDragState.active);
        }
        if (stageVideo) {
          stageVideo.style.objectPosition = isWide ? "50% 50%" : `${cropPct}% 50%`;
        }
        const { lo, hi, dur } = trimWindow();
        let cur = stageVideo && Number.isFinite(stageVideo.currentTime) ? stageVideo.currentTime : lo;
        // Frame-accurate auto-stop when playing a Text Review timestamp segment directly on <video>
        if (S.reviewSegId && S.reviewSegEnd != null && stageVideo && !stageVideo.paused && cur >= S.reviewSegEnd) {
          try { stageVideo.pause(); } catch { /* ignore */ }
          S.reviewSegId = null;
          S.reviewSegEnd = null;
          syncReviewPlayButtons();
          syncStagePlayBtn();
        } else if (stageVideo && !stageVideo.paused && cur >= hi) {
          stageVideo.currentTime = lo;
          cur = lo;
        }
        const ctx = canvas.getContext("2d");
        const fillMode = S.settings.background_fill_mode === "black" ? "black" : "blur";
        const useLiveBlurCanvas = (
          isWide
          && fillMode === "blur"
          && stageVideo
          && stageVideo.readyState >= 2
          && stageVideo.videoWidth > 0
          && stageVideo.videoHeight > 0
          && Compositor().isNarrowFor16x9(stageVideo.videoWidth, stageVideo.videoHeight)
        );
        const overlayOpts = {
          width: W,
          height: H,
          aspectRatio: S.settings.aspect_ratio,
          cropPosition: S.settings.crop_position,
          cropOffsetPercent: cropPct,
          backgroundFillMode: fillMode,
          cues: S.canvasCues,
          style: S.settings.subtitle_style,
          titleOverlay: S.settings.title_overlay,
          logoOverlay: S.settings.logo_overlay && S.settings.logo_overlay.enabled && S.logoImage ? S.settings.logo_overlay : null,
          logoImage: S.settings.logo_overlay && S.settings.logo_overlay.enabled && S.logoImage ? S.logoImage : null,
          showLogoSelectionFrame: logoDragOn,
          isDraggingLogo: logoDragState.active,
          trimStart: S.settings.output_mode === "full" ? null : S.settings.trim_start_seconds,
          trimEnd: S.settings.output_mode === "full" ? null : S.settings.trim_end_seconds,
          videoDuration: dur,
        };
        if (useLiveBlurCanvas) {
          Compositor().composeVideoAndOverlay(ctx, stageVideo, cur, overlayOpts);
        } else {
          Compositor().renderOverlayFrame(ctx, cur, overlayOpts);
        }

        const rel = Math.max(0, Math.min(hi - lo, cur - lo));
        const pct = Math.max(0, Math.min(100, (rel / Math.max(0.05, hi - lo)) * 100));
        const fill = document.querySelector("[data-seek-fill]");
        const thumb = document.querySelector("[data-seek-thumb]");
        const wrap = document.querySelector("[data-seek-wrap]");
        if (fill) fill.style.width = `${pct.toFixed(2)}%`;
        if (thumb) thumb.style.left = `${pct.toFixed(2)}%`;
        if (wrap) wrap.setAttribute("aria-valuenow", String(Math.round(rel)));
        const tm = document.querySelector("[data-stage-time]");
        if (tm) tm.textContent = `${fmtClock(rel)} / ${fmtClock(hi - lo)}`;

        syncActiveTextCard(cur);
      } catch (err) {
        // Never allow an intermediate value or canvas hiccup to break the RAF loop
        console.warn("ClipFlow canvas redraw recovered:", err);
      }
    },
    start() {
      this.stop();
      this.needsRedraw = true;
      const tick = () => {
        if (!document.querySelector("[data-stage-canvas]")) {
          this.rafId = 0;
          return;
        }
        if (this.needsRedraw || isScrubbing || (stageVideo && !stageVideo.paused)) {
          this.drawNow();
        }
        this.rafId = window.requestAnimationFrame(tick);
      };
      this.rafId = window.requestAnimationFrame(tick);
    },
    stop() {
      if (this.rafId) window.cancelAnimationFrame(this.rafId);
      this.rafId = 0;
    },
  };

  function clearFfmpegCheck() {
    if (S.ffmpegCheckUrl) URL.revokeObjectURL(S.ffmpegCheckUrl);
    S.ffmpegCheckUrl = null;
  }

  async function verifyFfmpegFrame() {
    if (!S.projectId || !S.mediaId || S.ffmpegChecking) return;
    S.ffmpegChecking = true;
    renderSurvey();
    try {
      const { lo } = trimWindow();
      const at = stageVideo && Number.isFinite(stageVideo.currentTime) ? stageVideo.currentTime : lo + 1;
      const blob = await apiBlob(`/api/projects/${S.projectId}/renders/preview`, renderRequestPayload({ preview_at_seconds: at }));
      clearFfmpegCheck();
      S.ffmpegCheckUrl = URL.createObjectURL(blob);
    } catch (err) { toast(err.message); }
    S.ffmpegChecking = false;
    renderSurvey();
  }

  /* =====================================================================
     12. The 7 Survey Steps
     ===================================================================== */

  /* --- Step 1: Project Name (REQUIRED FIRST) -> Upload --- */
  function step1Video() {
    const hasProject = Boolean(S.project);
    const nameVal = hasProject ? S.project.name : S.draftName;
    const canUpload = Boolean(hasProject || S.draftName.trim());
    const mediaList = (S.project && S.project.source_media) || [];

    let mediaBlock = "";
    if (S.media) {
      mediaBlock = `<div class="flow-thumb-card">
        <div class="flow-thumb-media">${S.localThumb ? `<img src="${esc(S.localThumb)}" alt="">` : ART.upload}</div>
        <div class="flow-thumb-info">
          <strong>${esc(S.media.filename)}</strong>
          <p>${esc(T("s1_duration", fmtDuration(S.media.duration_seconds)))}</p>
        </div>
        <button type="button" class="flow-btn flow-btn-ghost flow-btn-sm" data-action="choose-file">${esc(T("s1_change_video"))}</button>
      </div>`;
    } else {
      mediaBlock = `<div class="flow-drop${canUpload ? "" : " is-disabled"}" data-dropzone data-action="choose-file" tabindex="${canUpload ? "0" : "-1"}" aria-disabled="${String(!canUpload)}">
        ${ART.upload}
        <strong>${esc(T("s1_drop_title"))}</strong>
        <small>${esc(isWebMode() ? T("s1_drop_sub_web") : T("s1_drop_sub"))}</small>
      </div>`;
    }

    const others = mediaList.length > 1
      ? `<div class="flow-panel"><h3>${esc(T("s1_other_videos"))}</h3>${mediaList.map((m) => `<div class="flow-row${m.id === S.mediaId ? " is-active" : ""}"><button type="button" class="flow-pickrow" data-action="pick-media" data-id="${esc(m.id)}"><strong>${esc(m.filename)}</strong> <span class="flow-muted">· ${fmtDuration(m.duration_seconds)}</span></button></div>`).join("")}</div>`
      : "";

    return `<div class="flow-step flow-w-680">
      ${stepHead(1, "s1_title", "s1_sub")}
      <div class="flow-panel">
        <label class="flow-field" style="margin-bottom:0">
          <span><span>${esc(T("s1_name_label"))}<b class="flow-req">*</b></span></span>
          <input type="text" data-flow-name maxlength="72" placeholder="${esc(T("s1_name_ph"))}" value="${esc(nameVal)}" ${hasProject ? "disabled" : ""} required>
        </label>
        <p class="flow-hint-warn" data-name-hint ${canUpload ? "hidden" : ""}>${esc(T("s1_name_hint"))}</p>
      </div>
      ${mediaBlock}
      <input type="file" data-file-video accept="${isWebMode() ? WEB_VIDEO_ACCEPT : ".mp4,.mov,video/mp4,video/quicktime"}" hidden>
      <div class="flow-job" data-upload-box hidden>
        <div class="flow-job-top"><span data-upload-label></span><b data-upload-pct>0%</b></div>
        <div class="flow-progress"><i data-upload-bar></i></div>
      </div>
      ${others}
    </div>`;
  }

  function refreshUploadUi() {
    const box = document.querySelector("[data-upload-box]");
    if (!box) return;
    const u = S.uploadUi;
    box.hidden = !u;
    if (!u) return;
    box.querySelector("[data-upload-label]").textContent = u.label;
    box.querySelector("[data-upload-pct]").textContent = `${u.pct}%`;
    box.querySelector("[data-upload-bar]").style.width = `${u.pct}%`;
  }

  const sanitizeName = (raw) => String(raw || "").replace(/[<>:"/\\|?*\x00-\x1f]+/g, " ").replace(/\s+/g, " ").trim().replace(/[ .]+$/g, "").slice(0, 72);
  async function createProject(rawName) {
    const d = new Date();
    const fallback = `Video ${d.getDate()}-${d.getMonth() + 1}-${d.getFullYear()} ${String(d.getHours()).padStart(2, "0")}-${String(d.getMinutes()).padStart(2, "0")}`;
    const base = sanitizeName(rawName) || fallback;
    if (isWebMode() && FSStore()) {
      const ok = await ensureWebWorkspaceReadyFromGesture();
      if (!ok) throw new Error(T("web_ws_pick_first"));
      const project = await FSStore().createProjectFolder(base);
      S.projectId = project.id; S.project = project; S.draftName = project.name;
      saveNavState();
      return project;
    }
    for (let i = 0; i < 4; i += 1) {
      try {
        const project = await post("/api/projects", { name: i ? `${base} ${i + 1}` : base });
        S.projectId = project.id; S.project = project; S.draftName = project.name;
        saveNavState();
        return project;
      } catch (err) { if (err.status !== 409 || i === 3) throw err; }
    }
    return null;
  }

  function selectMedia(media, localFile = null) {
    S.media = media; S.mediaId = media ? media.id : null;
    S.localFile = localFile;
    S.activeClip = null; S.shorts = []; S.textsDoc = null; S.canvasCues = []; S.social = null;
    stageSrc = ""; clearFfmpegCheck(); stopReviewAudio();
    if (S.projectId && S.mediaId) preloadReviewAudio(S.projectId, S.mediaId);
    saveNavState();
  }

  async function handleVideoFile(file, fileHandle = null) {
    if (!file || S.busy) return;
    if (!S.project && !S.draftName.trim()) { toast(T("toast_write_name_first")); return; }
    if (isWebMode()) {
      const wasmCls = WasmFallback() && typeof WasmFallback().classifyVideoFile === "function"
        ? WasmFallback().classifyVideoFile(file)
        : { isSupportedVideo: WEB_VIDEO_EXT_RE.test(file.name), needsWasmContainer: false };
      if (!wasmCls.isSupportedVideo && !WEB_VIDEO_EXT_RE.test(file.name)) {
        toast(T("toast_unsupported_video_format"));
        return;
      }
    } else if (!/\.(mp4|mov)$/i.test(file.name)) {
      toast(T("toast_only_mp4_mov"));
      return;
    }
    S.busy = "upload"; updateNextButtonState();
    try {
      if (!S.settings) S.settings = await loadLastSettings();
      let workingFile = file;
      let workingHandle = fileHandle;
      if (!S.projectId) {
        await createProject(S.draftName.trim());
        saveSettings();
      }
      if (isWebMode() && FSStore()) {
        S.uploadUi = { pct: 15, label: T("s1_checking") };
        refreshUploadUi();
        let meta = await probeLocalVideoMetadata(workingFile);
        const wasm = WasmFallback();
        const cls = wasm && typeof wasm.classifyVideoFile === "function"
          ? wasm.classifyVideoFile(workingFile)
          : { isMp4Like: true, needsWasmContainer: false };

        // Lazy Level 3 ffmpeg.wasm remux/convert ONLY for non-MP4 containers (.mkv/.avi/.mxf/...)
        // or MP4/MOV files that <video> cannot natively decode (e.g. AC-3/DTS/PCM/ProRes).
        // Standard MP4/MOV exports (including Adobe Premiere Pro) NEVER trigger WASM here!
        const videoUnplayable = meta.width <= 0 && meta.duration_seconds <= 0;
        let alreadyPersisted = false;
        if ((cls.needsWasmContainer || videoUnplayable) && wasm && typeof wasm.preparePlayableMp4WithWasm === "function") {
          let warnedTranscode = false;
          const prepared = await wasm.preparePlayableMp4WithWasm(workingFile, {
            projectId: S.projectId,
            fsStore: FSStore(),
            lang: S.lang,
            onProgress: (p) => {
              S.uploadUi = {
                pct: Math.max(5, Math.min(99, Number(p.pct) || 10)),
                label: p.message || T("web_wasm_preparing", p.pct || 0),
              };
              refreshUploadUi();
              if (p.phase === "transcoding_video" && !warnedTranscode) {
                warnedTranscode = true;
                toast(T("web_wasm_transcode_notice"));
              }
            },
          });
          workingFile = prepared.file;
          workingHandle = null;
          alreadyPersisted = Boolean(prepared.persistedToWorkspace);
          meta = await probeLocalVideoMetadata(workingFile);
          toast(prepared.mode === "transcode" ? T("web_wasm_ready_transcode") : T("web_wasm_ready_remux"), true);
        }

        const thumbPromise = extractLocalFrame(workingFile);
        const attached = alreadyPersisted
          ? { media: ((await FSStore().readJson(S.projectId, "_dati_app/project.json"))?.source_media || []).slice(-1)[0] || (await FSStore().attachSourceVideo(S.projectId, workingFile, null, false)).media }
          : await FSStore().attachSourceVideo(S.projectId, workingFile, workingHandle, false);
        const media = {
          ...attached.media,
          duration_seconds: meta.duration_seconds || 0,
          width: meta.width || 0,
          height: meta.height || 0,
        };
        const projectDoc = (await FSStore().readJson(S.projectId, "_dati_app/project.json")) || S.project || {
          id: S.projectId, name: S.draftName.trim(), source_media: [],
        };
        projectDoc.source_media = (projectDoc.source_media || []).map((m) => (m.id === media.id ? media : m));
        if (!projectDoc.source_media.some((m) => m.id === media.id)) {
          projectDoc.source_media.push(media);
        }
        projectDoc.updated_at = new Date().toISOString();
        await FSStore().writeJson(S.projectId, "_dati_app/project.json", projectDoc);
        S.project = projectDoc;
        selectMedia(media, workingFile);
        S.localThumb = await thumbPromise;
        S.uploadUi = null; S.busy = null;
        startBackgroundTranscription(S.projectId, S.mediaId).catch(() => {});
        renderSurvey();
        toast(T("toast_video_uploaded"), true);
        return;
      }

      const thumbPromise = extractLocalFrame(file);
      const fd = new FormData();
      fd.append("file", file);
      S.uploadUi = { pct: 0, label: T("s1_checking") };
      refreshUploadUi();
      const project = await uploadWithProgress(`/api/projects/${S.projectId}/source`, fd, ({ pct, loaded, total }) => {
        S.uploadUi = { pct, label: pct >= 100 ? T("s1_checking") : T("s1_uploading", fmtMB(loaded), fmtMB(total)) };
        refreshUploadUi();
      });
      S.project = project;
      const media = project.source_media[project.source_media.length - 1];
      selectMedia(media, file);
      S.localThumb = await thumbPromise;
      S.uploadUi = null; S.busy = null;
      startBackgroundTranscription(S.projectId, S.mediaId).catch(() => {});
      renderSurvey();
      toast(T("toast_video_uploaded"), true);
    } catch (err) {
      S.uploadUi = null; S.busy = null; refreshUploadUi(); updateNextButtonState();
      toast(err.message);
    }
  }

  /* --- Integrated AI Short Video + Original Audio Preview Player ([start, end]) --- */
  const ShortPreview = {
    videoEl: null,
    clip: null,
    listeners: [],
    scrubbing: false,
    resolveSourceUrl() {
      if (isWebMode()) {
        if (!S.localFile) return "";
        const key = `web-file:${S.projectId}:${S.mediaId}:${S.localFile.name}:${S.localFile.size}:${S.localFile.lastModified}`;
        if (stageSrc !== key || !S.webStageObjectUrl) {
          if (S.webStageObjectUrl) {
            try { URL.revokeObjectURL(S.webStageObjectUrl); } catch { /* ignore */ }
          }
          S.webStageObjectUrl = URL.createObjectURL(S.localFile);
          stageSrc = key;
        }
        return S.webStageObjectUrl;
      }
      if (!S.projectId || !S.mediaId) return "";
      return `/api/projects/${S.projectId}/source-media/${S.mediaId}/stream`;
    },
    stop() {
      if (this.videoEl) {
        try { this.videoEl.pause(); } catch { /* ignore */ }
        for (const [ev, fn] of this.listeners) {
          try { this.videoEl.removeEventListener(ev, fn); } catch { /* ignore */ }
        }
      }
      this.listeners = [];
      this.videoEl = null;
      this.clip = null;
      this.scrubbing = false;
    },
    syncUi() {
      const v = this.videoEl;
      const c = this.clip;
      if (!v || !c) return;
      const start = Math.max(0, Number(c.start_seconds) || 0);
      const end = Math.max(start + 0.5, Number(c.end_seconds) || (start + 30));
      const dur = Math.max(0.5, end - start);
      const cur = Number.isFinite(v.currentTime) ? v.currentTime : start;
      const rel = Math.max(0, Math.min(dur, cur - start));
      const pct = Math.max(0, Math.min(100, (rel / dur) * 100));
      const fill = document.querySelector("[data-sp-fill]");
      const time = document.querySelector("[data-sp-time]");
      const playBtn = document.querySelector("[data-sp-play-btn]");
      const muteBtn = document.querySelector("[data-sp-mute-btn]");
      const loopBtn = document.querySelector("[data-sp-loop-btn]");
      if (fill) fill.style.width = `${pct.toFixed(2)}%`;
      if (time) time.textContent = `${fmtClock(rel)} / ${fmtClock(dur)}`;
      if (playBtn) {
        playBtn.innerHTML = v.paused ? `${ICONS.play}` : `${ICONS.pause}`;
        playBtn.setAttribute("aria-label", v.paused ? T("player_play") : T("player_pause"));
      }
      if (muteBtn) {
        muteBtn.innerHTML = v.muted || v.volume === 0 ? ICONS.volumeX : ICONS.volume2;
        muteBtn.title = v.muted ? T("sp_unmute") : T("sp_mute");
      }
      if (loopBtn) {
        loopBtn.classList.toggle("is-active", Boolean(S.shortPreviewLoop));
      }
    },
    mount() {
      this.stop();
      const v = document.querySelector("[data-short-preview-video]");
      if (!v) return;
      const clipId = v.dataset.clipId;
      const list = S.view === "hub" && S.hub ? (S.hub.shorts || []) : (S.shorts || []);
      const clip = list.find((c) => String(c.id) === String(clipId));
      if (!clip) return;
      const srcUrl = this.resolveSourceUrl();
      if (!srcUrl) return;

      this.videoEl = v;
      this.clip = clip;
      const start = Math.max(0, Number(clip.start_seconds) || 0);
      const end = Math.max(start + 0.5, Number(clip.end_seconds) || (start + 30));

      v.muted = Boolean(S.shortPreviewMuted);
      v.volume = Number.isFinite(S.shortPreviewVol) ? S.shortPreviewVol : 1;

      const onMeta = () => {
        try { v.currentTime = start; } catch { /* ignore */ }
        this.syncUi();
      };
      const onTime = () => {
        if (!v.paused && v.currentTime >= end) {
          if (S.shortPreviewLoop) {
            try { v.currentTime = start; } catch { /* ignore */ }
          } else {
            try { v.pause(); v.currentTime = end; } catch { /* ignore */ }
          }
        }
        this.syncUi();
      };
      const onState = () => this.syncUi();

      const pairs = [
        ["loadedmetadata", onMeta],
        ["timeupdate", onTime],
        ["play", onState],
        ["pause", onState],
        ["volumechange", onState],
      ];
      for (const [ev, fn] of pairs) {
        v.addEventListener(ev, fn);
        this.listeners.push([ev, fn]);
      }
      if (v.getAttribute("src") !== srcUrl) {
        v.src = srcUrl;
        v.load();
      } else if (v.readyState >= 1) {
        onMeta();
      }
      this.syncUi();
    },
    togglePlay() {
      const v = this.videoEl;
      const c = this.clip;
      if (!v || !c) return;
      const start = Math.max(0, Number(c.start_seconds) || 0);
      const end = Math.max(start + 0.5, Number(c.end_seconds) || (start + 30));
      if (v.paused) {
        if (stageVideo && !stageVideo.paused) { try { stageVideo.pause(); } catch { /* ignore */ } }
        if (v.currentTime < start || v.currentTime >= end - 0.05) {
          try { v.currentTime = start; } catch { /* ignore */ }
        }
        v.play().catch(() => {});
      } else {
        v.pause();
      }
      this.syncUi();
    },
    seekFraction(frac) {
      const v = this.videoEl;
      const c = this.clip;
      if (!v || !c) return;
      const start = Math.max(0, Number(c.start_seconds) || 0);
      const end = Math.max(start + 0.5, Number(c.end_seconds) || (start + 30));
      const clamped = Math.max(0, Math.min(1, Number(frac) || 0));
      try { v.currentTime = start + clamped * (end - start); } catch { /* ignore */ }
      this.syncUi();
    },
  };

  function shortPreviewPlayerHtml(clip) {
    if (!clip) return "";
    const start = Math.max(0, Number(clip.start_seconds) || 0);
    const end = Math.max(start + 0.5, Number(clip.end_seconds) || (start + 30));
    const dur = Math.max(0.5, end - start);
    const hasSrc = Boolean(ShortPreview.resolveSourceUrl());
    if (!hasSrc) {
      return `<div class="flow-short-player">
        <div class="flow-sp-head">
          <strong>${fmtClock(start)} – ${fmtClock(end)} · ${esc(clip.title_hook || "")}</strong>
          <button type="button" class="flow-btn flow-btn-ghost flow-btn-sm" data-action="sp-close">${esc(T("sp_close"))}</button>
        </div>
        <p class="flow-muted" style="margin:0">${esc(T("sp_no_video"))}</p>
        ${isWebMode() ? `<button type="button" class="flow-btn flow-btn-ghost flow-btn-sm" data-action="web-reselect-video">${ICONS.upload}<span>${esc(T("web_reselect_video"))}</span></button>` : ""}
      </div>`;
    }
    return `<div class="flow-short-player" data-short-player-box>
      <div class="flow-sp-head">
        <strong>${fmtClock(start)} – ${fmtClock(end)} · ${esc(clip.title_hook || "")}</strong>
        <button type="button" class="flow-btn flow-btn-ghost flow-btn-sm" data-action="sp-close">${esc(T("sp_close"))}</button>
      </div>
      <div class="flow-sp-video-wrap">
        <video class="flow-sp-video" data-short-preview-video data-clip-id="${esc(clip.id)}" playsinline preload="metadata"></video>
      </div>
      <div class="flow-sp-controls">
        <div class="flow-sp-scrub" data-sp-scrub role="slider" tabindex="0" aria-label="Short preview timeline">
          <div class="flow-sp-track"><div class="flow-sp-fill" data-sp-fill></div></div>
        </div>
        <div class="flow-sp-row">
          <div class="flow-sp-group">
            <button type="button" class="flow-sp-btn" data-action="sp-play" data-sp-play-btn aria-label="${esc(T("player_play"))}">${ICONS.play}</button>
            <span class="flow-sp-time" data-sp-time>00:00 / ${fmtClock(dur)}</span>
          </div>
          <div class="flow-sp-group">
            <button type="button" class="flow-sp-btn${S.shortPreviewLoop ? " is-active" : ""}" data-action="sp-loop" data-sp-loop-btn>${ICONS.repeat}<span>${esc(T("sp_loop"))}</span></button>
            <button type="button" class="flow-sp-btn" data-action="sp-mute" data-sp-mute-btn aria-label="${esc(S.shortPreviewMuted ? T("sp_unmute") : T("sp_mute"))}">${S.shortPreviewMuted ? ICONS.volumeX : ICONS.volume2}</button>
            <input type="range" class="flow-sp-vol" data-sp-vol min="0" max="1" step="0.05" value="${S.shortPreviewMuted ? 0 : S.shortPreviewVol}" aria-label="Volume">
          </div>
        </div>
      </div>
    </div>`;
  }

  /* --- Step 2: Full Video or AI Short / Manual Trim --- */
  function step2Mode() {
    const st = S.settings;
    const mode = st.output_mode;
    let detail = "";
    if (mode === "short") {
      const durs = [30, 45, 60, 90].map((d) => `<button type="button" class="flow-pill${S.shortDuration === d ? " is-active" : ""}" data-action="short-dur" data-value="${d}">${d} ${T("sec_short")}</button>`).join("");
      const list = S.shorts.length
        ? S.shorts.map((c) => {
            const isSel = S.activeClip && S.activeClip.id === c.id;
            const isPrev = S.shortPreviewClipId === c.id;
            return `<div class="flow-row${isSel ? " is-active" : ""}">
              <button type="button" class="flow-pickrow" data-action="use-short" data-id="${esc(c.id)}">
                <strong>${fmtClock(c.start_seconds)} – ${fmtClock(c.end_seconds)}</strong>
                <span class="flow-muted"> · ${esc(c.title_hook)}</span>
              </button>
              <div class="flow-row-actions">
                <button type="button" class="flow-btn flow-btn-ghost flow-btn-sm" data-action="preview-short" data-id="${esc(c.id)}">${isPrev ? ICONS.square : ICONS.play}<span>${esc(isPrev ? T("sp_close") : T("sp_preview"))}</span></button>
                <button type="button" class="flow-btn flow-btn-ghost flow-btn-sm" data-action="use-short" data-id="${esc(c.id)}">${esc(isSel ? T("s2_selected") : T("s2_use_short"))}</button>
                <button type="button" class="flow-btn flow-btn-danger flow-btn-sm" data-action="delete-short" data-id="${esc(c.id)}">${esc(T("btn_delete"))}</button>
              </div>
            </div>${isPrev ? shortPreviewPlayerHtml(c) : ""}`;
          }).join("")
        : `<p class="flow-muted">${esc(T("s2_shorts_empty"))}</p>`;
      detail = `<div class="flow-panel">
        <div class="flow-field"><span>${esc(T("s2_short_dur_q"))}</span><div class="flow-pills">${durs}</div></div>
        <label class="flow-field"><span>${esc(T("s2_topic_label"))}</span><input type="text" data-topic maxlength="200" placeholder="${esc(T("s2_topic_ph"))}" value="${esc(S.topic)}"></label>
        <button type="button" class="flow-btn flow-btn-primary" data-action="find-short" ${S.busy ? "disabled" : ""}>${ICONS.sparkles}<span>${esc(T("s2_find_short"))}</span></button>
        ${jobBox("short")}
      </div>
      <div class="flow-panel"><h3 class="flow-lbl-with-icon">${ICONS.sparkles}<span>${esc(T("s2_shorts_list"))}</span></h3>${list}</div>`;
    } else if (mode === "trim") {
      detail = `<div class="flow-panel flow-inline">
        <label class="flow-field"><span>${esc(T("s2_start_sec"))}</span><input type="number" min="0" step="0.5" data-path="trim_start_seconds" data-type="nullnum" value="${st.trim_start_seconds ?? ""}" placeholder="0"></label>
        <label class="flow-field"><span>${esc(T("s2_end_sec"))}</span><input type="number" min="0" step="0.5" data-path="trim_end_seconds" data-type="nullnum" value="${st.trim_end_seconds ?? ""}" placeholder="${S.media ? Math.round(S.media.duration_seconds) : ""}"></label>
      </div>`;
    }
    return `<div class="flow-step flow-w-820">
      ${stepHead(2, "s2_title", "s2_sub")}
      <div class="flow-opts flow-opts-2">
        <button type="button" class="flow-opt${mode === "full" ? " is-active" : ""}" data-pick-path="output_mode" data-pick-value="full" data-pick-type="str">
          ${iconBadge("film")}<strong>${esc(T("s2_full_title"))}</strong><small>${esc(T("s2_full_sub"))}</small>
        </button>
        <button type="button" class="flow-opt${mode === "short" ? " is-active" : ""}" data-pick-path="output_mode" data-pick-value="short" data-pick-type="str">
          ${iconBadge("sparkles")}<strong>${esc(T("s2_short_title"))}</strong><small>${esc(T("s2_short_sub"))}</small>
        </button>
      </div>
      <div><button type="button" class="flow-link" data-pick-path="output_mode" data-pick-value="trim" data-pick-type="str">${ICONS.scissors}<span>${esc(mode === "trim" ? T("s2_manual_active") : T("s2_manual_link"))}</span></button></div>
      ${detail}
    </div>`;
  }

  async function findShort() {
    if (S.busy) return;
    S.busy = "short"; renderSurvey();
    try {
      setJob("short", { pct: 5, label: T("s2_listening"), meta: "" });
      const entry = getBgEntry(S.projectId, S.mediaId);
      const trPromise = startBackgroundTranscription(S.projectId, S.mediaId);
      while (entry && entry.trStatus === "running") {
        setJob("short", { pct: Math.min(40, (entry.trPct || 5) * 0.4), label: T("s2_listening"), meta: entry.trEta || "" });
        await sleep(500);
      }
      await trPromise;
      if (isWebMode() && FSStore()) {
        setJob("short", { pct: 55, label: T("web_short_analyzing"), meta: "" });
        const origDoc = await FSStore().readJson(S.projectId, `_dati_app/transcripts/${S.mediaId}/original.json`);
        const trDoc = await FSStore().readJson(S.projectId, `_dati_app/transcripts/${S.mediaId}/translated.json`).catch(() => null);
        const trById = new Map(((trDoc && trDoc.segments) || []).map((s) => [s.id, s]));
        const segments = ((origDoc && origDoc.segments) || []).map((seg) => {
          const tSeg = trById.get(seg.id);
          return {
            id: seg.id,
            start: seg.start,
            end: seg.end,
            text: seg.text,
            it: tSeg && tSeg.it && tSeg.it !== tSeg.ar ? tSeg.it : undefined,
          };
        });
        const allHistory = (await FSStore().readJson(S.projectId, "_dati_app/shorts_history.json").catch(() => [])) || [];
        const usedClips = allHistory
          .filter((c) => !c.source_media_id || c.source_media_id === S.mediaId)
          .map((c) => ({ start_seconds: c.start_seconds, end_seconds: c.end_seconds }));
        const clip = await webFetchJson("/api/find-short", {
          method: "POST",
          body: JSON.stringify({
            segments,
            used_clips: usedClips,
            target_duration_seconds: S.shortDuration,
            total_duration_seconds: (origDoc && origDoc.duration_seconds) || (S.media ? S.media.duration_seconds : 0),
            topic_hint: S.topic.trim() || null,
          }),
        });
        const storedClip = { ...clip, source_media_id: S.mediaId };
        const updatedHistory = [storedClip, ...allHistory];
        await FSStore().writeJson(S.projectId, "_dati_app/shorts_history.json", updatedHistory);
        await loadShorts();
        applyClip(storedClip);
        S.shortPreviewClipId = storedClip.id;
        setJob("short", null);
        toast(T("toast_short_found"), true);
        S.busy = null; renderSurvey();
        return;
      }
      const job = await post(`/api/projects/${S.projectId}/shorts/jobs`, {
        source_media_id: S.mediaId,
        target_duration_seconds: S.shortDuration,
        topic_hint: S.topic.trim() || null,
      });
      const done = await pollJob(`/api/projects/${S.projectId}/shorts/jobs/${job.id}`, (j) => {
        setJob("short", { pct: 40 + (j.progress || 0) * 0.6, label: T("s2_searching"), meta: fmtRemaining(j) });
      }, 650);
      await loadShorts();
      if (done.clip) {
        applyClip(done.clip);
        S.shortPreviewClipId = done.clip.id;
      }
      setJob("short", null);
      toast(T("toast_short_found"), true);
    } catch (err) {
      setJob("short", null);
      const exhausted = err.status === 409 || (err.job && err.job.error_code === 409);
      toast(exhausted ? T("toast_no_more_shorts") : err.message);
    }
    S.busy = null; renderSurvey();
  }
  function applyClip(c) {
    const st = S.settings;
    S.activeClip = c;
    st.output_mode = "short";
    st.trim_start_seconds = c.start_seconds;
    st.trim_end_seconds = c.end_seconds;
    if (c.title_hook) { st.title_overlay.text = c.title_hook; st.title_overlay.enabled = true; }
    S.social = socialFromClip(c);
    saveSettings();
  }

  /* --- Step 3: Explicit Yes / No Translation Choice --- */
  function step3Language() {
    const translateOn = Boolean(S.settings.translate_enabled);
    const mode = S.settings.subtitle_style.language_mode;
    const entry = activeBg();
    const trHint = entry && entry.trStatus === "running"
      ? `<p class="flow-muted" data-s3-tr-status>${esc(T("s3_tr_status_busy", Math.round(entry.trPct || 0)))}</p>`
      : entry && entry.trStatus === "completed"
        ? `<div><span class="flow-badge-instant" data-s3-tr-status>${esc(T("s3_tr_status_done"))}</span></div>`
        : `<p class="flow-muted" data-s3-tr-status></p>`;

    const subChoice = translateOn
      ? `<div class="flow-sub-choice">
          <h3>${esc(T("s3_layout_title"))}</h3>
          <div class="flow-opts flow-opts-3">
            <button type="button" class="flow-opt flow-opt-compact${mode === "both_it_top" ? " is-active" : ""}" data-pick-path="subtitle_style.language_mode" data-pick-value="both_it_top" data-pick-type="str">
              <div class="flow-lang-frame notranslate" translate="no"><span dir="ltr" lang="it">Oggi vi dico</span><span class="is-ar" dir="rtl" lang="ar">تعالوا النهاردة</span></div>
              <strong>${esc(T("s3_both_it_top"))}</strong>
            </button>
            <button type="button" class="flow-opt flow-opt-compact${mode === "both_ar_top" ? " is-active" : ""}" data-pick-path="subtitle_style.language_mode" data-pick-value="both_ar_top" data-pick-type="str">
              <div class="flow-lang-frame notranslate" translate="no"><span class="is-ar" dir="rtl" lang="ar">تعالوا النهاردة</span><span dir="ltr" lang="it">Oggi vi dico</span></div>
              <strong>${esc(T("s3_both_ar_top"))}</strong>
            </button>
            <button type="button" class="flow-opt flow-opt-compact${mode === "it_only" ? " is-active" : ""}" data-pick-path="subtitle_style.language_mode" data-pick-value="it_only" data-pick-type="str">
              <div class="flow-lang-frame notranslate" translate="no"><span dir="ltr" lang="it">Oggi vi dico</span></div>
              <strong>${esc(T("s3_it_only_opt"))}</strong>
            </button>
          </div>
        </div>`
      : "";

    return `<div class="flow-step flow-w-820">
      ${stepHead(3, "s3_title", "s3_sub")}
      ${trHint}
      <div class="flow-opts flow-opts-2">
        <button type="button" class="flow-opt${!translateOn ? " is-active" : ""}" data-action="choose-translate" data-value="false">
          <div class="flow-lang-frame notranslate" translate="no"><span class="is-ar" dir="rtl" lang="ar">تعالوا النهاردة</span></div>
          <span class="flow-badge-instant">${ICONS.zap}<span>${esc(T("s3_no_badge"))}</span></span>
          <strong>${esc(T("s3_no_title"))}</strong>
          <small>${esc(T("s3_no_sub"))}</small>
        </button>
        <button type="button" class="flow-opt${translateOn ? " is-active" : ""}" data-action="choose-translate" data-value="true">
          <div class="flow-lang-frame notranslate" translate="no"><span dir="ltr" lang="it">Oggi vi dico</span><span class="is-ar" dir="rtl" lang="ar">تعالوا النهاردة</span></div>
          <strong>${esc(T("s3_yes_title"))}</strong>
          <small>${esc(T("s3_yes_sub"))}</small>
        </button>
      </div>
      ${subChoice}
    </div>`;
  }

  /* --- Step 4: Visual Font Cards + Icon Controls + Synced Live Text Editor --- */
  function step4LeftColumnHtml() {
    const st = S.settings.subtitle_style;
    const showIt = st.language_mode !== "ar_only";
    const activePreset = Object.keys(PRESETS).find((k) => PRESETS[k].style.box_mode === st.box_mode && PRESETS[k].style.highlight_mode === st.highlight_mode && PRESETS[k].style.max_words_per_cue === st.max_words_per_cue);
    const customList = loadCustom();
    const families = [...new Set(S.fontFiles.map((f) => f.family))];
    if (!families.length) families.push(st.font_family || "Cairo");

    let body = "";
    if (S.step4Mode === "texts") {
      body = renderSyncedTextEditor(showIt);
    } else {
      const sz = st.arabic_font_size || 100;
      const sizeItems = [
        [56, T("s4_size_sm"), 13],
        [80, T("s4_size_md"), 17],
        [100, T("s4_size_lg"), 21],
        [130, T("s4_size_xl"), 25],
      ];
      const sizeBtns = sizeItems.map(([v, l, px]) => `<button type="button" class="flow-icon-btn${Math.abs(sz - v) <= 6 ? " is-active" : ""}" data-action="quick-size" data-value="${v}">
        <span class="flow-size-glyph" style="font-size:${px}px">${S.lang === "ar" ? "أ" : "A"}</span>
        <small>${esc(l)}</small>
      </button>`).join("");

      const wordBtns = [1, 2, 3, 4, 5, null].map((v) => {
        const on = v === null ? st.max_words_per_cue == null : st.max_words_per_cue === v;
        const lbl = v === null ? T("s4_words_all") : T("s4_words_n", v);
        return `<button type="button" class="flow-icon-btn${on ? " is-active" : ""}" data-pick-path="subtitle_style.max_words_per_cue" data-pick-value="${v === null ? "null" : v}" data-pick-type="nullnum">
          ${wordsIconSvg(v)}
          <small>${esc(lbl)}</small>
        </button>`;
      }).join("");

      const pos = st.vertical_position ?? 10;
      const posBtns = [
        [10, T("s4_pos_low"), "low"],
        [42, T("s4_pos_mid"), "mid"],
        [68, T("s4_pos_high"), "high"],
      ].map(([v, l, where]) => `<button type="button" class="flow-icon-btn${Math.abs(pos - v) <= 10 ? " is-active" : ""}" data-pick-path="subtitle_style.vertical_position" data-pick-value="${v}" data-pick-type="num">
        ${posIconSvg(where)}
        <small>${esc(l)}</small>
      </button>`).join("");

      const bm = st.box_mode || "none";
      const wSampleA = S.lang === "ar" ? "أهلاً" : "oggi";
      const wSampleB = S.lang === "ar" ? "بيكم" : "dico";
      const boxDefs = [
        ["none", T("s4_bg_none"), `<div class="flow-box-mini bm-none"><span>${wSampleA} ${wSampleB}</span></div>`],
        ["per_word", T("s4_bg_word"), `<div class="flow-box-mini bm-per_word"><span>${wSampleA}</span><b>${wSampleB}</b></div>`],
        ["full_line", T("s4_bg_line"), `<div class="flow-box-mini bm-full_line"><span class="bm-bar">${wSampleA} ${wSampleB}</span></div>`],
        ["full_plus_word", T("s4_bg_both"), `<div class="flow-box-mini bm-full_plus_word"><span class="bm-bar"><span>${wSampleA}</span><b>${wSampleB}</b></span></div>`],
      ];
      const bgCards = boxDefs.map(([v, l, mini]) => `<button type="button" class="flow-opt flow-opt-compact${bm === v ? " is-active" : ""}" data-pick-path="subtitle_style.box_mode" data-pick-value="${v}" data-pick-type="str">${mini}<strong>${esc(l)}</strong></button>`).join("");

      const activeFontFam = st.font_family || "Cairo";
      const arFonts = [];
      const latinFonts = [];
      const customFonts = [];
      const seenFam = new Set();
      for (const item of S.fontFiles) {
        if (!item || !item.family) continue;
        const famKey = String(item.family).toLowerCase();
        if (seenFam.has(famKey)) continue;
        const isCurrent = item.family === activeFontFam;
        if (item.legacy && !isCurrent) continue;
        seenFam.add(famKey);
        const entry = {
          family: item.family,
          name: item.name || item.family,
          script: item.script || (item.category === "latin" ? "latin" : "ar"),
          kind: item.kind || "clean",
          custom: Boolean(item.custom),
        };
        if (entry.custom || entry.script === "custom") customFonts.push(entry);
        else if (entry.script === "latin") latinFonts.push(entry);
        else arFonts.push(entry);
      }
      if (!arFonts.length && !latinFonts.length) {
        arFonts.push({ family: activeFontFam, name: activeFontFam, script: "ar", kind: "clean", custom: false });
      }
      const renderFontCard = (meta) => {
        const fam = meta.family;
        const active = fam === activeFontFam;
        const isLat = meta.script === "latin";
        const safeFam = esc(fam);
        const cssFam = safeCssFont(fam, isLat ? "Inter" : "Cairo");
        const safeName = esc(meta.name || fam);
        const kindKey = `font_kind_${meta.kind || "clean"}`;
        const kindLbl = I18N[S.lang]?.[kindKey] ? T(kindKey) : T("font_kind_clean");
        const sampleText = isLat ? T("font_sample_it") : T("font_sample_ar");
        const fallbackStack = isLat ? "'Inter',sans-serif" : "'Cairo',sans-serif";
        return `<button type="button" class="flow-font-card${active ? " is-active" : ""}" data-font-family="${safeFam}" data-font-script="${esc(meta.script)}" data-pick-path="subtitle_style.font_family" data-pick-value="${safeFam}" data-pick-type="str">
          <div class="flow-font-card-top">
            <span class="flow-font-name">${safeName}</span>
            <span class="flow-font-kind-tag is-${esc(meta.kind || "clean")}">${esc(kindLbl)}</span>
          </div>
          <div class="flow-font-sample notranslate${isLat ? " is-latin" : " is-ar"}" dir="${isLat ? "ltr" : "rtl"}" lang="${isLat ? "it" : "ar"}" translate="no" style="font-family:'${esc(cssFam)}',${fallbackStack}">${esc(sampleText)}</div>
        </button>`;
      };
      const fontGroupsHtml = [
        arFonts.length ? `<div class="flow-font-group"><div class="flow-font-group-head"><span>${esc(T("font_group_ar"))}</span></div><div class="flow-font-grid" translate="no">${arFonts.map(renderFontCard).join("")}</div></div>` : "",
        latinFonts.length ? `<div class="flow-font-group"><div class="flow-font-group-head"><span>${esc(T("font_group_it"))}</span></div><div class="flow-font-grid" translate="no">${latinFonts.map(renderFontCard).join("")}</div></div>` : "",
        customFonts.length ? `<div class="flow-font-group"><div class="flow-font-group-head"><span>${esc(T("font_group_custom"))}</span></div><div class="flow-font-grid" translate="no">${customFonts.map(renderFontCard).join("")}</div></div>` : "",
      ].filter(Boolean).join("");

      const hlActive = st.highlight_mode && st.highlight_mode !== "none";
      const titleSz = Math.min(130, Math.max(28, Math.round(Number(S.settings.title_overlay?.title_font_size) || DEFAULT_TITLE.title_font_size)));
      const savedTemplatesHtml = customList.length
        ? `<div class="flow-tpl-list">${customList.map((c) => {
            const cSt = c.style || {};
            const cTitleSz = Math.round(Number(c.title?.title_font_size) || DEFAULT_TITLE.title_font_size);
            const isSel = S.selectedTemplateId === c.id;
            const isDef = S.defaultPresetId === c.id;
            const chipBg = safeCssColor(cSt.box_mode && cSt.box_mode !== "none" ? (cSt.box_color || "#B061FF") : "transparent", "transparent");
            const chipFg = safeCssColor(cSt.highlight_mode && cSt.highlight_mode !== "none" ? (cSt.highlight_color || "#FFE600") : (cSt.text_color || "#FFFFFF"), "#FFFFFF");
            const safeFam = esc(cSt.font_family || "Cairo");
            const cssFam = safeCssFont(cSt.font_family || "Cairo", "Cairo");
            return `<div class="flow-tpl-item${isSel ? " is-selected" : ""}">
              <button type="button" class="flow-tpl-main" data-action="apply-custom" data-id="${esc(c.id)}">
                <div class="flow-tpl-swatch" style="font-family:'${esc(cssFam)}','Cairo',sans-serif"><span style="background:${esc(chipBg)};color:${esc(chipFg)}">${S.lang === "ar" ? "أب" : "Aa"}</span></div>
                <div class="flow-tpl-meta">
                  <strong><span>${esc(c.name)}</span>${isDef ? `<span class="flow-tpl-default-tag">${ICONS.starFill}<span>${esc(T("s4_tpl_default_badge"))}</span></span>` : ""}</strong>
                  <small>${safeFam} · ${cSt.arabic_font_size || 100}px · T:${cTitleSz}px</small>
                </div>
              </button>
              <div class="flow-tpl-actions">
                <button type="button" class="flow-tpl-icon-btn" data-action="tpl-update" data-id="${esc(c.id)}" title="${esc(T("s4_tpl_update"))}" aria-label="${esc(T("s4_tpl_update"))}">${ICONS.refresh}</button>
                <button type="button" class="flow-tpl-icon-btn${isDef ? " is-star-on" : ""}" data-action="tpl-set-default" data-id="${esc(c.id)}" title="${esc(T("s4_tpl_set_default"))}" aria-label="${esc(T("s4_tpl_set_default"))}">${isDef ? ICONS.starFill : ICONS.star}</button>
                <button type="button" class="flow-tpl-icon-btn is-danger" data-action="delete-custom" data-id="${esc(c.id)}" title="${esc(T("btn_delete"))}" aria-label="${esc(T("btn_delete"))}">${ICONS.trash}</button>
              </div>
            </div>`;
          }).join("")}</div>`
        : `<p class="flow-muted" style="margin:10px 0 0;font-size:13px">${esc(T("s4_tpl_empty"))}</p>`;

      body = `<div class="flow-flat-stack">
        <!-- Card 1: Presets & Saved Style Templates -->
        <div class="flow-panel">
          <div class="flow-section-head">
            <h3>${esc(T("s4_sec_presets"))}</h3>
          </div>
          <div class="flow-presets">
            ${Object.keys(PRESETS).map((k) => `<button type="button" class="flow-preset${k === activePreset ? " is-active" : ""}" data-action="apply-preset" data-key="${k}">
              <div class="flow-pv pv-${k}"><span>${S.lang === "ar" ? "النهاردة " : S.lang === "en" ? "today " : "oggi vi "}</span><b>${S.lang === "ar" ? "هنعمل" : S.lang === "en" ? "we make" : "dico"}</b></div>
              <strong>${esc(T(`p_${k}`))}</strong>
              <small>${esc(T(`p_${k}_n`))}</small>
            </button>`).join("")}
          </div>
          <div style="margin-top:16px;padding-top:14px;border-top:1px solid var(--f-border)">
            <div class="flow-section-head" style="margin-bottom:4px">
              <h3 class="flow-lbl-with-icon">${ICONS.star}<span>${esc(T("s4_tpl_title"))}</span></h3>
            </div>
            <div class="flow-tpl-inline">
              <input type="text" data-tpl-name-input maxlength="50" value="${esc(S.newTemplateName)}" placeholder="${esc(T("s4_tpl_ph"))}">
              <button type="button" class="flow-btn flow-btn-primary flow-btn-sm" data-action="tpl-save-new">${ICONS.plus}<span>${esc(T("s4_tpl_save_new"))}</span></button>
            </div>
            ${savedTemplatesHtml}
          </div>
        </div>

        <!-- Card 2: Visual Font Selector (8 distinct Arabic + 8 distinct Italian/Latin fonts) -->
        <div class="flow-panel">
          <div class="flow-section-head">
            <h3 class="flow-lbl-with-icon">${ICO.font}<span>${esc(T("s4_sec_font"))}</span></h3>
            <small class="flow-muted" data-font-status></small>
          </div>
          ${fontGroupsHtml}
          <div class="flow-font-upload-row">
            <button type="button" class="flow-font-card flow-font-upload-card" data-action="choose-font">
              ${ICO.upload}
              <span>${esc(T("s4_upload_font"))}</span>
            </button>
          </div>
          <input type="file" data-file-font accept=".ttf,.otf,.woff2" hidden>
        </div>

        <!-- Card 3: Size, Fixed Title Size, Words, Position, Bold & Punctuation -->
        <div class="flow-panel">
          <div class="flow-section-head"><h3>${esc(T("s4_sec_text"))}</h3></div>
          <div class="flow-field">
            <span>${esc(T("s4_size_label"))} <b class="flow-val-pill">${sz}px</b></span>
            <div class="flow-icon-pills">${sizeBtns}</div>
            <input type="range" min="24" max="180" step="1" value="${sz}" data-action-size-both>
          </div>
          ${showIt && st.language_mode !== "it_only" ? `<label class="flow-field"><span>${esc(T("s4_size_it"))} <b class="flow-val-pill">${st.italian_font_size || 100}px</b></span><input type="range" min="20" max="180" step="1" value="${st.italian_font_size || 100}" data-path="subtitle_style.italian_font_size" data-type="num" data-unit="px"></label>` : ""}

          <label class="flow-field">
            <span class="flow-lbl-with-icon" style="justify-content:space-between;width:100%"><span class="flow-lbl-with-icon">${ICONS.heading}<span>${esc(T("s4_title_size_label"))}</span></span><b class="flow-val-pill" data-title-size-val>${titleSz}px</b></span>
            <div class="flow-stepper-row" dir="ltr">
              <button type="button" class="flow-step-btn" data-action="title-size-step" data-delta="-4" aria-label="-4px">${ICONS.minus}</button>
              <input type="range" min="28" max="130" step="1" value="${titleSz}" data-path="title_overlay.title_font_size" data-type="num" data-unit="px">
              <button type="button" class="flow-step-btn" data-action="title-size-step" data-delta="4" aria-label="+4px">${ICONS.plus}</button>
            </div>
          </label>

          <div class="flow-field">
            <span>${esc(T("s4_words_label"))}</span>
            <div class="flow-icon-pills">${wordBtns}</div>
          </div>

          <div class="flow-field">
            <span>${esc(T("s4_pos_label"))} <b class="flow-val-pill">${pos}%</b></span>
            <div class="flow-icon-pills">${posBtns}</div>
            <input type="range" min="0" max="80" step="1" value="${pos}" data-path="subtitle_style.vertical_position" data-type="num" data-unit="%">
          </div>

          <div class="flow-toggle-row">
            <label class="flow-switch"><input type="checkbox" data-path="subtitle_style.bold" data-type="bool" ${st.bold ? "checked" : ""}><span>${esc(T("s4_bold"))}</span></label>
            <label class="flow-switch"><input type="checkbox" data-path="subtitle_style.strip_punctuation" data-type="bool" ${st.strip_punctuation ? "checked" : ""}><span class="flow-lbl-with-icon">${ICO.punct}${esc(T("s4_strip_punct"))}</span></label>
          </div>
        </div>

        <!-- Card 4: Appearance & Colors (100% flat & visible, large swatches, icons) -->
        <div class="flow-panel">
          <div class="flow-section-head">
            <h3 class="flow-lbl-with-icon">${ICO.palette}<span>${esc(T("s4_sec_look"))}</span></h3>
          </div>
          <div class="flow-field">
            <span>${esc(T("s4_bg_label"))}</span>
            <div class="flow-opts flow-opts-4">${bgCards}</div>
          </div>

          <!-- Uniformly aligned Color Pickers (RTL & LTR) -->
          <div class="flow-color-grid">
            <div class="flow-color-field">
              <span class="flow-lbl-with-icon">${ICO.palette}<span>${esc(T("s4_text_color"))}</span></span>
              <div class="flow-colorrow">${["#FFFFFF", "#FFE600", "#111827", "#4F46E5", "#16A34A"].map((h) => `<button type="button" class="flow-swatch flow-swatch-lg${(st.text_color || "").toUpperCase() === h ? " is-active" : ""}" style="background:${h}" data-pick-path="subtitle_style.text_color" data-pick-value="${h}" data-pick-type="str" aria-label="${h}"></button>`).join("")}<input type="color" value="${esc(st.text_color || "#FFFFFF")}" data-path="subtitle_style.text_color" data-type="str"></div>
            </div>

            ${bm !== "none" ? `<div class="flow-color-field">
              <span class="flow-lbl-with-icon">${ICO.palette}<span>${esc(T("s4_box_color"))}</span></span>
              <div class="flow-colorrow">${SWATCHES.map((h) => `<button type="button" class="flow-swatch flow-swatch-lg${(st.box_color || "").toUpperCase() === h ? " is-active" : ""}" style="background:${h}" data-pick-path="subtitle_style.box_color" data-pick-value="${h}" data-pick-type="str" aria-label="${h}"></button>`).join("")}<input type="color" value="${esc(st.box_color || "#B061FF")}" data-path="subtitle_style.box_color" data-type="str"></div>
            </div>` : ""}

            ${bm === "full_plus_word" ? `<div class="flow-color-field">
              <span class="flow-lbl-with-icon">${ICO.palette}<span>${esc(T("s4_line_color"))}</span></span>
              <div class="flow-colorrow">${["#14141A", "#000000", "#FFFFFF", "#1E293B"].map((h) => `<button type="button" class="flow-swatch flow-swatch-lg${(st.box_line_color || "").toUpperCase() === h ? " is-active" : ""}" style="background:${h}" data-pick-path="subtitle_style.box_line_color" data-pick-value="${h}" data-pick-type="str" aria-label="${h}"></button>`).join("")}<input type="color" value="${esc(st.box_line_color || "#14141A")}" data-path="subtitle_style.box_line_color" data-type="str"></div>
            </div>` : ""}

            ${hlActive ? `<div class="flow-color-field">
              <span class="flow-lbl-with-icon">${ICO.sparkles}<span>${esc(T("s4_highlight_color"))}</span></span>
              <div class="flow-colorrow">${["#FFE600", "#B061FF", "#00D26A", "#FF3B5C", "#38BDF8"].map((h) => `<button type="button" class="flow-swatch flow-swatch-lg${(st.highlight_color || "").toUpperCase() === h ? " is-active" : ""}" style="background:${h}" data-pick-path="subtitle_style.highlight_color" data-pick-value="${h}" data-pick-type="str" aria-label="${h}"></button>`).join("")}<input type="color" value="${esc(st.highlight_color || "#FFE600")}" data-path="subtitle_style.highlight_color" data-type="str"></div>
            </div>` : ""}

            <div class="flow-color-field">
              <span class="flow-lbl-with-icon">${ICO.border}<span>${esc(T("s4_outline_c"))}</span></span>
              <div class="flow-colorrow">${["#101010", "#000000", "#FFFFFF", "#4F46E5", "#B061FF"].map((h) => `<button type="button" class="flow-swatch flow-swatch-lg${(st.outline_color || "").toUpperCase() === h ? " is-active" : ""}" style="background:${h}" data-pick-path="subtitle_style.outline_color" data-pick-value="${h}" data-pick-type="str" aria-label="${h}"></button>`).join("")}<input type="color" value="${esc(st.outline_color || "#101010")}" data-path="subtitle_style.outline_color" data-type="str"></div>
            </div>
          </div>

          <div class="flow-sliders-grid">
            ${bm !== "none" ? `<label class="flow-field"><span>${esc(T("s4_opacity"))} <b class="flow-val">${st.box_opacity ?? 100}%</b></span><input type="range" min="0" max="100" step="1" value="${st.box_opacity ?? 100}" data-path="subtitle_style.box_opacity" data-type="num" data-unit="%"></label>
            <label class="flow-field"><span>${esc(T("s4_roundness"))} <b class="flow-val">${st.box_radius ?? 10}</b></span><input type="range" min="0" max="30" step="1" value="${st.box_radius ?? 10}" data-path="subtitle_style.box_radius" data-type="num"></label>
            <label class="flow-field"><span>${esc(T("s4_pad_x"))} <b class="flow-val">${st.box_padding_x ?? 10}</b></span><input type="range" min="0" max="40" step="1" value="${st.box_padding_x ?? 10}" data-path="subtitle_style.box_padding_x" data-type="num"></label>
            <label class="flow-field"><span>${esc(T("s4_pad_y"))} <b class="flow-val">${st.box_padding_y ?? 4}</b></span><input type="range" min="0" max="30" step="1" value="${st.box_padding_y ?? 4}" data-path="subtitle_style.box_padding_y" data-type="num"></label>` : ""}
            <label class="flow-field"><span><span class="flow-lbl-with-icon">${ICO.border}${esc(T("s4_outline_w"))}</span> <b class="flow-val">${st.outline_width ?? 0}</b></span><input type="range" min="0" max="12" step="1" value="${st.outline_width ?? 0}" data-path="subtitle_style.outline_width" data-type="num"></label>
            <label class="flow-field"><span><span class="flow-lbl-with-icon">${ICO.shadow}${esc(T("s4_shadow"))}</span> <b class="flow-val">${st.shadow_opacity ?? 65}%</b></span><input type="range" min="0" max="100" step="1" value="${st.shadow_opacity ?? 65}" data-path="subtitle_style.shadow_opacity" data-type="num" data-unit="%"></label>
          </div>
        </div>
      </div>`;
    }

    return `<div class="flow-tabs">
      <button type="button" class="${S.step4Mode === "style" ? "is-active" : ""}" data-action="step4-mode" data-mode="style">${ICONS.palette}<span>${esc(T("s4_mode_style"))}</span></button>
      <button type="button" class="${S.step4Mode === "texts" ? "is-active" : ""}" data-action="step4-mode" data-mode="texts">${ICONS.edit}<span>${esc(T("s4_mode_texts"))}</span></button>
    </div>${body}`;
  }

  function step4Style() {
    const entry = activeBg();
    const isErr = entry && (entry.trStatus === "error" || entry.tlStatus === "error");
    const quotaExhausted = Boolean(entry && entry.trQuotaExhausted);
    if (!entry || !entry.ready || !S.textsDoc) {
      return `<div class="flow-step flow-w-680">
        <div class="flow-q-head">
          <h1>${esc(T("s4_wait_title"))}</h1>
          <p class="flow-lead">${esc(T("s4_wait_sub"))}</p>
        </div>
        <div class="flow-panel">
          ${isErr
            ? `${quotaExhausted ? `<div class="flow-asr-exhausted-box"><p>${esc(T("asr_quota_exhausted_msg"))}</p><div class="flow-asr-error-actions"><button type="button" class="flow-btn flow-btn-primary" data-action="switch-asr-groq-retry">${esc(T("asr_switch_groq_btn"))}</button><button type="button" class="flow-btn flow-btn-ghost" data-action="retry-bg">${esc(T("s4_retry"))}</button></div></div>` : `<p class="flow-error">${esc(entry.tlError || entry.trError)}</p><button type="button" class="flow-btn flow-btn-primary" data-action="retry-bg">${esc(T("s4_retry"))}</button>`}`
            : `<div class="flow-job" data-bg-wait style="margin-top:0">
                <div class="flow-job-top"><span data-bg-wait-label>${esc(T("s4_wait_title"))}</span><b data-bg-wait-pct>0%</b></div>
                <div class="flow-progress"><i data-bg-wait-bar></i></div>
                <small data-bg-wait-meta></small>
              </div>`}
        </div>
      </div>`;
    }

    return `<div class="flow-step flow-w-1120">
      ${stepHead(4, "s4_title", "s4_sub")}
      <div class="flow-split">
        <div data-step-controls>${step4LeftColumnHtml()}</div>
        <div class="flow-split-r">${stageHtml()}</div>
      </div>
    </div>`;
  }

  /* ---------- Immutable Original Segment Snapshots + One-Way AR -> IT Controller (STRICTLY NEVER IT -> AR!) ---------- */
  function cloneWordTimings(words) {
    if (!Array.isArray(words)) return [];
    return words
      .filter((w) => w && typeof w === "object")
      .map((w) => ({ word: String(w.word ?? w.text ?? ""), start: Number(w.start) || 0, end: Number(w.end) || 0 }));
  }

  function originalsStorageKey(projectId, mediaId) {
    return `clipflow.seg.originals.${projectId || "default"}.${mediaId || "default"}`;
  }

  function seedOriginalSegmentSnapshots(segments, { projectId = null, mediaId = null } = {}) {
    if (!Array.isArray(segments) || !segments.length) return;
    const key = projectId && mediaId ? originalsStorageKey(projectId, mediaId) : null;
    let stored = {};
    if (key) {
      try {
        const raw = window.localStorage.getItem(key);
        if (raw) stored = JSON.parse(raw) || {};
      } catch { stored = {}; }
    }
    let dirty = false;
    for (const seg of segments) {
      if (!seg || !seg.id) continue;
      const saved = stored[seg.id];
      if (seg.originalAr === undefined) {
        seg.originalAr = saved && saved.originalAr !== undefined ? String(saved.originalAr) : String(seg.ar ?? "");
      }
      if (seg.originalIt === undefined) {
        seg.originalIt = saved && saved.originalIt !== undefined ? String(saved.originalIt) : String(seg.it ?? "");
      }
      if (!Array.isArray(seg.originalWords)) {
        seg.originalWords = saved && Array.isArray(saved.originalWords)
          ? cloneWordTimings(saved.originalWords)
          : cloneWordTimings(seg.words);
      }
      if (key && !saved) {
        stored[seg.id] = {
          originalAr: seg.originalAr,
          originalIt: seg.originalIt,
          originalWords: cloneWordTimings(seg.originalWords),
        };
        dirty = true;
      }
    }
    if (key && dirty) {
      try { window.localStorage.setItem(key, JSON.stringify(stored)); } catch { /* ignore storage quota */ }
    }
  }

  function createOneWayArToItController({
    translateSegment,
    onStateChange = null,
    onApplied = null,
    onReset = null,
  } = {}) {
    const states = new Map();

    function cloneWords(words) {
      if (!Array.isArray(words)) return [];
      return words
        .filter((w) => w && typeof w === "object")
        .map((w) => ({ word: String(w.word ?? w.text ?? ""), start: Number(w.start) || 0, end: Number(w.end) || 0 }));
    }

    function ensureOriginalSnapshot(seg) {
      if (!seg || !seg.id) return;
      if (seg.originalAr === undefined) seg.originalAr = String(seg.ar ?? "");
      if (seg.originalIt === undefined) seg.originalIt = String(seg.it ?? "");
      if (!Array.isArray(seg.originalWords)) seg.originalWords = cloneWords(seg.words);
    }

    function isSegmentModified(seg) {
      if (!seg || !seg.id) return false;
      ensureOriginalSnapshot(seg);
      return String(seg.ar ?? "") !== String(seg.originalAr ?? "")
        || String(seg.it ?? "") !== String(seg.originalIt ?? "");
    }

    function ensureState(seg) {
      const id = String(seg && seg.id || "");
      ensureOriginalSnapshot(seg);
      if (!states.has(id)) {
        states.set(id, {
          arRevision: 0,
          itManualRevision: 0,
          lastSyncedAr: String(seg && seg.ar || "").trim(),
          status: "idle", // "idle" | "loading" | "error"
          errorMsg: "",
        });
      }
      return states.get(id);
    }

    function getState(segId) {
      return states.get(String(segId || "")) || {
        arRevision: 0,
        itManualRevision: 0,
        lastSyncedAr: null,
        status: "idle",
        errorMsg: "",
      };
    }

    function reset(segments = null) {
      states.clear();
      if (Array.isArray(segments)) {
        for (const seg of segments) {
          if (seg && seg.id) ensureState(seg);
        }
      }
    }

    function noteSegmentEdit(seg, field, newValue) {
      if (!seg || !seg.id) return;
      const st = ensureState(seg);
      if (field === "ar") {
        // Seed lastSyncedAr BEFORE applying the first edit if it wasn't recorded yet
        if (st.lastSyncedAr === null) {
          st.lastSyncedAr = String(seg.ar || "").trim();
        }
        seg.ar = newValue;
        st.arRevision += 1;
        if (st.status === "error") {
          st.status = "idle";
          st.errorMsg = "";
          if (typeof onStateChange === "function") onStateChange(seg.id, { ...st });
        }
        return;
      }
      if (field === "it") {
        // STRICT ONE-WAY RULE: Editing Italian NEVER modifies Arabic and NEVER invokes translation!
        // Bump itManualRevision so any in-flight AR -> IT response is discarded instead of overwriting manual IT.
        seg.it = newValue;
        st.itManualRevision += 1;
        if (st.status === "loading" || st.status === "error") {
          st.status = "idle";
          st.errorMsg = "";
          if (typeof onStateChange === "function") onStateChange(seg.id, { ...st });
        }
      }
    }

    async function resetSegment(seg) {
      if (!seg || !seg.id) return { reset: false, unchanged: true };
      const st = ensureState(seg);
      if (!isSegmentModified(seg)) {
        return { reset: false, unchanged: true };
      }
      // Invalidate any in-flight AR -> IT re-translation request for this segment
      st.arRevision += 1;
      st.itManualRevision += 1;
      seg.ar = String(seg.originalAr ?? "");
      seg.it = String(seg.originalIt ?? "");
      seg.words = cloneWords(seg.originalWords);
      seg._baseWords = cloneWords(seg.originalWords);
      st.lastSyncedAr = String(seg.originalAr ?? "").trim();
      st.status = "idle";
      st.errorMsg = "";
      if (typeof onStateChange === "function") onStateChange(seg.id, { ...st });
      if (typeof onReset === "function") await onReset(seg);
      return { reset: true, ar: seg.ar, it: seg.it, words: seg.words };
    }

    async function retranslateSegment(seg, allSegments, { force = false } = {}) {
      if (!seg || !seg.id || typeof translateSegment !== "function") {
        return { applied: false, skipped: true };
      }
      const st = ensureState(seg);
      const currentAr = String(seg.ar || "").trim();
      if (!currentAr) {
        return { applied: false, skipped: true };
      }
      if (!force && st.lastSyncedAr === currentAr) {
        return { applied: false, skipped: true };
      }

      if (force) {
        st.arRevision += 1;
      }
      const reqArRev = st.arRevision;
      const reqItRev = st.itManualRevision;
      const list = Array.isArray(allSegments) ? allSegments : [];
      const idx = list.findIndex((x) => x && x.id === seg.id);
      const prevAr = idx > 0 ? String(list[idx - 1]?.ar || "").trim() : "";
      const nextAr = idx >= 0 && idx + 1 < list.length ? String(list[idx + 1]?.ar || "").trim() : "";

      st.status = "loading";
      st.errorMsg = "";
      if (typeof onStateChange === "function") onStateChange(seg.id, { ...st });

      try {
        const resp = await translateSegment({
          segId: seg.id,
          text: currentAr,
          prev_ar: prevAr,
          next_ar: nextAr,
        });
        // Race-condition protection: discard stale response if AR, manual IT, or Reset changed while in flight!
        if (st.arRevision !== reqArRev || st.itManualRevision !== reqItRev) {
          return { applied: false, stale: true };
        }
        const nextIt = String(resp && typeof resp === "object" ? (resp.it ?? "") : (resp ?? "")).trim();
        if (!nextIt) {
          throw new Error("Empty Italian translation.");
        }
        seg.it = nextIt;
        st.lastSyncedAr = currentAr;
        st.status = "idle";
        st.errorMsg = "";
        if (typeof onStateChange === "function") onStateChange(seg.id, { ...st });
        if (typeof onApplied === "function") await onApplied(seg, nextIt, resp);
        return { applied: true, it: nextIt };
      } catch (err) {
        if (st.arRevision !== reqArRev || st.itManualRevision !== reqItRev) {
          return { applied: false, stale: true };
        }
        st.status = "error";
        st.errorMsg = String(err?.message || err || "Error");
        if (typeof onStateChange === "function") onStateChange(seg.id, { ...st });
        return { applied: false, error: err };
      }
    }

    return {
      ensureState,
      ensureOriginalSnapshot,
      isSegmentModified,
      getState,
      reset,
      noteSegmentEdit,
      resetSegment,
      retranslateSegment,
    };
  }

  function syncSegmentItDom(segId, { updateValue = false, updateAr = false } = {}) {
    const id = String(segId || "");
    if (!id) return;
    const st = oneWayArToIt.getState(id);
    const seg = S.textsDoc && Array.isArray(S.textsDoc.segments)
      ? S.textsDoc.segments.find((x) => x.id === id)
      : null;
    const statusEl = document.querySelector(`[data-seg-it-status="${CSS.escape(id)}"]`);
    if (statusEl) {
      statusEl.classList.remove("is-err");
      if (st.status === "loading") {
        statusEl.hidden = false;
        statusEl.innerHTML = `${ICONS.loader}<span>${esc(T("seg_retranslating_it"))}</span>`;
      } else if (st.status === "error") {
        statusEl.hidden = false;
        statusEl.classList.add("is-err");
        statusEl.textContent = T("seg_retranslate_err");
      } else {
        statusEl.hidden = true;
        statusEl.textContent = "";
      }
    }
    const btn = document.querySelector(`[data-action="retranslate-seg-it"][data-seg-id="${CSS.escape(id)}"]`);
    if (btn) {
      btn.disabled = st.status === "loading";
      btn.classList.toggle("is-spinning", st.status === "loading");
    }
    const resetBtn = document.querySelector(`[data-action="reset-seg-original"][data-seg-id="${CSS.escape(id)}"]`);
    if (resetBtn && seg) {
      const mod = oneWayArToIt.isSegmentModified(seg);
      resetBtn.disabled = !mod;
      resetBtn.classList.toggle("is-modified", mod);
    }
    if (updateAr && seg) {
      const taAr = document.querySelector(`textarea[data-seg-id="${CSS.escape(id)}"][data-seg-field="ar"]`);
      if (taAr && taAr.value !== seg.ar) taAr.value = seg.ar;
    }
    const ta = document.querySelector(`textarea[data-seg-id="${CSS.escape(id)}"][data-seg-field="it"]`);
    if (ta) {
      ta.classList.toggle("is-retranslating", st.status === "loading");
      if (updateValue && seg && ta.value !== seg.it) {
        ta.value = seg.it;
      }
    }
  }

  const oneWayArToIt = createOneWayArToItController({
    async translateSegment({ text, prev_ar, next_ar }) {
      const resp = await webFetchJson("/api/translate-batch", {
        method: "POST",
        body: JSON.stringify({
          mode: "single_segment",
          text,
          prev_ar,
          next_ar,
          preferred_model: S.webPreferredModel,
        }),
      });
      if (resp && resp.provider && resp.model) {
        S.webPreferredModel = `${resp.provider}:${resp.model}`;
      }
      return resp;
    },
    onStateChange(segId) {
      syncSegmentItDom(segId, { updateValue: false });
    },
    async onApplied(seg) {
      syncSegmentItDom(seg.id, { updateValue: true });
      rebuildCanvasCues();
      await saveEditedTexts({ silent: true });
    },
    async onReset(seg) {
      syncSegmentItDom(seg.id, { updateValue: true, updateAr: true });
      rebuildCanvasCues();
      await saveEditedTexts({ silent: true });
      toast(T("seg_reset_done"), true);
    },
  });

  let oneWayDocKey = "";
  function ensureOneWayDocScope() {
    const key = `${S.projectId || ""}:${S.mediaId || ""}`;
    if (S.textsDoc && Array.isArray(S.textsDoc.segments)) {
      seedOriginalSegmentSnapshots(S.textsDoc.segments, { projectId: S.projectId, mediaId: S.mediaId });
    }
    if (key !== oneWayDocKey) {
      oneWayDocKey = key;
      oneWayArToIt.reset(S.textsDoc && Array.isArray(S.textsDoc.segments) ? S.textsDoc.segments : null);
    }
  }

  function triggerSingleSegmentArToIt(segId, { force = false } = {}) {
    if (!isWebMode() || !S.textsDoc || !Array.isArray(S.textsDoc.segments)) return;
    if (!S.settings || !S.settings.translate_enabled) return;
    ensureOneWayDocScope();
    const seg = S.textsDoc.segments.find((x) => x.id === segId);
    if (!seg) return;
    const pid = S.projectId;
    const mid = S.mediaId;
    oneWayArToIt.retranslateSegment(seg, S.textsDoc.segments, { force }).then((res) => {
      if (res && res.applied && (S.projectId !== pid || S.mediaId !== mid)) {
        // Ignore cross-project late callback
        return;
      }
    }).catch(() => {});
  }

  function countFindMatchesInSegments(segs, find, scope) {
    const needle = String(find || "");
    if (!needle || !Array.isArray(segs)) return 0;
    const escaped = needle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const re = new RegExp(escaped, "gi");
    const fields = scope === "ar" ? ["ar"] : scope === "it" ? ["it"] : ["ar", "it"];
    let total = 0;
    for (const s of segs) {
      if (!s) continue;
      for (const f of fields) {
        const m = String(s[f] || "").match(re);
        if (m) total += m.length;
      }
    }
    return total;
  }

  function renderSyncedTextEditor(showIt) {
    ensureOneWayDocScope();
    const segs = (S.textsDoc && S.textsDoc.segments) || [];
    for (const s of segs) oneWayArToIt.ensureState(s);
    const { lo, hi, isTrimmed } = trimWindow();
    const visible = isTrimmed ? segs.filter((s) => s.end >= lo - 0.5 && s.start <= hi + 0.5) : segs;
    const modCount = visible.filter((s) => oneWayArToIt.isSegmentModified(s)).length;
    const q = S.textSearch.trim().toLowerCase();
    const filtered = visible.filter((s) => {
      if (S.editorFilter === "modified" && !oneWayArToIt.isSegmentModified(s)) return false;
      if (!q) return true;
      return String(s.ar || "").toLowerCase().includes(q) || String(s.it || "").toLowerCase().includes(q);
    });
    const cur = stageVideo && Number.isFinite(stageVideo.currentTime) ? stageVideo.currentTime : -1;
    const saveCls = S.textSaveState === "saved" ? " is-saved" : S.textSaveState === "saving" ? " is-saving" : "";
    const saveLbl = S.textSaveState === "saving" ? T("s4_editor_saving") : S.textSaveState === "dirty" ? T("s4_editor_dirty") : T("s4_editor_saved");
    const frMatches = S.frOpen && S.frFind ? countFindMatchesInSegments(visible, S.frFind, S.frScope) : 0;

    const frBarHtml = S.frOpen
      ? `<div class="flow-ed-fr-panel">
          <div class="flow-ed-fr-inputs">
            <input type="text" dir="auto" data-fr-find value="${esc(S.frFind || "")}" placeholder="${esc(T("ed_fr_find_ph"))}">
            <input type="text" dir="auto" data-fr-replace value="${esc(S.frReplace || "")}" placeholder="${esc(T("ed_fr_replace_ph"))}">
          </div>
          <div class="flow-ed-fr-foot">
            <div class="flow-seg-ctl flow-seg-sm">
              ${[["both", T("ed_fr_scope_both")], ["ar", T("ed_fr_scope_ar")], ["it", T("ed_fr_scope_it")]].map(([k, lbl]) => `<button type="button" class="${S.frScope === k ? "is-active" : ""}" data-action="fr-scope" data-scope="${k}">${esc(lbl)}</button>`).join("")}
            </div>
            <div class="flow-ed-fr-go">
              ${S.frFind ? `<span class="flow-val-pill" data-fr-match-pill>${esc(T("ed_fr_matches", frMatches))}</span>` : ""}
              <button type="button" class="flow-btn flow-btn-primary flow-btn-sm" data-action="apply-fr" ${!S.frFind ? "disabled" : ""}>${ICONS.check}<span>${esc(T("ed_fr_btn"))}</span></button>
            </div>
          </div>
        </div>`
      : "";

    const cards = filtered.length
      ? filtered.map((seg, idx) => {
          const isCur = cur >= seg.start && cur <= seg.end;
          const isPlayingSeg = S.reviewSegId === seg.id;
          const isMod = oneWayArToIt.isSegmentModified(seg);
          const itState = oneWayArToIt.getState(seg.id);
          const itLoading = itState.status === "loading";
          const itErr = itState.status === "error";
          const itStatusHtml = itLoading
            ? `${ICONS.loader}<span>${esc(T("seg_retranslating_it"))}</span>`
            : itErr
              ? esc(T("seg_retranslate_err"))
              : "";
          return `<article class="flow-seg-card flow-ed-card notranslate${isCur ? " is-current" : ""}${isMod ? " is-modified" : ""}" translate="no" data-text-card="${esc(seg.id)}" data-seg-start="${seg.start}">
            <header class="flow-ed-card-head">
              <div class="flow-ed-head-left">
                <span class="flow-ed-idx">#${idx + 1}</span>
                <button type="button" class="flow-ts-pill" data-action="jump-seg" data-start="${seg.start}">${fmtClock(seg.start)} – ${fmtClock(seg.end)}</button>
                <button type="button" class="flow-mini-play${isPlayingSeg ? " is-playing" : ""}" data-action="play-seg" data-seg-id="${esc(seg.id)}" title="${esc(isPlayingSeg ? T("s4_stop_seg") : T("s4_play_seg"))}" aria-label="${esc(isPlayingSeg ? T("s4_stop_seg") : T("s4_play_seg"))}">${isPlayingSeg ? "⏹" : "▶"}</button>
              </div>
              <div class="flow-ed-head-right">
                <button type="button" class="flow-mini-reset${isMod ? " is-modified" : ""}" data-action="reset-seg-original" data-seg-id="${esc(seg.id)}" title="${esc(T("seg_reset_title"))}" aria-label="${esc(T("seg_reset_title"))}" ${isMod ? "" : "disabled"}>↺</button>
              </div>
            </header>
            <div class="flow-ed-blocks">
              <div class="flow-seg-field flow-ed-block is-ar">
                <div class="flow-seg-field-head">
                  <label><span class="flow-ed-lang-pill is-ar">AR</span><span>${esc(T("s4_lbl_ar"))}</span></label>
                </div>
                <textarea rows="2" dir="rtl" lang="ar" translate="no" class="flow-ar notranslate" data-seg-id="${esc(seg.id)}" data-seg-field="ar" data-seg-start="${seg.start}">${esc(seg.ar)}</textarea>
              </div>
              ${showIt ? `<div class="flow-seg-field flow-ed-block is-it">
                <div class="flow-seg-field-head">
                  <label><span class="flow-ed-lang-pill is-it">IT</span><span>${esc(T("s4_lbl_it"))}</span></label>
                  <div class="flow-seg-it-tools">
                    <span class="flow-seg-it-status${itErr ? " is-err" : ""}" data-seg-it-status="${esc(seg.id)}" ${itLoading || itErr ? "" : "hidden"}>${itStatusHtml}</span>
                    ${isWebMode() ? `<button type="button" class="flow-mini-retranslate${itLoading ? " is-spinning" : ""}" data-action="retranslate-seg-it" data-seg-id="${esc(seg.id)}" title="${esc(T("seg_retranslate_it_title"))}" aria-label="${esc(T("seg_retranslate_it_title"))}" ${itLoading ? "disabled" : ""}>↻</button>` : ""}
                  </div>
                </div>
                <textarea rows="2" dir="ltr" lang="it" translate="no" class="flow-it notranslate${itLoading ? " is-retranslating" : ""}" data-seg-id="${esc(seg.id)}" data-seg-field="it" data-seg-start="${seg.start}">${esc(seg.it)}</textarea>
              </div>` : ""}
            </div>
          </article>`;
        }).join("")
      : `<div class="flow-panel flow-ed-empty"><p class="flow-muted" style="margin:0">${esc(T("s4_editor_empty"))}</p></div>`;

    return `<div class="flow-editor-panel flow-ed-studio">
      <div class="flow-ed-toolbar">
        <div class="flow-ed-toolbar-top">
          <div class="flow-search-wrap flow-ed-search">${ICONS.search}<input type="search" data-text-search placeholder="${esc(T("s4_editor_search"))}" value="${esc(S.textSearch)}"></div>
          <button type="button" class="flow-btn flow-btn-ghost flow-btn-sm${S.frOpen ? " is-active" : ""}" data-action="toggle-fr">${ICONS.edit}<span>${esc(T("ed_fr_toggle"))}</span></button>
          <button type="button" class="flow-btn flow-btn-primary flow-btn-sm" data-action="save-texts">${ICONS.save}<span>${esc(T("btn_save"))}</span></button>
        </div>
        <div class="flow-ed-toolbar-meta">
          <div class="flow-ed-chips">
            <span class="flow-ed-count" data-ed-count>${esc(T("ed_count_segs", filtered.length, visible.length))}</span>
            ${modCount > 0 ? `<span class="flow-ed-mod-pill">${esc(T("ed_mod_count", modCount))}</span>` : ""}
            <span class="flow-save-state${saveCls}" data-save-state>${esc(saveLbl)}</span>
          </div>
          <div class="flow-seg-ctl flow-seg-sm">
            <button type="button" class="${S.editorFilter !== "modified" ? "is-active" : ""}" data-action="editor-filter" data-filter="all">${esc(T("ed_filter_all"))}</button>
            <button type="button" class="${S.editorFilter === "modified" ? "is-active" : ""}" data-action="editor-filter" data-filter="modified">${esc(T("ed_filter_mod"))}${modCount > 0 ? ` (${modCount})` : ""}</button>
          </div>
        </div>
        ${frBarHtml}
      </div>
      <p class="flow-muted flow-lbl-with-icon flow-ed-tip">${ICONS.headphones}<span>${esc(T("s4_jump_hint"))}</span></p>
      <div class="flow-editor-list" data-editor-list>${cards}</div>
    </div>`;
  }

  function updateTextSaveBadge() {
    const el = document.querySelector("[data-save-state]");
    if (!el) return;
    el.classList.remove("is-saved", "is-saving");
    if (S.textSaveState === "saving") { el.classList.add("is-saving"); el.textContent = T("s4_editor_saving"); }
    else if (S.textSaveState === "dirty") { el.textContent = T("s4_editor_dirty"); }
    else { el.classList.add("is-saved"); el.textContent = T("s4_editor_saved"); }
  }

  function scheduleTextAutosave() {
    S.textSaveState = "dirty";
    updateTextSaveBadge();
    window.clearTimeout(textSaveTimer);
    textSaveTimer = window.setTimeout(() => {
      saveEditedTexts({ silent: true });
    }, 900);
  }

  function filterTextCardsInPlace() {
    const q = S.textSearch.trim().toLowerCase();
    let visCount = 0;
    let totalCount = 0;
    document.querySelectorAll("[data-text-card]").forEach((card) => {
      const id = card.dataset.textCard;
      const seg = S.textsDoc && S.textsDoc.segments.find((s) => s.id === id);
      if (!seg) return;
      totalCount += 1;
      const modOk = S.editorFilter !== "modified" || oneWayArToIt.isSegmentModified(seg);
      const hit = modOk && (!q || String(seg.ar || "").toLowerCase().includes(q) || String(seg.it || "").toLowerCase().includes(q));
      card.hidden = !hit;
      if (hit) visCount += 1;
    });
    const cnt = document.querySelector("[data-ed-count]");
    if (cnt && totalCount > 0) cnt.textContent = T("ed_count_segs", visCount, totalCount);
  }

  async function uploadFontFile(file) {
    const status = document.querySelector("[data-font-status]");
    try {
      if (isWebMode() && FSStore()) {
        const saved = await FSStore().saveFont(file);
        const family = inferFontFamilyFromFilename(saved.filename || file.name);
        await loadFontsList();
        S.settings.subtitle_style.font_family = family;
        await ensureFontFaceLoaded(family);
        saveSettings(); patchStepControls();
        toast(T("toast_font_added", family), true);
        return;
      }
      const fd = new FormData(); fd.append("file", file);
      const out = await uploadWithProgress("/api/fonts", fd, ({ pct, loaded, total }) => {
        if (status) status.textContent = `${pct}% (${fmtMB(loaded)} / ${fmtMB(total)})`;
      });
      await loadFontsList();
      S.settings.subtitle_style.font_family = out.family;
      await ensureFontFaceLoaded(out.family);
      saveSettings(); patchStepControls();
      toast(T("toast_font_added", out.family), true);
    } catch (err) {
      if (status) status.textContent = "";
      toast(err.message);
    }
  }

  async function saveEditedTexts({ silent = false } = {}) {
    if (!S.textsDoc || !S.projectId || !S.mediaId) return;
    window.clearTimeout(textSaveTimer);
    const pid = S.projectId;
    const mid = S.mediaId;
    const run = async () => {
      S.textSaveState = "saving";
      updateTextSaveBadge();
      try {
        if (isWebMode() && FSStore()) {
          S.textsDoc.updated_at = new Date().toISOString();
          const cleanDoc = {
            ...S.textsDoc,
            segments: (S.textsDoc.segments || []).map((seg) => {
              const { _baseWords, ...rest } = seg;
              return rest;
            }),
          };
          await FSStore().writeJson(pid, `_dati_app/transcripts/${mid}/translated.json`, cleanDoc);
          await writeWebReadableTextExports(pid, cleanDoc);
          if (S.projectId === pid && S.mediaId === mid) {
            S.textSaveState = "saved";
            rebuildCanvasCues();
            updateTextSaveBadge();
          }
          if (!silent) toast(T("toast_saved"), true);
          return;
        }
        const doc = S.textsDoc;
        const md = doc.metadata || { title: S.project?.name || "Video", description: "Video", tags: ["video"] };
        const segmentsPayload = doc.segments.map((s) => ({
          id: s.id,
          it: String(s.it || s.ar || "-").trim() || "-",
          ar: String(s.ar || s.it || "-").trim() || "-",
        }));
        await api(`/api/projects/${pid}/source-media/${mid}/translation`, {
          method: "PUT",
          body: JSON.stringify({
            segments: segmentsPayload,
            metadata: { title: md.title, description: md.description, tags: md.tags },
          }),
        });
        const approved = await approveAllGroups(pid, mid);
        if (S.projectId === pid && S.mediaId === mid) {
          S.textsDoc = approved;
          S.textSaveState = "saved";
          rebuildCanvasCues();
          updateTextSaveBadge();
        }
        if (!silent) toast(T("toast_saved"), true);
      } catch (err) {
        S.textSaveState = "dirty";
        updateTextSaveBadge();
        toast(err.message);
      }
    };
    textSaveInFlight = textSaveInFlight.then(run, run);
    return textSaveInFlight;
  }

  /* --- Step 5: Top Hook Title (Persistent Stage, Patch-only Left Controls) --- */
  function step5LeftColumnHtml() {
    const t = S.settings.title_overlay;
    const sample = esc((t.text || (S.lang === "ar" ? "اسمع هذه الكلمات…" : S.lang === "en" ? "Listen to these words…" : "Senti queste parole…")).slice(0, 26));
    const titleSz = Math.min(130, Math.max(28, Math.round(Number(t.title_font_size) || DEFAULT_TITLE.title_font_size)));
    let details = "";
    if (t.enabled) {
      const durs = [["3", `3 ${T("sec_short")}`], ["5", `5 ${T("sec_short")}`], ["8", `8 ${T("sec_short")}`], ["null", T("s5_dur_all")]].map(([v, l]) => `<button type="button" class="flow-pill${String(t.duration_seconds) === v ? " is-active" : ""}" data-pick-path="title_overlay.duration_seconds" data-pick-value="${v}" data-pick-type="nullnum">${esc(l)}</button>`).join("");
      details = `<div class="flow-panel">
        <label class="flow-field"><span>${esc(T("s5_input_label"))}</span><input type="text" dir="auto" maxlength="160" placeholder="${esc(T("s5_input_ph"))}" value="${esc(t.text)}" data-path="title_overlay.text" data-type="str"></label>
        <div class="flow-field"><span>${esc(T("s5_format_label"))}</span>
          <div class="flow-presets">${TITLE_PRESETS.map((k) => `<button type="button" class="flow-preset${t.preset === k ? " is-active" : ""}" data-pick-path="title_overlay.preset" data-pick-value="${k}" data-pick-type="str"><div class="flow-tp tp-${k}"><span>${sample}</span></div><strong>${esc(T(`tp_${k}`))}</strong></button>`).join("")}</div>
        </div>
        <label class="flow-field">
          <span class="flow-lbl-with-icon" style="justify-content:space-between;width:100%"><span class="flow-lbl-with-icon">${ICONS.heading}<span>${esc(T("s4_title_size_label"))}</span></span><b class="flow-val-pill" data-title-size-val>${titleSz}px</b></span>
          <div class="flow-stepper-row" dir="ltr">
            <button type="button" class="flow-step-btn" data-action="title-size-step" data-delta="-4" aria-label="-4px">${ICONS.minus}</button>
            <input type="range" min="28" max="130" step="1" value="${titleSz}" data-path="title_overlay.title_font_size" data-type="num" data-unit="px">
            <button type="button" class="flow-step-btn" data-action="title-size-step" data-delta="4" aria-label="+4px">${ICONS.plus}</button>
          </div>
        </label>
        <div class="flow-field"><span>${esc(T("s5_dur_label"))}</span>
          <div class="flow-pills">${durs}<input class="flow-mini" type="number" min="0.5" max="600" step="0.5" data-path="title_overlay.duration_seconds" data-type="nullnum" value="${t.duration_seconds ?? ""}" placeholder="${esc(T("sec_short"))}"></div>
        </div>
        <label class="flow-field"><span>${esc(T("s5_top_margin"))} <b class="flow-val-pill">${t.top_margin_percent}%</b></span><input type="range" min="5" max="35" step="1" value="${t.top_margin_percent}" data-path="title_overlay.top_margin_percent" data-type="num" data-unit="%"></label>
      </div>`;
    }
    return `<div class="flow-step">
      <div class="flow-opts flow-opts-2">
        <button type="button" class="flow-opt${!t.enabled ? " is-active" : ""}" data-pick-path="title_overlay.enabled" data-pick-value="false" data-pick-type="bool">
          ${iconBadge("headingOff", { indigo: false })}<strong>${esc(T("s5_no"))}</strong><small>${esc(T("s5_no_sub"))}</small>
        </button>
        <button type="button" class="flow-opt${t.enabled ? " is-active" : ""}" data-pick-path="title_overlay.enabled" data-pick-value="true" data-pick-type="bool">
          ${iconBadge("heading")}<strong>${esc(T("s5_yes"))}</strong><small>${esc(T("s5_yes_sub"))}</small>
        </button>
      </div>
      ${details}
    </div>`;
  }

  function step5Title() {
    return `<div class="flow-step flow-w-1120">
      ${stepHead(5, "s5_title", "s5_sub")}
      <div class="flow-split">
        <div data-step-controls>${step5LeftColumnHtml()}</div>
        <div class="flow-split-r">${stageHtml()}</div>
      </div>
    </div>`;
  }

  /* --- Step 6: Persistent Free-Draggable Logo / Watermark --- */
  function step6LogoLeftColumnHtml() {
    const lg = S.settings.logo_overlay || DEFAULT_LOGO;
    const hasSaved = Boolean(S.savedLogo && S.savedLogo.dataUrl);
    const isVertical = S.settings.aspect_ratio !== "16:9";
    const resolvedPos = Compositor() && typeof Compositor().resolveLogoNormalizedPos === "function"
      ? Compositor().resolveLogoNormalizedPos(lg)
      : { xPct: 0.95, yPct: 0.04 };
    const bottomCornerWarn = Boolean(
      lg.enabled
      && hasSaved
      && isVertical
      && (lg.position === "bottom_left" || lg.position === "bottom_right" || (lg.y_pct != null && Number(lg.y_pct) >= 0.78)),
    );

    let details = "";
    if (lg.enabled) {
      const uploadBlock = hasSaved
        ? `<div class="flow-logo-saved-card">
            <div class="flow-logo-thumb-box"><img src="${esc(S.savedLogo.dataUrl)}" alt="Logo"></div>
            <div class="flow-logo-saved-meta">
              <span class="flow-badge-ready">${ICONS.checkCircle}<span>${esc(T("s6_logo_saved_badge"))}</span></span>
              <strong>${esc(S.savedLogo.name || "logo.png")}</strong>
              ${S.savedLogo.width && S.savedLogo.height ? `<small>${S.savedLogo.width} × ${S.savedLogo.height} px</small>` : ""}
            </div>
            <div class="flow-logo-saved-actions">
              <button type="button" class="flow-btn flow-btn-ghost flow-btn-sm" data-action="choose-logo">${ICONS.upload}<span>${esc(T("s6_logo_change"))}</span></button>
              <button type="button" class="flow-btn flow-btn-danger flow-btn-sm" data-action="remove-logo">${ICONS.trash}<span>${esc(T("s6_logo_remove"))}</span></button>
            </div>
          </div>`
        : `<button type="button" class="flow-drop flow-logo-drop" data-action="choose-logo">
            ${iconBadge("image")}
            <strong>${esc(T("s6_logo_upload_title"))}</strong>
            <small>${esc(T("s6_logo_upload_sub"))}</small>
            <span class="flow-btn flow-btn-primary flow-btn-sm" style="margin-top:6px">${ICONS.upload}<span>${esc(T("s6_logo_upload_btn"))}</span></span>
          </button>`;

      const corners = [
        ["top_left", T("s6_logo_pos_tl")],
        ["top_right", T("s6_logo_pos_tr")],
        ["bottom_left", T("s6_logo_pos_bl")],
        ["bottom_right", T("s6_logo_pos_br")],
      ];
      const coordsBadge = `X ${Math.round(resolvedPos.xPct * 100)}% · Y ${Math.round(resolvedPos.yPct * 100)}%`;

      details = `<div class="flow-panel">
        ${uploadBlock}
        <input type="file" data-file-logo accept=".png,.webp,.svg,.jpg,.jpeg,image/png,image/webp,image/svg+xml,image/jpeg" hidden>
      </div>
      <div class="flow-panel">
        ${hasSaved ? `<div class="flow-logo-drag-hint">
          ${ICONS.moveHorizontal}
          <span>${esc(T("s6_logo_drag_hint"))}</span>
          <b class="flow-val-pill" data-logo-coords-pill>${esc(coordsBadge)}</b>
        </div>` : ""}
        <div class="flow-field">
          <span class="flow-lbl-with-icon">${ICONS.image}<span>${esc(T("s6_logo_pos_label"))}</span></span>
          <div class="flow-logo-pos-grid">
            ${corners.map(([pos, lbl]) => `<button type="button" class="flow-logo-pos-btn${lg.position === pos ? " is-active" : ""}" data-pick-path="logo_overlay.position" data-pick-value="${pos}" data-pick-type="str">
              <span class="flow-logo-mini-frame pos-${pos}"><i></i></span>
              <span>${esc(lbl)}</span>
            </button>`).join("")}
          </div>
          ${bottomCornerWarn ? `<div class="flow-logo-safe-warn">${ICONS.alertCircle}<span>${esc(T("s6_logo_safezone_warn"))}</span></div>` : ""}
        </div>

        <label class="flow-field">
          <span class="flow-music-vol-head"><span>${esc(T("s6_logo_size_label"))}</span><b class="flow-val-pill">${lg.size_percent}%</b></span>
          <input type="range" dir="ltr" min="6" max="32" step="1" value="${lg.size_percent}" data-path="logo_overlay.size_percent" data-type="num" data-unit="%">
        </label>

        <div class="flow-sliders-grid">
          <label class="flow-field" style="margin:0">
            <span class="flow-music-vol-head"><span>${esc(T("s6_logo_opacity_label"))}</span><b class="flow-val-pill">${lg.opacity}%</b></span>
            <input type="range" dir="ltr" min="20" max="100" step="5" value="${lg.opacity}" data-path="logo_overlay.opacity" data-type="num" data-unit="%">
          </label>
          <label class="flow-field" style="margin:0">
            <span class="flow-music-vol-head"><span>${esc(T("s6_logo_margin_label"))}</span><b class="flow-val-pill">${lg.margin_percent}%</b></span>
            <input type="range" dir="ltr" min="2" max="10" step="1" value="${lg.margin_percent}" data-path="logo_overlay.margin_percent" data-type="num" data-unit="%">
          </label>
        </div>
      </div>`;
    }

    return `<div class="flow-flat-stack">
      <div class="flow-opts flow-opts-2">
        <button type="button" class="flow-opt${!lg.enabled ? " is-active" : ""}" data-pick-path="logo_overlay.enabled" data-pick-value="false" data-pick-type="bool">
          ${iconBadge("x", { indigo: false })}<strong>${esc(T("s6_logo_no"))}</strong><small>${esc(T("s6_logo_no_sub"))}</small>
        </button>
        <button type="button" class="flow-opt${lg.enabled ? " is-active" : ""}" data-pick-path="logo_overlay.enabled" data-pick-value="true" data-pick-type="bool">
          ${iconBadge("image")}<strong>${esc(T("s6_logo_yes"))}</strong><small>${esc(T("s6_logo_yes_sub"))}</small>
        </button>
      </div>
      ${details}
    </div>`;
  }

  function step6Logo() {
    return `<div class="flow-step flow-w-1120">
      ${stepHead(6, "s6_logo_title", "s6_logo_sub")}
      <div class="flow-split">
        <div class="flow-split-l" data-step-controls>${step6LogoLeftColumnHtml()}</div>
        <div class="flow-split-r">${stageHtml()}</div>
      </div>
    </div>`;
  }

  async function handleLogoFileUpload(file) {
    if (!file) return;
    const validRe = /\.(png|webp|svg|jpe?g)$/i;
    const okType = String(file.type || "").startsWith("image/") || validRe.test(file.name || "");
    if (!okType || file.size <= 0 || file.size > 5 * 1024 * 1024) {
      toast(T("toast_logo_invalid"));
      return;
    }
    try {
      const dataUrl = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result || ""));
        reader.onerror = () => reject(new Error(T("toast_logo_invalid")));
        reader.readAsDataURL(file);
      });
      const img = await decodeLogoDataUrlToImage(dataUrl);
      if (!img || !(img.naturalWidth || img.width)) {
        toast(T("toast_logo_invalid"));
        return;
      }
      let finalDataUrl = dataUrl;
      let w = img.naturalWidth || img.width;
      let h = img.naturalHeight || img.height;
      const maxDim = 900;
      if (w > maxDim || h > maxDim || file.type === "image/svg+xml" || /\.svg$/i.test(file.name || "")) {
        const scale = Math.min(1, maxDim / Math.max(w, h));
        const tw = Math.max(64, Math.round(w * scale));
        const th = Math.max(64, Math.round(h * scale));
        const c = document.createElement("canvas");
        c.width = tw;
        c.height = th;
        const cctx = c.getContext("2d");
        if (cctx) {
          cctx.drawImage(img, 0, 0, tw, th);
          finalDataUrl = c.toDataURL("image/png");
          w = tw;
          h = th;
        }
      }
      const curLg = S.settings?.logo_overlay || DEFAULT_LOGO;
      const saved = await persistentLogoStore.save({
        dataUrl: finalDataUrl,
        name: file.name || "logo.png",
        mimeType: "image/png",
        width: w,
        height: h,
        position: curLg.position || DEFAULT_LOGO.position,
        xPct: curLg.x_pct ?? null,
        yPct: curLg.y_pct ?? null,
        sizePercent: curLg.size_percent || DEFAULT_LOGO.size_percent,
        opacity: curLg.opacity || DEFAULT_LOGO.opacity,
        marginPercent: curLg.margin_percent || DEFAULT_LOGO.margin_percent,
        updatedAt: new Date().toISOString(),
      });
      S.savedLogo = saved;
      S.logoImage = await decodeLogoDataUrlToImage(saved.dataUrl);
      if (S.settings && S.settings.logo_overlay) {
        S.settings.logo_overlay.enabled = true;
        saveSettings();
      }
      patchStepControls();
      CanvasLoop.markDirty();
      toast(T("toast_logo_saved"), true);
    } catch {
      toast(T("toast_logo_invalid"));
    }
  }

  async function removeSavedLogo() {
    await persistentLogoStore.remove().catch(() => {});
    S.savedLogo = null;
    S.logoImage = null;
    if (S.settings && S.settings.logo_overlay) {
      S.settings.logo_overlay.enabled = false;
      saveSettings();
    }
    patchStepControls();
    CanvasLoop.markDirty();
    toast(T("toast_logo_removed"));
  }

  /* --- Step 7: Background Music (22 CC0/PD Presets in Clean Fixed Manifest Order + Never Automatic + Live Sync Preview) --- */
  function step7MusicLeftColumnHtml() {
    const m = S.settings.background_music;
    const volPct = gainToMusicPercent(m.music_volume);
    const hasActiveMusic = Boolean(m.enabled && m.track_id && m.user_selected === true);
    const moodLabel = (mood) => {
      const k = `s6_mood_${mood || "piano"}`;
      return I18N[S.lang]?.[k] ? T(k) : T("s6_mood_piano");
    };

    const presets = Array.isArray(S.presetTracks) ? S.presetTracks : [];
    const q = (S.musicSearch || "").trim().toLowerCase();
    let visiblePresets = 0;

    const presetCardsHtml = presets.length
      ? `<div class="flow-music-list-scroll" data-music-preset-list>
          <div class="flow-music-grid">${presets.map((tr) => {
            const isSel = hasActiveMusic && m.track_id === tr.id;
            const isPlay = S.playingTrack === tr.id;
            const moodText = moodLabel(tr.mood);
            const titleText = getPresetTrackTitle(tr);
            const haystack = [
              tr.id,
              titleText,
              tr.title?.ar || "",
              tr.title?.it || "",
              tr.title?.en || "",
              moodText,
              tr.mood || "",
              tr.composer || "",
            ].join(" ").toLowerCase();
            const hiddenAttr = q && !haystack.includes(q) ? " hidden" : "";
            if (!hiddenAttr) visiblePresets += 1;
            return `<div class="flow-music-card${isSel ? " is-active" : ""}" data-music-preset-card data-music-haystack="${esc(haystack)}"${hiddenAttr}>
              <button type="button" class="flow-music-play${isPlay ? " is-playing" : ""}" data-action="play-track" data-id="${esc(tr.id)}" title="${esc(isPlay ? T("s6_pause_btn") : T("s6_preview_btn"))}" aria-label="${esc(isPlay ? T("s6_pause_btn") : T("s6_preview_btn"))}">${isPlay ? "⏸" : "▶"}</button>
              <button type="button" class="flow-music-select" data-action="select-music-track" data-id="${esc(tr.id)}">
                <strong>${esc(titleText)}</strong>
                <span class="flow-music-sub">
                  <span>${fmtDuration(tr.duration_seconds)}</span>
                  <span class="flow-music-tag">${esc(moodText)}</span>
                  <span class="flow-music-tag is-cc0">${esc(T("s6_badge_cc0"))}</span>
                </span>
              </button>
            </div>`;
          }).join("")}</div>
          <p class="flow-muted flow-music-empty" data-music-no-match${visiblePresets > 0 ? " hidden" : ""}>${esc(T("s6_no_match"))}</p>
        </div>`
      : `<p class="flow-muted">${esc(T("boot_loading"))}</p>`;

    const customListHtml = S.tracks.length
      ? `<div class="flow-music-grid" style="margin-top:10px">${S.tracks.map((tr) => {
          const isSel = hasActiveMusic && String(m.track_id) === String(tr.id);
          const isPlay = S.playingTrack === String(tr.id);
          return `<div class="flow-music-card${isSel ? " is-active" : ""}">
            <button type="button" class="flow-music-play${isPlay ? " is-playing" : ""}" data-action="play-track" data-id="${esc(tr.id)}" title="${esc(isPlay ? T("s6_pause_btn") : T("s6_preview_btn"))}" aria-label="${esc(isPlay ? T("s6_pause_btn") : T("s6_preview_btn"))}">${isPlay ? "⏸" : "▶"}</button>
            <button type="button" class="flow-music-select" data-action="select-music-track" data-id="${esc(tr.id)}">
              <strong>${esc(String(tr.original_name || tr.filename).replace(/\.[^.]+$/, ""))}</strong>
              <span class="flow-music-sub"><span>${fmtDuration(tr.duration_seconds)}</span></span>
            </button>
          </div>`;
        }).join("")}</div>`
      : "";

    const activeTrack = hasActiveMusic ? findTrackById(m.track_id) : null;
    const isCustomServerTrack = Boolean(activeTrack && !activeTrack.isPreset && runtimeFeatures().server_render);

    return `<div class="flow-flat-stack">
      <!-- Option: No Music (always pinned first) -->
      <button type="button" class="flow-music-none-card${!hasActiveMusic ? " is-active" : ""}" data-action="select-music-none">
        <div class="flow-music-none-left">
          ${iconBadge("volumeX", { indigo: false })}
          <div>
            <strong>${esc(T("s6_none_opt"))}</strong>
            <small>${esc(T("s6_no"))}</small>
          </div>
        </div>
        ${!hasActiveMusic ? `<span class="flow-badge-instant">✓</span>` : ""}
      </button>

      <!-- Calibrated Fluent Volume Slider (Default 8%, Range 0%–35%) -->
      <div class="flow-panel flow-music-vol-panel">
        <div class="flow-field" style="margin:0">
          <div class="flow-music-vol-head">
            <span>${ICONS.music} ${esc(T("s6_vol_label"))}</span>
            <b class="flow-val-pill" data-music-vol-val>${volPct}%</b>
          </div>
          <input type="range" dir="ltr" min="${MUSIC_MIN_VOLUME_PCT}" max="${MUSIC_MAX_VOLUME_PCT}" step="1" value="${volPct}" data-music-vol-slider aria-label="${esc(T("s6_vol_label"))}">
          <div class="flow-music-vol-scale"><span>0%</span><span>8%</span><span>20%</span><span>35%</span></div>
        </div>
        <p class="flow-muted" style="margin:4px 0 0;font-size:12.5px">${esc(T("s6_vol_hint"))}</p>
        <p class="flow-muted" style="margin:0;font-size:12.5px">${esc(T("s6_sync_hint"))}</p>
        ${isCustomServerTrack ? `<div style="margin-top:6px"><button type="button" class="flow-btn flow-btn-ghost flow-btn-sm" data-action="mix-preview" ${!S.busy ? "" : "disabled"}>${esc(T("s6_test_mix"))}</button></div>` : ""}
        ${S.mixUrl ? `<audio controls class="flow-audio" src="${esc(S.mixUrl)}"></audio>` : ""}
      </div>

      <!-- Built-In CC0 / Public Domain Presets (Fixed Clean Order from manifest.json) -->
      <div class="flow-panel">
        <div class="flow-section-head">
          <h3 class="flow-lbl-with-icon">${ICONS.music}<span>${esc(T("s6_presets_title"))}</span></h3>
          ${presets.length ? `<span class="flow-val-pill">${presets.length}</span>` : ""}
        </div>
        <div class="flow-music-toolbar">
          <div class="flow-music-search-wrap">
            ${ICONS.search}
            <input type="search" class="flow-music-search" data-music-search value="${esc(S.musicSearch || "")}" placeholder="${esc(T("s6_search_ph"))}" aria-label="${esc(T("s6_search_ph"))}">
          </div>
        </div>
        ${presetCardsHtml}
      </div>

      <!-- Optional Local Custom Audio Upload -->
      <div class="flow-panel">
        <div class="flow-section-head">
          <h3>${esc(T("s6_custom_title"))}</h3>
        </div>
        <div class="flow-btn-row" style="margin-top:0">
          <button type="button" class="flow-btn flow-btn-ghost flow-btn-sm" data-action="choose-music">${esc(T("s6_upload"))}</button>
          <input type="file" data-file-music accept=".mp3,.wav,.m4a,.aac,.ogg,audio/*" hidden>
        </div>
        ${customListHtml}
        ${runtimeFeatures().youtube ? `<p class="flow-muted" style="margin:10px 0 0;font-size:12.5px">${esc(T("s6_yt_tip"))}</p>` : ""}
        <div class="flow-job" data-music-upload hidden>
          <div class="flow-job-top"><span data-music-upload-label></span><b data-music-upload-pct>0%</b></div>
          <div class="flow-progress"><i data-music-upload-bar></i></div>
        </div>
      </div>
    </div>`;
  }

  function filterMusicCardsInPlace() {
    const q = (S.musicSearch || "").trim().toLowerCase();
    let visible = 0;
    document.querySelectorAll("[data-music-preset-card]").forEach((card) => {
      const hay = String(card.dataset.musicHaystack || "");
      const show = !q || hay.includes(q);
      card.hidden = !show;
      if (show) visible += 1;
    });
    const emptyEl = document.querySelector("[data-music-no-match]");
    if (emptyEl) emptyEl.hidden = visible > 0;
  }

  function step7Music() {
    return `<div class="flow-step flow-w-1120">
      ${stepHead(7, "s6_title", "s6_sub")}
      <div class="flow-split">
        <div class="flow-split-l" data-step-controls>${step7MusicLeftColumnHtml()}</div>
        <div class="flow-split-r">${stageHtml()}</div>
      </div>
    </div>`;
  }

  async function togglePlayTrack(id) {
    const tr = findTrackById(id);
    if (!tr) return;
    const volPct = gainToMusicPercent(S.settings?.background_music?.music_volume);
    await exclusiveMusicPreview.toggleTrack(tr, {
      resolveUrl: resolveTrackPlaybackUrl,
      volumePercent: volPct,
    });
  }
  musicPreviewAudio.addEventListener("ended", () => {
    exclusiveMusicPreview.stopPreview({ notify: true });
  });

  async function uploadMusicFile(file) {
    const box = document.querySelector("[data-music-upload]");
    try {
      if (isWebMode() && FSStore()) {
        const dur = await probeLocalAudioDuration(file);
        const saved = await FSStore().saveMusic(file);
        await loadTracks();
        const found = S.tracks.find((t) => t.id === saved.id);
        if (found && dur) found.duration_seconds = dur;
        await stageMusicSync.selectTrackAndPlay(saved.id);
        saveSettings();
        patchStepControls();
        toast(T("toast_music_ready"), true);
        return;
      }
      const fd = new FormData(); fd.append("file", file);
      if (box) box.hidden = false;
      const track = await uploadWithProgress("/api/music", fd, ({ pct, loaded, total }) => {
        if (!box) return;
        box.querySelector("[data-music-upload-label]").textContent = `${fmtMB(loaded)} / ${fmtMB(total)}`;
        box.querySelector("[data-music-upload-pct]").textContent = `${pct}%`;
        box.querySelector("[data-music-upload-bar]").style.width = `${pct}%`;
      });
      await loadTracks();
      await stageMusicSync.selectTrackAndPlay(track.id);
      saveSettings();
      patchStepControls();
      toast(T("toast_music_ready"), true);
    } catch (err) {
      if (box) box.hidden = true;
      toast(err.message);
    }
  }
  async function generateMixPreview() {
    const m = S.settings.background_music;
    if (!m.track_id) return;
    S.busy = "mix"; renderSurvey();
    try {
      const { lo } = trimWindow();
      const blob = await apiBlob(`/api/projects/${S.projectId}/renders/music-preview`, {
        source_media_id: S.mediaId, start_seconds: lo, duration_seconds: 12, background_music: m,
      });
      if (S.mixUrl) URL.revokeObjectURL(S.mixUrl);
      S.mixUrl = URL.createObjectURL(blob);
    } catch (err) { toast(err.message); }
    S.busy = null; renderSurvey();
  }

  /* --- Step 8: Redesigned Project Summary & High-Quality Export --- */
  function estimateClipSizeMb(qualityPreset) {
    const { lo, hi } = trimWindow();
    const clipDur = Math.max(0.5, hi - lo);
    const bytes = BrowserRenderer() && typeof BrowserRenderer().estimateRenderSizeBytes === "function"
      ? BrowserRenderer().estimateRenderSizeBytes(clipDur, qualityPreset || "high")
      : Math.round((clipDur * 16_192_000) / 8);
    return Math.max(0.5, bytes / 1048576).toFixed(bytes >= 10 * 1048576 ? 0 : 1);
  }

  function downloadSubtitlesFile(format = "srt", mode = "both") {
    const allSegs = (S.textsDoc && Array.isArray(S.textsDoc.segments)) ? S.textsDoc.segments : [];
    if (!allSegs.length) return;
    const { lo, hi, isTrimmed } = trimWindow();
    const segs = isTrimmed ? allSegs.filter((s) => s.end >= lo - 0.25 && s.start <= hi + 0.25) : allSegs;
    const content = buildSubtitleFileText(segs, { format, mode, offsetSec: isTrimmed ? lo : 0 });
    const base = String(S.project?.name || S.draftName || "clipflow").replace(/[^\w\u0600-\u06FF-]+/g, "_").slice(0, 48) || "clipflow";
    const suffix = mode === "ar" ? "_AR" : mode === "it" ? "_IT" : "_AR-IT";
    const ext = format === "vtt" ? "vtt" : format === "txt" ? "txt" : "srt";
    const filename = `${base}${suffix}.${ext}`;
    const blob = new Blob([`\uFEFF${content}`], { type: "text/plain;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 10000);
    toast(T("toast_sub_downloaded", filename), true);
  }

  async function captureStageCoverHd() {
    if (!stageVideo || !Compositor() || !S.settings) return;
    try {
      const st = S.settings;
      const isWide = st.aspect_ratio === "16:9";
      const W = isWide ? 1920 : 1080;
      const H = isWide ? 1080 : 1920;
      const c = document.createElement("canvas");
      c.width = W;
      c.height = H;
      const ctx = c.getContext("2d");
      const { lo, dur } = trimWindow();
      const cur = Number.isFinite(stageVideo.currentTime) ? stageVideo.currentTime : lo;
      const cropPct = Compositor().resolveCropOffsetPercent(st.crop_position, st.crop_offset_percent);
      const fillMode = st.background_fill_mode === "black" ? "black" : "blur";
      Compositor().composeVideoAndOverlay(ctx, stageVideo, cur, {
        width: W,
        height: H,
        aspectRatio: st.aspect_ratio,
        cropPosition: st.crop_position,
        cropOffsetPercent: cropPct,
        backgroundFillMode: fillMode,
        cues: S.canvasCues,
        style: st.subtitle_style,
        titleOverlay: st.title_overlay,
        logoOverlay: st.logo_overlay && st.logo_overlay.enabled && S.logoImage ? st.logo_overlay : null,
        logoImage: st.logo_overlay && st.logo_overlay.enabled && S.logoImage ? S.logoImage : null,
        trimStart: st.output_mode === "full" ? null : st.trim_start_seconds,
        trimEnd: st.output_mode === "full" ? null : st.trim_end_seconds,
        videoDuration: dur,
      });
      const blob = await new Promise((resolve) => c.toBlob(resolve, "image/png"));
      if (!blob) return;
      const base = String(S.project?.name || S.draftName || "clipflow").replace(/[^\w\u0600-\u06FF-]+/g, "_").slice(0, 48) || "clipflow";
      const filename = `${base}_cover_HD.png`;
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 10000);
      toast(T("toast_cover_saved"), true);
    } catch (err) {
      toast(err.message || T("bg_error"));
    }
  }

  function step8ExportLeftColumnHtml() {
    const st = S.settings;
    const subSt = st.subtitle_style || {};
    const m = st.background_music || {};
    const lg = st.logo_overlay || {};
    const { lo, hi } = trimWindow();
    const clipDur = Math.max(0.5, hi - lo);
    const cropPct = Compositor()
      ? Math.round(Compositor().resolveCropOffsetPercent(st.crop_position, st.crop_offset_percent))
      : 50;
    const crops = [
      ["left", 0, T("crop_left")],
      ["center", 50, T("crop_center")],
      ["right", 100, T("crop_right")],
    ].map(([v, p, l]) => `<button type="button" class="${Math.abs(cropPct - p) <= 5 ? "is-active" : ""}" data-action="pick-crop-preset" data-pos="${v}" data-pct="${p}">${esc(l)}</button>`).join("");

    const modeName = T(`mode_${st.output_mode || "full"}`);
    const langName = subSt.language_mode === "ar_only" ? T("s3_ar_title") : subSt.language_mode === "it_only" ? T("s3_it_title") : T("s3_both_title");
    const titleSummary = st.title_overlay?.enabled && String(st.title_overlay.text || "").trim()
      ? String(st.title_overlay.text).trim()
      : T("lbl_none");
    const logoSummary = lg.enabled && S.savedLogo
      ? T("s8_logo_active", logoPositionLabel(lg.position, lg), lg.size_percent || 14)
      : T("s6_logo_no");
    const tr = m.enabled && m.track_id && m.user_selected === true ? findTrackById(m.track_id) : null;
    const musicSummary = tr
      ? `${tr.isPreset ? getPresetTrackTitle(tr) : String(tr.original_name || tr.filename).replace(/\.[^.]+$/, "")} (${gainToMusicPercent(m.music_volume)}%)`
      : T("s6_none_opt");

    const summaryTiles = [
      { step: 2, icon: "film", label: T("lbl_type"), val: `${modeName} · ${fmtDuration(clipDur)}` },
      { step: 4, icon: "palette", label: T("lbl_style"), val: `${subSt.font_family || "Cairo"} · ${subSt.arabic_font_size || 100}px · ${langName}` },
      { step: 5, icon: "heading", label: T("lbl_title_top"), val: titleSummary },
      { step: 6, icon: "image", label: T("s8_lbl_logo"), val: logoSummary },
      { step: 7, icon: "music", label: T("lbl_music"), val: musicSummary },
    ];

    const showNarrow16x9Fill = st.aspect_ratio === "16:9" && isCurrentMediaNarrow();
    const fillMode = st.background_fill_mode === "black" ? "black" : "blur";
    const bgFillPanel = showNarrow16x9Fill
      ? `<div class="flow-panel">
          <div class="flow-field" style="margin-bottom:0">
            <span class="flow-lbl-with-icon">${ICONS.sliders}<span>${esc(T("s7_bgfill_label"))}</span></span>
            <div class="flow-opts flow-opts-2">
              <button type="button" class="flow-opt flow-opt-compact${fillMode === "blur" ? " is-active" : ""}" data-pick-path="background_fill_mode" data-pick-value="blur" data-pick-type="str">
                <div class="flow-fill-mini fm-blur"><i></i></div>
                <strong>${esc(T("s7_fill_blur"))}</strong>
                <small>${esc(T("s7_fill_blur_sub"))}</small>
              </button>
              <button type="button" class="flow-opt flow-opt-compact${fillMode === "black" ? " is-active" : ""}" data-pick-path="background_fill_mode" data-pick-value="black" data-pick-type="str">
                <div class="flow-fill-mini fm-black"><i></i></div>
                <strong>${esc(T("s7_fill_black"))}</strong>
                <small>${esc(T("s7_fill_black_sub"))}</small>
              </button>
            </div>
          </div>
        </div>`
      : "";

    const brSupported = Boolean(S.browserCaps && S.browserCaps.supported);
    const engineChoice = brSupported && runtimeFeatures().server_render
      ? `<div class="flow-panel">
          <div class="flow-field" style="margin-bottom:0">
            <span class="flow-lbl-with-icon">${ICONS.rocket}<span>${esc(T("s7_engine_label"))}</span></span>
            <div class="flow-opts flow-opts-2">
              <button type="button" class="flow-opt flow-opt-compact${S.renderEngine === "browser" ? " is-active" : ""}" data-action="pick-engine" data-engine="browser">
                ${iconBadge("zap", { small: true })}
                <span class="flow-engine-badge">${esc(T("s7_eng_browser_badge"))}</span>
                <strong>${esc(T("s7_eng_browser"))}</strong>
                <small>${esc(T("s7_eng_browser_sub"))}</small>
              </button>
              <button type="button" class="flow-opt flow-opt-compact${S.renderEngine === "server" ? " is-active" : ""}" data-action="pick-engine" data-engine="server">
                ${iconBadge("server", { indigo: false, small: true })}
                <strong>${esc(T("s7_eng_server"))}</strong>
                <small>${esc(T("s7_eng_server_sub"))}</small>
              </button>
            </div>
          </div>
        </div>`
      : "";

    const subStrip = subtitleQuickDownloadsHtml();

    return `<div class="flow-flat-stack">
      <!-- 1. Visual Project Summary Card -->
      <div class="flow-panel flow-export-summary-card">
        <div class="flow-section-head">
          <h3 class="flow-lbl-with-icon">${ICONS.checkCircle}<span>${esc(T("s8_summary_title"))}</span></h3>
          <span class="flow-badge-ready">${ICONS.gem}<span>${esc(T("s7_hq_badge"))}</span></span>
        </div>
        <div class="flow-summary-grid">
          ${summaryTiles.map((it) => `<button type="button" class="flow-sum-tile is-clickable" data-action="goto-step" data-step="${it.step}">
            <span class="flow-sum-ico">${ICONS[it.icon] || ""}</span>
            <div class="flow-sum-meta">
              <small>${esc(it.label)}</small>
              <strong>${esc(it.val)}</strong>
            </div>
            <span class="flow-sum-edit">${esc(T("s8_edit_step"))}</span>
          </button>`).join("")}
        </div>
      </div>

      <!-- 2. Aspect Ratio & Framing -->
      <div class="flow-panel">
        <div class="flow-opts flow-opts-2">
          <button type="button" class="flow-opt flow-opt-compact${st.aspect_ratio === "9:16" ? " is-active" : ""}" data-pick-path="aspect_ratio" data-pick-value="9:16" data-pick-type="str">
            ${iconBadge("smartphone", { small: true })}<strong>${esc(T("s7_vert"))}</strong><small>${esc(T("s7_vert_sub"))}</small>
          </button>
          <button type="button" class="flow-opt flow-opt-compact${st.aspect_ratio === "16:9" ? " is-active" : ""}" data-pick-path="aspect_ratio" data-pick-value="16:9" data-pick-type="str">
            ${iconBadge("monitor", { small: true })}<strong>${esc(T("s7_horiz"))}</strong><small>${esc(T("s7_horiz_sub"))}</small>
          </button>
        </div>
        ${st.aspect_ratio === "9:16" ? `<div class="flow-field" style="margin:14px 0 0">
          <span class="flow-lbl-with-icon">${ICONS.moveHorizontal}<span>${esc(T("s7_crop_label"))}</span></span>
          <div class="flow-seg-ctl" data-crop-presets>${crops}</div>
          <div class="flow-pan-wrap">
            <div class="flow-pan-head">
              <span class="flow-lbl-with-icon">${ICONS.moveHorizontal}<span>${esc(T("s7_pan_label"))}</span></span>
              <b class="flow-val" data-pan-val>${cropPct}%</b>
            </div>
            <div class="flow-pan-slider" dir="ltr">
              <small>0%</small>
              <input type="range" min="0" max="100" step="1" value="${cropPct}" data-pan-slider aria-label="${esc(T("s7_pan_label"))}">
              <small>100%</small>
            </div>
          </div>
        </div>` : ""}
      </div>

      ${bgFillPanel}
      ${engineChoice}

      <!-- 3. Primary Export Action Card -->
      <div class="flow-panel flow-export-cta-card">
        <div class="flow-hq-summary" style="margin-bottom:12px">
          <span class="flow-hq-meta"><span>${esc(T("s7_hq_sub"))}</span></span>
          <b class="flow-val-pill">${esc(T("s7_est_size", estimateClipSizeMb("high")))}</b>
        </div>
        <button type="button" class="flow-btn flow-btn-primary flow-btn-lg flow-btn-full" data-action="render" ${S.busy ? "disabled" : ""}>${ICONS.rocket}<span>${esc(T("s7_create"))}</span></button>
        <div class="flow-btn-row" ${S.busy === "render" ? "" : "hidden"}><button type="button" class="flow-btn flow-btn-ghost flow-btn-sm" data-action="cancel-render">${esc(T("btn_cancel"))}</button></div>
        ${jobBox("render")}
      </div>

      ${subStrip ? `<div class="flow-panel">${subStrip}</div>` : ""}
    </div>`;
  }

  function step8Export() {
    let rightCol = stageHtml();
    if (S.renderResult) {
      const isBlobMode = S.renderResult.mode === "browser" && Boolean(S.renderResult.blobUrl);
      const videoSrc = isBlobMode
        ? S.renderResult.blobUrl
        : (S.renderResult.streamUrl || `/api/projects/${S.projectId}/renders/files/${encodeURIComponent(S.renderResult.filename)}`);
      const dlHref = isBlobMode
        ? S.renderResult.blobUrl
        : (S.renderResult.downloadUrl || `${videoSrc}?download=1`);
      const dlName = S.renderResult.filename || "clipflow-video.mp4";
      rightCol = `<div class="flow-panel flow-export-done-card">
        <div class="flow-export-done-head">
          <span class="flow-badge-ready">${ICONS.checkCircle}<span>${esc(T("s7_ready_badge"))}${S.renderResult.sizeBytes ? ` · ${fmtMB(S.renderResult.sizeBytes)}` : ""}</span></span>
        </div>
        <video class="flow-video" controls src="${esc(videoSrc)}"></video>
        <div class="flow-btn-row" style="margin-top:10px">
          <a class="flow-btn flow-btn-success flow-btn-lg" style="flex:1" href="${esc(dlHref)}" download="${esc(dlName)}">${ICONS.download}<span>${esc(T("s7_download_mp4"))}</span></a>
          ${runtimeFeatures().open_folder ? `<button type="button" class="flow-btn flow-btn-ghost flow-btn-lg" data-action="open-folder" data-subfolder="renders" title="${esc(T("btn_open_renders_folder"))}">${ICONS.folderOpen}<span>${esc(T("btn_open_folder"))}</span></button>` : ""}
        </div>
        <div class="flow-btn-row" style="justify-content:space-between;margin-top:10px">
          <button type="button" class="flow-link" data-action="another-short">${ICONS.sparkles}<span>${esc(T("s7_another_short"))}</span></button>
          <button type="button" class="flow-link" data-action="home">${ICONS.home}<span>${esc(T("s7_back_home"))}</span></button>
        </div>
      </div>`;
    }
    const socialCard = S.social
      ? `<div class="flow-panel" style="margin-top:16px"><h3 class="flow-lbl-with-icon">${ICONS.tag}<span>${esc(T("hub_social_title"))}</span></h3><div data-social-panel-body>${socialHtml()}</div></div>`
      : "";
    return `<div class="flow-step flow-w-1120">
      ${stepHead(8, "s7_title", "s7_sub")}
      <div class="flow-split">
        <div class="flow-split-l" data-step-controls>${step8ExportLeftColumnHtml()}</div>
        <div class="flow-split-r">${rightCol}${socialCard}</div>
      </div>
    </div>`;
  }

  function renderRequestPayload(extra = {}) {
    const st = S.settings;
    const full = st.output_mode === "full";
    const title = st.title_overlay;
    const music = st.background_music;
    const selectedMusicTrack = music.enabled && music.track_id && music.user_selected === true ? findTrackById(music.track_id) : null;
    const serverMusicPayload = selectedMusicTrack && !selectedMusicTrack.isPreset && Number(music.music_volume) > 0
      ? music
      : null;
    return {
      source_media_id: S.mediaId,
      aspect_ratio: st.aspect_ratio,
      crop_position: st.crop_position,
      crop_offset_percent: st.crop_offset_percent,
      background_fill_mode: st.background_fill_mode === "black" ? "black" : "blur",
      style_options: st.subtitle_style,
      quality_preset: st.quality_preset || "high",
      output_mode: st.output_mode,
      trim_start_seconds: full ? null : st.trim_start_seconds,
      trim_end_seconds: full ? null : st.trim_end_seconds,
      title_overlay: title.enabled && String(title.text).trim() ? { ...title, text: String(title.text).trim() } : null,
      background_music: serverMusicPayload,
      ...extra,
    };
  }

  async function reattachRenderJob(projectId, jobId) {
    try {
      const current = await api(`/api/projects/${projectId}/renders/${jobId}`);
      if (current.status === "completed") {
        S.renderResult = { mode: "server", filename: current.output_filename };
        renderSurvey();
        return;
      }
      if (!["queued", "running"].includes(current.status)) return;
      S.busy = "render";
      S.renderJob = current;
      renderSurvey();
      const done = await pollJob(`/api/projects/${projectId}/renders/${jobId}`, (j) => {
        setJob("render", { pct: j.progress || 0, label: T("s7_creating"), meta: fmtRemaining(j) });
      }, 900);
      setJob("render", null);
      S.renderResult = { mode: "server", filename: done.output_filename };
      toast(T("toast_render_done"), true);
    } catch { /* ignore stale render job */ }
    S.busy = null; S.renderJob = null; saveNavState(); renderSurvey();
  }

  async function runServerFfmpegRender() {
    const base = `/api/projects/${S.projectId}`;
    setJob("render", { pct: 2, label: T("s7_starting"), meta: "" });
    const job = await post(`${base}/renders`, renderRequestPayload());
    S.renderJob = job;
    saveNavState();
    const done = await pollJob(`${base}/renders/${job.id}`, (j) => {
      setJob("render", { pct: j.progress || 0, label: T("s7_creating"), meta: fmtRemaining(j) });
    }, 900);
    setJob("render", null);
    clearRenderResult();
    S.renderResult = { mode: "server", filename: done.output_filename };
  }

  function buildCleanRenderFilename(st) {
    const now = new Date();
    const pad = (n) => String(n).padStart(2, "0");
    const stamp = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}_${pad(now.getHours())}-${pad(now.getMinutes())}`;
    const modeTag = st.output_mode === "short" ? "Short" : st.output_mode === "trim" ? "Clip" : "VideoIntero";
    const ratioTag = st.aspect_ratio === "16:9" ? "16x9" : "9x16";
    return `${stamp}_${modeTag}_${ratioTag}.mp4`;
  }

  async function runBrowserWebCodecsRender() {
    const st = S.settings;
    const { trimStart, trimEnd } = activeTrimBounds();
    const music = st.background_music;
    const title = st.title_overlay;
    S.browserAbort = new window.AbortController();
    setJob("render", { pct: 1, label: T("s7_br_loading"), meta: "" });
    if (st && st.subtitle_style && st.subtitle_style.font_family) {
      await ensureFontFaceLoaded(st.subtitle_style.font_family);
      if (Compositor() && typeof Compositor().preloadFontsForStyle === "function") {
        await Compositor().preloadFontsForStyle(st.subtitle_style).catch(() => {});
      }
    }

    let renderOpts;
    let streamSpec = null;

    const musicActive = Boolean(music.enabled && music.track_id && music.user_selected === true && Number(music.music_volume) > 0);
    const activeLogoOverlay = st.logo_overlay && st.logo_overlay.enabled && S.savedLogo && S.savedLogo.dataUrl
      ? { ...st.logo_overlay }
      : null;
    const activeLogoDataUrl = activeLogoOverlay ? S.savedLogo.dataUrl : null;
    const activeLogoImage = activeLogoOverlay ? S.logoImage : null;

    if (isWebMode() && FSStore()) {
      const sourceFile = S.localFile || await FSStore().getSourceVideoFile(S.projectId).catch(() => null);
      if (!sourceFile) {
        throw new Error(T("web_reselect_video"));
      }
      S.localFile = sourceFile;

      // NEVER pass Whisper 32 kbps compressed audio to MP4 export!
      // BrowserRenderer extracts/passthroughs original uncompressed audio directly from sourceFile.
      let musicBlob = null;
      let musicUrl = null;
      if (musicActive) {
        const tr = findTrackById(music.track_id);
        if (tr) {
          if (tr.isPreset && tr.url) {
            musicUrl = tr.url;
          } else if (tr.file) {
            musicBlob = tr.file;
          } else if (tr.fileHandle && typeof tr.fileHandle.getFile === "function") {
            musicBlob = await tr.fileHandle.getFile().catch(() => null);
          }
        }
      }

      const targetFilename = buildCleanRenderFilename(st);
      streamSpec = await FSStore().createRenderWritableStream(S.projectId, targetFilename).catch(() => null);

      renderOpts = {
        sourceFile,
        musicBlob,
        musicUrl,
        writableStream: streamSpec ? streamSpec.writable : null,
        outputFilename: streamSpec ? streamSpec.filename : targetFilename,
        aspectRatio: st.aspect_ratio,
        cropPosition: st.crop_position,
        cropOffsetPercent: st.crop_offset_percent,
        backgroundFillMode: st.background_fill_mode === "black" ? "black" : "blur",
        qualityPreset: "high",
        styleOptions: st.subtitle_style,
        titleOverlay: title.enabled && String(title.text).trim() ? { ...title, text: String(title.text).trim() } : null,
        logoOverlay: activeLogoOverlay,
        logoDataUrl: activeLogoDataUrl,
        logoImage: activeLogoImage,
        backgroundMusic: musicActive ? { ...music, fade_in_seconds: music.fade_in_seconds ?? 1.2, fade_out_seconds: music.fade_out_seconds ?? 1.5 } : null,
        segments: (S.textsDoc && S.textsDoc.segments) || [],
        trimStart,
        trimEnd,
        durationSeconds: S.media ? S.media.duration_seconds : undefined,
        filenameBase: S.project ? S.project.name : "clipflow-video",
      };
    } else {
      const tr = musicActive ? findTrackById(music.track_id) : null;
      const musicUrl = musicActive
        ? (tr && tr.isPreset && tr.url ? tr.url : `/api/music/${encodeURIComponent(music.track_id)}/stream`)
        : null;
      renderOpts = {
        videoUrl: `/api/projects/${S.projectId}/source-media/${S.mediaId}/stream`,
        localFile: S.localFile,
        audioUrl: `/api/projects/${S.projectId}/source-media/${S.mediaId}/audio`,
        musicUrl,
        aspectRatio: st.aspect_ratio,
        cropPosition: st.crop_position,
        cropOffsetPercent: st.crop_offset_percent,
        backgroundFillMode: st.background_fill_mode === "black" ? "black" : "blur",
        qualityPreset: "high",
        styleOptions: st.subtitle_style,
        titleOverlay: title.enabled && String(title.text).trim() ? { ...title, text: String(title.text).trim() } : null,
        logoOverlay: activeLogoOverlay,
        logoDataUrl: activeLogoDataUrl,
        logoImage: activeLogoImage,
        backgroundMusic: musicActive ? { ...music, fade_in_seconds: music.fade_in_seconds ?? 1.2, fade_out_seconds: music.fade_out_seconds ?? 1.5 } : null,
        segments: (S.textsDoc && S.textsDoc.segments) || [],
        trimStart,
        trimEnd,
        durationSeconds: S.media ? S.media.duration_seconds : undefined,
        filenameBase: S.project ? S.project.name : "clipflow-video",
      };
    }

    const out = await BrowserRenderer().renderVideoInBrowser(
      renderOpts,
      (p) => {
        let label = T("s7_creating");
        if (p.phase === "loading" || p.phase === "demux") label = T("s7_br_loading");
        else if (p.phase === "audio") label = T("s7_br_audio");
        else if (p.phase === "rendering") label = T("s7_br_frames", p.frameIndex || 0, p.totalFrames || 0);
        else if (p.phase === "muxing" || p.phase === "done") label = T("s7_br_muxing");
        const meta = p.etaSeconds ? T("rem_time", fmtDuration(p.etaSeconds)) : "";
        setJob("render", { pct: p.pct, label, meta });
      },
      S.browserAbort.signal,
    );

    clearRenderResult();

    if (isWebMode() && FSStore()) {
      setJob("render", null);
      if (out.streamedToDisk && streamSpec && streamSpec.fileHandle) {
        await FSStore().saveRenderManifest(S.projectId, streamSpec.filename, {
          aspect_ratio: st.aspect_ratio || "9:16",
          output_mode: st.output_mode || "full",
          quality_preset: "high",
          size_bytes: out.sizeBytes || 0,
          duration_seconds: out.durationSeconds || 0,
          ...(out.thumbnailDataUrl ? { thumbnail_data_url: out.thumbnailDataUrl } : {}),
        }).catch(() => {});
        let previewUrl = "";
        let finalSize = out.sizeBytes || 0;
        try {
          const savedFile = await streamSpec.fileHandle.getFile();
          finalSize = savedFile.size || finalSize;
          previewUrl = URL.createObjectURL(savedFile);
        } catch { /* ignore */ }
        S.renderResult = {
          mode: "browser",
          blobUrl: previewUrl,
          filename: streamSpec.filename,
          sizeBytes: finalSize,
          streamedToDisk: true,
        };
        toast(T("web_render_stream_saved", streamSpec.filename), true);
        return;
      }
      if (out.blob) {
        const dlName = out.filename || buildCleanRenderFilename(st);
        // Save into browser OPFS/IndexedDB history so the user can re-download from "Scarica render vecchi"!
        if (LocalRenders() && S.projectId) {
          LocalRenders().saveRender({
            projectId: S.projectId,
            projectName: S.project ? S.project.name : S.draftName,
            filename: dlName,
            blob: out.blob,
            durationSeconds: out.durationSeconds,
            aspectRatio: st.aspect_ratio,
            outputMode: st.output_mode,
            qualityPreset: "high",
            thumbnailDataUrl: out.thumbnailDataUrl || null,
          }).catch(() => {});
        }
        FSStore().triggerDirectDownload(out.blob, dlName);
        S.renderResult = {
          mode: "browser",
          blobUrl: URL.createObjectURL(out.blob),
          filename: dlName,
          sizeBytes: out.sizeBytes || out.blob.size,
          streamedToDisk: false,
        };
        toast(T("web_render_dl_ready"), true);
        return;
      }
      return;
    }

    // Save WebCodecs MP4 directly into project folder ('2 - Video Pronti/') — avoid duplicating into OPFS/IndexedDB
    let savedOnDisk = null;
    if (S.projectId) {
      setJob("render", { pct: 98, label: T("s7_br_saving"), meta: "" });
      try {
        const fd = new FormData();
        fd.append("file", out.blob, out.filename || "clipflow-video.mp4");
        fd.append("aspect_ratio", st.aspect_ratio || "9:16");
        fd.append("output_mode", st.output_mode || "full");
        fd.append("quality_preset", "high");
        if (S.mediaId) fd.append("source_media_id", S.mediaId);
        if (trimStart != null) fd.append("trim_start_seconds", String(trimStart));
        if (trimEnd != null) fd.append("trim_end_seconds", String(trimEnd));
        const res = await fetch(`/api/projects/${S.projectId}/renders/save-browser`, {
          method: "POST",
          body: fd,
        });
        if (res.ok) {
          savedOnDisk = await res.json();
        }
      } catch { /* fall back to local OPFS below */ }
    }
    setJob("render", null);
    if (savedOnDisk && savedOnDisk.filename) {
      // Release large Blob reference right away so RAM stays flat
      out.blob = null;
      S.renderResult = {
        mode: "server",
        source: "browser",
        filename: savedOnDisk.filename,
        sizeBytes: savedOnDisk.size_bytes || out.sizeBytes,
        streamUrl: savedOnDisk.stream_url,
        downloadUrl: savedOnDisk.download_url,
      };
      return;
    }
    // Offline fallback only when server save failed
    if (LocalRenders() && S.projectId) {
      LocalRenders().saveRender({
        projectId: S.projectId,
        projectName: S.project ? S.project.name : S.draftName,
        filename: out.filename,
        blob: out.blob,
        durationSeconds: out.durationSeconds,
        aspectRatio: st.aspect_ratio,
        outputMode: st.output_mode,
        qualityPreset: st.quality_preset || "high",
        thumbnailDataUrl: out.thumbnailDataUrl || null,
      }).catch(() => {});
    }
    S.renderResult = {
      mode: "browser",
      blobUrl: URL.createObjectURL(out.blob),
      filename: out.filename,
      sizeBytes: out.sizeBytes,
    };
  }

  async function startFinalRender() {
    if (S.busy) return;
    if (S.textSaveState === "dirty") await saveEditedTexts({ silent: true });
    const entry = activeBg();
    if (!entry || !entry.ready) {
      const { trimStart, trimEnd } = activeTrimBounds();
      try {
        await ensureTextsReady(S.projectId, S.mediaId, {
          translate: Boolean(S.settings.translate_enabled),
          trimStart,
          trimEnd,
        });
      } catch (err) {
        toast(err.message || T("bg_error"));
        return;
      }
    }

    S.busy = "render";
    clearRenderResult();
    renderSurvey();

    const useBrowser = isWebMode()
      ? Boolean(S.browserCaps.supported && BrowserRenderer())
      : Boolean(S.renderEngine === "browser" && S.browserCaps.supported && BrowserRenderer());
    if (isWebMode() && !useBrowser) {
      S.busy = null;
      renderSurvey();
      toast(T("web_no_browser_export"));
      return;
    }
    try {
      if (useBrowser) {
        try {
          await runBrowserWebCodecsRender();
        } catch (err) {
          if (err && err.aborted) throw err;
          if (err && err.unsupported) {
            if (isWebMode()) {
              const wasm = WasmFallback();
              if (wasm && typeof wasm.preparePlayableMp4WithWasm === "function" && S.localFile && !S.localFile._clipflowCompat) {
                const prepared = await wasm.preparePlayableMp4WithWasm(S.localFile, {
                  projectId: S.projectId,
                  fsStore: FSStore(),
                  lang: S.lang,
                  abortSignal: S.browserAbort ? S.browserAbort.signal : null,
                  onProgress: (p) => setJob("render", { pct: Math.min(25, Math.round((p.pct || 0) * 0.25)), label: p.message || T("web_wasm_preparing", p.pct || 0), meta: "" }),
                });
                prepared.file._clipflowCompat = true;
                S.localFile = prepared.file;
                stageSrc = "";
                await runBrowserWebCodecsRender();
              } else {
                throw err;
              }
            } else {
              toast(T("toast_browser_fallback"));
              S.renderEngine = "server";
              await runServerFfmpegRender();
            }
          } else {
            throw err;
          }
        }
      } else {
        await runServerFfmpegRender();
      }
      if (!S.social && S.textsDoc) S.social = socialFromDoc(S.textsDoc);
      if (!isWebMode()) toast(T("toast_render_done"), true);
    } catch (err) {
      setJob("render", null);
      const cancelled = (err && err.aborted) || (err.job && err.job.status === "cancelled");
      toast(cancelled ? T("toast_render_cancelled") : err.message);
    } finally {
      S.busy = null;
      S.renderJob = null;
      S.browserAbort = null;
      saveNavState();
      renderSurvey();
    }
  }

  async function cancelRender() {
    if (S.browserAbort) {
      S.browserAbort.abort();
      return;
    }
    if (!S.renderJob) return;
    try { await post(`/api/projects/${S.projectId}/renders/${S.renderJob.id}/cancel`, {}); } catch (err) { toast(err.message); }
  }

  /* =====================================================================
     13. Dedicated YouTube Downloader (PC MP4 / PC MP3 / Project / Music)
     ===================================================================== */
  function setYtProgress(pct, msg) {
    $("flow-yt-progress").hidden = pct === null;
    if (pct === null) return;
    $("flow-yt-bar").style.width = `${pct}%`;
    $("flow-yt-msg").textContent = msg;
  }
  function triggerBrowserDownload(url) {
    const a = document.createElement("a");
    a.href = url;
    a.download = "";
    document.body.append(a);
    a.click();
    a.remove();
  }
  async function ytPaste() {
    try { $("flow-yt-url").value = (await navigator.clipboard.readText()).trim(); }
    catch { toast(T("toast_paste_manual")); $("flow-yt-url").focus(); }
  }
  async function ytDownload() {
    const url = $("flow-yt-url").value.trim();
    if (!url) { toast(T("toast_paste_link_first")); return; }
    if (S.ytBusy) return;
    S.ytBusy = true; $("flow-yt-go").disabled = true; $("flow-yt-extra").hidden = true;
    setYtProgress(2, T("yt_starting"));
    try {
      const dest = S.ytDest;
      let payload;
      let projectId = S.projectId;
      if (dest === "pc_mp4") {
        payload = { url, mode: "video", project_id: null };
      } else if (dest === "pc_mp3") {
        payload = { url, mode: "audio_mp3", project_id: null, save_to_library: false };
      } else if (dest === "music") {
        payload = { url, mode: "audio_mp3", project_id: null, save_to_library: true };
      } else {
        if (!S.settings) S.settings = await loadLastSettings();
        if (!projectId) {
          await createProject(S.draftName.trim() || `YouTube ${new Date().toLocaleDateString("it-IT")}`);
          projectId = S.projectId;
          saveSettings();
        }
        payload = { url, mode: "video", project_id: projectId };
      }

      const job = await post("/api/downloads", payload);
      const done = await pollJob(`/api/downloads/${job.id}`, (j) => {
        const pct = Math.round(j.progress || 0);
        setYtProgress(pct, `${pct}%${j.eta_seconds ? ` · ${fmtDuration(j.eta_seconds)}` : ""}`);
      }, 950);
      setYtProgress(100, T("yt_done"));
      $("flow-yt-url").value = "";
      const fileUrl = `/api/downloads/${done.id}/file`;

      if (dest === "pc_mp4") {
        triggerBrowserDownload(fileUrl);
        $("flow-yt-extra").innerHTML = `<a class="flow-link" href="${esc(fileUrl)}" download>${esc(T("yt_dl_again"))}</a>`;
        $("flow-yt-extra").hidden = false;
        toast(T("toast_pc_download_started"), true);
      } else if (dest === "pc_mp3") {
        triggerBrowserDownload(fileUrl);
        $("flow-yt-extra").innerHTML = `<a class="flow-link" href="${esc(fileUrl)}" download>${esc(T("yt_dl_again"))}</a><button type="button" class="flow-btn flow-btn-ghost flow-btn-sm" data-action="yt-save-to-music" data-job-id="${esc(done.id)}" data-fn="${esc(done.filename || "audio.mp3")}">${esc(T("yt_save_music"))}</button>`;
        $("flow-yt-extra").hidden = false;
        toast(T("toast_pc_download_started"), true);
      } else if (dest === "music") {
        await loadTracks();
        $("flow-yt-extra").innerHTML = `<a class="flow-link" href="${esc(fileUrl)}" download>MP3</a>`;
        $("flow-yt-extra").hidden = false;
        if (S.view === "survey" && S.step === STEP_MUSIC) renderSurvey();
        toast(T("toast_music_ready"), true);
      } else {
        const project = await api(`/api/projects/${projectId}`);
        S.project = project; S.projectId = projectId;
        const media = project.source_media.find((m) => m.id === done.imported_media_id) || project.source_media[project.source_media.length - 1];
        if (S.view !== "survey") {
          S.settings = normalizeSettings(S.settings || (await loadLastSettings()), { fresh: true });
          resetSurveyState(); showView("survey", { push: true }); loadFontsList(); loadTracks();
        }
        selectMedia(media, null);
        S.localThumb = null;
        startBackgroundTranscription(S.projectId, S.mediaId).catch(() => {});
        S.step = 2; S.maxStep = Math.max(S.maxStep, 2);
        saveNavState();
        renderSurvey();
        toast(T("toast_video_uploaded"), true);
      }
    } catch (err) {
      toast(err.message);
      setYtProgress(null);
    }
    S.ytBusy = false; $("flow-yt-go").disabled = false;
    window.setTimeout(() => setYtProgress(null), 2600);
  }

  async function saveDownloadedMp3ToMusic(jobId, filename) {
    try {
      const res = await fetch(`/api/downloads/${encodeURIComponent(jobId)}/file`);
      if (!res.ok) throw await errorFrom(res);
      const blob = await res.blob();
      const fd = new FormData();
      fd.append("file", blob, filename || "youtube-audio.mp3");
      const track = await uploadWithProgress("/api/music", fd);
      await loadTracks();
      if (S.view === "survey" && S.step === STEP_MUSIC) renderSurvey();
      toast(T("toast_saved_to_music"), true);
    } catch (err) { toast(err.message); }
  }

  /* =====================================================================
     14. Actions, Seek Bar Scrubbing & Keyboard Shortcuts (Zero DOM Churn!)
     ===================================================================== */
  function afterChange(path, { patchControls = false, fullRerender = false } = {}) {
    const st = S.settings;
    clearFfmpegOverlayDom();
    if (path === "output_mode") {
      if (st.output_mode === "full") { st.trim_start_seconds = null; st.trim_end_seconds = null; S.activeClip = null; }
      if (st.output_mode === "short") loadShorts().then(() => S.view === "survey" && S.step === 2 && renderSurvey());
      if (st.output_mode === "trim") S.activeClip = null;
      fullRerender = true;
    }
    if (path === "background_music.enabled" && st.background_music.enabled) {
      Object.assign(st.background_music, {
        ducking_enabled: true,
        ducking_strength: "medium",
        fade_in_seconds: 1.2,
        fade_out_seconds: 1.5,
      });
      loadTracks().then(() => S.view === "survey" && S.step === STEP_MUSIC && patchStepControls());
      syncStageMusicState({ forceSeek: true });
      patchControls = true;
    }
    if (path.startsWith("logo_overlay.")) {
      if (path === "logo_overlay.enabled" && st.logo_overlay.enabled && S.savedLogo) {
        if (st.logo_overlay.x_pct == null && S.savedLogo.xPct != null) {
          applySavedLogoPlacementToSettings(st.logo_overlay, S.savedLogo);
        }
      } else if (path === "logo_overlay.position") {
        const coords = Compositor() && typeof Compositor().cornerToLogoCoords === "function"
          ? Compositor().cornerToLogoCoords(st.logo_overlay.position)
          : null;
        if (coords) {
          st.logo_overlay.x_pct = coords.xPct;
          st.logo_overlay.y_pct = coords.yPct;
        }
      }
      persistLogoPlacementDebounced();
      CanvasLoop.markDirty();
    }
    if (path === "subtitle_style.language_mode") {
      st.translate_enabled = st.subtitle_style.language_mode !== "ar_only";
      fullRerender = true;
    }
    if (path === "subtitle_style.font_family") ensureFontFaceLoaded(st.subtitle_style.font_family);
    if (path === "subtitle_style.max_words_per_cue" || path === "subtitle_style.strip_punctuation") {
      rebuildCanvasCues();
    }
    if (path === "title_overlay.text") {
      const sample = (st.title_overlay.text || (S.lang === "ar" ? "اسمع هذه الكلمات…" : S.lang === "en" ? "Listen to these words…" : "Senti queste parole…")).slice(0, 26);
      document.querySelectorAll(".flow-tp span").forEach((n) => { n.textContent = sample; });
      syncPreviewOverlayDom();
    }
    if (path.startsWith("title_overlay.") && st.title_overlay.enabled) seekStageToTitle(false);
    saveSettings();

    // NEVER tear down <video>/<canvas> on Steps 4/5/7 — patch controls in place!
    if (fullRerender) renderSurvey();
    else if (patchControls) patchStepControls();
    else CanvasLoop.markDirty();
  }

  const ACTIONS = {
    home: () => loadHome({ push: true }),
    "new-video": () => startNewVideo({ push: true }),
    "open-project": async (el) => { await loadTracks(); await openHub(el.dataset.id, { push: true }); },
    "delete-project": (el) => deleteProject(el.dataset.id),
    "survey-from-project": () => startSurveyFromProject({ push: true }),
    "another-short": async () => {
      S.hub = { settings: S.settings, renders: [], shorts: [] };
      await startSurveyFromProject({ push: true });
      S.settings.output_mode = "short";
      renderSurvey();
    },
    "rename-project": async () => {
      const name = window.prompt(T("prompt_rename"), S.project.name);
      if (!name || !name.trim()) return;
      try {
        if (isWebMode() && FSStore()) {
          const doc = (await FSStore().readJson(S.projectId, "_dati_app/project.json")) || { ...S.project };
          doc.name = name.trim();
          doc.updated_at = new Date().toISOString();
          await FSStore().writeJson(S.projectId, "_dati_app/project.json", doc);
          S.project = doc;
          S.draftName = doc.name;
          updateWhere(); renderHub();
          return;
        }
        S.project = await api(`/api/projects/${S.projectId}`, { method: "PATCH", body: JSON.stringify({ name: name.trim() }) });
        S.draftName = S.project.name;
        updateWhere(); renderHub();
      } catch (err) { toast(err.message); }
    },
    "hub-play": async (el) => {
      const entry = S.hub.renders.find((r) => r.key === el.dataset.key);
      if (!entry) return;
      if (S.hub.selected && S.hub.selected.key === entry.key) {
        clearHubBlobUrl();
        S.hub.selected = null;
        S.hub.selectedUrl = "";
        renderHub();
        return;
      }
      S.hub.selected = entry;
      S.hub.selectedUrl = await resolveHubSelectedUrl(entry);
      renderHub();
    },
    "home-render-preview": async (el) => {
      const key = el.dataset.key;
      if (S.homeRenderPreviewKey === key) {
        clearHomeRenderPreviewUrl();
        renderHomeCards();
        return;
      }
      const r = (S.homeRenders || []).find((x) => x.key === key);
      if (!r) return;
      clearHomeRenderPreviewUrl();
      let url = "";
      if (r.storage === "fs" && r.fileHandle && typeof r.fileHandle.getFile === "function") {
        try {
          const f = await r.fileHandle.getFile();
          if (f) url = URL.createObjectURL(f);
        } catch { url = ""; }
      } else if (r.storage === "opfs" && LocalRenders()) {
        const blob = await LocalRenders().getRenderBlob(r.id);
        if (blob) url = URL.createObjectURL(blob);
      } else if (r.stream_url) {
        url = r.stream_url;
      }
      if (!url) { toast(T("toast_deleted")); return; }
      S.homeRenderPreviewKey = key;
      S.homeRenderPreviewUrl = url;
      renderHomeCards();
    },
    "home-render-download-fs": async (el) => {
      const r = (S.homeRenders || []).find((x) => x.key === el.dataset.key);
      if (!r || !r.fileHandle || typeof r.fileHandle.getFile !== "function") { toast(T("toast_deleted")); return; }
      try {
        const f = await r.fileHandle.getFile();
        const url = URL.createObjectURL(f);
        const a = document.createElement("a");
        a.href = url;
        a.download = el.dataset.fn || r.filename || "clipflow-video.mp4";
        document.body.appendChild(a);
        a.click();
        a.remove();
        window.setTimeout(() => URL.revokeObjectURL(url), 15000);
      } catch (err) { toast(err.message); }
    },
    "home-render-delete": async (el) => {
      if (!window.confirm(T("confirm_delete_render"))) return;
      try {
        if (S.homeRenderPreviewKey === el.dataset.key) clearHomeRenderPreviewUrl();
        if (el.dataset.storage === "fs" && FSStore() && el.dataset.projectId) {
          await FSStore().deleteRender(el.dataset.projectId, el.dataset.fn);
        } else if (el.dataset.storage === "opfs" && LocalRenders()) {
          await LocalRenders().deleteRender(el.dataset.id);
        }
        await loadHomePastRenders();
        renderHomeCards();
        toast(T("toast_deleted"));
      } catch (err) { toast(err.message); }
    },
    "hub-download-fs": async (el) => {
      if (!FSStore() || !S.hub) return;
      const entry = S.hub.renders.find((r) => r.key === el.dataset.key);
      if (!entry || !entry.fileHandle) return;
      try {
        const f = await entry.fileHandle.getFile();
        FSStore().triggerDirectDownload(f, el.dataset.fn || entry.filename);
      } catch (err) { toast(err.message); }
    },
    "hub-download-local": async (el) => {
      if (!LocalRenders()) return;
      try {
        const blob = await LocalRenders().getRenderBlob(el.dataset.id);
        if (!blob) { toast(T("toast_deleted")); return; }
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = el.dataset.fn || "clipflow-video.mp4";
        document.body.appendChild(a);
        a.click();
        a.remove();
        window.setTimeout(() => URL.revokeObjectURL(url), 15000);
      } catch (err) { toast(err.message); }
    },
    "open-folder": async (el) => {
      if (!S.projectId || !runtimeFeatures().open_folder) return;
      const subfolder = el.dataset.subfolder || "root";
      try {
        await api(`/api/projects/${S.projectId}/open-folder`, {
          method: "POST",
          body: JSON.stringify({ subfolder }),
        });
        toast(T("toast_folder_opened"), true);
      } catch (err) { toast(err.message); }
    },
    "hub-delete-render": async (el) => {
      if (!window.confirm(T("confirm_delete_render"))) return;
      try {
        if (el.dataset.storage === "fs" && FSStore()) {
          await FSStore().deleteRender(S.projectId, el.dataset.fn);
        } else if (el.dataset.storage === "opfs") {
          if (LocalRenders()) await LocalRenders().deleteRender(el.dataset.id);
        } else {
          await api(`/api/projects/${S.projectId}/renders/files/${encodeURIComponent(el.dataset.fn)}`, { method: "DELETE" });
        }
        await openHub(S.projectId);
      } catch (err) { toast(err.message); }
    },
    "web-pick-workspace": async () => {
      if (!FSStore()) return;
      try {
        await FSStore().pickWorkspaceFolder();
        await syncWebWorkspaceState();
        await loadPreferencesFromDisk();
        await hydrateCohereQuotaFromStores();
        await hydrateSavedLogo();
        const oaMeta = await offlineAssetsManager.hydrateMetaFromWorkspace();
        if (oaMeta) S.offlineAssets = { status: "ready", done: oaMeta.totalCount, total: oaMeta.totalCount, pct: 100, savedCount: oaMeta.savedCount, updatedAt: oaMeta.updatedAt };
        applyTheme(S.theme, { persist: false });
        applyStaticLabels();
        const pending = S.pendingNavRestore;
        S.pendingNavRestore = null;
        if (pending && pending.projectId) {
          await restoreTargetNav(pending);
        } else {
          await loadHome({ push: false });
        }
      } catch (err) {
        if (err && err.name !== "AbortError") toast(err.message);
      }
    },
    "web-reopen-workspace": async () => {
      if (!FSStore()) return;
      try {
        const res = await FSStore().requestWorkspacePermission();
        await syncWebWorkspaceState();
        if (res.status === "ready") {
          await loadPreferencesFromDisk();
          await hydrateCohereQuotaFromStores();
          await hydrateSavedLogo();
          const oaMeta = await offlineAssetsManager.hydrateMetaFromWorkspace();
          if (oaMeta) S.offlineAssets = { status: "ready", done: oaMeta.totalCount, total: oaMeta.totalCount, pct: 100, savedCount: oaMeta.savedCount, updatedAt: oaMeta.updatedAt };
          applyTheme(S.theme, { persist: false });
          applyStaticLabels();
          const pending = S.pendingNavRestore;
          S.pendingNavRestore = null;
          if (pending && pending.projectId) {
            await restoreTargetNav(pending);
          } else {
            await loadHome({ push: false });
          }
        }
      } catch (err) { toast(err.message); }
    },
    "download-offline-assets": () => downloadOfflineAssetsNow(),
    "regenerate-metadata": () => {
      if (S.projectId && S.mediaId && S.textsDoc) {
        generateWebMetadataInBackground(S.projectId, S.mediaId, S.textsDoc, { notify: true }).catch(() => {});
      }
    },
    "web-reselect-video": async () => {
      if (!isWebMode()) return;
      try {
        if (typeof window.showOpenFilePicker === "function") {
          const [fh] = await window.showOpenFilePicker({
            multiple: false,
            types: [{ description: "Video", accept: { "video/*": WEB_VIDEO_PICKER_EXTS } }],
          });
          if (!fh) return;
          const file = await fh.getFile();
          S.localFile = file;
          stageSrc = "";
          if (S.view === "hub") renderHub();
          else renderSurvey();
          return;
        }
      } catch (err) {
        if (err && err.name === "AbortError") return;
      }
      const inp = document.createElement("input");
      inp.type = "file";
      inp.accept = WEB_VIDEO_ACCEPT;
      inp.onchange = () => {
        if (inp.files && inp.files[0]) {
          S.localFile = inp.files[0];
          stageSrc = "";
          if (S.view === "hub") renderHub();
          else renderSurvey();
        }
      };
      inp.click();
    },
    "hub-social": (el) => {
      const c = S.hub.shorts.find((x) => x.id === el.dataset.id);
      if (c) { S.social = socialFromClip(c); renderHub(); }
    },
    copy: (el) => copyKind(el.dataset.kind),
    "goto-step": (el) => gotoStep(Number(el.dataset.step)),
    "choose-file": async () => {
      if (!S.project && !S.draftName.trim()) { toast(T("toast_write_name_first")); return; }
      if (isWebMode() && typeof window.showOpenFilePicker === "function") {
        try {
          const [fh] = await window.showOpenFilePicker({
            multiple: false,
            types: [{ description: "Video", accept: { "video/*": WEB_VIDEO_PICKER_EXTS } }],
          });
          if (fh) {
            const f = await fh.getFile();
            await handleVideoFile(f, fh);
            return;
          }
        } catch (err) {
          if (err && err.name === "AbortError") return;
        }
      }
      const i = document.querySelector("[data-file-video]"); if (i) i.click();
    },
    "pick-media": (el) => {
      const m = S.project.source_media.find((x) => x.id === el.dataset.id);
      selectMedia(m, null); S.localThumb = null;
      startBackgroundTranscription(S.projectId, S.mediaId).catch(() => {});
      loadShorts().then(renderSurvey);
      renderSurvey();
    },
    "short-dur": (el) => { S.shortDuration = Number(el.dataset.value); renderSurvey(); },
    "find-short": () => findShort(),
    "use-short": (el) => { const c = S.shorts.find((x) => x.id === el.dataset.id); if (c) { applyClip(c); renderSurvey(); } },
    "web-logout": () => webLogout(),
    "toggle-login-pass": (el) => {
      const inp = document.querySelector("[data-web-login-pass]");
      if (!inp) return;
      const show = inp.type === "password";
      inp.type = show ? "text" : "password";
      el.innerHTML = show ? ICONS.eyeOff : ICONS.eye;
      const lbl = show ? T("login_hide_pass") : T("login_show_pass");
      el.setAttribute("aria-label", lbl);
      el.title = lbl;
    },
    "preview-short": (el) => {
      const id = el.dataset.id;
      const same = S.shortPreviewClipId === id;
      ShortPreview.stop();
      S.shortPreviewClipId = same ? null : id;
      if (S.view === "hub") renderHub();
      else renderSurvey();
    },
    "sp-close": () => {
      ShortPreview.stop();
      S.shortPreviewClipId = null;
      if (S.view === "hub") renderHub();
      else renderSurvey();
    },
    "sp-play": () => ShortPreview.togglePlay(),
    "sp-loop": () => {
      S.shortPreviewLoop = !S.shortPreviewLoop;
      ShortPreview.syncUi();
    },
    "sp-mute": () => {
      const v = ShortPreview.videoEl;
      S.shortPreviewMuted = !S.shortPreviewMuted;
      if (v) {
        v.muted = S.shortPreviewMuted;
        if (!S.shortPreviewMuted && v.volume === 0) {
          v.volume = 0.85;
          S.shortPreviewVol = 0.85;
        }
      }
      const volEl = document.querySelector("[data-sp-vol]");
      if (volEl) volEl.value = String(S.shortPreviewMuted ? 0 : S.shortPreviewVol);
      ShortPreview.syncUi();
    },
    "delete-short": async (el) => {
      try {
        if (S.shortPreviewClipId === el.dataset.id) {
          ShortPreview.stop();
          S.shortPreviewClipId = null;
        }
        if (isWebMode() && FSStore()) {
          const all = (await FSStore().readJson(S.projectId, "_dati_app/shorts_history.json").catch(() => [])) || [];
          const kept = all.filter((c) => String(c.id) !== String(el.dataset.id));
          await FSStore().writeJson(S.projectId, "_dati_app/shorts_history.json", kept);
          if (S.activeClip && S.activeClip.id === el.dataset.id) S.activeClip = null;
          await loadShorts(); renderSurvey();
          return;
        }
        await api(`/api/projects/${S.projectId}/shorts/${el.dataset.id}`, { method: "DELETE" });
        if (S.activeClip && S.activeClip.id === el.dataset.id) S.activeClip = null;
        await loadShorts(); renderSurvey();
      } catch (err) { toast(err.message); }
    },
    "choose-translate": (el) => {
      const yes = el.dataset.value === "true";
      S.settings.translate_enabled = yes;
      if (!yes) S.settings.subtitle_style.language_mode = "ar_only";
      else if (S.settings.subtitle_style.language_mode === "ar_only") S.settings.subtitle_style.language_mode = "both_it_top";
      saveSettings();
      renderSurvey();
    },
    "retry-bg": () => {
      const entry = activeBg();
      if (entry) {
        if (entry.trStatus === "error") { entry.trStatus = "idle"; entry.trError = ""; entry.trQuotaExhausted = false; }
        if (entry.tlStatus === "error") { entry.tlStatus = "idle"; entry.tlError = ""; }
        entry.ready = false;
      }
      const { trimStart, trimEnd } = activeTrimBounds();
      ensureTextsReady(S.projectId, S.mediaId, {
        translate: Boolean(S.settings.translate_enabled),
        trimStart,
        trimEnd,
      }).catch(() => {});
      renderSurvey();
    },
    "switch-asr-groq-retry": () => {
      setActiveAsrProvider("groq", { persist: true, notify: true });
      const entry = activeBg();
      if (entry) {
        entry.trStatus = "idle";
        entry.trError = "";
        entry.trQuotaExhausted = false;
        entry.tlStatus = "idle";
        entry.tlError = "";
        entry.ready = false;
      }
      const { trimStart, trimEnd } = activeTrimBounds();
      ensureTextsReady(S.projectId, S.mediaId, {
        translate: Boolean(S.settings.translate_enabled),
        trimStart,
        trimEnd,
      }).catch(() => {});
      renderSurvey();
    },
    "asr-pop-close": () => {
      S.asrPopoverOpen = false;
      renderAsrWidget();
    },
    "asr-pick-provider": (el) => {
      const p = el.dataset.provider === "groq" ? "groq" : "cohere";
      setActiveAsrProvider(p, { persist: true, notify: true });
    },
    "retranslate-seg-it": (el) => {
      triggerSingleSegmentArToIt(el.dataset.segId, { force: true });
    },
    "reset-seg-original": (el) => {
      ensureOneWayDocScope();
      const seg = S.textsDoc && Array.isArray(S.textsDoc.segments)
        ? S.textsDoc.segments.find((x) => x.id === el.dataset.segId)
        : null;
      if (seg) Promise.resolve(oneWayArToIt.resetSegment(seg)).catch(() => {});
    },
    "step4-mode": (el) => {
      stopReviewAudio();
      S.step4Mode = el.dataset.mode === "texts" ? "texts" : "style";
      lastActiveSegId = null;
      saveNavState();
      patchStepControls();
    },
    "apply-preset": (el) => {
      Object.assign(S.settings.subtitle_style, PRESETS[el.dataset.key].style);
      rebuildCanvasCues(); saveSettings(); clearFfmpegOverlayDom(); patchStepControls();
    },
    "quick-size": (el) => {
      const v = Number(el.dataset.value);
      S.settings.subtitle_style.arabic_font_size = v;
      S.settings.subtitle_style.italian_font_size = v;
      saveSettings(); clearFfmpegOverlayDom(); patchStepControls();
    },
    "apply-custom": (el) => {
      const c = loadCustom().find((x) => x.id === el.dataset.id);
      if (!c) return;
      S.selectedTemplateId = c.id;
      if (c.style) Object.assign(S.settings.subtitle_style, c.style);
      if (c.title) {
        Object.assign(S.settings.title_overlay, {
          preset: c.title.preset ?? S.settings.title_overlay.preset,
          duration_seconds: c.title.duration_seconds !== undefined ? c.title.duration_seconds : S.settings.title_overlay.duration_seconds,
          top_margin_percent: c.title.top_margin_percent ?? S.settings.title_overlay.top_margin_percent,
          title_font_size: c.title.title_font_size ?? S.settings.title_overlay.title_font_size,
        });
      }
      if (c.background_fill_mode === "blur" || c.background_fill_mode === "black") {
        S.settings.background_fill_mode = c.background_fill_mode;
      }
      rebuildCanvasCues(); ensureFontFaceLoaded(S.settings.subtitle_style.font_family);
      saveSettings(); clearFfmpegOverlayDom(); patchStepControls();
    },
    "delete-custom": (el) => {
      const id = el.dataset.id;
      if (S.selectedTemplateId === id) S.selectedTemplateId = null;
      if (S.defaultPresetId === id) {
        S.defaultPresetId = null;
        try { window.localStorage.removeItem(DEFAULT_PRESET_KEY); } catch { /* ignore */ }
      }
      saveCustom(loadCustom().filter((x) => x.id !== id));
      patchStepControls();
      toast(T("toast_deleted"), true);
    },
    "tpl-save-new": () => {
      const inp = document.querySelector("[data-tpl-name-input]");
      const rawName = (inp ? inp.value : S.newTemplateName || "").trim().slice(0, 50);
      const name = rawName || `${S.settings.subtitle_style.font_family || "Cairo"} ${S.settings.subtitle_style.arabic_font_size || 100}`;
      const id = `cp-${Date.now()}`;
      const entry = {
        id,
        name,
        style: { ...S.settings.subtitle_style },
        title: {
          preset: S.settings.title_overlay.preset,
          duration_seconds: S.settings.title_overlay.duration_seconds,
          top_margin_percent: S.settings.title_overlay.top_margin_percent,
          title_font_size: S.settings.title_overlay.title_font_size,
        },
        background_fill_mode: S.settings.background_fill_mode === "black" ? "black" : "blur",
      };
      S.selectedTemplateId = id;
      S.newTemplateName = "";
      saveCustom([entry, ...loadCustom().filter((x) => x.name.toLowerCase() !== name.toLowerCase())]);
      patchStepControls();
      toast(T("toast_preset_saved", name), true);
    },
    "tpl-update": (el) => {
      const id = el.dataset.id;
      const list = loadCustom();
      const target = list.find((x) => x.id === id);
      if (!target) return;
      const updated = list.map((x) => (x.id === id
        ? {
            ...x,
            style: { ...S.settings.subtitle_style },
            title: {
              preset: S.settings.title_overlay.preset,
              duration_seconds: S.settings.title_overlay.duration_seconds,
              top_margin_percent: S.settings.title_overlay.top_margin_percent,
              title_font_size: S.settings.title_overlay.title_font_size,
            },
            background_fill_mode: S.settings.background_fill_mode === "black" ? "black" : "blur",
          }
        : x));
      S.selectedTemplateId = id;
      saveCustom(updated);
      patchStepControls();
      toast(T("toast_template_updated", target.name), true);
    },
    "tpl-set-default": (el) => {
      const id = el.dataset.id;
      const target = loadCustom().find((x) => x.id === id);
      if (!target) return;
      S.defaultPresetId = S.defaultPresetId === id ? null : id;
      try {
        if (S.defaultPresetId) window.localStorage.setItem(DEFAULT_PRESET_KEY, S.defaultPresetId);
        else window.localStorage.removeItem(DEFAULT_PRESET_KEY);
      } catch { /* ignore */ }
      persistPreferencesToDisk();
      patchStepControls();
      if (S.defaultPresetId) toast(T("toast_template_default", target.name), true);
    },
    "title-size-step": (el) => {
      if (!S.settings) return;
      const delta = Number(el.dataset.delta) || 0;
      const cur = Number(S.settings.title_overlay.title_font_size) || DEFAULT_TITLE.title_font_size;
      const next = Math.min(130, Math.max(28, Math.round(cur + delta)));
      S.settings.title_overlay.title_font_size = next;
      document.querySelectorAll("[data-title-size-val]").forEach((n) => { n.textContent = `${next}px`; });
      document.querySelectorAll('input[data-path="title_overlay.title_font_size"]').forEach((r) => { r.value = String(next); });
      afterChange("title_overlay.title_font_size", { patchControls: false, fullRerender: false });
    },
    "pick-preview-overlay": (el) => {
      const next = el.dataset.ov || "none";
      S.previewOverlay = ["none", "youtube_shorts", "tiktok"].includes(next) ? next : "none";
      const controls = document.querySelector(".flow-ov-controls");
      if (controls) {
        controls.querySelectorAll('[data-action="pick-preview-overlay"]').forEach((b) => {
          b.classList.toggle("is-active", b.dataset.ov === S.previewOverlay);
        });
      }
      // Update stage overlay & controls smoothly without recreating <video>/<canvas>
      const stageCol = document.querySelector(".flow-stage-col");
      if (stageCol) {
        syncPreviewOverlayDom();
        const oldMeta = stageCol.querySelector(".flow-ov-meta-row");
        if (S.previewOverlay === "none") {
          if (oldMeta) oldMeta.remove();
        } else if (!oldMeta && controls) {
          const row = document.createElement("div");
          row.className = "flow-ov-meta-row";
          row.innerHTML = `<input type="text" class="flow-ov-channel-input" data-ov-channel-input maxlength="60" value="${esc(S.channelName)}" placeholder="${esc(T("s4_ov_channel_ph"))}"><span data-ov-counter-wrap>${buildPreviewCounterHtml()}</span>`;
          controls.appendChild(row);
        }
      }
    },
    "choose-logo": () => { const i = document.querySelector("[data-file-logo]"); if (i) i.click(); },
    "remove-logo": () => removeSavedLogo(),
    "dl-subtitles": (el) => downloadSubtitlesFile(el.dataset.format || "srt", el.dataset.mode || "both"),
    "capture-cover-hd": () => captureStageCoverHd(),
    "stage-speed": (el) => {
      const rate = Number(el.dataset.rate) || 1;
      const clamped = [0.75, 1, 1.25, 1.5].includes(rate) ? rate : 1;
      S.stagePlaybackRate = clamped;
      if (stageVideo) {
        try { stageVideo.playbackRate = clamped; } catch { /* ignore */ }
      }
      if (stageMusicAudio) {
        try { stageMusicAudio.playbackRate = clamped; } catch { /* ignore */ }
      }
      document.querySelectorAll('[data-action="stage-speed"]').forEach((b) => {
        b.classList.toggle("is-active", Number(b.dataset.rate) === clamped);
      });
    },
    "toggle-fr": () => {
      S.frOpen = !S.frOpen;
      patchStepControls();
      if (S.frOpen) {
        const inp = document.querySelector("[data-fr-find]");
        if (inp) window.setTimeout(() => inp.focus(), 10);
      }
    },
    "fr-scope": (el) => {
      const sc = el.dataset.scope;
      S.frScope = ["both", "ar", "it"].includes(sc) ? sc : "both";
      patchStepControls();
    },
    "editor-filter": (el) => {
      S.editorFilter = el.dataset.filter === "modified" ? "modified" : "all";
      patchStepControls();
    },
    "apply-fr": () => {
      if (!S.textsDoc || !Array.isArray(S.textsDoc.segments) || !S.frFind) return;
      ensureOneWayDocScope();
      const { lo, hi, isTrimmed } = trimWindow();
      const visible = isTrimmed
        ? S.textsDoc.segments.filter((s) => s.end >= lo - 0.5 && s.start <= hi + 0.5)
        : S.textsDoc.segments;
      for (const s of visible) oneWayArToIt.ensureOriginalSnapshot(s);
      const prevById = new Map(visible.map((s) => [s.id, { ar: s.ar, it: s.it }]));
      const res = applyFindReplaceSegments(visible, {
        find: S.frFind,
        replace: S.frReplace,
        scope: S.frScope,
      });
      if (!res.totalMatches) {
        toast(T("ed_fr_none"));
        return;
      }
      for (const seg of visible) {
        const prev = prevById.get(seg.id);
        if (!prev) continue;
        if (seg.ar !== prev.ar) {
          if (AudioExtractor() && typeof AudioExtractor().realignSegmentWords === "function") {
            if (!Array.isArray(seg._baseWords)) {
              seg._baseWords = Array.isArray(seg.words) ? seg.words.map((w) => ({ ...w })) : [];
            }
            seg.words = AudioExtractor().realignSegmentWords(seg._baseWords, seg.ar, seg.start, seg.end);
          }
          oneWayArToIt.noteSegmentEdit(seg, "ar", seg.ar);
        }
        if (seg.it !== prev.it) {
          oneWayArToIt.noteSegmentEdit(seg, "it", seg.it);
        }
      }
      rebuildCanvasCues();
      scheduleTextAutosave();
      patchStepControls();
      toast(T("ed_fr_done", res.totalMatches), true);
    },
    "add-social-tag": () => {
      if (!S.social) return;
      const inp = document.querySelector("[data-tag-add-input]");
      const raw = inp ? inp.value : "";
      if (!raw.trim()) return;
      const cur = Array.isArray(S.social.tagList) ? S.social.tagList : parseTagTokens(S.social.tags);
      const res = addTagsWithinLimit(cur, raw, YT_TAGS_MAX_CHARS);
      if (res.addedCount > 0) {
        syncSocialTagList(res.list);
      }
      if (res.rejectedLimit) {
        toast(T("tags_limit_reached"));
      }
    },
    "remove-social-tag": (el) => {
      if (!S.social) return;
      const idx = Number(el.dataset.idx);
      const cur = Array.isArray(S.social.tagList) ? [...S.social.tagList] : parseTagTokens(S.social.tags);
      if (!Number.isInteger(idx) || idx < 0 || idx >= cur.length) return;
      cur.splice(idx, 1);
      syncSocialTagList(cur);
    },
    "choose-font": () => { const i = document.querySelector("[data-file-font]"); if (i) i.click(); },
    "jump-seg": (el) => seekStageTo(Number(el.dataset.start) + 0.05, { play: false }),
    "play-seg": (el) => {
      const seg = S.textsDoc && S.textsDoc.segments.find((x) => x.id === el.dataset.segId);
      if (seg) playReviewSegment(seg);
    },
    "save-texts": () => saveEditedTexts({ silent: false }),
    "stage-skip": (el) => skipStageBy(Number(el.dataset.delta || 0)),
    "stage-play": () => {
      if (!stageVideo) return;
      stopReviewAudio({ pauseVideo: false });
      clearFfmpegOverlayDom();
      if (stageVideo.paused) {
        const { lo, hi } = trimWindow();
        if (stageVideo.currentTime < lo || stageVideo.currentTime >= hi) stageVideo.currentTime = lo;
        stageVideo.play().catch(() => {});
      } else {
        stageVideo.pause();
      }
    },
    "stage-mute": () => {
      if (!stageVideo) return;
      stageVideo.muted = !stageVideo.muted;
      stageMusicAudio.muted = stageVideo.muted;
      const b = document.querySelector("[data-stage-mute-btn]");
      if (b) b.textContent = stageVideo.muted ? "🔇" : "🔊";
    },
    "verify-ffmpeg": () => verifyFfmpegFrame(),
    "clear-ffmpeg-check": () => { clearFfmpegCheck(); renderSurvey(); },
    "choose-music": () => { const i = document.querySelector("[data-file-music]"); if (i) i.click(); },
    "play-track": (el) => togglePlayTrack(el.dataset.id),
    "select-music-none": () => {
      if (!S.settings) return;
      stageMusicSync.clearMusic();
      saveSettings();
      patchStepControls();
    },
    "select-music-track": (el) => {
      if (!S.settings || !el.dataset.id) return;
      Promise.resolve(stageMusicSync.selectTrackAndPlay(el.dataset.id)).catch(() => {});
      saveSettings();
      patchStepControls();
    },
    "mix-preview": () => generateMixPreview(),
    "pick-crop-preset": (el) => {
      if (!S.settings) return;
      const pct = Math.min(100, Math.max(0, Number(el.dataset.pct) || 0));
      S.settings.crop_position = el.dataset.pos || "center";
      S.settings.crop_offset_percent = pct;
      saveSettings();
      clearFfmpegOverlayDom();
      patchStepControls();
    },
    "pick-engine": (el) => {
      S.renderEngine = el.dataset.engine === "browser" && S.browserCaps.supported ? "browser" : "server";
      patchStepControls();
    },
    render: () => startFinalRender(),
    "cancel-render": () => cancelRender(),
    "yt-save-to-music": (el) => saveDownloadedMp3ToMusic(el.dataset.jobId, el.dataset.fn),
  };

  function seekPositionFromPointer(wrap, clientX) {
    const rect = wrap.getBoundingClientRect();
    const frac = Math.max(0, Math.min(1, (clientX - rect.left) / Math.max(1, rect.width)));
    const { lo, hi } = trimWindow();
    return { frac, rel: frac * (hi - lo), abs: lo + frac * (hi - lo) };
  }

  function bindEvents() {
    // Dedicated instant review audio listeners (/audio)
    const revEl = reviewAudioEl();
    if (revEl) {
      revEl.addEventListener("canplay", () => { S.reviewAudioReady = true; });
      revEl.addEventListener("timeupdate", () => {
        if (S.reviewSegEnd != null && revEl.currentTime >= S.reviewSegEnd) {
          stopReviewAudio();
        }
      });
      revEl.addEventListener("ended", () => stopReviewAudio());
    }

    document.addEventListener("click", (ev) => {
      const pick = ev.target.closest("[data-pick-path]");
      const action = ev.target.closest("[data-action]");
      if (action && !(pick && pick.contains(action) && !action.contains(pick))) {
        const fn = ACTIONS[action.dataset.action];
        if (fn) {
          ev.preventDefault();
          ev.stopPropagation();
          Promise.resolve(fn(action)).catch((err) => {
            console.warn("ClipFlow action error:", err);
          });
        }
        return;
      }
      if (pick && S.settings) {
        const val = parseVal(pick.dataset.pickValue, pick.dataset.pickType);
        setPath(S.settings, pick.dataset.pickPath, val);
        const onStageStep = [4, 5, 6, 7, 8].includes(S.step);
        afterChange(pick.dataset.pickPath, { patchControls: onStageStep, fullRerender: !onStageStep });
        return;
      }
      const card = ev.target.closest("[data-text-card]");
      if (card && !ev.target.closest("textarea")) {
        // Clicking the card aligns the visual frame immediately without slowing audio
        seekStageTo(Number(card.dataset.segStart) + 0.05, { play: false, silent: true });
      }
    });

    // Username + Password Login form submission (Enter or button click)
    document.addEventListener("submit", (ev) => {
      const form = ev.target && ev.target.closest ? ev.target.closest("[data-web-login-form]") : null;
      if (!form) return;
      ev.preventDefault();
      const userEl = form.querySelector("[data-web-login-user]");
      const passEl = form.querySelector("[data-web-login-pass]");
      submitWebLogin(userEl ? userEl.value : "", passEl ? passEl.value : "");
    });

    // Lazy on-demand font loading when hovering or focusing any font card
    document.addEventListener("pointerenter", (ev) => {
      const card = ev.target && ev.target.closest ? ev.target.closest(".flow-font-card[data-font-family]") : null;
      if (card && card.dataset.fontFamily) loadFontFamilyLazy(card.dataset.fontFamily);
    }, true);
    document.addEventListener("focusin", (ev) => {
      const card = ev.target && ev.target.closest ? ev.target.closest(".flow-font-card[data-font-family]") : null;
      if (card && card.dataset.fontFamily) loadFontFamilyLazy(card.dataset.fontFamily);
    });

    // Smooth custom LTR seek bar pointer scrubbing + Short preview scrub + Step 6 Free Logo Canvas Drag & Drop
    document.addEventListener("pointerdown", (ev) => {
      // 1) Free Logo Drag & Drop directly on Canvas (Step 6 ONLY)
      const stageCanvas = ev.target && ev.target.closest ? ev.target.closest("[data-stage-canvas]") : null;
      if (stageCanvas && isLogoDragModeActive() && Compositor()) {
        const iw = Number(S.logoImage.naturalWidth || S.logoImage.width || 0);
        const ih = Number(S.logoImage.naturalHeight || S.logoImage.height || 0);
        if (iw > 0 && ih > 0) {
          const { cx, cy } = canvasPointFromPointer(stageCanvas, ev.clientX, ev.clientY);
          const rect = Compositor().computeLogoDrawRect(stageCanvas.width, stageCanvas.height, iw, ih, S.settings.logo_overlay);
          const hitPad = Math.max(24, Math.round(Math.min(stageCanvas.width, stageCanvas.height) * 0.03));
          const insideLogo = cx >= rect.x - hitPad && cx <= rect.x + rect.w + hitPad
            && cy >= rect.y - hitPad && cy <= rect.y + rect.h + hitPad;
          if (insideLogo) {
            ev.preventDefault();
            logoDragState.active = true;
            logoDragState.pointerId = ev.pointerId;
            logoDragState.offsetX = cx - rect.x;
            logoDragState.offsetY = cy - rect.y;
            logoDragState.rectW = rect.w;
            logoDragState.rectH = rect.h;
            if (typeof stageCanvas.setPointerCapture === "function") {
              try { stageCanvas.setPointerCapture(ev.pointerId); } catch { /* ignore */ }
            }
            CanvasLoop.markDirty();
            return;
          }
        }
      }

      const spWrap = ev.target.closest("[data-sp-scrub]");
      if (spWrap) {
        ev.preventDefault();
        ShortPreview.scrubbing = true;
        if (spWrap.setPointerCapture) spWrap.setPointerCapture(ev.pointerId);
        const rect = spWrap.getBoundingClientRect();
        ShortPreview.seekFraction((ev.clientX - rect.left) / Math.max(1, rect.width));
        return;
      }
      const wrap = ev.target.closest("[data-seek-wrap]");
      if (!wrap) return;
      ev.preventDefault();
      isScrubbing = true;
      wrap.classList.add("is-dragging");
      if (wrap.setPointerCapture) wrap.setPointerCapture(ev.pointerId);
      const pos = seekPositionFromPointer(wrap, ev.clientX);
      seekStageTo(pos.abs, { play: false });
      const tip = wrap.querySelector("[data-seek-tip]");
      if (tip) { tip.hidden = false; tip.style.left = `${(pos.frac * 100).toFixed(2)}%`; tip.textContent = fmtClock(pos.rel); }
    });
    document.addEventListener("pointermove", (ev) => {
      if (logoDragState.active && S.settings?.logo_overlay) {
        const stageCanvas = document.querySelector("[data-stage-canvas]");
        if (stageCanvas) {
          ev.preventDefault();
          const { cx, cy } = canvasPointFromPointer(stageCanvas, ev.clientX, ev.clientY);
          const availX = Math.max(1, stageCanvas.width - logoDragState.rectW);
          const availY = Math.max(1, stageCanvas.height - logoDragState.rectH);
          const nx = Math.max(0, Math.min(availX, cx - logoDragState.offsetX));
          const ny = Math.max(0, Math.min(availY, cy - logoDragState.offsetY));
          const xPct = Math.round((nx / availX) * 10000) / 10000;
          const yPct = Math.round((ny / availY) * 10000) / 10000;
          S.settings.logo_overlay.x_pct = xPct;
          S.settings.logo_overlay.y_pct = yPct;
          S.settings.logo_overlay.position = "custom";
          const pill = document.querySelector("[data-logo-coords-pill]");
          if (pill) pill.textContent = `X ${Math.round(xPct * 100)}% · Y ${Math.round(yPct * 100)}%`;
          CanvasLoop.markDirty();
        }
        return;
      }
      if (ShortPreview.scrubbing) {
        const spWrap = document.querySelector("[data-sp-scrub]");
        if (spWrap) {
          const rect = spWrap.getBoundingClientRect();
          ShortPreview.seekFraction((ev.clientX - rect.left) / Math.max(1, rect.width));
        }
        return;
      }
      const wrap = ev.target.closest("[data-seek-wrap]") || (isScrubbing ? document.querySelector("[data-seek-wrap]") : null);
      if (!wrap) return;
      const pos = seekPositionFromPointer(wrap, ev.clientX);
      const tip = wrap.querySelector("[data-seek-tip]");
      if (tip) { tip.hidden = false; tip.style.left = `${(pos.frac * 100).toFixed(2)}%`; tip.textContent = fmtClock(pos.rel); }
      if (isScrubbing) seekStageTo(pos.abs, { play: false });
    });
    const finishLogoDrag = () => {
      if (!logoDragState.active) return;
      const pid = logoDragState.pointerId;
      logoDragState.active = false;
      logoDragState.pointerId = null;
      const stageCanvas = document.querySelector("[data-stage-canvas]");
      if (stageCanvas && pid != null && typeof stageCanvas.releasePointerCapture === "function") {
        try { stageCanvas.releasePointerCapture(pid); } catch { /* ignore */ }
      }
      persistLogoPlacementDebounced();
      saveSettings();
      patchStepControls();
      CanvasLoop.markDirty();
    };
    document.addEventListener("pointerup", () => {
      finishLogoDrag();
      if (ShortPreview.scrubbing) {
        ShortPreview.scrubbing = false;
      }
      if (!isScrubbing) return;
      isScrubbing = false;
      const wrap = document.querySelector("[data-seek-wrap]");
      if (wrap) {
        wrap.classList.remove("is-dragging");
        const tip = wrap.querySelector("[data-seek-tip]");
        if (tip) tip.hidden = true;
      }
    });
    document.addEventListener("pointercancel", () => {
      finishLogoDrag();
    });
    document.addEventListener("pointerout", (ev) => {
      const wrap = ev.target.closest("[data-seek-wrap]");
      if (!wrap || isScrubbing) return;
      if (!wrap.contains(ev.relatedTarget)) {
        const tip = wrap.querySelector("[data-seek-tip]");
        if (tip) tip.hidden = true;
      }
    });

    document.addEventListener("input", (ev) => {
      const el = ev.target;
      if (el.matches("[data-flow-name]")) {
        S.draftName = el.value;
        const ok = Boolean(S.draftName.trim());
        const drop = document.querySelector("[data-dropzone]");
        if (drop) {
          drop.classList.toggle("is-disabled", !ok);
          drop.setAttribute("aria-disabled", String(!ok));
          drop.tabIndex = ok ? 0 : -1;
        }
        const hint = document.querySelector("[data-name-hint]");
        if (hint) hint.hidden = ok;
        updateWhere();
        updateNextButtonState();
      } else if (el.matches("[data-music-vol-slider]") && S.settings) {
        const { pct } = stageMusicSync.updateVolumePercent(el.value);
        const out = document.querySelector("[data-music-vol-val]");
        if (out) out.textContent = `${pct}%`;
        exclusiveMusicPreview.setVolumePercent(pct);
        saveSettings();
      } else if (el.matches("[data-pan-slider]") && S.settings) {
        const pct = Math.min(100, Math.max(0, Math.round(Number(el.value) || 0)));
        S.settings.crop_offset_percent = pct;
        S.settings.crop_position = pct <= 15 ? "left" : pct >= 85 ? "right" : "center";
        const out = document.querySelector("[data-pan-val]");
        if (out) out.textContent = `${pct}%`;
        const presetsWrap = document.querySelector("[data-crop-presets]");
        if (presetsWrap) {
          presetsWrap.querySelectorAll("button").forEach((b) => {
            b.classList.toggle("is-active", Math.abs(pct - Number(b.dataset.pct)) <= 5);
          });
        }
        saveSettings();
        clearFfmpegOverlayDom();
        CanvasLoop.markDirty();
      } else if (el.matches("[data-action-size-both]") && S.settings) {
        const v = Number(el.value);
        if (Number.isFinite(v)) {
          S.settings.subtitle_style.arabic_font_size = v;
          S.settings.subtitle_style.italian_font_size = v;
          const out = el.closest(".flow-field")?.querySelector(".flow-val, .flow-val-pill");
          if (out) out.textContent = `${v}px`;
          saveSettings(); clearFfmpegOverlayDom(); CanvasLoop.markDirty();
        }
      } else if (el.matches("[data-path]") && S.settings) {
        const raw = el.type === "checkbox" ? el.checked : el.value;
        setPath(S.settings, el.dataset.path, parseVal(raw, el.dataset.type));
        const out = el.closest("label, .flow-field")?.querySelector(".flow-val, .flow-val-pill");
        if (out && el.type === "range") out.textContent = `${el.value}${el.dataset.unit || ""}`;
        afterChange(el.dataset.path, { patchControls: false, fullRerender: false });
      } else if (el.matches("[data-tpl-name-input]")) {
        S.newTemplateName = el.value;
      } else if (el.matches("[data-ov-channel-input]")) {
        S.channelName = el.value;
        try { window.localStorage.setItem(CHANNEL_KEY, S.channelName.trim() || DEFAULT_CHANNEL_NAME); } catch { /* ignore */ }
        syncPreviewOverlayDom();
        window.clearTimeout(navPrefsTimer);
        navPrefsTimer = window.setTimeout(() => persistPreferencesToDisk(), 600);
      } else if (el.matches("[data-topic]")) {
        S.topic = el.value;
      } else if (el.matches("[data-text-search]")) {
        S.textSearch = el.value;
        filterTextCardsInPlace();
      } else if (el.matches("[data-fr-find]")) {
        S.frFind = el.value;
        const { lo, hi, isTrimmed } = trimWindow();
        const segs = (S.textsDoc && S.textsDoc.segments) || [];
        const visible = isTrimmed ? segs.filter((s) => s.end >= lo - 0.5 && s.start <= hi + 0.5) : segs;
        const n = countFindMatchesInSegments(visible, S.frFind, S.frScope);
        const pill = document.querySelector("[data-fr-match-pill]");
        if (pill) pill.textContent = T("ed_fr_matches", n);
        const goBtn = document.querySelector('[data-action="apply-fr"]');
        if (goBtn) goBtn.disabled = !S.frFind;
      } else if (el.matches("[data-fr-replace]")) {
        S.frReplace = el.value;
      } else if (el.matches("[data-music-search]")) {
        S.musicSearch = el.value;
        filterMusicCardsInPlace();
      } else if (el.matches("[data-sp-vol]")) {
        const vol = Math.max(0, Math.min(1, Number(el.value) || 0));
        S.shortPreviewVol = vol;
        S.shortPreviewMuted = vol === 0;
        if (ShortPreview.videoEl) {
          ShortPreview.videoEl.volume = vol;
          ShortPreview.videoEl.muted = vol === 0;
        }
        ShortPreview.syncUi();
      } else if (el.matches("[data-seg-id]")) {
        ensureOneWayDocScope();
        const seg = S.textsDoc && S.textsDoc.segments.find((x) => x.id === el.dataset.segId);
        if (seg) {
          const field = el.dataset.segField;
          if (field === "ar" && AudioExtractor() && typeof AudioExtractor().realignSegmentWords === "function") {
            if (!Array.isArray(seg._baseWords)) {
              seg._baseWords = Array.isArray(seg.words) ? seg.words.map((w) => ({ ...w })) : [];
            }
            seg.words = AudioExtractor().realignSegmentWords(seg._baseWords, el.value, seg.start, seg.end);
          }
          oneWayArToIt.noteSegmentEdit(seg, field, el.value);
          syncSegmentItDom(seg.id, { updateValue: false });
          rebuildCanvasCues();
          scheduleTextAutosave();
        }
      }
    });

    // Prevent focusout on Arabic textarea from triggering AR -> IT when clicking the per-segment Reset (↺) button
    let suppressBlurResetSegId = null;
    document.addEventListener("pointerdown", (ev) => {
      const btn = ev.target && ev.target.closest ? ev.target.closest('[data-action="reset-seg-original"]') : null;
      if (btn && btn.dataset.segId) {
        suppressBlurResetSegId = btn.dataset.segId;
        setTimeout(() => { if (suppressBlurResetSegId === btn.dataset.segId) suppressBlurResetSegId = null; }, 400);
      }
    }, true);

    // Strict One-Way AR -> IT trigger on blur of Arabic textarea (NEVER on Italian textarea!)
    document.addEventListener("focusout", (ev) => {
      const el = ev.target;
      if (el && el.matches && el.matches('[data-seg-id][data-seg-field="ar"]')) {
        const nextReset = ev.relatedTarget && ev.relatedTarget.closest
          ? ev.relatedTarget.closest('[data-action="reset-seg-original"]')
          : null;
        if (
          (nextReset && nextReset.dataset.segId === el.dataset.segId)
          || suppressBlurResetSegId === el.dataset.segId
        ) {
          suppressBlurResetSegId = null;
          return;
        }
        triggerSingleSegmentArToIt(el.dataset.segId, { force: false });
      }
    });

    document.addEventListener("change", (ev) => {
      const el = ev.target;
      if (el.matches("[data-file-video]") && el.files[0]) handleVideoFile(el.files[0]);
      else if (el.matches("[data-file-font]") && el.files[0]) uploadFontFile(el.files[0]);
      else if (el.matches("[data-file-logo]") && el.files[0]) handleLogoFileUpload(el.files[0]);
      else if (el.matches("[data-file-music]") && el.files[0]) uploadMusicFile(el.files[0]);
      else if (el.matches("[data-path]") && el.tagName === "SELECT") {
        afterChange(el.dataset.path, { patchControls: false, fullRerender: false });
      }
    });

    document.addEventListener("dragover", (ev) => {
      const z = ev.target.closest("[data-dropzone]");
      if (z && !z.classList.contains("is-disabled")) { ev.preventDefault(); z.classList.add("is-over"); }
    });
    document.addEventListener("dragleave", (ev) => {
      const z = ev.target.closest("[data-dropzone]");
      if (z) z.classList.remove("is-over");
    });
    document.addEventListener("drop", (ev) => {
      const z = ev.target.closest("[data-dropzone]");
      if (!z) return;
      ev.preventDefault(); z.classList.remove("is-over");
      if (z.classList.contains("is-disabled")) { toast(T("toast_write_name_first")); return; }
      if (ev.dataTransfer.files[0]) handleVideoFile(ev.dataTransfer.files[0]);
    });

    document.addEventListener("keydown", (ev) => {
      if ((ev.key === "Enter" || ev.key === " ") && ev.target.matches("[data-dropzone]")) {
        ev.preventDefault(); ACTIONS["choose-file"]();
        return;
      }
      if (ev.key === "Enter" && ev.target === $("flow-yt-url")) {
        ytDownload();
        return;
      }
      if (ev.key === "Enter" && ev.target && ev.target.matches("[data-tpl-name-input]")) {
        ev.preventDefault();
        ACTIONS["tpl-save-new"]();
        return;
      }
      if (ev.key === "Enter" && ev.target && ev.target.matches("[data-tag-add-input]")) {
        ev.preventDefault();
        ACTIONS["add-social-tag"]();
        return;
      }
      const tag = ev.target && ev.target.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || (ev.target && ev.target.isContentEditable)) {
        return;
      }
      if (!stageVideo || !document.querySelector("[data-stage-canvas]")) return;
      if (ev.code === "Space" || ev.key === " ") {
        ev.preventDefault();
        ACTIONS["stage-play"]();
      } else if (ev.key === "ArrowLeft") {
        ev.preventDefault();
        skipStageBy(-5);
      } else if (ev.key === "ArrowRight") {
        ev.preventDefault();
        skipStageBy(5);
      }
    });

    window.addEventListener("popstate", () => {
      if (S.booted) restoreFromUrlOrSession();
    });
    window.addEventListener("hashchange", () => {
      if (S.booted) restoreFromUrlOrSession();
    });

    $("flow-logo-btn").addEventListener("click", () => loadHome({ push: true }));
    $("flow-new-btn").addEventListener("click", () => startNewVideo({ push: true }));
    $("flow-lang-ar").addEventListener("click", () => setLanguage("ar"));
    $("flow-lang-it").addEventListener("click", () => setLanguage("it"));
    $("flow-lang-en").addEventListener("click", () => setLanguage("en"));
    $("flow-theme-btn").addEventListener("click", () => toggleTheme());
    $("flow-asr-toggle").addEventListener("click", (ev) => {
      ev.stopPropagation();
      S.asrPopoverOpen = !S.asrPopoverOpen;
      renderAsrWidget();
    });
    document.addEventListener("click", (ev) => {
      if (!S.asrPopoverOpen) return;
      const widget = $("flow-asr-widget");
      if (widget && !widget.contains(ev.target)) {
        S.asrPopoverOpen = false;
        renderAsrWidget();
      }
    });
    document.addEventListener("keydown", (ev) => {
      if (ev.key === "Escape" && S.asrPopoverOpen) {
        S.asrPopoverOpen = false;
        renderAsrWidget();
      }
    });
    window.addEventListener("resize", () => {
      if (S.asrPopoverOpen) positionAsrPopover();
    });
    window.addEventListener("beforeunload", () => {
      revokeCustomTrackUrls();
      clearFfmpegCheck();
      clearRenderResult();
      clearMixUrl();
      clearHubBlobUrl();
      clearHomeRenderPreviewUrl();
    });
    $("flow-survey-back").addEventListener("click", () => gotoStep(S.step - 1));
    $("flow-survey-next").addEventListener("click", () => gotoStep(S.step + 1));
    $("flow-yt-paste").addEventListener("click", ytPaste);
    $("flow-yt-go").addEventListener("click", ytDownload);
    $("flow-yt-dest").addEventListener("click", (ev) => {
      const btn = ev.target.closest("[data-yt-dest]");
      if (!btn) return;
      S.ytDest = btn.dataset.ytDest;
      for (const b of $("flow-yt-dest").querySelectorAll("[data-yt-dest]")) {
        b.classList.toggle("is-active", b === btn);
      }
    });
  }

  async function detectBrowserRenderCapability() {
    if (!BrowserRenderer() || typeof BrowserRenderer().canRenderInBrowser !== "function") return;
    try {
      const caps = await BrowserRenderer().canRenderInBrowser();
      S.browserCaps = { ...caps, checked: true };
      if (caps.supported) S.renderEngine = "browser";
      if (S.view === "survey" && S.step === STEP_EXPORT) patchStepControls();
    } catch {
      S.browserCaps = { supported: false, checked: true };
    }
  }

  async function init() {
    bindEvents();
    if (Runtime() && typeof Runtime().detect === "function") {
      await Runtime().detect();
    }
    const web = isWebMode();
    document.body.classList.toggle("mode-web-vercel", web);
    if (web && Runtime() && typeof Runtime().getAsrConfig === "function") {
      S.asrConfig = Runtime().getAsrConfig();
      const savedProv = getSavedAsrProvider();
      S.asrProvider = savedProv || (S.asrConfig.default_asr_provider === "groq" ? "groq" : "cohere");
    }
    if (!runtimeFeatures().youtube) {
      $("flow-yt-dock").hidden = true;
    }
    if (web && FSStore()) {
      await FSStore().restoreWorkspaceHandle().catch(() => null);
      await syncWebWorkspaceState();
    }
    if (web && runtimeFeatures().login_auth) {
      await checkWebAuthStatus();
    }
    await loadPreferencesFromDisk();
    await hydrateCohereQuotaFromStores();
    await hydrateSavedLogo();
    const cachedOa = await offlineAssetsManager.hydrateMetaFromWorkspace().catch(() => null);
    if (cachedOa) {
      S.offlineAssets = {
        status: "ready",
        done: cachedOa.totalCount,
        total: cachedOa.totalCount,
        pct: 100,
        savedCount: cachedOa.savedCount,
        updatedAt: cachedOa.updatedAt,
      };
    }
    loadAudioPresets().catch(() => {});
    applyTheme(S.theme, { persist: false });
    applyStaticLabels();
    // Probe browser WebCodecs capability in parallel with deterministic state restore
    detectBrowserRenderCapability();
    await restoreFromUrlOrSession();
    renderWebReconnectBar();
    renderWebTopbarControls();
    if (web && runtimeFeatures().login_auth && !S.webAuth.authenticated) {
      showWebLoginModal();
    }
    S.booted = true;
    saveNavState({ push: false });
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init);
  else init();
})();
