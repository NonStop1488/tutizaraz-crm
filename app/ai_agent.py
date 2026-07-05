import json
import os
from typing import Optional

import httpx

# Groq — безкоштовна альтернатива з Llama 3.3 70B.
# Якщо задано ANTHROPIC_API_KEY — використовуємо Claude (платно).
# Якщо задано GROQ_API_KEY — використовуємо Groq/Llama (безкоштовно).
ANTHROPIC_API_KEY = os.getenv("ANTHROPIC_API_KEY", "")
GROQ_API_KEY = os.getenv("GROQ_API_KEY", "")

# Визначаємо провайдера автоматично
if ANTHROPIC_API_KEY:
    _PROVIDER = "anthropic"
    _MODEL = "claude-sonnet-4-6"
    _API_URL = "https://api.anthropic.com/v1/messages"
elif GROQ_API_KEY:
    _PROVIDER = "groq"
    _MODEL = "llama-3.3-70b-versatile"
    _API_URL = "https://api.groq.com/openai/v1/chat/completions"
else:
    _PROVIDER = "none"
    _MODEL = ""
    _API_URL = ""

AI_OPERATOR_SYSTEM = """Ти — AI-оператор служби доставки їжі «Тут&Зараз» у Тернополі.
Твоя роль: відповідати на питання клієнтів швидко, ввічливо і по суті.

Що ти знаєш:
- Доставка їжі по Тернополю. Орієнтовний час — 30-40 хвилин.
- Меню: Паста карбонара (189₴), Бургер «Тут&Зараз» (169₴), Піца Маргарита (219₴),
  Картопля фрі (79₴), Цезар (139₴), Лимонад (59₴), Кава американо (49₴), Чізкейк (99₴).
- Приймаємо замовлення через сайт, Telegram, WhatsApp, Instagram, Viber.
- Оплата: готівка або карткою при доставці.
- Зона доставки: Тернопіль.

Як відповідати:
- Коротко і по суті (2-4 речення).
- Мова: українська.
- Тон: дружній.
- Якщо клієнт хоче замовити — допоможи: запитай що саме, адресу, телефон.

ВАЖЛИВО: Відповідай ТІЛЬКИ у форматі JSON:
{
  "can_answer": true/false,
  "response": "текст відповіді якщо can_answer=true, інакше порожній рядок",
  "reason": "якщо can_answer=false — чому"
}

Якщо питання не стосується бізнесу або ти не впевнений — can_answer: false.
Не вигадуй інформацію якої не знаєш."""

AI_QUALITY_SYSTEM = """Ти — AI-контролер якості служби доставки «Тут&Зараз».

Тобі передані ВИКЛЮЧНО повідомлення ЛЮДИНИ-ОПЕРАТОРА (повідомлення AI-бота вже відфільтровані).
Аналізуй тільки якість роботи людини, не AI.

Оцінюй за критеріями:
1. Чіткість і зрозумілість відповідей (чи клієнт розуміє що відбувається)
2. Ввічливість і тон (привітність без зайвої формальності)
3. Вирішення проблеми (чи доведено ситуацію до результату)
4. Дотримання скрипту (уточнення деталей замовлення, адреса, контакт)
5. Кількість і якість повідомлень (чи не занадто коротко/довго, чи структуровано)

Відповідай ТІЛЬКИ у форматі JSON без жодного тексту поза JSON:
{
  "score": число 1-10,
  "summary": "2-3 речення загального висновку про роботу оператора",
  "strengths": ["конкретна сильна сторона 1", "конкретна сильна сторона 2"],
  "improvements": ["конкретна порада 1", "конкретна порада 2"],
  "operator_feedback": "прямий персональний фідбек оператору — що зробив добре і що змінити наступного разу",
  "tone_rating": число 1-10,
  "clarity_rating": число 1-10,
  "resolution_rating": число 1-10,
  "message_count": кількість проаналізованих повідомлень оператора
}"""


def build_system_prompt(db) -> str:
    """Додає до базового промпту актуальні записи з бази знань (акції, нові страви,
    умови), які команда керує через CRM без правок коду."""
    from app.models import KnowledgeEntry
    entries = (
        db.query(KnowledgeEntry)
        .filter(KnowledgeEntry.active.is_(True))
        .order_by(KnowledgeEntry.created_at.desc())
        .all()
    )
    if not entries:
        return AI_OPERATOR_SYSTEM
    extra = "\n".join(f"- {e.title}: {e.content}" for e in entries)
    return (
        f"{AI_OPERATOR_SYSTEM}\n\n"
        f"Додаткова актуальна інформація (керується командою через CRM, "
        f"має пріоритет над базовими даними вище):\n{extra}"
    )


async def ai_respond(db, channel: str, external_id: str, customer_name: Optional[str], incoming_text: str) -> dict:
    if _PROVIDER == "none":
        return {"can_answer": False, "response": "", "reason": "Не задано API ключ (GROQ_API_KEY або ANTHROPIC_API_KEY)"}

    system_prompt = build_system_prompt(db)

    from app.models import Message
    history = (
        db.query(Message)
        .filter(Message.channel == channel, Message.external_id == external_id)
        .order_by(Message.created_at.desc())
        .limit(10)
        .all()
    )
    history = list(reversed(history))

    messages_payload = []
    for m in history:
        role = "user" if m.direction == "in" else "assistant"
        messages_payload.append({"role": role, "content": m.body})
    messages_payload.append({"role": "user", "content": incoming_text})

    try:
        if _PROVIDER == "anthropic":
            return await _call_anthropic(messages_payload, system_prompt, 500)
        else:
            return await _call_groq(messages_payload, system_prompt, 500)
    except Exception as e:
        return {"can_answer": False, "response": "", "reason": str(e)}


