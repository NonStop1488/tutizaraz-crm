from typing import List, Optional
from fastapi import APIRouter, Depends, HTTPException
from sqlalchemy import or_
from sqlalchemy.orm import Session
from pydantic import BaseModel

from .. import models
from ..auth import require_auth
from ..database import get_db
from ..customers_utils import get_customer_stats

router = APIRouter()


class CustomerNoteIn(BaseModel):
    notes: str


@router.get("/api/customers")
def list_customers(
    q: Optional[str] = None,
    db: Session = Depends(get_db),
    _auth: bool = Depends(require_auth),
):
    """Список клієнтів з пошуком по імені і телефону."""
    query = db.query(models.Customer)
    if q:
        term = f"%{q}%"
        query = query.filter(
            or_(
                models.Customer.name.ilike(term),
                models.Customer.phone.ilike(term),
            )
        )
    customers = query.order_by(models.Customer.updated_at.desc()).all()

    result = []
    for c in customers:
        # Швидка статистика без повної вибірки
        order_count = 0
        total_spent = 0.0
        if c.phone:
            orders = db.query(models.Order).filter(
                models.Order.phone == c.phone
            ).all()
            order_count = len(orders)
            total_spent = sum(o.total or 0 for o in orders)

        channels = list((c.external_ids or {}).keys())

        result.append({
            "id": c.id,
            "name": c.name or "Без імені",
            "phone": c.phone,
            "channels": channels,
            "notes": c.notes,
            "total_orders": order_count,
            "total_spent": round(total_spent, 2),
            "created_at": c.created_at.isoformat() if c.created_at else None,
            "updated_at": c.updated_at.isoformat() if c.updated_at else None,
        })
    return result


@router.get("/api/customers/{customer_id}")
def get_customer(
    customer_id: int,
    db: Session = Depends(get_db),
    _auth: bool = Depends(require_auth),
):
    """Повний профіль клієнта з усіма замовленнями і розмовами."""
    c = db.query(models.Customer).filter(models.Customer.id == customer_id).first()
    if not c:
        raise HTTPException(status_code=404, detail="Клієнта не знайдено")

    stats = get_customer_stats(db, c)
    CH_LABELS = {
        "telegram": "Telegram", "viber": "Viber", "whatsapp": "WhatsApp",
        "instagram": "Instagram", "website-chat": "Чат на сайті", "phone": "Телефон"
    }
    ORD_STATUS = {
        "new":"Нова","confirmed":"Підтверджена","cooking":"Готується",
        "delivering":"В дорозі","done":"Виконана","cancelled":"Скасована"
    }

    orders_out = [
        {
            "id": o.id,
            "status": ORD_STATUS.get(o.status, o.status),
            "items": o.items or [],
            "total": o.total,
            "address": o.address,
            "comment": o.comment,
            "created_at": o.created_at.isoformat() if o.created_at else None,
        }
        for o in stats["orders"]
    ]

    convs_out = [
        {
            "channel": cv.channel,
            "channel_label": CH_LABELS.get(cv.channel, cv.channel),
            "external_id": cv.external_id,
            "status": cv.status,
            "quality_score": cv.quality_score,
            "updated_at": cv.updated_at.isoformat() if cv.updated_at else None,
        }
        for cv in stats["conversations"]
    ]

    return {
        "id": c.id,
        "name": c.name or "Без імені",
        "phone": c.phone,
        "notes": c.notes,
        "channels": [
            {"channel": ch, "label": CH_LABELS.get(ch, ch), "external_id": eid}
            for ch, eid in (c.external_ids or {}).items()
        ],
        "total_orders": stats["total_orders"],
        "total_spent": stats["total_spent"],
        "avg_check": stats["avg_check"],
        "first_order_at": stats["first_order_at"],
        "last_order_at": stats["last_order_at"],
        "created_at": c.created_at.isoformat() if c.created_at else None,
        "orders": orders_out,
        "conversations": convs_out,
    }


@router.patch("/api/customers/{customer_id}/notes")
def update_notes(
    customer_id: int,
    data: CustomerNoteIn,
    db: Session = Depends(get_db),
    _auth: bool = Depends(require_auth),
):
    c = db.query(models.Customer).filter(models.Customer.id == customer_id).first()
    if not c:
        raise HTTPException(status_code=404, detail="Клієнта не знайдено")
    c.notes = data.notes
    db.commit()
    return {"ok": True}
