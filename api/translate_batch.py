from __future__ import annotations

import json
import re
import time
from collections import Counter
from http.server import BaseHTTPRequestHandler
from typing import Any, Callable

_AR_CHAR_RE = re.compile(r"[\u0600-\u06FF]")
_LATIN_CHAR_RE = re.compile(r"[A-Za-zÀ-ÖØ-öø-ÿ]")

try:
    from api._auth import read_request_body, require_auth, send_json
    from api._llm import ServerlessLLMError, complete_json_chain, parse_json_object
except ImportError:
    from _auth import read_request_body, require_auth, send_json
    from _llm import ServerlessLLMError, complete_json_chain, parse_json_object

MAX_BATCH_BODY_BYTES = 200_000
MAX_SEGMENTS_PER_BATCH = 25
BATCH_CALL_TIMEOUT_SECONDS = 13.0
BATCH_TOTAL_BUDGET_SECONDS = 24.0
SINGLE_CALL_TIMEOUT_SECONDS = 12.0
SINGLE_TOTAL_BUDGET_SECONDS = 20.0
METADATA_CALL_TIMEOUT_SECONDS = 13.0
METADATA_TOTAL_BUDGET_SECONDS = 22.0

SYSTEM_JSON_PROMPT = (
    "Restituisci SOLO un oggetto JSON valido, compatto, senza markdown, spiegazioni o testo extra."
)


def _build_batch_prompt(source_segments: list[dict[str, str]]) -> str:
    # Compact Egyptian Arabic (العامية المصرية) prompt -> faster token prefill & strict JSON contract
    return (
        "Traduci ogni segmento in italiano naturale e fedele nel campo it. "
        "Nel campo ar NON convertire in arabo standard/classico (Fusha/MSA): pulisci solo refusi ASR "
        "e punteggiatura mantenendo il dialetto egiziano originale (العامية المصرية). "
        "JSON richiesto: {\"segments\":[{\"id\":\"...\",\"it\":\"...\",\"ar\":\"...\"}]}. "
        "Usa ogni ID ricevuto esattamente una volta, nessun altro campo.\n"
        f"{json.dumps(source_segments, ensure_ascii=False, separators=(',', ':'))}"
    )


def _build_metadata_prompt(source_text: str) -> str:
    return (
        "Genera metadati SEO video in JSON compatto: "
        "{\"title\":\"titolo IT\",\"description\":\"breve descrizione IT\","
        "\"tags\":[\"22-35 tag bilingui bilanciati IT + AR, max 500 caratteri totali con virgole\"]}. "
        "Solo fatti presenti nel testo.\n"
        f"{source_text}"
    )


def _build_fallback_metadata(source_text: str) -> dict[str, Any]:
    clean = " ".join(str(source_text or "").split()).strip()
    snippet = (clean[:76].rstrip(" ,.;:") + "…") if len(clean) > 78 else (clean or "ClipFlow Video")
    desc = clean[:320] if clean else snippet
    words = [w.strip(".,!?;:\"'()[]{}«»؟،") for w in clean.split()]
    extracted: list[str] = []
    for w in words:
        if 3 <= len(w) <= 28 and w not in extracted:
            extracted.append(w)
        if len(extracted) >= 12:
            break
    defaults = [
        "فيديو", "تأملات", "شورتس", "مقتطفات", "ترجمة",
        "video", "riflessioni", "shorts", "reels", "sottotitoli",
    ]
    return _validate_metadata(
        {
            "title": snippet,
            "description": desc,
            "tags": extracted + defaults,
        }
    )


def _estimate_batch_max_tokens(source_segments: list[dict[str, str]]) -> int:
    total_chars = sum(len(s.get("text", "")) for s in source_segments)
    return min(2800, max(650, total_chars * 3 + len(source_segments) * 48))


