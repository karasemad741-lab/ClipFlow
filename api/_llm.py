from __future__ import annotations

import json
import re
import time
import urllib.error
import urllib.request
from dataclasses import dataclass
from typing import Any, Callable

try:
    from api._auth import (
        GROQ_CHAT_URL,
        OPENROUTER_CHAT_URL,
        USER_AGENT,
        get_groq_api_key,
        get_llm_chain,
        get_openrouter_api_key,
        redact_secrets,
    )
except ImportError:
    from _auth import (
        GROQ_CHAT_URL,
        OPENROUTER_CHAT_URL,
        USER_AGENT,
        get_groq_api_key,
        get_llm_chain,
        get_openrouter_api_key,
        redact_secrets,
    )

REQUEST_TIMEOUT_SECONDS = 15.0
DEFAULT_RETRY_AFTER_SECONDS = 20

ENDPOINTS = {
    "groq": GROQ_CHAT_URL,
    "openrouter": OPENROUTER_CHAT_URL,
}


@dataclass(frozen=True)
class LLMResult:
    text: str
    provider: str
    model: str


class ServerlessLLMError(Exception):
    def __init__(
        self,
        message: str,
        *,
        status_code: int = 502,
        retry_after_seconds: int | None = None,
    ) -> None:
        super().__init__(message)
        self.status_code = status_code
        self.retry_after_seconds = retry_after_seconds


def parse_retry_after(headers: Any, default_seconds: int = DEFAULT_RETRY_AFTER_SECONDS) -> int:
    if headers is None:
        return default_seconds
    raw = None
    if hasattr(headers, "get"):
        raw = headers.get("Retry-After") or headers.get("retry-after")
    if raw is None:
        return default_seconds
    try:
        parsed = int(float(str(raw).strip()))
        return max(1, min(120, parsed))
    except ValueError:
        return default_seconds


def parse_json_object(raw_text: str) -> dict[str, Any]:
    cleaned = re.sub(r"<think>.*?</think>", "", str(raw_text or ""), flags=re.DOTALL | re.IGNORECASE).strip()
    if cleaned.startswith("```"):
        cleaned = re.sub(r"^```(?:json)?\s*", "", cleaned, flags=re.IGNORECASE)
        cleaned = re.sub(r"\s*```$", "", cleaned).strip()
    try:
        payload = json.loads(cleaned, strict=False)
    except json.JSONDecodeError:
        start = cleaned.find("{")
        end = cleaned.rfind("}")
        if start == -1 or end == -1 or end <= start:
            raise ValueError("La risposta LLM non è un oggetto JSON valido.")
        payload = json.loads(cleaned[start : end + 1], strict=False)
    if not isinstance(payload, dict):
        raise ValueError("La risposta LLM non è un oggetto JSON.")
    return payload


def extract_choice_text(data: dict[str, Any]) -> str:
    choices = data.get("choices") or []
    if not choices or not isinstance(choices[0], dict):
        return ""
    message = choices[0].get("message") or {}
    if not isinstance(message, dict):
        return ""
    content = message.get("content")
    if isinstance(content, list):
        content = "".join(
            part.get("text", "")
            for part in content
            if isinstance(part, dict) and isinstance(part.get("text"), str)
        )
    if isinstance(content, str) and content.strip():
        return content.strip()
    for fallback_key in ("reasoning", "reasoning_content"):
        reasoning = message.get(fallback_key)
        if isinstance(reasoning, str) and "{" in reasoning and "}" in reasoning:
            try:
                parse_json_object(reasoning)
                return reasoning.strip()
            except ValueError:
                continue
    return ""


def _available_targets(preferred_model: str | None = None) -> list[tuple[str, str]]:
    keys = {
        "groq": get_groq_api_key(),
        "openrouter": get_openrouter_api_key(),
    }
    chain = [pair for pair in get_llm_chain() if keys.get(pair[0])]
    if preferred_model and isinstance(preferred_model, str):
        pref = preferred_model.strip()
        if ":" in pref:
            p, _, m = pref.partition(":")
            pair = (p.strip().lower(), m.strip())
            if pair in chain:
                chain = [pair] + [item for item in chain if item != pair]
    return chain


