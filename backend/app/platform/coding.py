"""编码生成:基于 code_sequence 的项目内自增编号(对照 01 需求 §9.1)。

默认规则:<前缀>-<零填充序号>,可由 project.settings['coding'] 覆盖前缀与位宽。
镜头编码较特殊(场+镜),由 shot 服务单独拼装,不走此通用函数。
"""
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.orm import Session

from app.models.identity import CodeSequence, Project

DEFAULT_PREFIX: dict[str, str] = {
    "novel": "NV",
    "script": "SCR",
    "scene": "SC",
    "character": "CH",
    "prop": "PR",
    "location": "LOC",
    "costume": "CO",
    "vehicle": "VH",
    "style": "ST",
    "model_lora": "ML",
    "prompt": "PT",
    "prompt_fragment": "PF",
    "generation": "GEN",
    "baseline": "BL",
    "cut": "CUT",
    "outline": "OL",
}
DEFAULT_WIDTH = 4


def reserve_codes(db: Session, project: Project, entity_type: str, count: int) -> list[str]:
    """Allocate a consecutive range in this transaction, including the first concurrent use."""
    if count < 0:
        raise ValueError("Expected a non-negative number of codes")
    if not count:
        return []
    if project in db.new:
        db.flush()
    coding = (project.settings or {}).get("coding", {})
    prefix = coding.get("prefix", {}).get(
        entity_type, DEFAULT_PREFIX.get(entity_type, entity_type.upper())
    )
    width = int(coding.get("width", DEFAULT_WIDTH))

    # SELECT FOR UPDATE on a missing row cannot serialize first writers.
    # ON CONFLICT locks the winning row and increments its current value.
    # Return the mapped row to refresh counters already in this identity map.
    allocation = (
        insert(CodeSequence)
        .values(project_id=project.id, entity_type=entity_type, next_seq=count + 1)
        .on_conflict_do_update(
            index_elements=[CodeSequence.project_id, CodeSequence.entity_type],
            set_={"next_seq": CodeSequence.next_seq + count},
        )
        .returning(CodeSequence)
        .execution_options(populate_existing=True)
    )
    stop = db.scalars(allocation).one().next_seq
    return [f"{prefix}-{number:0{width}d}" for number in range(stop - count, stop)]


def next_code(db: Session, project: Project, entity_type: str) -> str:
    return reserve_codes(db, project, entity_type, 1)[0]