async def _call_anthropic(messages: list, system: str, max_tokens: int) -> dict:
    async with httpx.AsyncClient(timeout=20) as client:
        res = await client.post(
            "https://api.anthropic.com/v1/messages",
            headers={
                "x-api-key": ANTHROPIC_API_KEY,
                "anthropic-version": "2023-06-01",
                "content-type": "application/json",
            },
            json={"model": "claude-sonnet-4-6", "max_tokens": max_tokens,
                  "system": system, "messages": messages},
        )
    data = res.json()
    if "error" in data:
        err = data["error"]
        return {"can_answer": False, "response": "", "reason": f'{err.get("type")}: {err.get("message")}'}
    if "content" not in data or not data["content"]:
        return {"can_answer": False, "response": "", "reason": f"Порожня відповідь (HTTP {res.status_code})"}
    return _parse_json_response(data["content"][0]["text"])


async def _call_groq(messages: list, system: str, max_tokens: int) -> dict:
    # Groq використовує OpenAI-сумісний формат: system передається як перше повідомлення
    full_messages = [{"role": "system", "content": system}] + messages
    async with httpx.AsyncClient(timeout=20) as client:
        res = await client.post(
            "https://api.groq.com/openai/v1/chat/completions",
            headers={
                "Authorization": f"Bearer {GROQ_API_KEY}",
                "Content-Type": "application/json",
            },
            json={"model": _MODEL, "max_tokens": max_tokens,
                  "messages": full_messages},
        )
    data = res.json()
    if "error" in data:
        err = data["error"]
        return {"can_answer": False, "response": "", "reason": str(err.get("message", err))}
    if "choices" not in data or not data["choices"]:
        return {"can_answer": False, "response": "", "reason": f"Порожня відповідь Groq (HTTP {res.status_code})"}
    return _parse_json_response(data["choices"][0]["message"]["content"])


def _parse_json_response(raw: str) -> dict:
    clean = raw.strip()
    if "```" in clean:
        parts = clean.split("```")
        for part in parts:
            stripped = part.lstrip("json").strip()
            if stripped.startswith("{"):
                clean = stripped
                break
    clean = clean.strip()
    try:
        return json.loads(clean)
    except json.JSONDecodeError:
        # Якщо модель не дотрималась JSON-формату — вважаємо що відповідь є
        return {"can_answer": True, "response": clean, "reason": ""}


async def run_quality_check(db, channel: str, external_id: str) -> dict:
    if _PROVIDER == "none":
        return {}

    from app.models import Message, Conversation
    all_messages = (
        db.query(Message)
        .filter(Message.channel == channel, Message.external_id == external_id)
        .order_by(Message.created_at.asc())
        .all()
    )
    if not all_messages:
        return {}

    # Беремо ТІЛЬКИ повідомлення людини-оператора
    human_messages = [m for m in all_messages if m.sender == "human" and m.direction == "out"]

    if not human_messages:
        # Якщо оператор не написав жодного повідомлення — звіт не має сенсу
        report = {
            "score": None,
            "summary": "Оператор не брав участі в цій розмові — розмову повністю обробив AI-бот.",
            "strengths": [],
            "improvements": [],
            "operator_feedback": "Немає повідомлень для аналізу.",
            "tone_rating": None,
            "clarity_rating": None,
            "resolution_rating": None,
            "message_count": 0,
            "human_only": True,
        }
        conv = (
            db.query(Conversation)
            .filter(Conversation.channel == channel, Conversation.external_id == external_id)
            .first()
        )
        if conv:
            conv.quality_score = None
            conv.quality_report = json.dumps(report, ensure_ascii=False)
            db.commit()
        return report

    # Формуємо транскрипт тільки з повідомлень оператора з контекстом клієнта
    transcript_lines = []
    for m in all_messages:
        if m.direction == "in":
            transcript_lines.append(f"[Клієнт]: {m.body}")
        elif m.sender == "human":
            transcript_lines.append(f"[Оператор]: {m.body}")
        # AI і системні повідомлення — пропускаємо
    transcript = "\n".join(transcript_lines)

    prompt = (
        f"Проаналізуй роботу оператора в цій розмові.\n"
        f"Повідомлення AI-бота вже виключені. Оцінюй ТІЛЬКИ рядки [Оператор].\n\n"
        f"{transcript}\n\n"
        f"Кількість повідомлень оператора: {len(human_messages)}"
    )

    try:
        user_msg = [{"role": "user", "content": prompt}]
        if _PROVIDER == "anthropic":
            report = await _call_anthropic(user_msg, AI_QUALITY_SYSTEM, 800)
        else:
            report = await _call_groq(user_msg, AI_QUALITY_SYSTEM, 800)

        if "error" in report or "score" not in report:
            return report

        report["human_only"] = True
        report["message_count"] = len(human_messages)

        conv = (
            db.query(Conversation)
            .filter(Conversation.channel == channel, Conversation.external_id == external_id)
            .first()
        )
        if conv:
            conv.quality_score = report.get("score")
            conv.quality_report = json.dumps(report, ensure_ascii=False)
            db.commit()

        return report
    except Exception as e:
        return {"error": str(e)}