def complete_json_chain(
    system_prompt: str,
    user_prompt: str,
    *,
    preferred_model: str | None = None,
    temperature: float = 0.1,
    timeout: float = REQUEST_TIMEOUT_SECONDS,
    max_tokens: int | None = None,
    total_budget_seconds: float | None = None,
    request_sender: Callable[..., Any] | None = None,
) -> LLMResult:
    """Call Groq -> OpenRouter OpenAI-compatible chain WITHOUT response_format."""
    targets = _available_targets(preferred_model)
    if not targets:
        raise ServerlessLLMError(
            "Configura GROQ_API_KEY o OPENROUTER_API_KEY nelle variabili ambiente di Vercel.",
            status_code=503,
        )

    sender = request_sender or urllib.request.urlopen
    api_keys = {
        "groq": get_groq_api_key(),
        "openrouter": get_openrouter_api_key(),
    }

    last_error: ServerlessLLMError | None = None
    saw_rate_limit = False
    min_retry_after: int | None = None
    deadline = (time.monotonic() + float(total_budget_seconds)) if total_budget_seconds else None

    for provider, model in targets:
        call_timeout = float(timeout)
        if deadline is not None:
            remaining = deadline - time.monotonic()
            if remaining < 2.0:
                if last_error is None:
                    last_error = ServerlessLLMError(
                        "Tempo limite della richiesta raggiunto prima del fallback.",
                        status_code=504,
                    )
                break
            call_timeout = max(2.0, min(call_timeout, remaining))

        # Never send response_format (required for Groq/OpenRouter free model compatibility)
        payload: dict[str, Any] = {
            "model": model,
            "messages": [
                {"role": "system", "content": system_prompt},
                {"role": "user", "content": user_prompt},
            ],
            "temperature": temperature,
            "stream": False,
        }
        if max_tokens is not None and int(max_tokens) > 0:
            payload["max_tokens"] = int(max_tokens)
        headers = {
            "Accept": "application/json",
            "Authorization": f"Bearer {api_keys[provider]}",
            "Content-Type": "application/json; charset=utf-8",
            "User-Agent": USER_AGENT,
        }
        if provider == "openrouter":
            headers["HTTP-Referer"] = "https://clipflow.vercel.app"
            headers["X-Title"] = "ClipFlow"

        req = urllib.request.Request(
            ENDPOINTS[provider],
            data=json.dumps(payload, ensure_ascii=False).encode("utf-8"),
            headers=headers,
            method="POST",
        )
        try:
            with sender(req, timeout=call_timeout) as resp:
                raw = resp.read()
        except urllib.error.HTTPError as exc:
            status = int(getattr(exc, "code", 502) or 502)
            retry_after = parse_retry_after(getattr(exc, "headers", None)) if status == 429 else None
            detail = ""
            try:
                body_str = exc.read().decode("utf-8", errors="replace").strip()
                if body_str:
                    try:
                        parsed_err = json.loads(body_str)
                        err_obj = parsed_err.get("error") if isinstance(parsed_err, dict) else None
                        if isinstance(err_obj, dict) and isinstance(err_obj.get("message"), str):
                            detail = err_obj["message"]
                        elif isinstance(err_obj, str):
                            detail = err_obj
                        else:
                            detail = body_str
                    except json.JSONDecodeError:
                        detail = body_str
            except Exception:
                detail = ""
            finally:
                try:
                    exc.close()
                except Exception:
                    pass
            detail = redact_secrets(" ".join(detail.split()))[:200]
            if status in (401, 403):
                last_error = ServerlessLLMError(
                    f"{provider} ha rifiutato la chiave API (HTTP {status}).",
                    status_code=502,
                )
                continue
            if status == 429:
                saw_rate_limit = True
                if retry_after is not None:
                    min_retry_after = retry_after if min_retry_after is None else min(min_retry_after, retry_after)
                last_error = ServerlessLLMError(
                    f"Limite temporaneo raggiunto ({provider}:{model}). Riprovo automaticamente.",
                    status_code=429,
                    retry_after_seconds=retry_after,
                )
                continue
            last_error = ServerlessLLMError(
                f"{provider} modello {model}: HTTP {status}" + (f" ({detail})" if detail else "."),
                status_code=502,
            )
            continue
        except (urllib.error.URLError, TimeoutError, OSError) as exc:
            safe_reason = redact_secrets(str(exc))[:140]
            last_error = ServerlessLLMError(
                f"{provider} modello {model}: errore rete/timeout ({safe_reason}).",
                status_code=504 if isinstance(exc, TimeoutError) else 502,
            )
            continue

        try:
            parsed = json.loads(raw.decode("utf-8"))
            text = extract_choice_text(parsed)
            if not text:
                raise ValueError("contenuto vuoto")
            parse_json_object(text)
            return LLMResult(text=text, provider=provider, model=model)
        except Exception:
            last_error = ServerlessLLMError(
                f"{provider} modello {model}: risposta JSON non valida.",
                status_code=502,
            )
            continue

    if saw_rate_limit:
        raise ServerlessLLMError(
            "Tutti i modelli AI sono temporaneamente occupati (HTTP 429). Attendi qualche secondo e riprova.",
            status_code=429,
            retry_after_seconds=min_retry_after or DEFAULT_RETRY_AFTER_SECONDS,
        )
    raise last_error or ServerlessLLMError("Nessun modello AI disponibile al momento.", status_code=502)
