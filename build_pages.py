"""GitHub Pages 用の軽い発車標ページ(docs/)を作る。

    python build_pages.py

時刻表(コガバスのGTFS、米多比の手入力CSV)を「日付ごとの発車一覧」のJSONにして docs/data/ に書き出す。
ページ(docs/*.html)はそのJSONを読み、ブラウザの中で次の発車を計算して表示する。
Streamlit を使わないので、開いてすぐ表示され、サーバーの休止もない。

時刻表や config.py を変えたら、このプログラムを動かしてから GitHub に Push する。
"""
import json
import re
from datetime import date, timedelta
from pathlib import Path

from config import NOTICES_CSV_URL, REALTIME_CLOUD_URL, REALTIME_URL, SETTINGS_GID, SITES, SWITCH_SECONDS, YATABI

# 「切り替え設定」タブの CSV の URL(お知らせの URL の gid だけ差し替える)
SETTINGS_CSV_URL = re.sub(r"gid=\d+", "gid=" + str(SETTINGS_GID), NOTICES_CSV_URL) if SETTINGS_GID and NOTICES_CSV_URL else ""
from departures import is_running, load_feed, stop_ids_by_name
from timetable import find_csv, load_buses, load_holidays, load_trains

ROOT = Path(__file__).parent
DOCS = ROOT / "docs"
DATA = DOCS / "data"
DATA_DIR = ROOT / "data"

# ページのファイル名(URLの最後の部分)
PAGE_NAMES = {"aoyagi": "aoyagi", "cosmos": "cosmos", "koga_station": "koga"}
# お知らせ(docs/notices.txt)で使う場所の名前
AREAS = {"yatabi": "米多比", "aoyagi": "青柳", "cosmos": "コスモス館", "koga": "古賀駅"}

NOTICES_TEMPLATE = """# 発車標の画面の下に出す「お知らせ」です。GitHub のサイトでこのファイルを開き、
# 右上の鉛筆マーク(Edit)で書き換えて「Commit changes」すると、数分で画面に出ます。
#
# 書き方: 1行に1つ。「場所: お知らせの文章」
#   場所は 全部 / 米多比 / 青柳 / コスモス館 / 古賀駅(「青柳、コスモス館」のように複数も可)
#   # で始まる行は説明なので、画面には出ません。お知らせを消すときは、その行を消します。
#
# 例(先頭の # を消すと画面に出ます):
# 全部: 本日は道路工事のため、約10分遅れています
# 青柳: 青柳四ツ角のバス停は、11月30日まで移設しています
#
# 西鉄の画面との切り替えの設定(場所を「設定」にする。お知らせとしては出ません):
# 設定: 切り替え 20秒        ← 20秒ごとに切り替える
# 設定: 切り替え OFF         ← 切り替えを止めて、コガバスだけを出す(ON で再開)
# 設定 青柳: 切り替え OFF    ← 青柳だけ止める
# ※ スプレッドシートに書いた設定のほうが優先されます
"""


def koga_zip():
    zips = sorted(DATA_DIR.glob("*.zip"))
    koga = [z for z in zips if "kogabus" in z.name.lower()]
    return (koga or zips)[0]


def feed_period(feed):
    """時刻表が有効な期間(calendar の最初〜最後の日)。"""
    starts = [c["start"] for c in feed.calendar.values()]
    ends = [c["end"] for c in feed.calendar.values()]
    to_date = lambda s: date(int(s[:4]), int(s[4:6]), int(s[6:]))
    return to_date(min(starts)), to_date(max(ends))


# 経由の欄に入る文字数の目安(「経由」の2文字を除く)。18 = 横長2列 / 16 = 縦長1列
VIA_CHARS = {18: 15, 16: 22}


def via_text(feed, trip_id, stop_ids, budget):
    """このバス停から終点までの途中で止まるバス停を、欄に入る分だけ選んで「A・B・C」にする。

    全部入らないときは、途中のバス停から間をあけて3つ→2つ→1つと減らして選ぶ。
    """
    seq = (feed.trip_stops or {}).get(trip_id, [])
    pos = next((i for i, s in enumerate(seq) if s in stop_ids), None)
    if pos is None:
        return ""
    names = []
    for s in seq[pos + 1:-1]:                     # 終点は「行先」に出ているので除く
        n = feed.stops.get(s, "")
        if n and n not in names:
            names.append(n)
    if not names:
        return ""
    fits = lambda lst: len("・".join(lst)) <= budget
    if fits(names):
        return "・".join(names)
    for k in (3, 2):
        if k <= len(names):
            pick = [names[round(i * (len(names) - 1) / (k - 1))] for i in range(k)]   # 間をあけて選ぶ
            if fits(pick):
                return "・".join(pick)
    short = [n for n in names if len(n) <= budget]  # それでも入らなければ1つだけ
    return min(short, key=len) if short else ""


