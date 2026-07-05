from typing import List

from fastapi import APIRouter, Depends, HTTPException
from sqlalchemy.orm import Session

from .. import models, schemas
from ..auth import require_auth
from ..database import get_db

router = APIRouter()


@router.get("/api/knowledge", response_model=List[schemas.KnowledgeOut])
def list_knowledge(
    db: Session = Depends(get_db),
    _operator: models.Operator = Depends(require_auth),
):
    return db.query(models.KnowledgeEntry).order_by(models.KnowledgeEntry.created_at.desc()).all()


@router.post("/api/knowledge", response_model=schemas.KnowledgeOut)
def create_knowledge(
    data: schemas.KnowledgeIn,
    db: Session = Depends(get_db),
    _operator: models.Operator = Depends(require_auth),
):
    entry = models.KnowledgeEntry(title=data.title, content=data.content, active=data.active)
    db.add(entry)
    db.commit()
    db.refresh(entry)
    return entry


@router.patch("/api/knowledge/{entry_id}", response_model=schemas.KnowledgeOut)
def update_knowledge(
    entry_id: int,
    data: schemas.KnowledgeUpdateIn,
    db: Session = Depends(get_db),
    _operator: models.Operator = Depends(require_auth),
):
    entry = db.query(models.KnowledgeEntry).filter(models.KnowledgeEntry.id == entry_id).first()
    if not entry:
        raise HTTPException(status_code=404, detail="Запис не знайдено")
    if data.title is not None:
        entry.title = data.title
    if data.content is not None:
        entry.content = data.content
    if data.active is not None:
        entry.active = data.active
    db.commit()
    db.refresh(entry)
    return entry


@router.delete("/api/knowledge/{entry_id}")
def delete_knowledge(
    entry_id: int,
    db: Session = Depends(get_db),
    _operator: models.Operator = Depends(require_auth),
):
    entry = db.query(models.KnowledgeEntry).filter(models.KnowledgeEntry.id == entry_id).first()
    if not entry:
        raise HTTPException(status_code=404, detail="Запис не знайдено")
    db.delete(entry)
    db.commit()
    return {"ok": True}
