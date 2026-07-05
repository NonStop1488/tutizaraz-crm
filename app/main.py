from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware
from fastapi.staticfiles import StaticFiles

from . import models
from .auth import ADMIN_PASSWORD, hash_password
from .database import engine, run_simple_migrations, SessionLocal
from .routers import conversations, customers, knowledge, login, operators, orders, publish, search, webhooks

models.Base.metadata.create_all(bind=engine)
run_simple_migrations()


def seed_default_operator():
    """Якщо жодного оператора ще немає — створює стартовий обліковий запис
    з логіном "admin" і паролем з ADMIN_PASSWORD, щоб після деплою був доступ."""
    db = SessionLocal()
    try:
        if db.query(models.Operator).count() == 0:
            db.add(models.Operator(
                name="Адмін", login="admin",
                password_hash=hash_password(ADMIN_PASSWORD),
                active=True,
            ))
            db.commit()
    finally:
        db.close()


seed_default_operator()

app = FastAPI(title="Тут&Зараз CRM API")

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["*"],
    allow_headers=["*"],
)

app.include_router(webhooks.router, tags=["webhooks"])
app.include_router(orders.router, tags=["orders"])
app.include_router(conversations.router, tags=["conversations"])
app.include_router(customers.router, tags=["customers"])
app.include_router(publish.router, tags=["publications"])
app.include_router(login.router, tags=["auth"])
app.include_router(operators.router, tags=["operators"])
app.include_router(search.router, tags=["search"])
app.include_router(knowledge.router, tags=["knowledge"])


@app.get("/health")
def health():
    return {"status": "ok"}


@app.get("/api/ai-status")
def ai_status():
    """Перевіряє який AI-провайдер активний — без виклику зовнішніх API."""
    import os
    if os.getenv("ANTHROPIC_API_KEY"):
        return {"provider": "anthropic", "provider_label": "Claude (Anthropic)"}
    elif os.getenv("GROQ_API_KEY"):
        return {"provider": "groq", "provider_label": "Llama 3.3 (Groq)"}
    return {"provider": "none", "provider_label": "не налаштовано"}


app.mount("/", StaticFiles(directory="static", html=True), name="static")
