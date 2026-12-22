"""Safe, stable error codes for AI requests."""

import logging

logger = logging.getLogger(__name__)


def ai_error_code(error: Exception) -> str:
    code = getattr(error, "code", None)
    status = getattr(error, "status", None)

    if code == 429 or status == "RESOURCE_EXHAUSTED":
        result = "RATE_LIMIT"
    elif code == 404 or status == "NOT_FOUND":
        result = "MODEL_UNAVAILABLE"
    elif code in (401, 403) or status in ("UNAUTHENTICATED", "PERMISSION_DENIED"):
        result = "AUTHENTICATION_FAILED"
    else:
        result = "SERVICE_UNAVAILABLE"

    logger.warning("AI request failed (%s, %s)", result, type(error).__name__)
    return result


def ai_error_status(code: str) -> int:
    return {"RATE_LIMIT": 429, "AUTHENTICATION_FAILED": 403}.get(code, 503)
