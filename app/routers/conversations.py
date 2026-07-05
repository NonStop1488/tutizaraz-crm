import json
from collections import Counter
from datetime import datetime, timedelta
from typing import List, Optional
from zoneinfo import ZoneInfo

from fastapi import APIRouter, BackgroundTasks, Depends, HTTPException
from sqlalchemy import func
from sqlalchemy.orm import Session

from .. import models, schemas
from ..ai_agent import run_quality_check
from ..auth import require_auth
from ..customers_utils import _aware_utc, compute_conversion_stats
from ..database import get_db
from .webhooks import save_message, send_channel_reply

KYIV_TZ = ZoneInfo("Europe/Kyiv")

router = APIRouter()


def get_or_create_conv(db: Session, channel: str, external_id: str, customer_name: Optional[str] = None):
    conv = (
        db.query(models.Conversation)
        .filter(models.Conversation.channel == channel, models.Conversation.external_id == external_id)
        .first()
    )
    if not conv:
        conv = models.Conversation(
            channel=channel, external_id=external_id,
            customer_name=customer_name, status="ai", ai_enabled=True
        )
        db.add(conv)
        db.commit()
        db.refresh(conv)
    elif customer_name and not conv.customer_name:
        conv.customer_name = customer_name
        db.commit()
    return conv


@router.get("/api/conversations", response_model=List[schemas.ConversationOut])
def list_conversations(
    status: Optional[str] = None,
    db: Session = Depends(get_db),
    _auth: bool = Depends(require_auth),
):
    # Групуємо по max(id), а не max(created_at): дві репліки в одній секунді
    # (типово вхідне + системна нотатка одразу після) мають однаковий created_at
    # при секундній точності SQLite, що дублює рядок при групуванні по часу.
    last_id_subq = (
        db.query(
            models.Message.channel,
            models.Message.external_id,
            func.max(models.Message.id).label("last_id"),
        )
        .group_by(models.Message.channel, models.Message.external_id)
        .subquery()
    )
    rows = (
        db.query(models.Message)
        .join(last_id_subq, models.Message.id == last_id_subq.c.last_id)
        .order_by(models.Message.created_at.desc())
        .all()
    )

    result = []
    for m in rows:
        conv = (
            db.query(models.Conversation)
            .filter(
                models.Conversation.channel == m.channel,
                models.Conversation.external_id == m.external_id,
            )
            .first()
        )
        conv_status = conv.status if conv else "ai"
        conv_score = conv.quality_score if conv else None
        conv_assigned = conv.assigned_to if conv else None
        if status and conv_status != status:
            continue
        result.append(schemas.ConversationOut(
            channel=m.channel,
            external_id=m.external_id,
            customer_name=m.customer_name,
            last_message=m.body,
            last_at=m.created_at,
            unread=(m.direction == "in"),
            status=conv_status,
            quality_score=conv_score,
            assigned_to=conv_assigned,
        ))
    return result


@router.get("/api/conversations/{channel}/{external_id}", response_model=List[schemas.MessageOut])
def get_conversation(
    channel: str, external_id: str,
    db: Session = Depends(get_db),
    _auth: bool = Depends(require_auth),
):
    rows = (
        db.query(models.Message)
        .filter(models.Message.channel == channel, models.Message.external_id == external_id)
        .order_by(models.Message.created_at.asc())
        .all()
    )
    if not rows:
        raise HTTPException(status_code=404, detail="Розмову не знайдено")
    return rows


@router.get("/api/conversations/{channel}/{external_id}/state", response_model=schemas.ConversationStateOut)
def get_conversation_state(
    channel: str, external_id: str,
    db: Session = Depends(get_db),
    _auth: bool = Depends(require_auth),
):
    conv = get_or_create_conv(db, channel, external_id)
    return conv


@router.post("/api/conversations/{channel}/{external_id}/reply", response_model=schemas.MessageOut)
async def reply_to_conversation(
    channel: str, external_id: str,
    data: schemas.ReplyIn,
    db: Session = Depends(get_db),
    operator: models.Operator = Depends(require_auth),
):
    ok = await send_channel_reply(channel, external_id, data.text)
    if not ok and channel != "website-chat":
        raise HTTPException(status_code=502, detail="Не вдалось надіслати в канал")

    existing = (
        db.query(models.Message)
        .filter(models.Message.channel == channel, models.Message.external_id == external_id)
        .order_by(models.Message.created_at.desc())
        .first()
    )
    customer_name = existing.customer_name if existing else None
    msg = save_message(db, channel=channel, external_id=external_id,
                       customer_name=customer_name, direction="out",
                       body=data.text, sender="human", operator_name=operator.name)

    conv = get_or_create_conv(db, channel, external_id, customer_name)
    conv.assigned_to = operator.name
    db.commit()

    return msg


