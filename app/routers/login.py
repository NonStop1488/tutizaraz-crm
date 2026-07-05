from fastapi import APIRouter, Depends, HTTPException
from sqlalchemy.orm import Session

from .. import models
from ..auth import create_token, verify_password
from ..database import get_db
from ..schemas import LoginIn, LoginOut

router = APIRouter()


@router.post("/api/login", response_model=LoginOut)
def login(data: LoginIn, db: Session = Depends(get_db)):
    operator = db.query(models.Operator).filter(models.Operator.login == data.login).first()
    if not operator or not operator.active or not verify_password(data.password, operator.password_hash):
        raise HTTPException(status_code=401, detail="Невірний логін або пароль")
    return {"token": create_token(operator.id), "operator_name": operator.name}
