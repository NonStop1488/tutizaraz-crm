from fastapi import APIRouter, Depends
from sqlalchemy import or_
from sqlalchemy.orm import Session

from .. import models
from ..auth import require_auth
from ..database import get_db

router = APIRouter()


@router.get("/api/search")
def global_search(
    q: str = "",
    db: Session = Depends(get_db),
    _operator: models.Operator = Depends(require_auth),
):
    q = q.strip()
    if len(q) < 2:
        return {"customers": [], "orders": [], "conversations": []}

    term = f"%{q}%"

    customers = (
        db.query(models.Customer)
        .filter(or_(models.Customer.name.ilike(term), models.Customer.phone.ilike(term)))
        .order_by(models.Customer.updated_at.desc())
        .limit(8)
        .all()
    )

    order_filters = [
        models.Order.name.ilike(term),
        models.Order.phone.ilike(term),
        models.Order.address.ilike(term),
    ]
    if q.isdigit():
        order_filters.append(models.Order.id == int(q))
    orders = (
        db.query(models.Order)
        .filter(or_(*order_filters))
        .order_by(models.Order.created_at.desc())
        .limit(8)
        .all()
    )

    message_matches = (
        db.query(models.Message)
        .filter(models.Message.body.ilike(term))
        .order_by(models.Message.created_at.desc())
        .limit(50)
        .all()
    )
    seen = set()
    conversations = []
    for m in message_matches:
        key = (m.channel, m.external_id)
        if key in seen:
            continue
        seen.add(key)
        conversations.append({
            "channel": m.channel,
            "external_id": m.external_id,
            "customer_name": m.customer_name,
            "snippet": m.body,
            "created_at": m.created_at.isoformat(),
        })
        if len(conversations) >= 8:
            break

    return {
        "customers": [
            {"id": c.id, "name": c.name or "Без імені", "phone": c.phone}
            for c in customers
        ],
        "orders": [
            {"id": o.id, "name": o.name, "phone": o.phone, "total": o.total, "status": o.status}
            for o in orders
        ],
        "conversations": conversations,
    }
