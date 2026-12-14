"""Canonical publication keys shared by exporter and passive readers."""
import re


def slugify_machine(name: str) -> str:
    slug = re.sub(r"[^a-z0-9]+", "-", (name or "").lower()).strip("-")
    return slug or "unknown-machine"
