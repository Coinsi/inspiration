"""Persist system errors with their translation keys and render them when a receipt is read."""

from functools import cache

from app.core.localization import DEFAULT, Message, catalog, label_ref, msg, render_labels


def error_metadata(message):
    if not isinstance(message, Message):
        return {}
    fields = {"message_key": message.key}
    if message.resource == "labels":
        fields["message_resource"] = "labels"
    if message.values:
        fields["message_args"] = {
            name: error_fields(value) if isinstance(value, Message) else str(value)
            for name, value in message.values.items()
        }
    return fields


def error_fields(message):
    return {"message": str(message), **error_metadata(message)}


@cache
def _legacy():
    # Only application-owned worker templates with the same recorded error code qualify.
    return {
        (key.split(".")[1], source): key
        for key, source in catalog(DEFAULT).items()
        if key.startswith("worker.") and "{{" not in source
    }


def error_reference(record):
    if not isinstance(record, dict) or not isinstance(record.get("message"), str):
        return None
    key = record.get("message_key")
    if not key and isinstance(record.get("code"), str):
        key = _legacy().get((record["code"], record["message"]))
    if key:
        try:
            values = record.get("message_args", {})
            if not isinstance(values, dict):
                return None
            args = {
                name: error_reference(value) or value.get("message", "")
                if isinstance(value, dict)
                else value
                for name, value in values.items()
            }
            factory = label_ref if record.get("message_resource") == "labels" else msg
            return factory(key, **args)
        except (KeyError, TypeError):
            pass
    return None


def localized_error(record):
    message = error_reference(record)
    if message is None:
        return record
    return {**record, "message": render_labels(message)}
