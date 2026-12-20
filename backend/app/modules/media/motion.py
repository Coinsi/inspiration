"""Source-relative framing of stills. Values also used by the interactive viewfinder."""

from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, ValidationError, model_validator


class _Parameters(BaseModel):
    model_config = ConfigDict(extra="forbid", allow_inf_nan=False, strict=True)


class Framing(_Parameters):
    # Translation in percent of the unscaled fitted image, about its centre.
    scale: float = Field(ge=1, le=3)
    x: float = Field(ge=-100, le=100)
    y: float = Field(ge=-100, le=100)

    @model_validator(mode="after")
    def inside(self):
        if max(abs(self.x), abs(self.y)) > (self.scale - 1) * 50 + 1e-6:
            raise ValueError("The frame must stay inside the source picture")
        return self


class MotionWindow(_Parameters):
    # A split keeps both halves on the same curve, including the phase of a hand-held move.
    begin: float = Field(ge=0, lt=1)
    finish: float = Field(gt=0, le=1)
    seconds: float = Field(gt=0, le=1800)

    @model_validator(mode="after")
    def ordered(self):
        if self.finish <= self.begin:
            raise ValueError("Invalid motion range")
        return self


class StillMotion(_Parameters):
    preset: Literal["push_in", "pull_out", "pan", "tilt", "tracking", "crane", "handheld", "custom"]
    start: Framing | None = None
    end: Framing | None = None
    curve: Literal["smooth", "linear"] = "smooth"
    window: MotionWindow | None = None

    @model_validator(mode="after")
    def frames(self):
        if self.preset == "custom":
            if not self.start or not self.end:
                raise ValueError("Choose both the start and end frames")
        elif self.start or self.end or self.curve != "smooth":
            raise ValueError("Only a custom path accepts frame positions and easing")
        return self

    def stored(self):
        return self.model_dump(mode="json", exclude_none=True, exclude_defaults=True)


def custom_framing(value) -> StillMotion:
    motion = StillMotion.model_validate(value)
    if motion.preset != "custom" or motion.window:
        raise ValueError("A storyboard needs a complete start and end frame")
    return motion


def storyboard_motion(board: dict | None) -> StillMotion | None:
    # Old or imported projects can contain free-form camera directions.
    board = board or {}
    if board.get("still_motion"):
        try:
            return custom_framing(board["still_motion"])
        except ValueError:
            pass
    try:
        return StillMotion(preset=board.get("camera_move"))
    except ValidationError:
        return None


def _transform(move: StillMotion, at: str, seconds: float):
    # Only validated numeric values are interpolated. Presets match camera.ts.
    u = f"({at}*{at}*(3-2*{at}))"
    if move.preset == "custom":
        a, b = move.start, move.end
        assert a and b
        t = at if move.curve == "linear" else u

        def lerp(x, y):
            return f"({x:.12f}+({y - x:.12f})*{t})"

        return lerp(a.scale, b.scale), lerp(a.x, b.x), lerp(a.y, b.y)
    if move.preset == "push_in":
        return f"(1+0.25*{u})", "0", f"(2*{u})"
    if move.preset == "pull_out":
        return f"(1.25-0.25*{u})", "0", f"(2*(1-{u}))"
    if move.preset == "pan":
        return "1.23", f"(11-22*{u})", "0"
    if move.preset == "tilt":
        return "1.2", "0", f"(-9.5+19*{u})"
    if move.preset == "tracking":
        return f"(1.12+0.075*{at})", f"(5-14*{at})", f"(0.9*sin(PI*{at}))"
    if move.preset == "crane":
        return f"(1.25-0.16*{u})", "0", f"(-11+15*{u})"
    t = f"({at}*{seconds:.12f})"
    return (
        "1.055",
        f"(0.95*sin({t}*2.2)+0.24*sin({t}*6.8))",
        f"(0.72*sin({t}*3.6)-0.28*sin({t}*7))",
    )


def still_filter(move: StillMotion, seconds: float) -> str:
    """Map the four original corners before padding, with subpixel sampling.

    Work on the fitted rectangle. A portrait never zooms into its letterbox.
    Index the 24 fps output frame clock instead of the input image demuxer's rate.
    """
    window = move.window
    # FFmpeg perspective counts the output picture being processed from one.
    at = f"clip((on-1)/{max(1, round(seconds * 24))},0,1)"
    if window:
        length = window.finish - window.begin
        at = f"({window.begin:.12f}+{length:.12f}*{at})"
        seconds = window.seconds
    scale, x, y = _transform(move, at, seconds)
    coords = []
    for i in range(4):
        dx = "+" if i & 1 else "-"
        dy = "+" if i & 2 else "-"
        coords.extend([
            f"x{i}='W*(0.5+{x}/100{dx}{scale}/2)'",
            f"y{i}='H*(0.5+{y}/100{dy}{scale}/2)'",
        ])
    return "perspective=eval=frame:sense=destination:interpolation=cubic:" + ":".join(coords)
