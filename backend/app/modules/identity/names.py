"""Stable, non-email fallback for optional profile names and pre-existing accounts."""

import re


def profile_name(username: str, display_name: str | None) -> str:
    if name := (display_name or "").strip():
        return name
    if re.fullmatch(r"[ug]_[a-f0-9]{32}", username):
        return f"创作者 {username[2:10].upper()}"
    return username


def admin_name(user) -> str:
    name = user.display_name.strip()
    return profile_name(user.username, None if name in ("新用户", "New user", "New User") else name)


def masked_email(email: str) -> str:
    local, _, domain = email.partition("@")
    return f"{local[:2]}***@{domain}" if domain else ""
