"""
Утиліта для роботи з клієнтами.
Логіка: один клієнт = одна картка, незалежно від кількості каналів.
Пошук: спочатку по телефону, потім по external_id каналу.
"""
from datetime import timedelta, timezone
from typing import Optional
from sqlalchemy.orm import Session
from app import models

# Скільки часу після початку розмови замовлення вважається "спричиненим нею".
# Умовний поріг — типовий цикл "запитав → замовив" для доставки їжі не розтягується
# на дні, тож довші збіги радше збіг обставин, ніж реальна конверсія.
CONVERSION_WINDOW_HOURS = 72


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


def _aware_utc(dt):
    """SQLite повертає naive datetime навіть для timezone(True)-колонок.
    Сервер завжди пише час у UTC (func.now()), тож наївний час трактуємо як UTC."""
    return dt if dt.tzinfo else dt.replace(tzinfo=timezone.utc)


def compute_conversion_stats(db: Session) -> dict:
    """
    Розмова вважається конвертованою, якщо клієнт, з яким вона зв'язана
    (через Customer.external_ids[channel] == external_id), оформив неcкасоване
    замовлення протягом CONVERSION_WINDOW_HOURS після її початку.

    Окремо рахуємо розбивку: розмови, які AI обробив повністю сам, проти
    ескальованих людині — це і є порівняння ефективності AI й операторів.
    """
    customers = db.query(models.Customer).filter(models.Customer.external_ids.isnot(None)).all()
    customer_by_key = {}
    for c in customers:
        for channel, ext_id in (c.external_ids or {}).items():
            customer_by_key[(channel, str(ext_id))] = c

    conversations = db.query(models.Conversation).all()
    if not conversations:
        return {
            "total": 0, "converted": 0, "rate_pct": 0,
            "ai_only_total": 0, "ai_only_rate_pct": 0,
            "escalated_total": 0, "escalated_rate_pct": 0,
        }

    human_rows = (
        db.query(models.Message.channel, models.Message.external_id)
        .filter(models.Message.sender == "human")
        .distinct()
        .all()
    )
    escalated_keys = {(row[0], row[1]) for row in human_rows}

    total = converted = 0
    ai_only_total = ai_only_converted = 0
    escalated_total = escalated_converted = 0

    for conv in conversations:
        customer = customer_by_key.get((conv.channel, str(conv.external_id)))
        is_converted = False
        if customer and customer.phone:
            conv_start = _aware_utc(conv.created_at)
            window_end = conv_start + timedelta(hours=CONVERSION_WINDOW_HOURS)
            order = db.query(models.Order).filter(
                models.Order.phone == customer.phone,
                models.Order.status != "cancelled",
                models.Order.created_at >= conv_start,
                models.Order.created_at <= window_end,
            ).first()
            is_converted = order is not None

        total += 1
        converted += int(is_converted)

        if (conv.channel, conv.external_id) in escalated_keys:
            escalated_total += 1
            escalated_converted += int(is_converted)
        else:
            ai_only_total += 1
            ai_only_converted += int(is_converted)

    def pct(n, d):
        return round(n / d * 100, 1) if d else 0

    return {
        "total": total,
        "converted": converted,
        "rate_pct": pct(converted, total),
        "ai_only_total": ai_only_total,
        "ai_only_rate_pct": pct(ai_only_converted, ai_only_total),
        "escalated_total": escalated_total,
        "escalated_rate_pct": pct(escalated_converted, escalated_total),
    }
