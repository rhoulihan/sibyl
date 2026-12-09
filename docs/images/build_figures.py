#!/usr/bin/env python3
"""
Builds the README's two figures as SVG:

  1) consult-flow.svg  -- one consult, from your session through the hook, index and broker to an
                          isolated copy of a saved window, and the answer back
  2) bench-arms.svg    -- Sibyl Bench 1: the five arms side by side

House style: white background, Segoe UI, red #C74634 / green #16a34a / blue #2563eb / slate
#334155, rounded boxes with a 4 px accent bar, one context-stroke arrowhead marker. Connectors are
orthogonal and routed so that none cross (a step-over helper, hop_h, is here for when one must).

Every primitive also records its bounding box, and check() fails the build when anything comes
within 16 px of the frame, when text overflows its box or collides with other text, a box or a
connector, when a connector cuts through a box, or when two connectors cross.

Usage: python3 docs/images/build_figures.py   (writes next to this file; no dependencies)
Render to PNG to look at the result, e.g.:
  google-chrome --headless --screenshot=out.png --window-size=W,H docs/images/consult-flow.svg
"""
import os
import sys

OUT = os.path.dirname(os.path.abspath(__file__))

INK = "#1a1a1a"; MUTE = "#5b6570"; FAINT = "#8a929b"; RULE = "#dfe3e7"
RED = "#C74634"; REDSOFT = "#fdf6f5"; GREEN = "#16a34a"; BLUE = "#2563eb"; SLATE = "#334155"
NEUTRAL = "#f8f8f8"
FONT = "'Segoe UI',system-ui,-apple-system,sans-serif"
PAD = 16          # nothing may come closer than this to the frame
GAP = 8           # breathing room between distinct elements


def esc(s):
    return s.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")


