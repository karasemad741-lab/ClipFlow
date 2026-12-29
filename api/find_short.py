from __future__ import annotations

import json
import math
import re
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler
from typing import Any, Callable
from uuid import uuid4

try:
    from api._auth import read_request_body, require_auth, send_json
    from api._llm import ServerlessLLMError, complete_json_chain, parse_json_object
except ImportError:
    from _auth import read_request_body, require_auth, send_json
    from _llm import ServerlessLLMError, complete_json_chain, parse_json_object

MAX_FIND_SHORT_BODY_BYTES = 500_000
MAX_PROMPT_CHARS = 12_000
BLOCK_TARGET_SECONDS = 18.0
MAX_OVERLAP_RATIO = 0.15
YOUTUBE_TAGS_MAX_CHARS = 500
_AR_CHAR_RE = re.compile(r"[\u0600-\u06FF]")
_LATIN_CHAR_RE = re.compile(r"[A-Za-zÀ-ÖØ-öø-ÿ]")
DEFAULT_AR_HASHTAGS = ["#شورتس", "#رييلز", "#مقتطفات"]
DEFAULT_IT_HASHTAGS = ["#shorts", "#reels", "#video"]
DEFAULT_AR_YT_TAGS = ["شورتس", "رييلز", "مقتطفات", "فيديو قصير"]
DEFAULT_IT_YT_TAGS = ["shorts", "reels", "video breve", "italiano"]

SYSTEM_SHORTS_PROMPT = (
    "Sei un editor video esperto di Reels, TikTok e YouTube Shorts. "
    "Rispondi SOLO con un oggetto JSON valido (nessun markdown, nessun testo extra). "
    "Scegli un singolo estratto completo e coinvolgente dai blocchi liberi forniti, "
    "usando gli indici originali start_segment_index e end_segment_index (mai a metà frase), "
    "con durata vicina a target_duration_seconds e ZERO sovrapposizioni con gli intervalli già usati."
)


def normalize_youtube_tags(raw_tags: Any, max_chars: int = YOUTUBE_TAGS_MAX_CHARS) -> str:
    items: list[str] = []
    if isinstance(raw_tags, str):
        items = [part.strip() for part in re.split(r"[,\n;]+", raw_tags)]
    elif isinstance(raw_tags, list):
        for entry in raw_tags:
            if isinstance(entry, str):
                items.extend(part.strip() for part in re.split(r"[,\n;]+", entry))
    seen: set[str] = set()
    cleaned: list[str] = []
    for item in items:
        tag = " ".join(item.lstrip("#").strip().split())
        if not tag:
            continue
        key = tag.casefold()
        if key in seen:
            continue
        seen.add(key)
        cleaned.append(tag)

    parts: list[str] = []
    cur_len = 0
    for tag in cleaned:
        add = len(tag) if not parts else len(tag) + 2
        if cur_len + add > max_chars:
            continue
        parts.append(tag)
        cur_len += add
    return ", ".join(parts)


def normalize_hashtags(raw_hashtags: Any) -> list[str]:
    items: list[str] = []
    if isinstance(raw_hashtags, str):
        items = [part.strip() for part in re.split(r"[\s,;]+", raw_hashtags)]
    elif isinstance(raw_hashtags, list):
        for entry in raw_hashtags:
            if isinstance(entry, str):
                items.extend(part.strip() for part in re.split(r"[\s,;]+", entry))
    seen: set[str] = set()
    result: list[str] = []
    for item in items:
        token = re.sub(r"[^\w\u0600-\u06FF]+", "", item.lstrip("#"))
        if not token:
            continue
        key = token.casefold()
        if key in seen:
            continue
        seen.add(key)
        result.append(f"#{token}")
        if len(result) >= 15:
            break
    return result


