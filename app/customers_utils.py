"""
Утиліта для роботи з клієнтами.
Логіка: один клієнт = одна картка, незалежно від кількості каналів.
Пошук: спочатку по телефону, потім по external_id каналу.
"""
from typing import Optional
from sqlalchemy.orm import Session
from app import models


def get_or_create_customer(
    db: Session,
    name: Optional[str] = None,
    phone: Optional[str] = None,
    channel: Optional[str] = None,
    external_id: Optional[str] = None,
) -> Optional[models.Customer]:
    """
    Знаходить існуючого або створює нового клієнта.
    Пріоритет пошуку: 1) телефон, 2) channel+external_id.
    """
    customer = None

    # Пошук по телефону (найнадійніший ідентифікатор)
    if phone:
        phone_clean = phone.strip().replace(" ", "")
        customer = db.query(models.Customer).filter(
            models.Customer.phone == phone_clean
        ).first()

    # Пошук по external_id каналу
    if not customer and channel and external_id:
        candidates = db.query(models.Customer).filter(
            models.Customer.external_ids.isnot(None)
        ).all()
        for c in candidates:
            ids = c.external_ids or {}
            if ids.get(channel) == str(external_id):
                customer = c
                break

    # Створюємо нового якщо не знайшли
    if not customer:
        customer = models.Customer(
            name=name,
            phone=phone.strip().replace(" ", "") if phone else None,
            external_ids={channel: str(external_id)} if channel and external_id else {},
        )
        db.add(customer)
        db.commit()
        db.refresh(customer)
    else:
        # Оновлюємо дані якщо з'явились нові
        changed = False
        if name and not customer.name:
            customer.name = name
            changed = True
        if phone:
            phone_clean = phone.strip().replace(" ", "")
            if not customer.phone:
                customer.phone = phone_clean
                changed = True
        if channel and external_id:
            ids = dict(customer.external_ids or {})
            if ids.get(channel) != str(external_id):
                ids[channel] = str(external_id)
                customer.external_ids = ids
                changed = True
        if changed:
            db.commit()
            db.refresh(customer)

    return customer


def get_customer_stats(db: Session, customer: models.Customer) -> dict:
    """Рахує статистику клієнта: замовлення, витрати, розмови."""
    phone = customer.phone
    ext_ids = customer.external_ids or {}

    # Замовлення — шукаємо по телефону
    orders = []
    if phone:
        orders = db.query(models.Order).filter(
            models.Order.phone == phone
        ).order_by(models.Order.created_at.desc()).all()

    # Розмови — шукаємо по external_ids
    conversations = []
    for channel, ext_id in ext_ids.items():
        conv = db.query(models.Conversation).filter(
            models.Conversation.channel == channel,
            models.Conversation.external_id == ext_id,
        ).first()
        if conv:
            conversations.append(conv)

    total_spent = sum(o.total or 0 for o in orders)
    avg_check = round(total_spent / len(orders), 0) if orders else 0

    return {
        "orders": orders,
        "conversations": conversations,
        "total_orders": len(orders),
        "total_spent": round(total_spent, 2),
        "avg_check": avg_check,
        "first_order_at": orders[-1].created_at.isoformat() if orders else None,
        "last_order_at": orders[0].created_at.isoformat() if orders else None,
    }