@router.post("/api/conversations/{channel}/{external_id}/escalate")
async def escalate_conversation(
    channel: str, external_id: str,
    data: schemas.EscalateIn,
    background_tasks: BackgroundTasks,
    db: Session = Depends(get_db),
    operator: models.Operator = Depends(require_auth),
):
    conv = get_or_create_conv(db, channel, external_id)
    prev_status = conv.status
    conv.status = data.to
    if data.to in ("human", "sales"):
        conv.ai_enabled = False
        conv.assigned_to = operator.name
    db.commit()

    note_text = {
        "human": f"Розмову передано людині-оператору ({operator.name}).",
        "sales": f"Розмову передано у відділ продажів ({operator.name}).",
        "done": "Розмову завершено.",
    }.get(data.to, f"Статус змінено на {data.to}.")
    if data.note:
        note_text += f" Примітка: {data.note}"
    save_message(db, channel=channel, external_id=external_id,
                 customer_name=conv.customer_name, direction="out",
                 body=f"[Система] {note_text}", sender="system")

    if data.to == "done" and prev_status != "done":
        background_tasks.add_task(run_quality_check, db, channel, external_id)

    return {"ok": True, "status": conv.status}


@router.post("/api/conversations/{channel}/{external_id}/toggle-ai")
def toggle_ai(
    channel: str, external_id: str,
    db: Session = Depends(get_db),
    _auth: bool = Depends(require_auth),
):
    conv = get_or_create_conv(db, channel, external_id)
    conv.ai_enabled = not conv.ai_enabled
    db.commit()
    return {"ok": True, "ai_enabled": conv.ai_enabled}


@router.get("/api/conversations/{channel}/{external_id}/quality")
def get_quality_report(
    channel: str, external_id: str,
    db: Session = Depends(get_db),
    _auth: bool = Depends(require_auth),
):
    conv = (
        db.query(models.Conversation)
        .filter(models.Conversation.channel == channel, models.Conversation.external_id == external_id)
        .first()
    )
    if not conv or not conv.quality_report:
        raise HTTPException(status_code=404, detail="Звіт ще не готовий")
    return json.loads(conv.quality_report)


@router.get("/api/reports/quality")
def list_quality_reports(
    db: Session = Depends(get_db),
    _auth: bool = Depends(require_auth),
):
    convs = (
        db.query(models.Conversation)
        .filter(models.Conversation.quality_report.isnot(None))
        .order_by(models.Conversation.updated_at.asc())
        .all()
    )
    result = []
    for c in convs:
        try:
            report = json.loads(c.quality_report)
        except Exception:
            report = {}
        result.append({
            "channel": c.channel,
            "external_id": c.external_id,
            "customer_name": c.customer_name,
            "operator_name": c.assigned_to,
            "score": c.quality_score,
            "updated_at": c.updated_at.isoformat() if c.updated_at else None,
            "summary": report.get("summary", ""),
            "strengths": report.get("strengths", []),
            "improvements": report.get("improvements", []),
            "operator_feedback": report.get("operator_feedback", ""),
            "tone_rating": report.get("tone_rating"),
            "clarity_rating": report.get("clarity_rating"),
            "resolution_rating": report.get("resolution_rating"),
            "message_count": report.get("message_count", 0),
            "human_only": report.get("human_only", False),
        })
    return result


@router.get("/api/reports/operator-stats")
def operator_stats(
    db: Session = Depends(get_db),
    _auth: bool = Depends(require_auth),
):
    """
    Зведена аналітика з динамікою: порівнює кожну наступну розмову з попередніми,
    визначає тренд (покращення / погіршення / стабільно), рахує середні показники.
    """
    convs = (
        db.query(models.Conversation)
        .filter(
            models.Conversation.quality_report.isnot(None),
            models.Conversation.quality_score.isnot(None),
        )
        .order_by(models.Conversation.updated_at.asc())
        .all()
    )

    if not convs:
        return {"total": 0, "scores": [], "avg": None, "trend": "none", "stats": []}

    scores = []
    stats = []
    for i, c in enumerate(convs):
        try:
            report = json.loads(c.quality_report)
        except Exception:
            report = {}

        score = c.quality_score
        scores.append(score)

        # Тренд: порівнюємо з середнім попередніх 3 розмов
        prev_scores = scores[max(0, i - 3):i]
        if len(prev_scores) >= 1:
            prev_avg = sum(prev_scores) / len(prev_scores)
            diff = score - prev_avg
            if diff >= 1:
                trend = "up"
            elif diff <= -1:
                trend = "down"
            else:
                trend = "stable"
        else:
            trend = "first"
            prev_avg = None

        stats.append({
            "index": i + 1,
            "channel": c.channel,
            "external_id": c.external_id,
            "customer_name": c.customer_name,
            "operator_name": c.assigned_to,
            "score": score,
            "trend": trend,
            "prev_avg": round(prev_avg, 1) if prev_avg else None,
            "tone_rating": report.get("tone_rating"),
            "clarity_rating": report.get("clarity_rating"),
            "resolution_rating": report.get("resolution_rating"),
            "message_count": report.get("message_count", 0),
            "summary": report.get("summary", ""),
            "operator_feedback": report.get("operator_feedback", ""),
            "strengths": report.get("strengths", []),
            "improvements": report.get("improvements", []),
            "updated_at": c.updated_at.isoformat() if c.updated_at else None,
        })

    avg = round(sum(scores) / len(scores), 1)

    # Загальний тренд: порівнюємо першу і останню половину
    mid = len(scores) // 2
    if mid > 0:
        first_half_avg = sum(scores[:mid]) / mid
        second_half_avg = sum(scores[mid:]) / len(scores[mid:])
        diff = second_half_avg - first_half_avg
        overall_trend = "up" if diff >= 0.5 else "down" if diff <= -0.5 else "stable"
    else:
        overall_trend = "stable"

    # Найчастіші поради покращення (для сводного звіту)
    all_improvements = []
    for c in convs:
        try:
            r = json.loads(c.quality_report)
            all_improvements.extend(r.get("improvements", []))
        except Exception:
            pass

    from collections import Counter
    top_improvements = [item for item, _ in Counter(all_improvements).most_common(5)]

    return {
        "total": len(convs),
        "avg": avg,
        "best": max(scores),
        "worst": min(scores),
        "trend": overall_trend,
        "top_improvements": top_improvements,
        "scores": scores,
        "stats": stats,
    }