class Fig:
    """An SVG canvas that keeps the bounding box of everything drawn on it."""

    def __init__(self, w, h, title):
        self.w, self.h, self.title = w, h, title
        self.parts = []
        self.texts = []   # (x0, y0, x1, y1, string, container or None)
        self.boxes = []   # (x0, y0, x1, y1, name)
        self.segs = []    # (x1, y1, x2, y2, name), orthogonal only
        self.badges = []  # (cx, cy, r)

    # -- primitives (after the helpers in the house toolkit) -----------------------------------
    def head(self):
        return (f'<svg xmlns="http://www.w3.org/2000/svg" width="{self.w}" height="{self.h}" '
                f'viewBox="0 0 {self.w} {self.h}" font-family="{FONT}">\n'
                f'  <title>{esc(self.title)}</title>\n'
                f'  <defs>\n'
                f'    <marker id="ar" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" '
                f'markerHeight="7" orient="auto-start-reverse">\n'
                f'      <path d="M0,0 L10,5 L0,10 Z" fill="context-stroke"/>\n'
                f'    </marker>\n  </defs>\n'
                f'  <rect width="100%" height="100%" fill="#ffffff"/>\n')

    def text(self, x, y, s, size=12, fill=INK, w=None, anchor="start", italic=False, box=None):
        wt = f' font-weight="{w}"' if w else ""
        it = ' font-style="italic"' if italic else ""
        self.parts.append(f'<text x="{x}" y="{y}" font-size="{size}" fill="{fill}"{wt}{it} '
                          f'text-anchor="{anchor}">{esc(s)}</text>\n')
        width = (0.62 if w else 0.58) * size * len(s)  # conservative for Segoe UI and fallbacks
        x0 = {"start": x, "middle": x - width / 2, "end": x - width}[anchor]
        self.texts.append((x0, y - 0.8 * size, x0 + width, y + 0.25 * size, s, box))

    def box(self, x, y, w, h, stroke, fill="#ffffff", rx=6, sw=1.6, accent=None, name="",
            dash=None):
        d = f' stroke-dasharray="{dash}"' if dash else ""
        self.parts.append(f'<rect x="{x}" y="{y}" width="{w}" height="{h}" rx="{rx}" ry="{rx}" '
                          f'fill="{fill}" stroke="{stroke}" stroke-width="{sw}"{d}/>\n')
        if accent:
            self.parts.append(f'<rect x="{x}" y="{y}" width="4" height="{h}" fill="{accent}"/>\n')
        self.boxes.append((x - sw / 2, y - sw / 2, x + w + sw / 2, y + h + sw / 2, name))
        return name

    def line(self, x1, y1, x2, y2, stroke, sw=1.6, dash=None, end=True, start=False, name=""):
        assert x1 == x2 or y1 == y2, "connectors are orthogonal"
        d = f' stroke-dasharray="{dash}"' if dash else ""
        m = (' marker-end="url(#ar)"' if end else "") + (' marker-start="url(#ar)"' if start else "")
        self.parts.append(f'<line x1="{x1}" y1="{y1}" x2="{x2}" y2="{y2}" stroke="{stroke}" '
                          f'stroke-width="{sw}"{d}{m}/>\n')
        self.segs.append((x1, y1, x2, y2, name))

    def hop_h(self, x1, y, x2, hops, stroke, sw=1.8, marker=True, r=6, name=""):
        """Horizontal connector x1->x2 at y that steps over each vertical line x in hops."""
        pts = sorted(hops, key=lambda hx: (hx if x2 >= x1 else -hx))
        d = f"M {x1},{y} "
        for hx in pts:
            if min(x1, x2) + r < hx < max(x1, x2) - r:
                if x2 >= x1:
                    d += f"L {hx - r},{y} A {r},{r} 0 0 1 {hx + r},{y} "
                else:
                    d += f"L {hx + r},{y} A {r},{r} 0 0 0 {hx - r},{y} "
        d += f"L {x2},{y}"
        m = ' marker-end="url(#ar)"' if marker else ""
        self.parts.append(f'<path d="{d}" fill="none" stroke="{stroke}" stroke-width="{sw}"{m}/>\n')
        self.segs.append((x1, y, x2, y, name + "~hop" + ",".join(map(str, hops))))

    def badge(self, cx, cy, n, color):
        """A numbered step marker, deliberately layered on top of its connector."""
        r = 9
        self.parts.append(f'<circle cx="{cx}" cy="{cy}" r="{r}" fill="#ffffff" stroke="{color}" '
                          f'stroke-width="1.6"/>\n')
        self.parts.append(f'<text x="{cx}" y="{cy + 4}" font-size="11" fill="{color}" '
                          f'font-weight="700" text-anchor="middle">{n}</text>\n')
        self.badges.append((cx, cy, r))

    def svg(self):
        return self.head() + "".join(self.parts) + "</svg>\n"

    # -- layout check --------------------------------------------------------------------------
    def check(self, label):
        errors = []
        lo_x, lo_y, hi_x, hi_y = PAD, PAD, self.w - PAD, self.h - PAD

        def inside_frame(x0, y0, x1, y1, what):
            if x0 < lo_x or y0 < lo_y or x1 > hi_x or y1 > hi_y:
                errors.append(f"{what} is within {PAD}px of the frame: "
                              f"({x0:.0f},{y0:.0f})-({x1:.0f},{y1:.0f})")

        def overlap(a, b, margin=0):
            return (a[0] < b[2] + margin and b[0] < a[2] + margin and
                    a[1] < b[3] + margin and b[1] < a[3] + margin)

        def contains(outer, inner, margin=0):
            return (outer[0] + margin <= inner[0] and outer[1] + margin <= inner[1] and
                    inner[2] <= outer[2] - margin and inner[3] <= outer[3] - margin)

        def seg_box(s, extra=0):
            x1, y1, x2, y2 = s[:4]
            m = 1.6 + extra
            return (min(x1, x2) - m, min(y1, y2) - m, max(x1, x2) + m, max(y1, y2) + m)

        for b in self.boxes:
            inside_frame(*b[:4], f"box {b[4]}")
        for t in self.texts:
            inside_frame(*t[:4], f"text {t[4]!r}")
        for s in self.segs:
            inside_frame(*seg_box(s, 4), f"connector {s[4]}")  # 4 px for the arrowhead
        for (cx, cy, r) in self.badges:
            inside_frame(cx - r, cy - r, cx + r, cy + r, "badge")

        boxes = {b[4]: b for b in self.boxes}
        for i, t in enumerate(self.texts):
            if t[5] is not None:  # text that belongs in a box must sit inside it, with padding
                if not contains(boxes[t[5]], t[:4], margin=6):
                    errors.append(f"text {t[4]!r} overflows box {t[5]}")
            for b in self.boxes:
                if b[4] == t[5]:
                    continue
                if overlap(t[:4], b[:4]) and not contains(b, t[:4]):
                    errors.append(f"text {t[4]!r} collides with box {b[4]}")
                if contains(b, t[:4]) and t[5] is None and b[4] not in OUTER:
                    errors.append(f"text {t[4]!r} sits in box {b[4]} without belonging to it")
            for u in self.texts[i + 1:]:
                if overlap(t[:4], u[:4], margin=1):
                    errors.append(f"text {t[4]!r} collides with text {u[4]!r}")
            for s in self.segs:
                if overlap(t[:4], seg_box(s, 2)):
                    errors.append(f"text {t[4]!r} collides with connector {s[4]}")

        for s in self.segs:  # a connector may touch a box only at its own ends
            for b in self.boxes:
                if b[4] in OUTER:
                    continue
                inner = (b[0] + 2, b[1] + 2, b[2] - 2, b[3] - 2)
                if overlap(seg_box(s, -1.6), inner):
                    errors.append(f"connector {s[4]} cuts through box {b[4]}")

        for i, a in enumerate(self.segs):  # crossings need a step-over
            for b in self.segs[i + 1:]:
                ha, hb = a[1] == a[3], b[1] == b[3]
                if ha == hb:
                    continue
                h, v = (a, b) if ha else (b, a)
                y, x = h[1], v[0]
                if (min(h[0], h[2]) < x < max(h[0], h[2]) and min(v[1], v[3]) < y < max(v[1], v[3])
                        and f"{x}" not in h[4].split("~hop")[-1].split(",")):
                    errors.append(f"connectors {h[4]} and {v[4]} cross without a step-over")

        if errors:
            sys.exit(f"{label}: layout check failed\n  " + "\n  ".join(errors))
        print(f"{label}: layout check passed ({len(self.texts)} texts, {len(self.boxes)} boxes, "
              f"{len(self.segs)} connectors)")