def ensure_bilingual_tags(
    hashtags: list[str],
    youtube_tags_str: str,
    *,
    max_chars: int = YOUTUBE_TAGS_MAX_CHARS,
) -> tuple[list[str], str]:
    """Ensure both Arabic and Italian tags appear in hashtags and youtube_tags (<= 500 chars)."""
    ht = list(hashtags)
    has_ar_ht = any(_AR_CHAR_RE.search(h) for h in ht)
    has_it_ht = any(_LATIN_CHAR_RE.search(h) for h in ht)
    if not has_ar_ht:
        ht = normalize_hashtags(ht + DEFAULT_AR_HASHTAGS)
    if not has_it_ht:
        ht = normalize_hashtags(ht + DEFAULT_IT_HASHTAGS)

    yt_items = [p.strip() for p in youtube_tags_str.split(",") if p.strip()]
    ar_items = [t for t in yt_items if _AR_CHAR_RE.search(t)]
    it_items = [t for t in yt_items if _LATIN_CHAR_RE.search(t) and not _AR_CHAR_RE.search(t)]
    if not ar_items:
        ar_items = list(DEFAULT_AR_YT_TAGS)
    if not it_items:
        it_items = list(DEFAULT_IT_YT_TAGS)

    # Interleave Arabic and Italian tags so both languages survive cleanly within the 500-char YouTube cap
    interleaved: list[str] = []
    max_len = max(len(ar_items), len(it_items))
    for i in range(max_len):
        if i < len(ar_items):
            interleaved.append(ar_items[i])
        if i < len(it_items):
            interleaved.append(it_items[i])
    return ht, normalize_youtube_tags(interleaved, max_chars=max_chars)
def compute_overlap_ratio(start_a: float, end_a: float, start_b: float, end_b: float) -> float:
    overlap = max(0.0, min(end_a, end_b) - max(start_a, start_b))
    if overlap <= 0.0:
        return 0.0
    len_a = max(1e-6, end_a - start_a)
    len_b = max(1e-6, end_b - start_b)
    return overlap / min(len_a, len_b)


def _is_non_overlapping(
    start_s: float,
    end_s: float,
    used_clips: list[tuple[float, float]],
) -> bool:
    return all(
        compute_overlap_ratio(start_s, end_s, u_start, u_end) <= MAX_OVERLAP_RATIO
        for u_start, u_end in used_clips
    )


def _find_free_windows(
    segments: list[dict[str, Any]],
    used_clips: list[tuple[float, float]],
    target_duration: int,
    total_duration: float,
) -> list[tuple[int, int]]:
    min_dur = max(8.0, min(target_duration * 0.55, total_duration * 0.5))
    max_dur = max(target_duration * 1.45, target_duration + 20.0)
    candidates: list[tuple[float, int, int]] = []
    n = len(segments)
    for i in range(n):
        start_s = segments[i]["start"]
        best_j: int | None = None
        best_score = float("inf")
        for j in range(i, n):
            end_s = segments[j]["end"]
            dur = end_s - start_s
            if dur > max_dur and best_j is not None:
                break
            if dur < min_dur and j < n - 1:
                continue
            if not _is_non_overlapping(start_s, end_s, used_clips):
                continue
            score = abs(dur - target_duration)
            if score < best_score:
                best_score = score
                best_j = j
            if dur >= target_duration:
                break
        if best_j is not None:
            candidates.append((best_score, i, best_j))
    candidates.sort(key=lambda item: (item[0], item[1]))
    return [(i, j) for _, i, j in candidates]


