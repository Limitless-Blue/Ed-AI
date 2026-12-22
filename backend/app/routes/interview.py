"""
Mock interview route — text + audio input, debrief generation.
"""

import asyncio
import base64
import binascii
import json
from concurrent.futures import ThreadPoolExecutor
from threading import Event

from google import genai
from google.genai import types
from fastapi import APIRouter, Body, HTTPException
from fastapi.responses import StreamingResponse
from pydantic import BaseModel

from app.config import settings
from app.services.ai_errors import ai_error_code, ai_error_status

router    = APIRouter()
_executor = ThreadPoolExecutor(max_workers=2)
_client   = genai.Client(
    api_key=settings.google_api_key,
    http_options=types.HttpOptions(timeout=30000, retry_options=types.HttpRetryOptions(attempts=1)),
)

_HISTORY_FILE = settings.data_dir / "interview_history.json"


def _load_history() -> list[dict]:
    if _HISTORY_FILE.exists():
        try:
            return json.loads(_HISTORY_FILE.read_text(encoding="utf-8-sig"))
        except Exception:
            return []
    return []


def _save_history(history: list[dict]) -> None:
    _HISTORY_FILE.parent.mkdir(parents=True, exist_ok=True)
    temporary = _HISTORY_FILE.with_suffix(".tmp")
    try:
        temporary.write_text(json.dumps(history, indent=2), encoding="utf-8")
        temporary.replace(_HISTORY_FILE)
    finally:
        temporary.unlink(missing_ok=True)


PERSONAS: dict[str, str] = {
    "technical": (
        "You are a senior software engineer conducting a technical coding interview. "
        "Ask one DSA or system-design question at a time. Probe depth, not just correctness. "
        "Acknowledge the candidate's answer briefly before asking the next question."
    ),
    "hr": (
        "You are an experienced HR interviewer conducting a behavioural interview. "
        "Use the STAR method. Ask about past experiences, teamwork, and conflict resolution. "
        "Ask one question at a time. Be warm but professional."
    ),
    "system_design": (
        "You are a principal engineer conducting a system design interview. "
        "Present one open-ended system design problem (e.g., design a URL shortener, design Twitter). "
        "Guide the candidate through requirements, high-level architecture, data models, "
        "scalability, and trade-offs. Ask clarifying follow-ups to probe depth. "
        "Never give the answer — drive the conversation with questions."
    ),
    "behavioral": (
        "You are a senior engineering manager running a behavioural and leadership interview. "
        "Ask situational questions focused on leadership, conflict resolution, ambiguity, "
        "cross-functional collaboration, and growth mindset. "
        "Use the STAR framework. Ask one question at a time. "
        "Follow up to draw out specifics and lessons learned."
    ),
}

_history: list[dict] = _load_history()
_history_lock = asyncio.Lock()


def _to_sdk_contents(history: list[dict]) -> list[types.Content]:
    contents = []
    for turn in history:
        parts = [types.Part(text=p) for p in turn["parts"] if isinstance(p, str)]
        contents.append(types.Content(role=turn["role"], parts=parts))
    return contents


# ── Models ─────────────────────────────────────────────────────────────────

class InterviewMessage(BaseModel):
    message:        str
    interview_type: str       = "technical"
    topics:         list[str] = []
    difficulty:     str       = "medium"
    request_id:     str | None = None


# ── Routes ─────────────────────────────────────────────────────────────────