def _build_single_segment_it_prompt(
    arabic_text: str,
    prev_ar: str = "",
    next_ar: str = "",
) -> str:
    """One-way AR -> IT prompt for re-translating a single edited timestamp with optional read-only context."""
    ctx_lines: list[str] = []
    if prev_ar:
        ctx_lines.append(f"Frase precedente (SOLO contesto di lettura, NON tradurre): {prev_ar}")
    if next_ar:
        ctx_lines.append(f"Frase successiva (SOLO contesto di lettura, NON tradurre): {next_ar}")
    context_block = ("\n" + "\n".join(ctx_lines) + "\n") if ctx_lines else "\n"
    return (
        "Traduci in italiano naturale, fedele e parlato ESCLUSIVAMENTE la frase target "
        "in arabo egiziano (العامية المصرية) indicata sotto. "
        "Se sono presenti frase precedente o successiva, usale SOLO come contesto di lettura "
        "per mantenere tono, pronomi e coerenza del discorso: NON tradurre né includere "
        "le frasi di contesto, e NON aggiungere commenti o spiegazioni. "
        "Restituisci esclusivamente un oggetto JSON valido con la sola chiave \"it\" contenente "
        "la traduzione italiana della frase target."
        f"{context_block}"
        f"Frase target da tradurre in italiano:\n{arabic_text}"
    )


def _validate_batch_items(payload: dict[str, Any], expected_ids: list[str]) -> list[dict[str, str]]:
    if set(payload) != {"segments"} or not isinstance(payload.get("segments"), list):
        raise ValueError("La risposta deve contenere solo segments.")
    items = payload["segments"]
    if any(
        not isinstance(item, dict)
        or set(item) != {"id", "it", "ar"}
        or any(not isinstance(item.get(key), str) for key in ("id", "it", "ar"))
        for item in items
    ):
        raise ValueError("Ogni risultato deve contenere solo id, it e ar in formato testo.")
    returned_ids = [item["id"].strip() for item in items]
    if Counter(returned_ids) != Counter(expected_ids):
        raise ValueError("Gli ID mancanti, duplicati o non richiesti non sono validi.")
    normalized: list[dict[str, str]] = []
    for item in items:
        seg_id = item["id"].strip()
        it_text = item["it"].strip()
        ar_text = item["ar"].strip()
        if not seg_id or not it_text or not ar_text or len(it_text) > 5000 or len(ar_text) > 5000:
            raise ValueError("Le traduzioni devono avere ID e testi validi.")
        normalized.append({"id": seg_id, "it": it_text, "ar": ar_text})
    return normalized


def _validate_metadata(payload: dict[str, Any]) -> dict[str, Any]:
    if (
        set(payload) != {"title", "description", "tags"}
        or not isinstance(payload.get("title"), str)
        or not isinstance(payload.get("description"), str)
        or not isinstance(payload.get("tags"), list)
        or any(not isinstance(tag, str) for tag in payload.get("tags", []))
    ):
        raise ValueError("I metadati devono contenere solo title, description e tags validi.")
    title = payload["title"].strip()[:200] or "Video"
    description = payload["description"].strip()[:2000] or title
    raw_tags = [t.strip().lstrip("#")[:60] for t in payload["tags"] if isinstance(t, str) and t.strip()]
    seen: set[str] = set()
    tags: list[str] = []
    for t in raw_tags:
        key = t.casefold()
        if t and key not in seen:
            seen.add(key)
            tags.append(t)
    # Guarantee bilingual Arabic + Italian representation within 500 chars total
    has_ar = any(_AR_CHAR_RE.search(t) for t in tags)
    has_it = any(_LATIN_CHAR_RE.search(t) for t in tags)
    if not has_ar:
        for fallback_ar in ("فيديو", "شورتس", "مقتطفات", "ترجمة"):
            if fallback_ar not in seen:
                tags.append(fallback_ar)
                seen.add(fallback_ar)
    if not has_it:
        for fallback_it in ("video", "shorts", "reels", "sottotitoli"):
            if fallback_it not in seen:
                tags.append(fallback_it)
                seen.add(fallback_it)
    # Interleave Arabic and Italian tags so both languages survive cleanly within the 500-char cap
    ar_tags = [t for t in tags if _AR_CHAR_RE.search(t)]
    it_tags = [t for t in tags if _LATIN_CHAR_RE.search(t) and not _AR_CHAR_RE.search(t)]
    other_tags = [t for t in tags if t not in ar_tags and t not in it_tags]
    interleaved: list[str] = []
    for i in range(max(len(ar_tags), len(it_tags))):
        if i < len(ar_tags):
            interleaved.append(ar_tags[i])
        if i < len(it_tags):
            interleaved.append(it_tags[i])
    interleaved.extend(other_tags)

    # Pack as many relevant tags as fit strictly <= 500 chars (counting ", " separators)
    bounded: list[str] = []
    total_len = 0
    for t in interleaved[:60]:
        add = len(t) if not bounded else len(t) + 2
        if total_len + add > 500:
            continue
        bounded.append(t)
        total_len += add
    return {"title": title, "description": description, "tags": bounded or ["video", "فيديو"]}


