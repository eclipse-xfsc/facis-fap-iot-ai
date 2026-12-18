#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
"""Aggregate perf evidence into a single QA report (NF-9).

Reads every JSON under evidence/ — both k6 --summary-export files and the
Python script outputs (kafka/trino) — and emits a markdown table mapping each
QA threshold to its measured value and PASS/FAIL verdict.
"""
import argparse
import glob
import json
import os
import sys
import time

# QA test -> (label, threshold text). Order defines the report rows.
THRESHOLDS = [
    ("k6-catalogue", "#16 Catalog request", "p95 < 500 ms"),
    ("k6-negotiation", "#17 Negotiation completes", "< 5 s"),
    ("k6-http-fetch", "#18 HTTP fetch (1000 readings)", "p95 < 2 s"),
    ("kafka-throughput", "#19 Kafka throughput", ">= 10,000 msg/s"),
    ("trino-jdbc", "#20 Retrieval via JDBC", "p95 < 1 s"),
    ("k6-rest-access", "#21 Retrieval via REST", "p95 < 1 s"),
    ("trino-ai", "FR-AI-001 AI retrieval (1000 records)", "p95 < 500 ms"),
    ("k6-vp-verify", "NFR-ICAM-02 VP verification (50 concurrent)", "p95 < 500 ms"),
]

K6_LIMITS_MS = {
    "k6-catalogue": 500,
    "k6-negotiation": 5000,
    "k6-http-fetch": 2000,
    "k6-rest-access": 1000,
    "k6-vp-verify": 500,
}


def load(evidence_dir: str, stem: str):
    path = os.path.join(evidence_dir, stem + ".json")
    if not os.path.exists(path):
        return None
    with open(path) as fh:
        return json.load(fh)


def k6_p95_ms(doc, stem: str) -> float | None:
    """Extract the p95 of the metric that carries the threshold.

    Default: http_req_duration. vp-verify.js times the verification leg
    itself (direct_post + record read) in a custom Trend, so for that stem
    the report reads vp_verify_ms, not the whole-request duration.
    """
    metrics = doc.get("metrics", {})
    metric = "vp_verify_ms" if stem == "k6-vp-verify" else "http_req_duration"
    dur = metrics.get(metric) or {}
    # k6 summary export exposes percentiles as e.g. "p(95)", either at the
    # metric's top level (k6 v2) or under "values" (older k6)
    for key in ("p(95)", "p95"):
        if key in dur:
            return float(dur[key])
    values = dur.get("values") or {}
    for key in ("p(95)", "p95"):
        if key in values:
            return float(values[key])
    return None


def k6_breached_thresholds(doc) -> list:
    """Threshold expressions k6 marked as crossed.

    k6 v2 export: metrics.*.thresholds maps expr -> bool, True = crossed.
    Older k6: expr -> {"ok": bool}, ok=False = crossed.
    """
    breached = []
    for m in (doc.get("metrics") or {}).values():
        for expr, t in (m.get("thresholds") or {}).items():
            if isinstance(t, dict):
                if not t.get("ok", True):
                    breached.append(expr)
            elif t:
                breached.append(expr)
    return breached


def k6_checks_rate(doc):
    checks = (doc.get("metrics") or {}).get("checks") or {}
    if "value" in checks:  # k6 v2: rate is the metric value
        return checks["value"]
    return (checks.get("values") or {}).get("rate")


def k6_iterations_rate(doc):
    iters = (doc.get("metrics") or {}).get("iterations") or {}
    if "rate" in iters:  # k6 v2
        return iters["rate"]
    return (iters.get("values") or {}).get("rate")


def k6_metric_rate(doc, name):
    m = (doc.get("metrics") or {}).get(name) or {}
    if "value" in m:  # k6 v2: rate metrics carry their rate as the value
        return m["value"]
    return (m.get("values") or {}).get("rate")


def k6_metric_passes(doc, name):
    m = (doc.get("metrics") or {}).get(name) or {}
    if "passes" in m:  # k6 v2
        return m["passes"]
    return (m.get("values") or {}).get("passes")


def k6_metric_max(doc, name):
    m = (doc.get("metrics") or {}).get(name) or {}
    if "max" in m:  # k6 v2
        return m["max"]
    return (m.get("values") or {}).get("max")


