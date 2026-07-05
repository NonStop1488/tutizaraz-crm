"""
Автентифікація операторів CRM. Кожен оператор має власний логін/пароль
(таблиця Operator в models.py). SECRET_KEY і ADMIN_PASSWORD задаються в Render
як змінні середовища — ніколи не зберігати їх у коді.
"""
import base64
import hashlib
import hmac
import os
import time

from fastapi import Depends, Header, HTTPException, status
from sqlalchemy.orm import Session

from . import models
from .database import get_db

SECRET_KEY = os.getenv("SECRET_KEY", "dev-only-insecure-key-change-me")
ADMIN_PASSWORD = os.getenv("ADMIN_PASSWORD", "change-me")
TOKEN_TTL_SECONDS = 60 * 60 * 24 * 7  # токен живе 7 днів

PBKDF2_ITERATIONS = 200_000


def hash_password(password: str) -> str:
    salt = os.urandom(16)
    digest = hashlib.pbkdf2_hmac("sha256", password.encode(), salt, PBKDF2_ITERATIONS)
    return f"{salt.hex()}${digest.hex()}"


def verify_password(password: str, stored: str) -> bool:
    try:
        salt_hex, digest_hex = stored.split("$", 1)
        salt = bytes.fromhex(salt_hex)
        expected = hashlib.pbkdf2_hmac("sha256", password.encode(), salt, PBKDF2_ITERATIONS)
        return hmac.compare_digest(expected.hex(), digest_hex)
    except Exception:
        return False


def create_token(operator_id: int) -> str:
    expires_at = int(time.time()) + TOKEN_TTL_SECONDS
    payload = f"{expires_at}.{operator_id}"
    signature = hmac.new(SECRET_KEY.encode(), payload.encode(), hashlib.sha256).hexdigest()
    raw = f"{payload}.{signature}"
    return base64.urlsafe_b64encode(raw.encode()).decode()


def verify_token(token: str) -> dict | None:
    try:
        raw = base64.urlsafe_b64decode(token.encode()).decode()
        expires_at_str, operator_id_str, signature = raw.split(".", 2)
        payload = f"{expires_at_str}.{operator_id_str}"
        expected = hmac.new(SECRET_KEY.encode(), payload.encode(), hashlib.sha256).hexdigest()
        if not hmac.compare_digest(signature, expected):
            return None
        if int(expires_at_str) < int(time.time()):
            return None
        return {"operator_id": int(operator_id_str), "expires_at": int(expires_at_str)}
    except Exception:
        return None


def require_auth(authorization: str = Header(default=""), db: Session = Depends(get_db)) -> models.Operator:
    if not authorization.startswith("Bearer "):
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="Не авторизовано")
    token = authorization.removeprefix("Bearer ").strip()
    data = verify_token(token)
    if not data:
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="Токен недійсний або прострочений")
    operator = db.query(models.Operator).filter(models.Operator.id == data["operator_id"]).first()
    if not operator or not operator.active:
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="Оператора не знайдено або деактивовано")
    return operator