def site_days(feed, site, first, last):
    """日付ごとの発車一覧。{日付: [[秒, 路線番号, 行き先番号, 経由番号, 便番号, 停車順], ...]}。

    秒はその日の0時から(25:10 のような24時超えもそのまま)。ブラウザ側で前日分の24時超えも見る。
    便番号は trips(GTFSの trip_id)の何番目か、停車順はこの便でこのバス停が何番目か(stop_sequence)。
    研究室DBの ro_trip の passed_sequence と比べて「何停前」を出すのに使う。
    """
    ids = stop_ids_by_name(feed, site["stop"])
    id_set = set(ids)
    budget = VIA_CHARS.get(site.get("nnr_template"), 18)
    routes, heads, vias, trips, days = [], [], [], [], {}
    via_cache = {}
    seqs = feed.trip_seqs or {}

    def seq_here(trip_id):
        return next((q for q, s in seqs.get(trip_id, []) if s in id_set), 0)

    def index(lst, v):
        if v not in lst:
            lst.append(v)
        return lst.index(v)

    d = first
    while d <= last:
        rows = []
        for sid in ids:
            for sec, trip_id in feed.stop_times.get(sid, []):
                trip = feed.trips.get(trip_id)
                if not trip or not is_running(feed, trip["service_id"], d):
                    continue
                route = feed.routes.get(trip["route_id"], "")
                if site["routes"] and route not in site["routes"]:
                    continue
                if trip_id not in via_cache:
                    via_cache[trip_id] = via_text(feed, trip_id, set(ids), budget)
                rows.append([sec, index(routes, route), index(heads, trip["headsign"] or route),
                             index(vias, via_cache[trip_id]), index(trips, trip_id), seq_here(trip_id)])
        if rows:
            days[d.isoformat()] = sorted(rows)
        d += timedelta(days=1)
    # 全部の便の「最後の停車順」と「終点」。前の便を走っているバスが、あと何停でここに来るかの計算に使う
    ends = {t: [lst[-1][0], feed.stops.get(lst[-1][1], "")] for t, lst in seqs.items() if lst}
    # 全部の便の、停車順ごとの予定時刻 [[停車順, 秒], ...]。「約○分遅れ」の計算に使う
    times = {t: sorted(d.items()) for t, d in (feed.trip_times or {}).items()}
    return {"routes": routes, "heads": heads, "vias": vias, "trips": trips, "ends": ends, "times": times, "days": days,
            "first": first.isoformat(), "last": last.isoformat()}


def yatabi_data():
    bus_path, bus_sample = find_csv("yatabi_bus")
    jr_path, jr_sample = find_csv("jr_koga")
    return {
        "buses": [[b["diagram"], b["dep"], b["arr"], b["dest"]] for b in load_buses(bus_path)],
        "trains": [[t["direction"], t["diagram"], t["sec"], t["type"], t["dest"]] for t in load_trains(jr_path)],
        "holidays": sorted(h.isoformat() for h in load_holidays()),
        "sample": bus_sample or jr_sample,
    }


def line_data(route_names):
    """発車標の「路線図」(バス停を一列に並べた図)用のデータ。
    {"stops": [左から順のバス停名], "pats": [[便の止まる順のバス停名], ...], "trips": {便: pats の番号},
     "multi": 2路線以上をつないだか}
    2路線が同じバス停で終わるとき(コスモス館の JR古賀線と小竹線など)は、そこを真ん中にして1本につなぐ。"""
    import csv
    import io
    import zipfile

    with zipfile.ZipFile(koga_zip()) as z:
        read = lambda n: list(csv.DictReader(io.TextIOWrapper(z.open(n), "utf-8-sig")))
        stops, routes, trips, stop_times = read("stops.txt"), read("routes.txt"), read("trips.txt"), read("stop_times.txt")
    rname = {r["route_id"]: r.get("route_short_name") or r.get("route_long_name") or r["route_id"] for r in routes}
    name = {s["stop_id"]: s["stop_name"] for s in stops}
    route_of = {t["trip_id"]: rname[t["route_id"]] for t in trips if rname[t["route_id"]] in route_names}
    order = {}
    for st in stop_times:
        if st["trip_id"] in route_of:
            order.setdefault(st["trip_id"], []).append((int(st["stop_sequence"]), name.get(st["stop_id"], "")))
    if not order:
        return None
    trip_pat = {t: tuple(n for _, n in sorted(lst)) for t, lst in order.items()}

    # 路線ごとの並び: いちばん多くのバス停に止まる便の止まり方
    lines = []
    for r in route_names:
        ps = [p for t, p in trip_pat.items() if route_of[t] == r]
        if ps:
            lines.append(list(max(ps, key=len)))
    stops_line = lines[0]
    # 1路線のときの左右は毎回同じになるようにする(JR古賀線なら 左 JR古賀駅東口 → 右 コスモス館)
    if stops_line[-1] < stops_line[0]:
        stops_line = stops_line[::-1]
    if len(lines) >= 2:
        a, b = lines[0], lines[1]
        # 同じバス停で終わる(始まる)向きにそろえて、つなぐ: a の終わり = b の始まり
        joined = None
        for aa in (a, a[::-1]):
            for bb in (b, b[::-1]):
                if joined is None and aa[-1] == bb[0]:
                    joined = aa + bb[1:]
        if joined:
            # 1つ目の路線(コスモス館なら JR古賀線)を右側にする
            stops_line = joined[::-1]

    pats = sorted(set(trip_pat.values()))
    index = {p: i for i, p in enumerate(pats)}
    # バス停の位置(のりばが2つあるバス停は真ん中)。バスのGPSの位置と比べて、バス停にいるかを決めるのに使う
    acc = {}
    for s in stops:
        if s["stop_name"] in stops_line:
            acc.setdefault(s["stop_name"], []).append((float(s["stop_lat"]), float(s["stop_lon"])))
    pos = {n: [round(sum(a for a, _ in v) / len(v), 6), round(sum(b for _, b in v) / len(v), 6)] for n, v in acc.items()}
    return {"stops": stops_line, "pats": [list(p) for p in pats],
            "trips": {t: index[p] for t, p in trip_pat.items()}, "multi": len(lines) >= 2, "pos": pos}


