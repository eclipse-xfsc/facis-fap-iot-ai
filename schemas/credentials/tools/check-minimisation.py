#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
# check-minimisation.py - NFR-ICAM-04 (personal-data minimisation):
# the role credential schema (FapIotAiRoleCredential) must carry no personal
# data beyond the allowed fields. Exits 0 when the schema is minimal.
import json
import sys
from pathlib import Path

ALLOWED_SUBJECT_FIELDS = {"id", "name", "email", "org_did", "roles", "purpose", "purposes"}

HERE = Path(__file__).resolve().parent
SCHEMA = HERE.parent / "FapIotAiRoleCredential.schema.json"


def main() -> int:
    schema = json.loads(SCHEMA.read_text(encoding="utf-8"))
    subject = schema.get("properties", {}).get("credentialSubject", {})
    fields = set(subject.get("properties", {}).keys())
    extra = sorted(fields - ALLOWED_SUBJECT_FIELDS)
    if extra:
        print(f"FAIL: personal-data fields beyond the allowed set: {', '.join(extra)}")
        return 1
    print(f"OK: credentialSubject fields {sorted(fields)} within the allowed set {sorted(ALLOWED_SUBJECT_FIELDS)}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
