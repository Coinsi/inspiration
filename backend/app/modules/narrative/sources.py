"""Small project-scoped chapter projection shared by scene and shot directories."""

from sqlalchemy import select

from app.models.narrative import Chapter, Novel


def chapter_index(project_id):
    return (
        select(
            Chapter.id, Chapter.ordinal, Chapter.title,
            Novel.id.label("novel_id"), Novel.title.label("novel_title"),
        )
        .join(Novel, Chapter.novel_id == Novel.id)
        .where(Novel.project_id == project_id)
        .subquery()
    )