def map_data():
    """地図のページ(map.html)用: 路線の形・バス停の位置・便の行先。GTFS の zip から直接読む。"""
    import csv
    import io
    import zipfile

    with zipfile.ZipFile(koga_zip()) as z:
        read = lambda n: list(csv.DictReader(io.TextIOWrapper(z.open(n), "utf-8-sig")))
        stops, routes, trips, shapes_rows = read("stops.txt"), read("routes.txt"), read("trips.txt"), read("shapes.txt")
        stop_times = read("stop_times.txt")

    rname = {r["route_id"]: r.get("route_short_name") or r.get("route_long_name") or r["route_id"] for r in routes}
    # 路線の色(GTFS に色がなければ、路線ごとに見分けやすい色を順につける)
    palette = ["#0068b7", "#f08300", "#8e44ad", "#16a085"]
    rcolor = {r["route_id"]: "#" + r["route_color"] if r.get("route_color") else palette[i % len(palette)]
              for i, r in enumerate(routes)}
    pts = {}
    for s in shapes_rows:
        pts.setdefault(s["shape_id"], []).append(
            (int(s["shape_pt_sequence"]), round(float(s["shape_pt_lat"]), 6), round(float(s["shape_pt_lon"]), 6)))
    shape_route = {}
    for t in trips:
        shape_route.setdefault(t.get("shape_id", ""), t["route_id"])
    lines = [{"route": rname[shape_route[sid]], "color": rcolor[shape_route[sid]],
              "pts": [[la, lo] for _, la, lo in sorted(p)]}
             for sid, p in pts.items() if sid in shape_route]
    # 同じ名前のバス停(のりば違い)は1つにまとめる
    seen = {}
    for s in stops:
        seen.setdefault(s["stop_name"], [s["stop_name"], round(float(s["stop_lat"]), 6), round(float(s["stop_lon"]), 6)])
    places = {"aoyagi": SITES["aoyagi"], "cosmos": SITES["cosmos"], "koga": SITES["koga_station"]}
    # 路線ごとの、止まるバス停と行先(発車標の地図では、その場所を通る路線だけを出すのに使う)
    stop_name = {s["stop_id"]: s["stop_name"] for s in stops}
    trip_route = {t["trip_id"]: rname[t["route_id"]] for t in trips}
    route_stops, route_heads = {}, {}
    for st in stop_times:
        r = trip_route.get(st["trip_id"])
        if r:
            route_stops.setdefault(r, set()).add(stop_name.get(st["stop_id"], ""))
    for t in trips:
        route_heads.setdefault(rname[t["route_id"]], set()).add(t.get("trip_headsign", ""))
    return {
        "realtime": REALTIME_URL,
        "realtimeCloud": REALTIME_CLOUD_URL,
        "lines": lines,
        "stops": list(seen.values()),
        "routeStops": {r: sorted(s) for r, s in route_stops.items()},
        "routeHeads": {r: sorted(h for h in hs if h) for r, hs in route_heads.items()},
        # 発車標を置いている場所(地図で目立たせる)
        "signs": [[site["place"], site["stop"]] for site in places.values()],
        "trips": {t["trip_id"]: [rname[t["route_id"]], t.get("trip_headsign", "")] for t in trips},
    }