def handle_translate_batch(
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

    mode = str(data.get("mode") or "batch").strip().lower()
    preferred_model = data.get("preferred_model")
    if not isinstance(preferred_model, str):
        preferred_model = None

    try:
        if mode in ("single_segment", "retranslate_it", "single"):
            arabic_text = str(data.get("text") if data.get("text") is not None else (data.get("ar") or "")).strip()
            if not arabic_text or len(arabic_text) > 5000:
                return (400, {"detail": "Inserisci una frase araba valida (1–5000 caratteri)."}, [])
            prev_ar = str(data.get("prev_ar") or "").strip()[:500]
            next_ar = str(data.get("next_ar") or "").strip()[:500]
            base_prompt = _build_single_segment_it_prompt(arabic_text, prev_ar=prev_ar, next_ar=next_ar)
            prompt = base_prompt
            last_val_err: str | None = None
            single_max_tokens = min(900, max(220, len(arabic_text) * 3))
            started = time.monotonic()
            for attempt in range(2):
                remaining_budget = SINGLE_TOTAL_BUDGET_SECONDS - (time.monotonic() - started)
                if attempt > 0 and remaining_budget < 6.0:
                    break
                result = complete_json_chain(
                    SYSTEM_JSON_PROMPT,
                    prompt,
                    preferred_model=preferred_model,
                    timeout=SINGLE_CALL_TIMEOUT_SECONDS,
                    max_tokens=single_max_tokens,
                    total_budget_seconds=max(6.0, remaining_budget),
                    request_sender=request_sender,
                )
                try:
                    parsed = parse_json_object(result.text)
                    it_text = parsed.get("it")
                    if set(parsed) != {"it"} or not isinstance(it_text, str) or not it_text.strip():
                        raise ValueError("La risposta deve contenere solo la chiave 'it' non vuota.")
                    cleaned_it = it_text.strip()[:5000]
                    return (
                        200,
                        {
                            "it": cleaned_it,
                            "provider": result.provider,
                            "model": result.model,
                        },
                        [],
                    )
                except ValueError as exc:
                    last_val_err = str(exc)
                    if attempt == 0:
                        prompt = (
                            f"{base_prompt}\nLa risposta precedente non era valida ({exc}). "
                            "Restituisci esclusivamente {\"it\": \"...\"} con la sola traduzione italiana della frase target."
                        )
            return (502, {"detail": last_val_err or "Il modello non ha restituito una traduzione italiana valida."}, [])

        if mode == "metadata":
            source_text = str(data.get("source_text") or data.get("metadata_source_text") or "").strip()
            if not source_text and isinstance(data.get("segments"), list):
                source_text = " ".join(
                    str(s.get("text") or s.get("ar") or "").strip()
                    for s in data["segments"]
                    if isinstance(s, dict)
                ).strip()
            if not source_text:
                return (400, {"detail": "Testo sorgente mancante per i metadati."}, [])
            base_prompt = _build_metadata_prompt(source_text[:4500])
            prompt = base_prompt
            started = time.monotonic()
            for attempt in range(2):
                remaining_budget = METADATA_TOTAL_BUDGET_SECONDS - (time.monotonic() - started)
                if attempt > 0 and remaining_budget < 7.0:
                    break
                try:
                    result = complete_json_chain(
                        SYSTEM_JSON_PROMPT,
                        prompt,
                        preferred_model=preferred_model,
                        timeout=METADATA_CALL_TIMEOUT_SECONDS,
                        max_tokens=950,
                        total_budget_seconds=max(6.0, remaining_budget),
                        request_sender=request_sender,
                    )
                except ServerlessLLMError as exc:
                    if exc.status_code in (429, 503):
                        raise
                    # Return clean deterministic JSON fallback instead of hanging/504
                    return (
                        200,
                        {
                            "metadata": _build_fallback_metadata(source_text),
                            "provider": "fallback",
                            "model": "local-fallback",
                            "fallback": True,
                        },
                        [],
                    )
                try:
                    meta = _validate_metadata(parse_json_object(result.text))
                    return (
                        200,
                        {
                            "metadata": meta,
                            "provider": result.provider,
                            "model": result.model,
                            "fallback": False,
                        },
                        [],
                    )
                except ValueError as exc:
                    if attempt == 0:
                        prompt = (
                            f"{base_prompt}\nRisposta precedente non valida ({exc}). "
                            "Restituisci solo JSON conforme allo schema."
                        )
            return (
                200,
                {
                    "metadata": _build_fallback_metadata(source_text),
                    "provider": "fallback",
                    "model": "local-fallback",
                    "fallback": True,
                },
                [],
            )

        if mode != "batch":
            return (400, {"detail": "Modalità non valida (usa 'batch', 'metadata' o 'single_segment')."}, [])

        raw_segments = data.get("segments")
        if not isinstance(raw_segments, list) or not raw_segments:
            return (400, {"detail": "Fornisci almeno 1 segmento da tradurre."}, [])
        if len(raw_segments) > MAX_SEGMENTS_PER_BATCH:
            return (
                400,
                {"detail": f"Massimo {MAX_SEGMENTS_PER_BATCH} segmenti per richiesta."},
                [],
            )

        source_segments: list[dict[str, str]] = []
        seen_ids: set[str] = set()
        for seg in raw_segments:
            if not isinstance(seg, dict):
                return (400, {"detail": "Formato segmento non valido."}, [])
            seg_id = str(seg.get("id") or "").strip()
            seg_text = str(seg.get("text") if seg.get("text") is not None else (seg.get("ar") or "")).strip()
            if not seg_id or not seg_text or len(seg_text) > 5000:
                return (400, {"detail": "Ogni segmento deve avere id e text non vuoti."}, [])
            if seg_id in seen_ids:
                return (400, {"detail": f"ID segmento duplicato: {seg_id}"}, [])
            seen_ids.add(seg_id)
            source_segments.append({"id": seg_id, "text": seg_text})

        expected_ids = [s["id"] for s in source_segments]
        base_prompt = _build_batch_prompt(source_segments)
        prompt = base_prompt
        last_val_err = None
        batch_max_tokens = _estimate_batch_max_tokens(source_segments)
        started = time.monotonic()
        for attempt in range(2):
            remaining_budget = BATCH_TOTAL_BUDGET_SECONDS - (time.monotonic() - started)
            if attempt > 0 and remaining_budget < 7.0:
                break
            result = complete_json_chain(
                SYSTEM_JSON_PROMPT,
                prompt,
                preferred_model=preferred_model,
                timeout=BATCH_CALL_TIMEOUT_SECONDS,
                max_tokens=batch_max_tokens,
                total_budget_seconds=max(6.0, remaining_budget),
                request_sender=request_sender,
            )
            try:
                items = _validate_batch_items(parse_json_object(result.text), expected_ids)
                return (
                    200,
                    {
                        "segments": items,
                        "provider": result.provider,
                        "model": result.model,
                    },
                    [],
                )
            except ValueError as exc:
                last_val_err = str(exc)
                if attempt == 0:
                    prompt = (
                        f"{base_prompt}\nCorrezione: risposta precedente non valida ({exc}). "
                        f"Restituisci esattamente una voce per ciascuno di questi ID: {json.dumps(expected_ids)}."
                    )
        return (502, {"detail": last_val_err or "Risposta di traduzione non valida."}, [])

    except ServerlessLLMError as exc:
        extra: list[tuple[str, str]] = []
        payload: dict[str, Any] = {"detail": str(exc)}
        if exc.status_code == 429:
            retry_after = exc.retry_after_seconds or 20
            payload["retry_after_seconds"] = retry_after
            extra.append(("Retry-After", str(retry_after)))
        return (exc.status_code, payload, extra)


class handler(BaseHTTPRequestHandler):
    def do_POST(self) -> None:
        ok, auth_status, auth_payload = require_auth(self.headers)
        if not ok:
            send_json(self, auth_status, auth_payload)
            return
        body, err_status, err_payload = read_request_body(self, max_bytes=MAX_BATCH_BODY_BYTES)
        if err_status is not None or body is None:
            send_json(self, err_status or 400, err_payload or {"detail": "Richiesta non valida."})
            return
        status, payload, extra = handle_translate_batch(self.headers, body)
        send_json(self, status, payload, extra)

    def log_message(self, format: str, *args: Any) -> None:
        return