def row_for(stem: str, label: str, threshold: str, doc):
    if doc is None:
        return (label, threshold, "—", "NOT RUN")

    if stem.startswith("k6-"):
        metrics = doc.get("metrics") or {}
        p95 = k6_p95_ms(doc, stem)
        limit = K6_LIMITS_MS[stem]
        trend = "vp_verify_ms" if stem == "k6-vp-verify" else "http_req_duration"
        # FAIL first, matching k6's exit code: a run is FAIL when any
        # threshold k6 marked as crossed, or (for vp-verify) the check rate or
        # vp_verified rate is under 0.99, even when the trend has no samples
        breached = k6_breached_thresholds(doc)
        checks_rate = k6_checks_rate(doc)
        failed = bool(breached)
        verified_passes = None
        if stem == "k6-vp-verify":
            if checks_rate is not None and checks_rate < 0.99:
                failed = True
            verified_rate = k6_metric_rate(doc, "vp_verified")
            verified_passes = k6_metric_passes(doc, "vp_verified")
            if verified_rate is not None and verified_rate < 0.99:
                failed = True
        if failed:
            # k6 exports an empty trend's p(95) as 0, so on the FAIL path use
            # the same empty-trend test and say so, with the vp_verified rate
            if p95 is None or k6_metric_max(doc, trend) == 0:
                measured = "no samples in export"
                if stem == "k6-vp-verify":
                    verified_rate = k6_metric_rate(doc, "vp_verified")
                    if verified_rate is not None:
                        measured += f", vp_verified {verified_rate * 100:.0f}%"
            else:
                measured = f"p95 {p95:.0f} ms"
            return (label, threshold, measured, "FAIL")
        # k6 exports an empty trend's p(95) as 0: that means no samples, not a
        # 0 ms run (a real HTTP leg is never exactly 0 ms, so max == 0 works)
        if p95 is None or k6_metric_max(doc, trend) == 0:
            return (label, threshold, "no samples in export", "INCONCLUSIVE")
        if stem == "k6-vp-verify" and "vp_verified" not in metrics:
            return (label, threshold, "no vp_verified metric in export", "INCONCLUSIVE")
        verdict = "PASS" if p95 < limit else "FAIL"
        measured = f"p95 {p95:.0f} ms"
        if stem == "k6-vp-verify":
            # verif/s counts verified iterations, not raw iterations
            rate = k6_iterations_rate(doc)
            iters = metrics.get("iterations") or {}
            count = iters.get("count", (iters.get("values") or {}).get("count", 0))
            if rate and count and verified_passes is not None:
                measured += f", {verified_passes / (count / rate):.0f} verif/s"
        return (label, threshold, measured, verdict)

    if stem == "kafka-throughput":
        rate = doc.get("achieved_msg_per_sec", 0)
        verdict = "PASS" if doc.get("passed") else "FAIL"
        return (label, threshold, f"{rate:,.0f} msg/s", verdict)

    if stem in ("trino-jdbc", "trino-ai"):
        p95 = doc.get("p95_ms", 0)
        extra = f"p95 {p95:.0f} ms"
        if stem == "trino-ai":
            extra += f", {doc.get('rows_returned', 0)} rows"
        verdict = "PASS" if doc.get("passed") else "FAIL"
        return (label, threshold, extra, verdict)

    return (label, threshold, "unknown", "INCONCLUSIVE")


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--evidence-dir", default="evidence")
    ap.add_argument("--stamp", default=None,
                    help="UTC stamp for the filename; pass one for reproducible names")
    args = ap.parse_args()

    rows = [row_for(stem, label, thr, load(args.evidence_dir, stem))
            for stem, label, thr in THRESHOLDS]

    stamp = args.stamp or time.strftime("%Y%m%dT%H%M%SZ", time.gmtime())
    total = len(rows)
    passed = sum(1 for r in rows if r[3] == "PASS")
    not_run = sum(1 for r in rows if r[3] == "NOT RUN")

    lines = [
        "# FACIS Performance Evidence Report (NF-9)",
        "",
        f"Generated: {stamp}",
        f"Summary: {passed}/{total} PASS"
        + (f", {not_run} NOT RUN" if not_run else ""),
        "",
        "| QA threshold | Target | Measured | Verdict |",
        "|---|---|---|---|",
    ]
    for label, threshold, measured, verdict in rows:
        lines.append(f"| {label} | {threshold} | {measured} | {verdict} |")
    lines += [
        "",
        "Raw outputs: the per-test JSON files under `evidence/`.",
        "Record target environment, git commit, and IAM mode with this report.",
        "",
    ]
    report = "\n".join(lines)
    print(report)

    out = os.path.join(args.evidence_dir, f"perf-report-{stamp}.md")
    os.makedirs(args.evidence_dir, exist_ok=True)
    with open(out, "w") as fh:
        fh.write(report)
    print(f"\nWrote {out}", file=sys.stderr)
    return 0


if __name__ == "__main__":
    sys.exit(main())