def asset_version():
    """board.js / board.css の中身から作る版番号。変えるとURLが変わり、ブラウザが古いものを使い回さない。"""
    import hashlib
    h = hashlib.md5()
    for f in ("board.js", "board.css", "busmap.js"):
        h.update((DOCS / f).read_bytes())
    return h.hexdigest()[:8]


def page_html(name, title, conf):
    """各ページのHTML。中身は board.js が作る。"""
    v = asset_version()
    # 時刻表の右側に地図を出すページだけ、地図のライブラリ(Leaflet)を読む
    leaflet = f"""<link rel="stylesheet" href="https://unpkg.com/leaflet@1.9.4/dist/leaflet.css"
      integrity="sha256-p4NxAoJBhIIN+hmNHrzRCf9tD/miZyoHS5obTRR9BMY=" crossorigin="">
<script src="https://unpkg.com/leaflet@1.9.4/dist/leaflet.js"
        integrity="sha256-20nQCchB9co0qIjJZRGuk2/Z9VM+kNiyxNV1lvTlZBo=" crossorigin=""></script>
<script src="busmap.js?v={v}"></script>
""" if conf.get("map") is True and conf.get("template") == 18 else ""
    return f"""<!doctype html>
<html lang="ja" translate="no">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="google" content="notranslate">
<title>{title}</title>
<link rel="stylesheet" href="board.css?v={v}">
{leaflet}</head>
<body class="notranslate">
<div id="board"></div>
<script>window.BOARD = {json.dumps(conf, ensure_ascii=False)};</script>
<script src="board.js?v={v}"></script>
</body>
</html>
"""


def main():
    DATA.mkdir(parents=True, exist_ok=True)
    feed = load_feed(koga_zip())
    first, last = feed_period(feed)
    first = max(first, date.today() - timedelta(days=2))   # 過去の日付は要らない

    links = []
    for key, site in SITES.items():
        name = PAGE_NAMES[key]
        days = site_days(feed, site, first, last)
        if site.get("map") == "line":
            days["line"] = line_data(site["routes"])
        (DATA / f"{name}.json").write_text(
            json.dumps(days, ensure_ascii=False, separators=(",", ":")),
            encoding="utf-8")
        conf = {"kind": "koga", "data": f"data/{name}.json", "stop": site["stop"], "area": AREAS[name], "noticesCsv": NOTICES_CSV_URL, "settingsCsv": SETTINGS_CSV_URL,
                "template": site["nnr_template"], "nnr": site["nishitetsu_url"], "sec": SWITCH_SECONDS,
                "realtime": REALTIME_URL, "realtimeCloud": REALTIME_CLOUD_URL,
                # "line" = 路線図(横長は時刻表の右、縦長は下) / True = 地図(横長だけ) / なし = 時刻表だけ
                "map": site.get("map") or False,
                "routes": site["routes"]}
        title = f'{site["place"]} 発車案内'
        (DOCS / f"{name}.html").write_text(page_html(name, title, conf), encoding="utf-8")
        links.append((name, site["place"]))

    (DATA / "yatabi.json").write_text(
        json.dumps(yatabi_data(), ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    conf = {"kind": "yatabi", "data": "data/yatabi.json", "stop": YATABI["stop"], "area": AREAS["yatabi"], "noticesCsv": NOTICES_CSV_URL,
            "transfer": YATABI["transfer_minutes"], "directions": YATABI["directions"],
            "labels": YATABI.get("direction_labels", {})}
    (DOCS / "yatabi.html").write_text(
        page_html("yatabi", f'{YATABI["place"]} 乗り継ぎ案内', conf), encoding="utf-8")
    links.insert(0, ("yatabi", YATABI["place"]))

    (DATA / "map.json").write_text(
        json.dumps(map_data(), ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    links.append(("map", "バスの現在位置(地図)"))

    items = "".join(f'<li><a href="{n}.html">{p}</a></li>' for n, p in links)
    (DOCS / "index.html").write_text(f"""<!doctype html>
<html lang="ja" translate="no"><head><meta charset="utf-8"><title>コガバス発車標</title>
<style>body{{font-family:Meiryo,sans-serif;background:#1f9d55;color:#fff;padding:24px}}
a{{color:#fff;font-size:28px}} li{{margin:12px 0}}</style></head>
<body><h1>コガバス発車標</h1><ul>{items}</ul></body></html>
""", encoding="utf-8")
    (DOCS / ".nojekyll").write_text("", encoding="utf-8")   # GitHub Pages にそのまま出してもらう
    notices = DOCS / "notices.txt"
    if not notices.exists():                                 # 書いてあるお知らせは消さない
        notices.write_text(NOTICES_TEMPLATE, encoding="utf-8")
    print(f"docs/ を作りました(コガバスの時刻表: {first} 〜 {last})")


if __name__ == "__main__":
    main()
