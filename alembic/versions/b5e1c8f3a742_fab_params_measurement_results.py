"""fab step date and params, recipe param_defs, measurement results and project

Revision ID: b5e1c8f3a742
Revises: a9c4e7f1b352
Create Date: 2026-11-12 12:00:00.000000

"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa
from sqlalchemy import Text
from sqlalchemy.dialects import postgresql


revision: str = "b5e1c8f3a742"
down_revision: Union[str, Sequence[str], None] = "a9c4e7f1b352"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def _json_column(name: str, empty: str) -> sa.Column:
    # The server default fills existing rows; new rows get theirs from the model.
    return sa.Column(
        name,
        sa.JSON().with_variant(postgresql.JSONB(astext_type=Text()), "postgresql"),
        nullable=False,
        server_default=sa.text(f"'{empty}'"),
    )


def upgrade() -> None:
    op.add_column("fab_step", sa.Column("performed_at", sa.DateTime(timezone=True), nullable=True))
    op.add_column("fab_step", _json_column("params", "{}"))
    op.add_column("fab_recipe", _json_column("param_defs", "[]"))
    op.add_column("measurement_run", _json_column("results", "{}"))
    # batch_alter_table so SQLite (tests) can add the foreign key; on
    # Postgres it degrades to plain ALTERs.
    with op.batch_alter_table("measurement_run") as batch:
        batch.add_column(sa.Column("project_id", sa.Uuid(), nullable=True))
        batch.create_index("ix_measurement_run_project_id", ["project_id"])
        batch.create_foreign_key(
            "fk_measurement_run_project_id_project", "project", ["project_id"], ["id"]
        )


def downgrade() -> None:
    with op.batch_alter_table("measurement_run") as batch:
        batch.drop_constraint("fk_measurement_run_project_id_project", type_="foreignkey")
        batch.drop_index("ix_measurement_run_project_id")
        batch.drop_column("project_id")
    op.drop_column("measurement_run", "results")
    op.drop_column("fab_recipe", "param_defs")
    op.drop_column("fab_step", "params")
    op.drop_column("fab_step", "performed_at")
