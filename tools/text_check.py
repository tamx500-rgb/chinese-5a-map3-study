"""課文逐字對照工具（參考 edu_3d_game_workflow/scripts/text_check.py 改寫，支援 2D 測驗專案）。

用法一（檢查 JSON 題庫／關卡檔，不需啟動瀏覽器）：
  python3 tools/text_check.py --source 課文.txt --json data/stations.json
      [--map "鷹=鹰,昂=昻"] [--keep-punct] [--skip 0]

用法二（檢查 HTML 內的關卡文字，需安裝 playwright）：
  python3 tools/text_check.py <專案資料夾> --source 課文.txt [--html index.html]
      [--global window.__quiz] [--port 8803] [--map "鷹=鹰,昂=昻"] [--keep-punct] [--skip 0]

規則（沿用 edu_3d_game_workflow）：
  - 去掉 <em> 等 HTML 標籤；預設忽略空白與全部標點（只比文字），--keep-punct 則連標點一起比。
  - --map 填「題庫用字=來源用字」的異體字對照（兩邊正規化後再比），每組都會列在報告中供老師確認。
  - 每一站（或每題引文）的 text 必須能在來源課文中找到「連續一致」的片段，否則列出差異字。
  - 站與站的順序若與來源出現順序不一致，會發出警告。
  - 不可自行決定哪個字才對；有差異一律列出請老師對照課本或備課檔確認。
"""
import argparse
import difflib
import json
import re
import sys
from pathlib import Path
from _common import LAUNCH_ARGS, Report, serve, utf8_stdout

PUNCT = re.compile(r"[\s　，。、；：！？「」『』（）()《》〈〉—－\-–…·,.;:!?\"'‘’“”\[\]【】～~]")


def norm(s, keep_punct, pairs):
    s = re.sub(r"<[^>]+>", "", s or "")
    if not keep_punct:
        s = PUNCT.sub("", s)
    for game_ch, src_ch in pairs:
        s = s.replace(game_ch, src_ch)
    return s


def load_from_json(json_path):
    raw = json.loads(Path(json_path).read_text(encoding="utf-8"))
    if isinstance(raw, dict):
        items = raw.get("stations") or raw.get("ST") or raw.get("questions") or []
    elif isinstance(raw, list):
        items = raw
    else:
        raise ValueError("JSON 格式不支援，請提供陣列或含 stations / ST / questions 欄位的物件")
    out = []
    for idx, item in enumerate(items):
        out.append({
            "id": item.get("id", item.get("no", idx + 1)),
            "name": item.get("name", item.get("title", f"第{idx + 1}項")),
            "text": item.get("text", item.get("quote", "")),
        })
    return out


def load_from_html(project, html, global_var, port):
    from playwright.sync_api import sync_playwright

    expr = f"""() => {{
        const root = {global_var} || window.__quiz || window.__game || window.__bird;
        if (!root) return null;
        const list = root.ST || root.stations || root.questions || [];
        return list.map((s, i) => ({{
            id: s.id ?? s.no ?? (i + 1),
            name: s.name ?? s.title ?? `第${{i + 1}}項`,
            text: s.text ?? s.quote ?? ''
        }}));
    }}"""
    with serve(project, port) as base, sync_playwright() as p:
        br = p.chromium.launch(headless=True, args=LAUNCH_ARGS)
        pg = br.new_page()
        pg.goto(f"{base}/{html}")
        pg.wait_for_function(
            f"() => Boolean(({global_var} || window.__quiz || window.__game || window.__bird))",
            timeout=30000,
        )
        stations = pg.evaluate(expr)
        br.close()
    if stations is None:
        raise RuntimeError(f"找不到 {global_var}（或 window.__quiz / __game / __bird）")
    return stations


def main():
    utf8_stdout()
    ap = argparse.ArgumentParser(description="課文逐字對照檢查（2D 測驗專案版）")
    ap.add_argument("project", nargs="?", default=".", help="HTML 專案資料夾（使用 --json 時可省略）")
    ap.add_argument("--source", required=True, help="老師確認的課文純文字檔 (.txt / .md)")
    ap.add_argument("--json", help="直接檢查 JSON 題庫／關卡檔")
    ap.add_argument("--html", default="index.html", help="HTML 入口檔名（預設 index.html）")
    ap.add_argument("--global", dest="global_var", default="window.__quiz", help="HTML 內掛載資料的全域物件")
    ap.add_argument("--port", type=int, default=8803)
    ap.add_argument("--map", default="", help='已確認的異體字對照，例如 "鷹=鹰,昂=昻"')
    ap.add_argument("--keep-punct", action="store_true", help="連同標點符號一起比對")
    ap.add_argument("--skip", default="", help="略過的站號／題號（逗號分隔），例如 0")
    a = ap.parse_args()

    R = Report()
    pairs = [tuple(x.split("=", 1)) for x in a.map.split(",") if "=" in x]
    src_raw = Path(a.source).read_text(encoding="utf-8", errors="replace")
    src = norm(src_raw, a.keep_punct, [])

    if a.json:
        stations = load_from_json(a.json)
    else:
        stations = load_from_html(a.project, a.html, a.global_var, a.port)

    last = -1
    skip = {int(v) for v in a.skip.split(",") if v.strip()}
    for st in stations:
        sid = st["id"]
        if sid in skip:
            R.notes.append(f"略過第 {sid} 項〈{st['name']}〉（請另行對照課本）")
            continue
        t = norm(st["text"], a.keep_punct, pairs)
        if not t:
            R.fails.append(f"第 {sid} 項〈{st['name']}〉沒有課文／引文")
            continue
        pos = src.find(t)
        if pos >= 0:
            if pos < last:
                R.warns.append(f"第 {sid} 項〈{st['name']}〉在來源中的位置早於前一項，順序可能不對")
            last = max(last, pos)
            continue
        sm = difflib.SequenceMatcher(None, src, t, autojunk=False)
        blocks = [b for b in sm.get_matching_blocks() if b.size >= 3]
        if not blocks:
            R.fails.append(f"第 {sid} 項〈{st['name']}〉在來源中找不到任何對應片段：{t[:20]}…")
            continue
        s0 = blocks[0].a - blocks[0].b
        seg = src[max(0, s0): max(0, s0) + len(t) + 6]
        diffs = []
        for tag, i1, i2, j1, j2 in difflib.SequenceMatcher(None, seg, t, autojunk=False).get_opcodes():
            if tag != "equal":
                diffs.append(f"來源「{seg[i1:i2]}」↔ 題庫「{t[j1:j2]}」")
        diffs = [d for d in diffs if not d.endswith("題庫「」")]
        detail = "；".join(diffs[:6]) if diffs else "找不到連續一致片段"
        R.fails.append(f"第 {sid} 項〈{st['name']}〉與來源不一致：{detail}")

    if pairs:
        R.notes.append(
            "使用了異體字對照（請老師確認）："
            + "、".join(f"題庫「{g}」＝來源「{s}」" for g, s in pairs)
        )
    R.notes.append(f"共比對 {len(stations)} 項；來源 {len(src)} 字（已{'保留' if a.keep_punct else '忽略'}標點）")
    sys.exit(R.finish())


if __name__ == "__main__":
    main()
