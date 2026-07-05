from typing import List

from fastapi import APIRouter, Depends, HTTPException
from sqlalchemy.orm import Session

from .. import models, schemas
from ..auth import hash_password, require_auth
from ..database import get_db

router = APIRouter()


@router.get("/api/operators", response_model=List[schemas.OperatorOut])
def list_operators(
    db: Session = Depends(get_db),
    _operator: models.Operator = Depends(require_auth),
):
    return db.query(models.Operator).order_by(models.Operator.created_at.asc()).all()


@router.post("/api/operators", response_model=schemas.OperatorOut)
def create_operator(
    data: schemas.OperatorIn,
    db: Session = Depends(get_db),
    _operator: models.Operator = Depends(require_auth),
):
    if db.query(models.Operator).filter(models.Operator.login == data.login).first():
        raise HTTPException(status_code=400, detail="Такий логін вже зайнятий")
    operator = models.Operator(
        name=data.name, login=data.login,
        password_hash=hash_password(data.password), active=True,
    )
    db.add(operator)
    db.commit()
    db.refresh(operator)
    return operator


@router.patch("/api/operators/{operator_id}", response_model=schemas.OperatorOut)
def update_operator(
    operator_id: int,
    data: schemas.OperatorUpdateIn,
    db: Session = Depends(get_db),
    _operator: models.Operator = Depends(require_auth),
):
    operator = db.query(models.Operator).filter(models.Operator.id == operator_id).first()
    if not operator:
        raise HTTPException(status_code=404, detail="Оператора не знайдено")
    if data.name is not None:
        operator.name = data.name
    if data.password:
        operator.password_hash = hash_password(data.password)
    if data.active is not None:
        operator.active = data.active
    db.commit()
    db.refresh(operator)
    return operator