def _build_compact_prompt_blocks(
    segments: list[dict[str, Any]],
    used_clips: list[tuple[float, float]],
    best_fallback_window: tuple[int, int],
    *,
    max_chars: int = MAX_PROMPT_CHARS,
) -> list[str]:
    free_indices = [
        idx
        for idx, seg in enumerate(segments)
        if _is_non_overlapping(seg["start"], seg["end"], used_clips)
    ]
    if not free_indices:
        free_indices = list(range(best_fallback_window[0], best_fallback_window[1] + 1))

    blocks: list[tuple[int, int, float, float, str]] = []
    cur_start_idx: int | None = None
    cur_end_idx: int | None = None
    cur_start_s = 0.0
    cur_end_s = 0.0
    cur_texts: list[str] = []

    def flush() -> None:
        nonlocal cur_start_idx, cur_end_idx, cur_texts
        if cur_start_idx is None or cur_end_idx is None:
            return
        joined = " ".join(" ".join(cur_texts).split())[:220]
        blocks.append((cur_start_idx, cur_end_idx, cur_start_s, cur_end_s, joined))
        cur_start_idx = None
        cur_end_idx = None
        cur_texts = []

    for idx in free_indices:
        seg = segments[idx]
        text = seg["label_text"]
        if cur_start_idx is None:
            cur_start_idx = idx
            cur_end_idx = idx
            cur_start_s = seg["start"]
            cur_end_s = seg["end"]
            if text:
                cur_texts.append(text)
            continue
        contiguous = idx == (cur_end_idx + 1)
        if not contiguous or (seg["end"] - cur_start_s) > BLOCK_TARGET_SECONDS:
            flush()
            cur_start_idx = idx
            cur_end_idx = idx
            cur_start_s = seg["start"]
            cur_end_s = seg["end"]
            if text:
                cur_texts.append(text)
        else:
            cur_end_idx = idx
            cur_end_s = seg["end"]
            if text:
                cur_texts.append(text)
    flush()

    formatted = [
        f"[seg {s_idx}..{e_idx} | {s_t:.1f}s-{e_t:.1f}s]: {snippet}"
        for s_idx, e_idx, s_t, e_t, snippet in blocks
    ]
    budget = max(1200, max_chars - 1800)
    total_len = sum(len(line) + 1 for line in formatted)
    if total_len <= budget:
        return formatted

    avg_line = max(40, total_len // max(1, len(formatted)))
    max_lines = max(8, budget // avg_line)
    step = max(1, len(formatted) // max_lines)
    sampled = list(range(0, len(formatted), step))
    fb_s, fb_e = best_fallback_window
    for b_idx, (s_idx, e_idx, *_rest) in enumerate(blocks):
        if e_idx >= fb_s and s_idx <= fb_e and b_idx not in sampled:
            sampled.append(b_idx)
            break
    sampled = sorted(set(sampled))

    result: list[str] = []
    used = 0
    for b_idx in sampled:
        line = formatted[b_idx]
        if used + len(line) + 1 > budget:
            break
        result.append(line)
        used += len(line) + 1
    return result


def handle_find_short(
    headers: Any,
    body: bytes,
    *,
    request_sender: Callable[..., Any] | None = None,
    now: int | None = None,
) -> tuple[int, dict[str, Any], list[tuple[str, str]]]:
    ok, auth_status, auth_payload = require_auth(headers, now=now)
    if not ok:
        return (auth_status, auth_payload, [])

    try:
        data = json.loads(body.decode("utf-8")) if body else {}
    except (UnicodeDecodeError, json.JSONDecodeError):
        return (400, {"detail": "Corpo JSON non valido."}, [])
    if not isinstance(data, dict):
        return (400, {"detail": "Corpo JSON non valido."}, [])

    raw_segments = data.get("segments")
    if not isinstance(raw_segments, list) or not raw_segments:
        return (400, {"detail": "Fornisci almeno 1 segmento della trascrizione."}, [])

    segments: list[dict[str, Any]] = []
    max_end = 0.0
    for idx, seg in enumerate(raw_segments):
        if not isinstance(seg, dict):
            continue
        try:
            raw_start = float(seg.get("start") or 0.0)
            raw_end = float(seg.get("end") or raw_start + 0.05)
            if not (math.isfinite(raw_start) and math.isfinite(raw_end)):
                continue
            start = max(0.0, raw_start)
            end = max(start + 0.05, raw_end)
        except (TypeError, ValueError):
            continue
        label_text = str(seg.get("it") or seg.get("text") or seg.get("ar") or "").strip()
        if end > max_end:
            max_end = end
        segments.append(
            {
                "id": str(seg.get("id") or f"seg-{idx + 1:06d}"),
                "start": start,
                "end": end,
                "label_text": label_text,
            }
        )
    if not segments:
        return (400, {"detail": "Nessun segmento valido da analizzare."}, [])

    raw_used = data.get("used_clips") or []
    used_clips: list[tuple[float, float]] = []
    if isinstance(raw_used, list):
        for clip in raw_used:
            if not isinstance(clip, dict):
                continue
            try:
                u_s = float(clip.get("start_seconds") or 0.0)
                u_e = float(clip.get("end_seconds") or 0.0)
                if math.isfinite(u_s) and math.isfinite(u_e) and u_e > u_s:
                    used_clips.append((u_s, u_e))
            except (TypeError, ValueError):
                continue

    try:
        target_duration = int(data.get("target_duration_seconds") or 60)
    except (TypeError, ValueError):
        target_duration = 60
    target_duration = max(15, min(180, target_duration))

    try:
        total_duration = float(data.get("total_duration_seconds") or max_end)
        if not math.isfinite(total_duration):
            total_duration = max_end
    except (TypeError, ValueError):
        total_duration = max_end
    total_duration = max(max_end, total_duration, 1.0)

    topic_hint = str(data.get("topic_hint") or "").strip()[:200] or None

    valid_windows = _find_free_windows(segments, used_clips, target_duration, total_duration)
    if not valid_windows:
        return (
            409,
            {"detail": "Nessun altro intervallo libero disponibile per questa durata."},
            [],
        )

    best_fallback = valid_windows[0]
    compact_blocks = _build_compact_prompt_blocks(
        segments,
        used_clips,
        best_fallback,
        max_chars=MAX_PROMPT_CHARS,
    )
    forbidden_lines = [f"- {u_s:.1f}s–{u_e:.1f}s" for u_s, u_e in used_clips[:20]]
    forbidden_block = "\n".join(forbidden_lines) if forbidden_lines else "Nessun intervallo già usato."
    hint_line = f"\nTema preferito: {topic_hint}" if topic_hint else ""
    base_user_prompt = (
        f"Durata obiettivo: ~{target_duration}s.{hint_line}\n"
        f"INTERVALLI GIÀ USATI (VIETATO sovrapporsi):\n{forbidden_block}\n\n"
        f"BLOCCHI LIBERI (indici originali seg start..end):\n"
        + "\n".join(compact_blocks)
        + "\n\nRestituisci ESCLUSIVAMENTE questo JSON (genera 10–14 hashtags bilingui e 22–35 youtube_tags pertinenti bilingui con parole chiave sia in Arabo sia in Italiano ben bilanciate, sfruttando quasi tutto lo spazio disponibile fino a 500 caratteri totali per youtube_tags senza mai superare i 500 caratteri):\n"
        '{"start_segment_index": 0, "end_segment_index": 3, '
        '"title_hook": "Titolo breve max 70 caratteri", '
        '"social_title": "Titolo per Reels/YouTube", '
        '"social_description": "Descrizione breve in italiano", '
        '"hashtags": ["#شورتس", "#رييلز", "#تأملات", "#shorts", "#reels", "#riflessioni"], '
        '"youtube_tags": "شورتس, مقتطفات, تأملات روحية, عظات, shorts, reels, riflessioni, fede, video breve", '
        '"reason": "Breve motivazione"}'
    )[:MAX_PROMPT_CHARS]

    chosen_range: tuple[int, int] | None = None
    parsed_meta: dict[str, Any] = {}
    for attempt in range(2):
        prompt = base_user_prompt
        if attempt == 1:
            prompt = (
                base_user_prompt[: MAX_PROMPT_CHARS - 240]
                + "\nATTENZIONE: la scelta precedente si sovrapponeva a una clip già usata o aveva indici non validi. "
                f"Scegli un intervallo completamente libero (es. seg {best_fallback[0]}..{best_fallback[1]})."
            )
        try:
            llm_res = complete_json_chain(
                SYSTEM_SHORTS_PROMPT,
                prompt,
                temperature=0.2,
                timeout=15.0,
                max_tokens=1600,
                total_budget_seconds=26.0,
                request_sender=request_sender,
            )
            cand_json = parse_json_object(llm_res.text)
            parsed_meta = cand_json
            start_idx = int(cand_json["start_segment_index"])
            end_idx = int(cand_json["end_segment_index"])
            if 0 <= start_idx <= end_idx < len(segments):
                c_start = segments[start_idx]["start"]
                c_end = segments[end_idx]["end"]
                if c_end > c_start + 1.0 and _is_non_overlapping(c_start, c_end, used_clips):
                    chosen_range = (start_idx, end_idx)
                    break
        except ServerlessLLMError as exc:
            if exc.status_code == 503:
                return (503, {"detail": str(exc)}, [])
            if attempt == 0:
                break
        except Exception:
            continue

    if chosen_range is None:
        chosen_range = best_fallback

    start_idx, end_idx = chosen_range
    start_sec = round(segments[start_idx]["start"], 2)
    end_sec = round(segments[end_idx]["end"], 2)
    duration_sec = round(max(0.5, end_sec - start_sec), 2)

    excerpt_joined = " ".join(
        segments[i]["label_text"] for i in range(start_idx, end_idx + 1) if segments[i]["label_text"]
    ).strip()
    fallback_hook = (
        (excerpt_joined[:68].rstrip(" ,.;:") + "…")
        if len(excerpt_joined) > 70
        else (excerpt_joined or "Clip in evidenza")
    )

    title_hook = str(parsed_meta.get("title_hook") or "").strip()[:160] or fallback_hook[:160]
    social_title = str(parsed_meta.get("social_title") or "").strip()[:200] or title_hook
    social_description = (
        str(parsed_meta.get("social_description") or "").strip()[:2000]
        or excerpt_joined[:400]
    )
    raw_hashtags = normalize_hashtags(parsed_meta.get("hashtags")) or (DEFAULT_AR_HASHTAGS + DEFAULT_IT_HASHTAGS)
    raw_yt_tags = normalize_youtube_tags(
        parsed_meta.get("youtube_tags") or [h.lstrip("#") for h in raw_hashtags]
    )
    hashtags, youtube_tags = ensure_bilingual_tags(raw_hashtags, raw_yt_tags)
    reason = (
        str(parsed_meta.get("reason") or "").strip()[:500]
        or f"Estratto coerente di {round(duration_sec)}s senza sovrapposizioni."
    )

    return (
        200,
        {
            "id": str(uuid4()),
            "start_seconds": start_sec,
            "end_seconds": end_sec,
            "duration_seconds": duration_sec,
            "title_hook": title_hook,
            "social_title": social_title,
            "social_description": social_description,
            "hashtags": hashtags,
            "youtube_tags": youtube_tags,
            "reason": reason,
            "created_at": datetime.now(timezone.utc).isoformat(),
        },
        [],
    )


class handler(BaseHTTPRequestHandler):
    def do_POST(self) -> None:
        ok, auth_status, auth_payload = require_auth(self.headers)
        if not ok:
            send_json(self, auth_status, auth_payload)
            return
        body, err_status, err_payload = read_request_body(self, max_bytes=MAX_FIND_SHORT_BODY_BYTES)
        if err_status is not None or body is None:
            send_json(self, err_status or 400, err_payload or {"detail": "Richiesta non valida."})
            return
        status, payload, extra = handle_find_short(self.headers, body)
        send_json(self, status, payload, extra)

    def log_message(self, format: str, *args: Any) -> None:
        return
