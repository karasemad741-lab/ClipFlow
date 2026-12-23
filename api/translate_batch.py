from __future__ import annotations

import json
import re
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

SYSTEM_JSON_PROMPT = (
    "Restituisci esclusivamente un singolo oggetto JSON valido, senza markdown, commenti o testo extra."
)


def _build_batch_prompt(source_segments: list[dict[str, str]]) -> str:
    # Exact Egyptian Arabic (العامية المصرية) prompt from backend/services/llm_translation_service.py
    return (
        "Per ogni segmento, il campo it deve essere una traduzione naturale e fedele "
        "in italiano del parlato. Il campo ar NON deve essere una traduzione in arabo "
        "standard o classico (Fusha/MSA): deve essere esclusivamente la pulizia e "
        "correzione ortografica e della punteggiatura della trascrizione originale "
        "in arabo egiziano (العامية المصرية). Mantieni fedelmente le parole e il "
        "dialetto egiziano del parlante; correggi solo refusi di trascrizione Whisper "
        "e punteggiatura, senza riformulare né normalizzare in Fusha. "
        "Restituisci solo un oggetto JSON valido (con virgolette doppie escapate correttamente) "
        "con l'array segments; ogni elemento deve contenere esattamente id, it e ar. Usa ogni ID "
        "ricevuto una sola volta. Non creare, rimuovere o modificare ID. Non aggiungere "
        "timestamp o altri campi.\n"
        f"Segmenti originali:\n{json.dumps(source_segments, ensure_ascii=False)}"
    )


def _build_metadata_prompt(source_text: str) -> str:
    return (
        "Genera metadati per questo video. Restituisci solo un oggetto JSON "
        "valido con title (in italiano), description (breve in italiano) e tags "
        "(array di 8–12 tag bilingui bilanciati: metà in italiano e metà in arabo, "
        "entrambi presenti insieme). Non aggiungere fatti assenti dal testo.\n"
        f"Testo originale:\n{source_text}"
    )


def _build_sync_ar_prompt(italian_text: str) -> str:
    return (
        "Il testo italiano seguente corrisponde a un segmento parlato in arabo "
        "egiziano. Restituisci un oggetto JSON con la sola chiave ar. Scrivi in "
        "arabo egiziano colloquiale (العامية المصرية), non in arabo standard/classico "
        "(Fusha/MSA), mantenendo il significato e una formulazione naturale da parlato.\n"
        f"Testo italiano del segmento:\n{italian_text}"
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
    # Trim list so comma-separated length stays <= 500 chars
    bounded: list[str] = []
    total_len = 0
    for t in tags[:20]:
        add = len(t) if not bounded else len(t) + 2
        if total_len + add > 500:
            break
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
        if mode == "sync_ar":
            italian_text = str(data.get("italian_text") or data.get("it") or "").strip()
            if not italian_text or len(italian_text) > 5000:
                return (400, {"detail": "Inserisci un testo italiano valido (1–5000 caratteri)."}, [])
            prompt = _build_sync_ar_prompt(italian_text)
            result = complete_json_chain(
                SYSTEM_JSON_PROMPT,
                prompt,
                preferred_model=preferred_model,
                request_sender=request_sender,
            )
            parsed = parse_json_object(result.text)
            arabic_text = parsed.get("ar")
            if set(parsed) != {"ar"} or not isinstance(arabic_text, str) or not arabic_text.strip():
                return (502, {"detail": "Il modello non ha restituito un testo arabo egiziano valido."}, [])
            return (
                200,
                {
                    "ar": arabic_text.strip()[:5000],
                    "provider": result.provider,
                    "model": result.model,
                },
                [],
            )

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
            base_prompt = _build_metadata_prompt(source_text[:6000])
            prompt = base_prompt
            last_val_err: str | None = None
            for attempt in range(2):
                result = complete_json_chain(
                    SYSTEM_JSON_PROMPT,
                    prompt,
                    preferred_model=preferred_model,
                    request_sender=request_sender,
                )
                try:
                    meta = _validate_metadata(parse_json_object(result.text))
                    return (
                        200,
                        {
                            "metadata": meta,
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
                            "Correggila e restituisci soltanto JSON conforme allo schema."
                        )
            return (502, {"detail": last_val_err or "Metadati LLM non validi."}, [])

        if mode != "batch":
            return (400, {"detail": "Modalità non valida (usa 'batch', 'metadata' o 'sync_ar')."}, [])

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
        for attempt in range(2):
            result = complete_json_chain(
                SYSTEM_JSON_PROMPT,
                prompt,
                preferred_model=preferred_model,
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
                        f"{base_prompt}\nCorrezione controllata: la risposta precedente non "
                        f"rispettava il contratto ({exc}). Restituisci esattamente una voce "
                        f"per ciascuno di questi ID, senza altri ID: {json.dumps(expected_ids)}."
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