OUTER = set()  # boxes that are drawn as frames around other elements


def write(fig, name):
    fig.check(name)
    with open(os.path.join(OUT, name), "w") as f:
        f.write(fig.svg())


def lines_in(fig, x, y, lines, box, size=11, step=16, fill=MUTE):
    for i, s in enumerate(lines):
        fig.text(x, y + i * step, s, size, fill, box=box)


# ============================================================
# FIGURE 1 -- one consult
# ============================================================
def fig_consult():
    W, H = 900, 520
    f = Fig(W, H, "One Sibyl consult: your session, the prompt hook, the index, the broker, an "
            "isolated read-only copy of a saved window, and the answer back")
    f.text(32, 38, "ONE CONSULT, STEP BY STEP", 13, RED, w=700)

    bw, bh = 220, 84
    cols = [32, 340, 648]          # box x per column
    row1, row2 = 64, 248           # box y per row

    def node(col, row, title, sub, accent, name, fill="#ffffff"):
        x, y = cols[col], row
        f.box(x, y, bw, bh, SLATE, fill=fill, accent=accent, name=name)
        f.text(x + 18, y + 28, title, 13, INK, w=700, box=name)
        lines_in(f, x + 18, y + 50, sub, name, size=11, step=17)

    node(0, row1, "Your session", ["Claude Code, your context", "gets cards and answers only"],
         BLUE, "session")
    node(1, row1, "Prompt hook", ["index lookup on every prompt", "< 200 ms · fails open"],
         BLUE, "hook")
    node(2, row1, "Index", ["one card per saved window:", "summary, covers, key entities"],
         SLATE, "index")
    node(0, row2, "Broker (MCP server)", ["open · ask · release · attach", "idle release after 60 min"],
         GREEN, "broker")
    node(1, row2, "Isolated copy", ["fork of the window, read-only", "Read · Grep · Glob · deny list"],
         RED, "copy", fill=REDSOFT)
    node(2, row2, "Saved window", ["frozen fork of a past session", "its copies never compact"],
         SLATE, "window")

    r1, r2 = cols[0] + bw, cols[1]           # gap between columns 1 and 2
    r3, r4 = cols[1] + bw, cols[2]           # gap between columns 2 and 3
    mid12, mid23 = (r1 + r2) / 2, (r3 + r4) / 2
    a = 2  # arrowheads stop on the border

    # 1 prompt -> hook; 3 note back; 2 hook <-> index
    f.line(r1, row1 + 28, r2 - a, row1 + 28, BLUE, name="1")
    f.badge(mid12, row1 + 28, 1, BLUE)
    f.line(r2, row1 + 58, r1 + a, row1 + 58, BLUE, name="3")
    f.badge(mid12, row1 + 58, 3, BLUE)
    f.line(r3 + a, row1 + 42, r4 - a, row1 + 42, BLUE, start=True, name="2")
    f.badge(mid23, row1 + 42, 2, BLUE)

    # 4 session -> broker (open, after you agree); 7 broker -> session (answer)
    xd, xu = cols[0] + 70, cols[0] + 150
    f.line(xd, row1 + bh, xd, row2 - a, GREEN, name="4")
    f.badge(xd, (row1 + bh + row2) / 2, 4, GREEN)
    f.line(xu, row2, xu, row1 + bh + a, GREEN, name="7a")
    f.badge(xu, (row1 + bh + row2) / 2, 7, GREEN)

    # 5 window -> copy (fork); 6 broker -> copy (question); 7 copy -> broker (answer)
    f.line(r4, row2 + 42, r3 + a, row2 + 42, SLATE, dash="5 4", name="5")
    f.badge(mid23, row2 + 42, 5, SLATE)
    f.line(r1, row2 + 28, r2 - a, row2 + 28, BLUE, name="6")
    f.badge(mid12, row2 + 28, 6, BLUE)
    f.line(r2, row2 + 58, r1 + a, row2 + 58, GREEN, name="7b")
    f.badge(mid12, row2 + 58, 7, GREEN)

    # the copy's boundary note, under its box
    f.text(cols[1] + bw / 2, row2 + bh + 22, "claude -p --restricted · own process group",
           10.5, RED, anchor="middle")

    # legend
    steps = [
        (1, "You type a prompt. The hook sees it first.", BLUE),
        (2, "It matches your words against the cards (SQLite FTS5).", BLUE),
        (3, "Up to 3 fitting cards come back as a short note.", BLUE),
        (4, "Claude asks you first; on “Open it” it calls open.", GREEN),
        (5, "The broker forks the saved window into a read-only copy.", SLATE),
        (6, "Claude's questions go to the copy through the broker.", BLUE),
        (7, "The copy answers from its own context, with citations.", GREEN),
    ]
    ly = 392
    for i, (n, s, c) in enumerate(steps):
        col, row = divmod(i, 4)
        x = 44 + col * 430
        y = ly + row * 26
        f.badge(x, y - 4, n, c)
        f.text(x + 18, y, s, 11.5, INK)
    f.text(W / 2, 496, "Your context grows by the note and the answers, never by the window.",
           12, SLATE, w=600, anchor="middle")
    write(f, "consult-flow.svg")