@router.get("/api/reports/operators")
def operators_summary(
    db: Session = Depends(get_db),
    _auth: bool = Depends(require_auth),
):
    """Зведення по кожному оператору: скільки розмов обробив і з яким середнім балом."""
    convs = (
        db.query(models.Conversation)
        .filter(
            models.Conversation.quality_report.isnot(None),
            models.Conversation.quality_score.isnot(None),
            models.Conversation.assigned_to.isnot(None),
        )
        .all()
    )

    by_operator: dict = {}
    for c in convs:
        entry = by_operator.setdefault(c.assigned_to, {"operator_name": c.assigned_to, "scores": []})
        entry["scores"].append(c.quality_score)

    result = []
    for entry in by_operator.values():
        scores = entry["scores"]
        result.append({
            "operator_name": entry["operator_name"],
            "conversations": len(scores),
            "avg_score": round(sum(scores) / len(scores), 1),
        })
    result.sort(key=lambda r: r["avg_score"], reverse=True)
    return result


@router.get("/api/reports/dashboard")
def dashboard(
    db: Session = Depends(get_db),
    _auth: bool = Depends(require_auth),
):
    """Виручка/чек/пікові години за Київським часом + конверсія розмов у замовлення."""
    now_kyiv = datetime.now(KYIV_TZ)
    today_start = now_kyiv.replace(hour=0, minute=0, second=0, microsecond=0)
    week_start = today_start - timedelta(days=today_start.weekday())
    month_start = today_start.replace(day=1)

    def revenue_and_count(since_kyiv):
        since_utc = since_kyiv.astimezone(ZoneInfo("UTC"))
        orders = db.query(models.Order).filter(
            models.Order.created_at >= since_utc,
            models.Order.status != "cancelled",
        ).all()
        return round(sum(o.total or 0 for o in orders), 2), len(orders)

    revenue_today, orders_today = revenue_and_count(today_start)
    revenue_week, orders_week = revenue_and_count(week_start)
    revenue_month, orders_month = revenue_and_count(month_start)
    avg_check_month = round(revenue_month / orders_month, 2) if orders_month else 0

    # Пікові години — розподіл замовлень по годині доби (Kyiv-час) за останні 30 днів
    since_30d = (today_start - timedelta(days=30)).astimezone(ZoneInfo("UTC"))
    recent = db.query(models.Order.created_at).filter(
        models.Order.created_at >= since_30d,
        models.Order.status != "cancelled",
    ).all()
    hour_counts = Counter(_aware_utc(row[0]).astimezone(KYIV_TZ).hour for row in recent)
    peak_hours = [{"hour": h, "count": hour_counts.get(h, 0)} for h in range(24)]

    return {
        "revenue_today": revenue_today, "orders_today": orders_today,
        "revenue_week": revenue_week, "orders_week": orders_week,
        "revenue_month": revenue_month, "orders_month": orders_month,
        "avg_check_month": avg_check_month,
        "peak_hours": peak_hours,
        "conversion": compute_conversion_stats(db),
    }


@router.get("/public/website-chat/{session_id}/messages")
async def public_widget_messages(session_id: str, db: Session = Depends(get_db)):
    """
    Публічний ендпоінт для чат-віджета сайту.
    Подвійний фільтр:
    1. sender != "system" — нові системні повідомлення (після міграції)
    2. body NOT LIKE "[Система]%" — старі системні з NULL sender (до міграції)
    """
    from sqlalchemy import or_
    rows = (
        db.query(models.Message)
        .filter(
            models.Message.channel == "website-chat",
            models.Message.external_id == session_id,
            # NULL-safe: виключаємо sender="system", решта (включно з NULL) проходить
            or_(
                models.Message.sender != "system",
                models.Message.sender.is_(None),
            ),
            # Також виключаємо по тексту — захист для старих повідомлень
            ~models.Message.body.like("[Система]%"),
        )
        .order_by(models.Message.created_at.asc())
        .all()
    )
    return [
        {"id": m.id, "direction": m.direction, "body": m.body,
         "created_at": m.created_at.isoformat()}
        for m in rows
    ]