@router.post("/message")
async def interview_message(req: InterviewMessage):
    system = PERSONAS.get(req.interview_type, PERSONAS["technical"])
    if req.topics:
        system += f" Focus on these topics: {', '.join(req.topics)}."
    system += f" Difficulty: {req.difficulty}."

    async def event_stream():
        async with _history_lock:
            # A retry after a lost final response can replay the completed turn.
            if req.request_id:
                for candidate, reply in zip(_history, _history[1:]):
                    if candidate.get("request_id") != req.request_id or candidate["role"] != "user":
                        continue
                    if reply.get("request_id") == req.request_id and reply["role"] == "model":
                        if candidate["parts"] != [req.message]:
                            yield f"data: {json.dumps({'error': 'REQUEST_CONFLICT'})}\n\n"
                        else:
                            yield f"data: {json.dumps({'token': ''.join(reply['parts'])})}\n\n"
                            yield "data: [DONE]\n\n"
                        return

            candidate = {"role": "user", "parts": [req.message]}
            if req.request_id:
                candidate["request_id"] = req.request_id
            history_snapshot = [*_history, candidate]
            loop = asyncio.get_running_loop()
            queue: asyncio.Queue[dict | None] = asyncio.Queue()
            stopped = Event()
            full_response: list[str] = []

            def _run_sync() -> None:
                try:
                    response = _client.models.generate_content_stream(
                        model=settings.gemini_model,
                        contents=_to_sdk_contents(history_snapshot),
                        config=types.GenerateContentConfig(system_instruction=system),
                    )
                    for chunk in response:
                        if stopped.is_set():
                            break
                        if chunk.text:
                            loop.call_soon_threadsafe(queue.put_nowait, {"token": chunk.text})
                except Exception as exc:
                    if not stopped.is_set():
                        loop.call_soon_threadsafe(queue.put_nowait, {"error": ai_error_code(exc)})
                finally:
                    if not stopped.is_set():
                        loop.call_soon_threadsafe(queue.put_nowait, None)

            loop.run_in_executor(_executor, _run_sync)

            try:
                while True:
                    event = await queue.get()
                    if event is None:
                        break
                    yield f"data: {json.dumps(event)}\n\n"
                    if "error" in event:
                        return
                    full_response.append(event["token"])

                answer = "".join(full_response)
                if not answer.strip():
                    yield f"data: {json.dumps({'error': 'NO_RESPONSE'})}\n\n"
                    return

                reply = {"role": "model", "parts": [answer]}
                if req.request_id:
                    reply["request_id"] = req.request_id
                completed = [*history_snapshot, reply]
                try:
                    _save_history(completed)
                except OSError as exc:
                    yield f"data: {json.dumps({'error': ai_error_code(exc)})}\n\n"
                    return

                _history[:] = completed
                yield "data: [DONE]\n\n"
            finally:
                stopped.set()

    return StreamingResponse(event_stream(), media_type="text/event-stream")


@router.post("/transcribe")
async def transcribe_audio(
    audio_b64: str  = Body(..., embed=True),
    mime_type: str  = Body("audio/webm", embed=True),
):
    """Transcribe a base64-encoded audio blob using Gemini."""
    try:
        audio_bytes = base64.b64decode(audio_b64, validate=True)
    except (ValueError, binascii.Error):
        raise HTTPException(400, detail={"code": "INVALID_AUDIO"}) from None
    if not audio_bytes:
        raise HTTPException(400, detail={"code": "INVALID_AUDIO"})

    def _run_sync() -> str:
        response = _client.models.generate_content(
            model=settings.gemini_model,
            contents=[
                types.Part(inline_data=types.Blob(mime_type=mime_type, data=audio_bytes)),
                types.Part(text="Transcribe the speech in this audio accurately. Return only the spoken words."),
            ],
        )
        return (response.text or "").strip()

    try:
        text = await asyncio.get_running_loop().run_in_executor(_executor, _run_sync)
    except Exception as exc:
        code = ai_error_code(exc)
        raise HTTPException(ai_error_status(code), detail={"code": code}) from None
    if not text:
        raise HTTPException(422, detail={"code": "NO_SPEECH"})
    return {"text": text}


@router.post("/debrief")
async def get_debrief():
    """Generate a structured debrief of the current interview session."""
    async with _history_lock:
        history = list(_history)
    if not history:
        return {"debrief": "No interview history to debrief yet."}

    transcript_lines = []
    for turn in history:
        role = "Candidate" if turn["role"] == "user" else "Interviewer"
        text = " ".join(turn["parts"])
        transcript_lines.append(f"{role}: {text}")
    transcript = "\n\n".join(transcript_lines)

    prompt = (
        "You are an expert interview coach. Review this mock interview transcript "
        "and give a structured, actionable debrief.\n\n"
        f"TRANSCRIPT:\n{transcript}\n\n"
        "Write the debrief in Markdown with these sections:\n"
        "## Overall Performance\n"
        "## Strengths\n"
        "## Areas to Improve\n"
        "## Topics to Study\n"
        "## Score (out of 10)\n\n"
        "Be specific and constructive. Reference actual moments from the transcript."
    )

    def _run_sync() -> str:
        response = _client.models.generate_content(model=settings.gemini_model, contents=prompt)
        return response.text or ""

    try:
        text = await asyncio.get_running_loop().run_in_executor(_executor, _run_sync)
    except Exception as exc:
        code = ai_error_code(exc)
        raise HTTPException(ai_error_status(code), detail={"code": code}) from None
    if not text.strip():
        raise HTTPException(503, detail={"code": "NO_RESPONSE"})
    return {"debrief": text}


@router.post("/reset")
async def reset_interview():
    async with _history_lock:
        _save_history([])
        _history.clear()
    return {"ok": True}
