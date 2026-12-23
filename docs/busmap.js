/* バスの現在位置の地図。map.html(全画面)と、発車標の右側(compact)の両方で使う。
   Leaflet(地図を表示するライブラリ)と OpenStreetMap の地図画像を使う。

   const m = BusMap(要素, {
     compact: true,              // 発車標の中に出す(高齢の方にも見やすい、簡単な表示にする)
     here: "青柳四ツ角",          // この発車標のバス停(「ここ」と大きく出す)
     routes: ["JR古賀線"],        // ここを通る路線だけを出す(省略すると全部)
     label: (bus, ctx) => {...}, // バスの印の文字を決める(省略すると「○○行」)
   });
   m.update(realtime.php の結果)   … バスの印を描き直す(結果が null なら印を消す)
   m.resize()                      … 地図の大きさが変わったあとに呼ぶ                      */
(() => {
  // バスの印などの見た目(map.html と発車標の両方で使うので、ここで入れる)
  const css = `
  .bm-bus, .bm-sign, .bm-here, .bm-term { background: none; border: none; }
  .bm-bus div { display: inline-block; white-space: nowrap; transform: translate(-50%, -50%);
    background: #e60012; color: #fff; font-weight: bold; font-size: 15px; padding: 2px 8px;
    border: 2px solid #fff; border-radius: 14px; box-shadow: 0 1px 4px rgba(0,0,0,.5);
    font-family: Helvetica, Meiryo, sans-serif; line-height: 1.25; text-align: center; }
  .bm-bus.idle div, .bm-bus.other div { background: #666; }
  .bm-bus.stale div { background: #aaa; color: #333; }
  .bm-sign div { display: inline-block; white-space: nowrap; transform: translate(-50%, -130%);
    background: #1f9d55; color: #fff; font-weight: bold; font-size: 13px; padding: 1px 6px;
    border: 2px solid #fff; border-radius: 4px; font-family: Helvetica, Meiryo, sans-serif; }
  .bm-legend { background: #fff; color: #222; padding: 6px 10px; border-radius: 6px; font-size: 14px;
    line-height: 1.6; font-family: Helvetica, Meiryo, sans-serif; font-weight: bold; }
  .bm-legend i { display: inline-block; width: 14px; height: 14px; border-radius: 50%; vertical-align: -2px; margin-right: 4px; }
  .bm-msg { background: rgba(0,0,0,.75); color: #fff; padding: 4px 10px; border-radius: 6px;
    font: bold 16px Helvetica, Meiryo, sans-serif; }

  /* ---- 発車標の中(高齢の方が遠くから見る)。文字を大きく、色を少なく、余計なものを出さない ---- */
  .bm-compact .leaflet-tile-pane { filter: grayscale(1) brightness(1.08) contrast(.85); }  /* 背景の地図は薄い灰色に */
  .bm-compact .bm-bus div { font-size: 30px; padding: 4px 16px; border-width: 4px; border-radius: 12px; }
  .bm-compact .bm-bus div small { display: block; font-size: 24px; }
  .bm-compact .bm-bus.other div, .bm-compact .bm-bus.idle div { font-size: 22px; padding: 2px 10px; border-width: 3px; }
  .bm-here div { display: inline-block; white-space: nowrap; transform: translate(-50%, -100%);
    background: #e60012; color: #fff; font: bold 30px Helvetica, Meiryo, sans-serif; padding: 4px 14px;
    border: 4px solid #fff; border-radius: 10px; box-shadow: 0 2px 6px rgba(0,0,0,.5); position: relative; margin-top: -18px; }
  .bm-here div:after { content: ""; position: absolute; left: 50%; bottom: -22px; margin-left: -14px;
    border: 14px solid transparent; border-top: 14px solid #e60012; }
  .bm-term div { display: inline-block; white-space: nowrap; transform: translate(-50%, 14px);
    background: #fff; color: #000; font: bold 24px Helvetica, Meiryo, sans-serif; padding: 2px 10px;
    border: 3px solid #333; border-radius: 8px; }
  .bm-compact .bm-legend { font-size: 26px; line-height: 1.5; padding: 8px 14px; border: 3px solid #333; }
  .bm-compact .bm-legend i { width: 26px; height: 26px; vertical-align: -4px; margin-right: 8px; border-radius: 6px; }
  .bm-compact .bm-msg { font-size: 28px; padding: 8px 16px; }`;
  const st = document.createElement("style");
  st.textContent = css;
  document.head.appendChild(st);

  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

  window.BusMap = function (el, opts) {
    opts = opts || {};
    const compact = !!opts.compact;
    if (compact) el.classList.add("bm-compact");
    // 発車標の中では、見る人は操作しない(ずらしたり拡大したりできないようにする)。
    // 地図の出典は発車標の下に書くので、地図の中の小さな文字は出さない
    const map = L.map(el, {
      zoomControl: !compact, dragging: !compact, scrollWheelZoom: !compact, doubleClickZoom: !compact,
      touchZoom: !compact, boxZoom: false, keyboard: false, zoomSnap: compact ? 0.25 : 1,
      attributionControl: !compact,
    });
    L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
      maxZoom: 19, attribution: "© OpenStreetMap contributors",
    }).addTo(map);
    map.setView([33.72, 130.47], 13);

    const busLayer = L.layerGroup().addTo(map);
    let data = null, last, bounds = null;   // last: まだ update されていなければ undefined
    const shown = (route) => !opts.routes || opts.routes.includes(route);

    // 地図の上に出す一言(位置情報がないときなど)
    const msgCtl = L.control({ position: compact ? "topleft" : "topright" });
    let msgDiv = null;
    msgCtl.onAdd = () => (msgDiv = L.DomUtil.create("div", "bm-msg"));
    msgCtl.addTo(map);
    const setMsg = (t) => { msgDiv.textContent = t || ""; msgDiv.style.display = t ? "" : "none"; };
    setMsg("");

    // 路線・バス停・発車標の場所を描く(最初の1回だけ)
    function drawBase() {
      const pts = [], seenRoute = {};
      data.lines.filter((l) => shown(l.route)).forEach((l) => {
        L.polyline(l.pts, { color: l.color, weight: compact ? 10 : 5, opacity: .85, interactive: !compact })
          .addTo(map).bindTooltip(l.route);
        l.pts.forEach((p) => pts.push(p));
        seenRoute[l.route] = l.color;
      });
      // 出す路線が止まるバス停だけ
      const onRoute = {};
      Object.keys(data.routeStops || {}).filter(shown).forEach((r) => data.routeStops[r].forEach((n) => (onRoute[n] = true)));
      const stops = opts.routes && data.routeStops ? data.stops.filter((s) => onRoute[s[0]]) : data.stops;
      stops.forEach(([name, lat, lon]) => {
        L.circleMarker([lat, lon], { radius: compact ? 8 : 5, color: "#333", weight: compact ? 3 : 2, fillColor: "#fff", fillOpacity: 1,
          interactive: !compact }).addTo(map).bindTooltip(name);
      });
      const byName = {};
      data.stops.forEach((s) => (byName[s[0]] = s));

      if (compact) {
        // 終点(行先)のバス停には名前を出す。「○○行き」のバスがどこへ行くのか、地図でわかるように
        const heads = {};
        Object.keys(data.routeHeads || {}).filter(shown).forEach((r) => data.routeHeads[r].forEach((h) => (heads[h] = true)));
        Object.keys(heads).forEach((h) => {
          const s = byName[h];
          if (!s || h === opts.here) return;
          L.marker([s[1], s[2]], { interactive: false,
            icon: L.divIcon({ className: "bm-term", html: "<div>" + esc(h) + "</div>" }) }).addTo(map);
        });
        // この発車標のバス停を「ここ」と大きく
        const h = opts.here && byName[opts.here];
        if (h) {
          L.marker([h[1], h[2]], { interactive: false, zIndexOffset: 800,
            icon: L.divIcon({ className: "bm-here", html: "<div>いま ここ</div>" }) }).addTo(map);
        }
      } else {
        data.signs.forEach(([place, stop]) => {
          const s = byName[stop];
          if (!s) return;
          L.marker([s[1], s[2]], { interactive: false,
            icon: L.divIcon({ className: "bm-sign", html: "<div>発車標: " + esc(place) + "</div>" }) }).addTo(map);
        });
      }
      if (pts.length) bounds = L.latLngBounds(pts);
      fitAll();

      const legend = L.control({ position: "bottomleft" });
      legend.onAdd = () => {
        const div = L.DomUtil.create("div", "bm-legend");
        div.innerHTML = compact
          // 発車標では、色の意味を2つだけにする
          ? '<i style="background:#e60012"></i>ここに来るバス<br><i style="background:#666"></i>ほかのバス'
          : Object.keys(seenRoute).map((r) => '<i style="background:' + seenRoute[r] + '"></i>' + esc(r)).join("<br>") +
            '<br><i style="background:#e60012"></i>運行中のバス<br><i style="background:#666"></i>発車待ち・待機中' +
            '<br><i style="background:#aaa"></i>位置が古い';
        return div;
      };
      legend.addTo(map);
    }
    const fitAll = () => { if (bounds) map.fitBounds(bounds, { padding: compact ? [60, 60] : [20, 20] }); };

    // バスの印を描き直す。j は realtime.php の結果({trips, buses})
    function update(j) {
      last = j;
      if (!data) return {};
      busLayer.clearLayers();
      if (!j) { setMsg(compact ? "いま、バスの位置はわかりません" : "バスの位置情報を取得できません"); return {}; }
      const trips = j.trips || {}, buses = j.buses || [];
      let stale = false, count = 0;
      buses.forEach((b) => {
        // そのバスがいま走っている便(通過記録が途中のもの)
        const tripId = Object.keys(trips).find((id) => trips[id].bus === b.bus && trips[id].seq > 0 && trips[id].seq < 9999);
        // 走っていないときは、このバスの次の便(まだ出発していない便のうち、いちばん早いもの)
        const nextId = Object.keys(trips).filter((id) => trips[id].bus === b.bus && trips[id].seq === 0)
          .sort((x, y) => String(trips[x].start).localeCompare(String(trips[y].start)))[0];
        const info = tripId && data.trips[tripId], next = nextId && data.trips[nextId];
        // ここを通らない路線のバスは出さない
        const route = info ? info[0] : next ? next[0] : null;
        if (opts.routes && route && !shown(route)) return;

        let r;
        if (opts.label) r = opts.label(b, { tripId, nextId, info, next, trips });
        if (r === null) return;
        if (!r) {
          if (!b.fresh) { r = { cls: "stale", text: "位置が古い(" + esc(b.time) + ")" }; }
          else if (info) r = { cls: "", text: esc(info[0]) + " " + esc(info[1]) + "行" };
          else if (next) r = { cls: "idle", text: esc(trips[nextId].start) + "発 " + esc(next[1]) + "行 発車待ち" };
          else r = { cls: "idle", text: "待機中" };   // 次の便がまだDBで決まっていないこともある
        }
        if (!b.fresh) stale = true;
        count++;
        L.marker([b.lat, b.lon], {
          icon: L.divIcon({ className: "bm-bus " + (r.cls || ""), html: "<div>" + r.text + "</div>" }),
          zIndexOffset: r.cls ? 0 : 1000, interactive: !compact,
        }).addTo(busLayer).bindTooltip("車両 " + esc(b.bus) + "<br>位置の時刻 " + esc(b.time));
      });
      setMsg(count ? "" : "いま走っているバスはありません");
      return { count: count, stale: stale };
    }

    function resize() {
      map.invalidateSize(false);
      if (compact) fitAll();
    }

    fetch("data/map.json?t=" + Date.now(), { cache: "no-store" })
      .then((r) => r.json())
      .then((j) => { data = j; drawBase(); if (last !== undefined) update(last); })
      .catch(() => setMsg("地図のデータを読めませんでした"));

    return { update: update, resize: resize, map: map, realtime: () => data && (data.realtimeCloud && !/^(localhost|127\.0\.0\.1|\[::1\])$/.test(location.hostname)
      ? data.realtimeCloud : data.realtime) };
  };
})();