# ============================================================
# FIGURE 2 -- Sibyl Bench 1, the five arms
# ============================================================
def fig_arms():
    W, H = 1000, 580
    f = Fig(W, H, "Sibyl Bench 1: five arms answer the same questions and are graded the same "
            "way, against pass and fail rules fixed in advance")
    f.text(32, 38, "SIBYL BENCH 1: FIVE WAYS TO ANSWER THE SAME QUESTIONS", 13, RED, w=700)
    f.text(32, 58, "Every arm gets the same 48 questions and 4 coding tasks, with the same model, "
           "effort, base tools and limits.", 11.5, MUTE)

    cw, gap, x0 = 176, 14, 32
    cx = [x0 + i * (cw + gap) for i in range(5)]
    centers = [x + cw / 2 for x in cx]

    # sources
    sy, sh = 76, 58
    spec_w = cx[3] + cw - cx[0]
    f.box(cx[0], sy, spec_w, sh, SLATE, fill=NEUTRAL, accent=SLATE, name="specialists")
    f.text(cx[0] + 18, sy + 24, "4 specialist sessions: Performance · Reliability · Data · "
           "Integrations", 12.5, INK, w=700, box="specialists")
    f.text(cx[0] + 18, sy + 44, "each reads a ~250K-token knowledge base (~1M in all), then does "
           "tool work whose output no file holds", 11, MUTE, box="specialists")
    f.box(cx[4], sy, cw, sh, SLATE, fill=NEUTRAL, accent=SLATE, name="generalist")
    f.text(cx[4] + 14, sy + 24, "1 generalist session", 12.5, INK, w=700, box="generalist")
    f.text(cx[4] + 14, sy + 44, "runs all 4 scripts", 11, MUTE, box="generalist")

    # artifacts flow down into the arms
    ay = 190                      # arm boxes start here
    a = 2
    bus_y = sy + sh + 22
    pair = (centers[0] + centers[1]) / 2
    f.line(pair, sy + sh, pair, bus_y, RED, end=False, name="win-stem")
    f.line(centers[0], bus_y, centers[1], bus_y, RED, end=False, name="win-bus")
    f.line(centers[0], bus_y, centers[0], ay - a, RED, name="win-A")
    f.line(centers[1], bus_y, centers[1], ay - a, RED, name="win-A0")
    f.text(pair, bus_y + 22, "saved windows", 11, RED, w=600, anchor="middle")
    f.line(centers[2], sy + sh, centers[2], ay - a, BLUE, name="handoff")
    f.text(centers[2] + 10, bus_y + 4, "handoff notes", 11, BLUE, w=600)
    f.line(centers[3], sy + sh, centers[3], ay - a, BLUE, name="transcripts")
    f.text(centers[3] + 10, bus_y + 4, "transcripts", 11, BLUE, w=600)
    f.line(centers[4], sy + sh, centers[4], ay - a, SLATE, name="own")
    f.text(centers[4] + 10, bus_y + 4, "compacts", 11, SLATE, w=600)

    arms = [
        ("A · Sibyl", RED, ["A coordinator in a fresh", "copy of the repo opens", "and asks the 4 windows,",
                            "then releases them.", "No docs on disk."]),
        ("A0 · Oracle routing", RED, ["The harness opens the", "right window and asks it",
                                      "directly: the upper", "bound on A's routing."]),
        ("C · Handoff notes", BLUE, ["A fresh agent with the", "specialists' handoff", "notes and all 4",
                                     "knowledge bases. May", "re-run the tools."]),
        ("D · Transcripts", BLUE, ["A fresh agent that can", "search the specialists'",
                                   "transcripts and all 4", "knowledge bases. May", "re-run the tools."]),
        ("B · One generalist", SLATE, ["Ran all 4 scripts in", "one session and had to",
                                       "compact. All 4", "knowledge bases sit", "in its workspace."]),
    ]
    ah = 140
    for (title, color, body), x in zip(arms, cx):
        name = title.split(" ")[0]
        f.box(x, ay, cw, ah, color, accent=color, name=name,
              fill=REDSOFT if color == RED else "#ffffff")
        f.text(x + 14, ay + 24, title, 12.5, color, w=700, box=name)
        lines_in(f, x + 14, ay + 46, body, name, size=11, step=17)

    # answers go to the judge
    jy, jh = ay + ah + 36, 52
    for c in centers:
        f.line(c, ay + ah, c, jy - a, GREEN, name=f"ans{c}")
    f.box(cx[0], jy, cx[4] + cw - cx[0], jh, GREEN, accent=GREEN, name="judge")
    f.text(cx[0] + 18, jy + 22, "Graded the same way: the S3 answer judge (only “match” counts) "
           "and hidden tests for the tasks", 12, INK, w=700, box="judge")
    f.text(cx[0] + 18, jy + 41, "K: facts in the docs · T: facts only in tool output · R: reasoning "
           "and dead ends · X: two specialists' facts combined", 11, MUTE, box="judge")

    # the rule, fixed in advance
    py, ph = jy + jh + 20, 114
    f.box(cx[0], py, cx[4] + cw - cx[0], ph, RED, fill=REDSOFT, accent=RED, name="rule")
    f.text(cx[0] + 18, py + 24, "Pass and fail, fixed before any run", 12.5, RED, w=700, box="rule")
    lines_in(f, cx[0] + 18, py + 46, [
        "PASS, keep building: A beats the best of B, C and D by ≥ 15 points on R, X and tasks,",
        "is within 5 points of C on K, and costs no more than C per T answer.",
        "FAIL, pivot to judge-verified docs or transcript search: A is within 5 points of C or D on "
        "R and X.",
        "NARROW: anything in between.",
    ], "rule", size=11, step=18, fill=INK)
    write(f, "bench-arms.svg")


if __name__ == "__main__":
    fig_consult()
    fig_arms()
