// コガバス発車標(GitHub Pages 版)。build_pages.py が作った時刻表JSONを読み、
// ブラウザの中で次の発車を計算して表示する。設定は各ページの window.BOARD。
(function () {
  "use strict";
  const C = window.BOARD;
  const REFRESH_MS = 15000;          // 残り時間を計算し直す間隔
  const board = document.getElementById("board");
  let data = null;

  // ---------- 日本時間 ----------
  // パソコンの時計(世界共通の時刻)に9時間足して、日本の日付・時刻を出す
  const jstNow = () => {
    const t = new Date(Date.now() + 9 * 3600 * 1000);
    return {
      date: t.toISOString().slice(0, 10),                       // "2026-11-18"
      sec: t.getUTCHours() * 3600 + t.getUTCMinutes() * 60 + t.getUTCSeconds(),
      weekday: t.getUTCDay(),                                   // 0=日 … 6=土
      hhmm: String(t.getUTCHours()).padStart(2, "0") + ":" + String(t.getUTCMinutes()).padStart(2, "0"),
    };
  };
  const addDays = (iso, n) => {
    const t = new Date(iso + "T00:00:00Z");
    t.setUTCDate(t.getUTCDate() + n);
    return t.toISOString().slice(0, 10);
  };
  const fmt = (sec) => {
    const m = Math.floor(sec / 60);
    return String(Math.floor(m / 60) % 24).padStart(2, "0") + ":" + String(m % 60).padStart(2, "0");
  };
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
  const leftText = (m) => {
    if (m <= 0) return "まもなく発車";
    const h = Math.floor(m / 60), mm = m % 60;
    if (!h) return "あと" + mm + "分";
    return mm ? "あと" + h + "時間" + mm + "分" : "あと" + h + "時間";
  };
  // 「あと1時間○分」「まもなく発車」は長いので、少し小さい文字で1行に収める
  // 1時間以上先は、時刻だけで十分なので「あと○時間○分」は出さない
  const nowSpan = (m) => (m >= 60 ? "" : '<span class="now' + (m <= 0 ? " long" : "") + '">' + leftText(m) + "</span>");
  // 「明日」または「11月24日(月)」
  const dayLabel = (iso, today) => {
    if (iso === addDays(today, 1)) return "明日";
    const t = new Date(iso + "T00:00:00Z");
    return (t.getUTCMonth() + 1) + "月" + t.getUTCDate() + "日(" + "日月火水木金土"[t.getUTCDay()] + ")";
  };

  // ---------- お知らせ ----------
  // 2か所から読む(どちらか片方だけでもよい):
  //  ・Google スプレッドシート(C.noticesCsv): 列「場所 / お知らせ / 表示開始 / 表示終了」。
  //    表示開始・終了が空なら、いつでも出す。日付の範囲外の行は出さない(期限が来たら自動で消える)。
  //  ・docs/notices.txt: 1行に「場所: 文章」。# で始まる行は説明。
  // 場所は 全部 / 米多比 / 青柳 / コスモス館 / 古賀駅(「青柳、コスモス館」のように複数も可)。
  // 全体に出すときは「全部」「全体」「すべて」のどれでもよく、空欄も全体に出す。
  // 「青柳郵便局」「JR古賀駅」のように正式な名前で書いても、その場所に出る。
  let notices = [];
  const ALL_WORDS = ["全部", "全体", "すべて", "全て", "共通"];
  const forHere = (place) => {
    const areas = String(place).split(/[,，、・\s]+/).filter(Boolean);
    if (!areas.length) return true;
    return areas.some((a) => ALL_WORDS.includes(a) || a.includes(C.area) || (a.length >= 2 && C.area.includes(a)));
  };
  // "2026/11/20" "2026-11-20" "2026年11月20日" などを "2026-11-20" に(時刻が付いていても日付だけ見る)
  const normDate = (s) => {
    const m = String(s || "").match(/(\d{4})\D+(\d{1,2})\D+(\d{1,2})/);
    return m ? m[1] + "-" + m[2].padStart(2, "0") + "-" + m[3].padStart(2, "0") : "";
  };
  // CSV を行×列の配列に(「"」で囲んだ中のカンマや改行もそのまま扱う)
  const parseCsv = (text) => {
    const rows = []; let row = [], cell = "", q = false;
    for (let i = 0; i < text.length; i++) {
      const c = text[i];
      if (q) {
        if (c === '"' && text[i + 1] === '"') { cell += '"'; i++; }
        else if (c === '"') q = false;
        else cell += c;
      } else if (c === '"') q = true;
      else if (c === ",") { row.push(cell); cell = ""; }
      else if (c === "\n" || c === "\r") {
        if (c === "\r" && text[i + 1] === "\n") i++;
        row.push(cell); rows.push(row); row = []; cell = "";
      } else cell += c;
    }
    if (cell || row.length) { row.push(cell); rows.push(row); }
    return rows;
  };
  // 「設定」の行: 場所の欄に「設定」と書くと、お知らせではなく西鉄の画面との切り替えの設定になる。
  //   お知らせの欄の書き方:  切り替え 20秒  /  切り替え OFF(止める)  /  切り替え ON(動かす)
  //   場所を「設定 青柳」のように書くと、その場所だけに効く(「設定」だけなら全部の場所)。
  //   表示開始・表示終了の日付も使える(その期間だけ切り替えを止める、など)。
  const readSetting = (place, msg, set) => {
    const p = String(place || "");
    if (!p.includes("設定")) return false;
    if (!forHere(p.replace(/設定/g, " "))) return true;    // ほかの場所の設定
    const s = String(msg || "").normalize("NFKC");          // 全角の数字・英字も読めるように
    const sec = s.match(/(\d+)\s*秒/) || s.match(/(\d+)/);
    if (sec) set.sec = Math.min(300, Math.max(5, Number(sec[1])));
    if (/OFF|オフ|しない|止め|停止|切る/i.test(s)) set.on = false;
    else if (/ON|オン|する|動かす|再開/i.test(s)) set.on = true;
    return true;
  };
  const fromSheet = (text) => {
    const today = jstNow().date, list = [], set = {};
    parseCsv(text).slice(1).forEach(([place, msg, from, to]) => {   // 1行目は見出し
      // 設定の行で「切り替え | 30秒」のように隣の列に分けて書いても読めるように、日付でない列はつなげる
      if (String(place || "").includes("設定")) {
        [from, to].forEach((v) => { if (v && !normDate(v)) msg = (msg || "") + " " + v; });
        if (from && !normDate(from)) from = "";
        if (to && !normDate(to)) to = "";
      }
      if (!msg || !msg.trim()) return;
      const f = normDate(from), t = normDate(to);
      if ((f && today < f) || (t && today > t)) return;
      if (readSetting(place, msg, set)) return;
      if (!forHere(place || "")) return;
      list.push(msg.trim());
    });
    return { list, set };
  };
  const fromText = (text) => {
    const list = [], set = {};
    text.split(/\r?\n/).forEach((line) => {
      line = line.trim();
      if (!line || line.startsWith("#")) return;
      const m = line.match(/^([^:：]+)[:：]\s*(.+)$/);
      if (!m || readSetting(m[1], m[2], set)) return;
      if (forHere(m[1])) list.push(m[2]);
    });
    return { list, set };
  };
  const get = (url, parse) => fetch(url + (url.includes("?") ? "&" : "?") + "t=" + Date.now(), { cache: "no-store" })
    .then((r) => (r.ok ? r.text() : Promise.reject(r.status))).then(parse);
  // 「切り替え設定」タブ(C.settingsCsv): 列「場所 / 西鉄と切り替える(チェック) / 秒数」
  const fromSettings = (text) => {
    const set = {};
    parseCsv(text).slice(1).forEach(([place, on, sec]) => {
      if (!place || !place.trim() || !forHere(place)) return;
      const o = String(on || "").normalize("NFKC").trim();
      if (/^(TRUE|ON|オン|する|はい|○|◯)$/i.test(o)) set.on = true;
      else if (/^(FALSE|OFF|オフ|しない|いいえ|×)$/i.test(o)) set.on = false;
      const m = String(sec || "").normalize("NFKC").match(/\d+/);
      if (m) set.sec = Math.min(300, Math.max(5, Number(m[0])));
    });
    return set;
  };
  let sheetList = [], textList = [], sheetSet = {}, textSet = {}, tabSet = {};
  // 西鉄の画面との切り替え: 切り替え設定タブ → お知らせタブの「設定」行 → notices.txt → config.py の秒数 の順に使う
  const pick = (k) => [tabSet, sheetSet, textSet].map((s) => s[k]).find((v) => v !== undefined);
  const swSec = () => pick("sec") || C.sec;
  const swOn = () => (pick("on") !== undefined ? pick("on") : true);
  // 西鉄の画面と切り替えるたびにページを開き直すので、最後に読めたお知らせをブラウザに覚えておき、
  // 開いた瞬間からそれを出す(スプレッドシートを読み終わるのを待たない)。場所ごとに分けて覚える。
  const NOTICE_KEY = "koga-board-notices-" + C.area;
  let noticesReady = false;
  try {
    const saved = JSON.parse(localStorage.getItem(NOTICE_KEY) || "null");
    if (saved && Date.now() - saved.at < 24 * 3600 * 1000) {
      sheetList = saved.sheet || []; textList = saved.text || [];
      sheetSet = saved.sheetSet || {}; textSet = saved.textSet || {}; tabSet = saved.tabSet || {};
      notices = sheetList.concat(textList); noticesReady = true;
    }
  } catch (e) { /* 覚えておけない環境でも動く */ }
  function loadNotices() {
    const jobs = [get("notices.txt", fromText).then((r) => { textList = r.list; textSet = r.set; }).catch(() => {})];
    // 読めなかったときは前のお知らせのまま(ネットが一瞬切れても消えない)
    if (C.noticesCsv) jobs.push(get(C.noticesCsv, fromSheet).then((r) => { sheetList = r.list; sheetSet = r.set; }).catch(() => {}));
    if (C.settingsCsv) jobs.push(get(C.settingsCsv, fromSettings).then((s) => { tabSet = s; }).catch(() => {}));
    Promise.all(jobs).then(() => {
      notices = sheetList.concat(textList); noticesReady = true;
      try {
        localStorage.setItem(NOTICE_KEY, JSON.stringify({ at: Date.now(), sheet: sheetList, text: textList, sheetSet, textSet, tabSet }));
      } catch (e) { /* よい */ }
      render();
    });
  }
  const noticeHtml = (extra) => {
    const items = (extra ? [extra] : []).concat(notices);
    if (!items.length) return "";
    return '<table class="msg">' + items.map((s) =>
      "<tr><th>お知らせ</th><td>" + esc(s) + "</td></tr>").join("") + "</table>";
  };

  // ---------- リアルタイム情報(何停前) ----------
  // C.realtime(api/realtime.php)を30秒ごとに読む。研究室DBの ro_trip から、
  // 便ごとに「何番目の停留所まで通過したか(seq)」が届く。読めないときは時刻表どおりに表示する。
  // 西鉄の画面と切り替えるたびにページを開き直すので、最後に読めた情報をブラウザに覚えておき、
  // 開いた瞬間からそれで表示する(PHP が DB に問い合わせる1秒近くを待たずに済む)。
  const RT_KEY = "koga-board-realtime", RT_KEEP_MS = 120000;
  let rt = null, rtFailed = false, rtReady = !C.realtime || C.kind !== "koga";
  try {
    const saved = JSON.parse(localStorage.getItem(RT_KEY) || "null");
    if (saved && Date.now() - saved.at < RT_KEEP_MS) { rt = saved; rtReady = true; }
  } catch (e) { /* 覚えておけない環境でも動く */ }
  function loadRealtime() {
    if (!C.realtime) return;
    fetch(C.realtime + "?t=" + Date.now(), { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : Promise.reject(r.status)))
      .then((j) => {
        if (!j || !j.ok) throw new Error("no data");
        rt = { trips: j.trips || {}, buses: j.buses || [], at: Date.now() }; rtFailed = false;
        try { localStorage.setItem(RT_KEY, JSON.stringify(rt)); } catch (e) { /* 覚えられなくてもよい */ }
      })
      .catch(() => {
        // 一瞬読めなかっただけなら前の情報を使い、2分以上読めなければ「情報なし」にする
        if (!rt || Date.now() - rt.at > RT_KEEP_MS) { rt = null; rtFailed = true; }
      })
      .then(() => { rtReady = true; render(); });
  }
  // ---- 約○分遅れ ----
  // 便の、停車順 seq の予定時刻(その日の0時からの秒)
  const schedAt = (tripId, seq) => {
    const p = ((data.times && data.times[tripId]) || []).find((x) => x[0] === seq);
    return p ? p[1] : null;
  };
  // 運行中の便の遅れ(分)。まだ通過していない「次の停留所」の予定時刻を過ぎていれば、
  // 少なくともその分は遅れている(授業資料「遅れの求め方」⑤。例: いま14:10、次の予定14:07 → 約3分遅れ)
  function runningDelay(tripId, passedSeq, nowSec) {
    const next = ((data.times && data.times[tripId]) || []).find((x) => x[0] > passedSeq);
    if (!next) return 0;
    return Math.max(0, Math.floor((nowSec - next[1]) / 60));
  }
  const LATE_MIN = 2;   // これより小さい遅れは誤差として出さない

  // この便が、このバス停(停車順 q)の何停前にいるか。
  // {n: 停留所の数, late: 遅れ(分)} / {stale: true} / null(わからない)
  function rtStatus(tripId, q, nowSec) {
    if (!rt || !tripId || !q) return null;
    const me = rt.trips[tripId];
    if (!me) return null;
    if (me.seq > 0 && me.seq < 9999) {                       // この便を運行中
      return me.fresh ? { n: q - me.seq, late: runningDelay(tripId, me.seq, nowSec) } : { stale: true };
    }
    if (me.seq !== 0 || !me.bus) return null;                // 運行終了、またはバスが決まっていない
    // まだ出発していない便: 同じバスがいま前の便を走っていて、この便がそのバスの「次の便」なら、
    // 「前の便の終点までの残り」+「この便の始発からこのバス停まで」を数える
    const ids = Object.keys(rt.trips).filter((id) => rt.trips[id].bus === me.bus);
    const nextId = ids.filter((id) => rt.trips[id].seq === 0)
      .sort((a, b) => String(rt.trips[a].start).localeCompare(String(rt.trips[b].start)))[0];
    if (nextId !== tripId) return null;                      // 2便以上あと(間に別の便がある)
    const prev = ids.find((id) => rt.trips[id].seq > 0 && rt.trips[id].seq < 9999);
    const end = prev && data.ends && data.ends[prev];
    if (!end) return null;
    const p = rt.trips[prev];
    if (!p.fresh) return { stale: true };
    // 前の便の遅れのまま終点に着くと、この便の発車がどれだけ遅れるか
    let late = 0;
    const prevEnd = schedAt(prev, end[0]);
    const myFirst = ((data.times && data.times[tripId]) || [])[0];
    if (prevEnd !== null && myFirst) {
      const arrive = prevEnd + runningDelay(prev, p.seq, nowSec) * 60;
      late = Math.max(0, Math.floor((arrive - myFirst[1]) / 60));
    }
    return { n: end[0] - p.seq + (q - 1), late: late };
  }
  const rtText = (s) => {
    if (!s) return "";
    if (s.stale) return '<span class="kiy rt stale">位置情報なし</span>';
    if (s.n <= 0) return '<span class="kiy rt">発車しました</span>';
    const late = s.late >= LATE_MIN;
    // 路線図と同じ「あと○停留所」で書く(「10つ前」のような言い方にならないように)
    return '<span class="kiy rt">あと<span class="rtn">' + s.n + "</span>停留所</span>" +
      (late ? '<span class="kiy rt late">約<span class="rtn">' + s.late + "</span>分遅れ</span>" : "");
  };

  // ---------- コガバス(青柳・コスモス館・JR古賀駅) ----------
  // 次に運行がある日の始発(明日以降、最大7日先まで)
  function nextFirstKoga(today) {
    for (let i = 1; i <= 7; i++) {
      const d = addDays(today, i);
      const list = data.days[d];
      if (list && list.length) {
        const [sec, r, h] = list[0];
        return { label: dayLabel(d, today), time: fmt(sec), dest: data.heads[h] };
      }
    }
    return null;
  }

  // その日のバスが終わったときに出す行
  function endRow(today, cols) {
    const f = nextFirstKoga(today);
    const next = f ? f.label + "の始発は " + f.time + "(" + esc(f.dest) + "行)です" : "";
    return '<tr class="endmsg"><td class="gyo txtct" colspan="' + cols + '">' +
      '<span class="yki">本日の運行は終了しました</span><br/><span class="kiy">' + next + "</span></td></tr>";
  }
  // 今日のダイヤと、深夜をまたぐ前日のダイヤ(25:10 など)の両方から、今より後の発車を集める
  function nextKoga(now, limit) {
    const found = [];
    (data.days[now.date] || []).forEach(([sec, r, h, v, t, q]) => {
      if (sec >= now.sec) found.push([sec, r, h, v, t, q]);
      // 予定時刻を過ぎていても、位置情報でまだこのバス停の手前にいる(遅れている)便は消さずに出す
      else if (sec >= now.sec - 3600) {
        const s = rtStatus(data.trips && data.trips[t], q, now.sec);
        if (s && !s.stale && s.n >= 1) found.push([sec, r, h, v, t, q]);
      }
    });
    (data.days[addDays(now.date, -1)] || []).forEach(([sec, r, h, v, t, q]) => {
      if (sec >= 86400 && sec - 86400 >= now.sec) found.push([sec - 86400, r, h, v, t, q]);
    });
    found.sort((a, b) => a[0] - b[0]);
    return found.slice(0, limit).map(([sec, r, h, v, t, q]) => {
      // 時刻表の「あと○停留所」は、その便が走り始めてから出す。
      // 前の便で終点へ向かっている(折り返して来る)うちは出さない(別のバスが近くにいるように見えるため)
      const me = rt && data.trips && rt.trips[data.trips[t]];
      const running = me && me.seq > 0 && me.seq < 9999;
      const rs = running ? rtStatus(data.trips[t], q, now.sec) : null;
      // 到着見込み = 所定時刻 + 遅れ(資料32ページ「到着見込み」)。遅れが小さいときは所定時刻どおりとみなす
      const late = rs && !rs.stale && rs.n >= 1 && rs.late >= LATE_MIN ? rs.late : 0;
      const est = sec + late * 60;
      return {
        time: fmt(sec), route: data.routes[r], dest: data.heads[h],
        via: (data.vias && data.vias[v]) || "",
        est: late ? fmt(est) : "",
        minutes: Math.max(0, Math.floor((est - now.sec) / 60)),
        rt: rs,
      };
    });
  }

  function kogaRows(deps, count, end) {
    let html = end || "";                     // その日のバスが終わったら、先頭に案内の行
    if (end) count -= 1;
    deps.slice(0, count).forEach((d) => {
      html += '<tr><td class="gyo bin">' + esc(d.route) + "</td>" +
        // 経由するバス停はいつも出し、バスの位置がわかる便は、その下に「あと○停留所」も出す
        '<td class="gyo' + (d.rt ? " has-rt" : "") + '"><span class="yki">' + esc(d.dest) + "</span><br/>" +
        '<span class="kiy">' + (d.via ? esc(d.via) + " 経由" : "&#12288;") + "</span>" +
        (d.rt ? "<br/>" + rtText(d.rt) : "") + "</td>" +
        '<td class="gyo txtct' + (d.est ? " delayed" : "") + '"><span class="jkn">' + d.time + "</span><br/>" +
        // 遅れているときは、所定時刻の下に到着見込みを出し、「あと○分」も見込みの時刻で数える
        (d.est ? '<span class="est">見込 ' + d.est + "</span><br/>" : "") +
        nowSpan(d.minutes) + "</td></tr>";
    });
    for (let i = deps.length; i < count; i++) {
      html += '<tr class="pad"><td class="gyo bin"></td><td class="gyo"></td><td class="gyo txtct"></td></tr>';
    }
    return html;
  }

  function kogaList(deps, count, side, end) {
    return '<table class="list ' + side + '"><tr><th class="i_bin">路線</th><th class="i_yk">行先</th>' +
      '<th class="i_jkn">発車時刻</th></tr>' + kogaRows(deps, count, end) + "</table>";
  }

  // ---------- 時刻表の右側の地図(横長の画面で config の "map" が True のとき) ----------
  // 画面は15秒ごとに作り直すが、地図は作り直すと地図画像を読み直してちらつくので、
  // 1つだけ作っておき、作り直した画面の右側の枠に移して使う
  const useMap = C.map === true && C.template === 18 && typeof window.BusMap === "function" && typeof window.L === "object";
  // "line" のときは地図の代わりに路線図(バス停を一列に並べた図)を出す
  // (横長の画面は時刻表の右、縦長の画面は時刻表の下に出す)
  const useLine = C.map === "line";
  let mapEl = null, busMap = null;
  function placeMap() {
    const slot = board.querySelector(".mapslot");
    if (!slot) return;
    if (!mapEl) { mapEl = document.createElement("div"); mapEl.id = "busmap"; }
    slot.appendChild(mapEl);
    if (!busMap) busMap = window.BusMap(mapEl, { compact: true, here: C.stop, routes: C.routes, label: busLabel });
  }
  // 地図のバスの印の文字。高齢の方にもわかるよう、「どこ行きか」と「ここまであといくつか」だけを書く
  function busLabel(b, ctx) {
    if (!b.fresh) return null;                               // 位置が古いバスは出さない(まちがえないように)
    const seqHere = {};                                      // 便ごとの、このバス停の停車順
    (data.days[jstNow().date] || []).forEach((row) => { seqHere[data.trips[row[4]]] = row[5]; });
    if (ctx.info) {
      const s = rtStatus(ctx.tripId, seqHere[ctx.tripId], jstNow().sec);
      if (s && !s.stale && s.n >= 1) {
        const late = s.late >= LATE_MIN ? "・約" + s.late + "分遅れ" : "";
        return { cls: "", text: esc(ctx.info[1]) + "行き<small>ここまで あと" + s.n + "停留所" + late + "</small>" };
      }
      // いまの便ではここに来ないが、終点で折り返して、次の便でここに来るバス(時刻表の「○つ前」と同じ数え方)
      const n = ctx.nextId && rtStatus(ctx.nextId, seqHere[ctx.nextId], jstNow().sec);
      if (n && !n.stale && n.n >= 1) {
        return { cls: "", text: esc(ctx.info[1]) + "で折り返して来ます<small>ここまで あと" + n.n + "停留所</small>" };
      }
      return { cls: "other", text: esc(ctx.info[1]) + "行き" };   // もうここを通り過ぎた・ここを通らない
    }
    if (ctx.next) return { cls: "idle", text: esc(ctx.trips[ctx.nextId].start) + "発 " + esc(ctx.next[1]) + "行き" };
    return null;                                             // 予定がわからないバスは出さない
  }
  function updateMap() {
    if (!busMap) return;
    busMap.resize();
    if (!C.realtime || rtFailed) busMap.update(null);       // 位置情報がない → 路線とバス停だけ
    else if (rt) busMap.update({ trips: rt.trips, buses: rt.buses || [] });
  }

  // ---------- 時刻表の右側の路線図(config の "map" が "line" のとき) ----------
  // バス停を上から下へ一列に並べ、線の上にバスを出す。バスの場所は「通過したバス停」と「次のバス停」の間で、
  // バスのGPSの位置(なければ時刻表)から決める。バス停に止まっていれば、そのバス停の上に置く
  // 2地点の距離(m)。近い距離なので、地球を平らとみなして計算する
  const meters = (la1, lo1, la2, lo2) => {
    const dy = (la1 - la2) * 111000, dx = (lo1 - lo2) * 111000 * Math.cos(la1 * Math.PI / 180);
    return Math.sqrt(dx * dx + dy * dy);
  };
  function lineHtml(now) {
    const ln = data.line;
    if (!ln) return "";
    const names = ln.stops, N = names.length;
    const xOf = (i) => (i + 0.5) / N * 100;                  // バス停の横の位置(%)
    const seqHere = {};                                      // 便ごとの、このバス停の停車順
    (data.days[now.date] || []).forEach((row) => { seqHere[data.trips[row[4]]] = row[5]; });

    const lanes = { fwd: "", rev: "" };
    let msg = "", onTrack = "";
    if (!C.realtime || rtFailed) msg = "いま、バスの位置はわかりません";
    else if (rt) {
      const trips = rt.trips, buses = {};
      // バスごとに、いま走っている便と、次の便(まだ出発していない便のうち、いちばん早いもの)
      Object.keys(trips).forEach((id) => {
        const t = trips[id];
        if (!t.bus) return;
        const b = buses[t.bus] || (buses[t.bus] = {});
        if (t.seq > 0 && t.seq < 9999) b.run = id;
        else if (t.seq === 0 && (!b.next || String(t.start) < String(trips[b.next].start))) b.next = id;
      });
      Object.keys(buses).forEach((bus) => {
        const b = buses[bus], id = b.run || b.next;
        if (!id || !trips[id].fresh) return;                 // 位置が古いバスは出さない
        const pat = ln.trips && ln.trips[id] !== undefined ? ln.pats[ln.trips[id]] : null;
        if (!pat) return;                                    // この路線図の路線の便ではない
        const dest = esc(pat[pat.length - 1]);
        const fwd = names.indexOf(pat[pat.length - 1]) > names.indexOf(pat[0]);
        let pos;
        if (b.run) {
          const p = Math.min(trips[id].seq, pat.length);     // 通過したバス停(1から数える)
          const i0 = names.indexOf(pat[p - 1]), i1 = p < pat.length ? names.indexOf(pat[p]) : i0;
          if (i0 < 0) return;
          // 2つのバス停の間のどこにいるか。バスのGPSの位置がわかれば、それで決める:
          //   バス停から 50m 以内 → そのバス停の上(止まっている)
          //   それ以外 → 2つのバス停までの距離の割合の位置(端は通過したように見えるので 15%〜85%)
          // GPSがないときは、時刻表の予定時刻から見積もる(次のバス停の時刻に近いほど先へ)
          let frac = 0.5;
          const g = (rt.buses || []).find((x) => String(x.bus) === String(bus) && x.fresh);
          const P = ln.pos || {}, s0 = P[pat[p - 1]], s1 = p < pat.length ? P[pat[p]] : null;
          if (g && s0) {
            const d0 = meters(g.lat, g.lon, s0[0], s0[1]), d1 = s1 ? meters(g.lat, g.lon, s1[0], s1[1]) : Infinity;
            if (d0 <= 50) frac = 0;
            else if (d1 <= 50) frac = 1;
            else if (s1) frac = Math.min(0.85, Math.max(0.15, d0 / (d0 + d1)));
          } else {
            const tm = (data.times && data.times[id]) || [];
            const a = tm.find((x) => x[0] === trips[id].seq), z = tm.find((x) => x[0] > trips[id].seq);
            if (a && z && z[1] > a[1]) frac = Math.min(0.85, Math.max(0.15, (now.sec - a[1]) / (z[1] - a[1])));
          }
          pos = i1 >= 0 ? i0 + (i1 - i0) * frac : i0;
        } else {
          pos = names.indexOf(pat[0]);                       // 始発のバス停で発車を待っている
          if (pos < 0) return;
        }
        // 文字: ここに来るなら「あと○停留所」、来ないなら何も書かない
        let cls = "other", text = "";
        const s = rtStatus(id, seqHere[id], now.sec);
        const hereSeq = pat.indexOf(C.stop) + 1;             // この便の、このバス停の停車順(止まらなければ 0)
        if (b.run && hereSeq === pat.length && hereSeq > trips[id].seq) {
          // このバス停が終点の便(コスモス館・JR古賀駅に着くバス)。時刻表には出ない便なので、ここで数える
          const late = runningDelay(id, trips[id].seq, now.sec);
          cls = "coming";
          text = "ここに向かっています<br>あと" + (hereSeq - trips[id].seq) + "停留所" + (late >= LATE_MIN ? "<br>約" + late + "分遅れ" : "");
        } else if (b.run && s && !s.stale && s.n >= 1) {
          cls = "coming";
          // 2路線をつないだ図では、どこ行きのバスかも書く
          text = (ln.multi ? dest + "行き<br>" : "") + "あと" + s.n + "停留所" + (s.late >= LATE_MIN ? "<br>約" + s.late + "分遅れ" : "");
        } else if (b.run && b.next) {
          const n = rtStatus(b.next, seqHere[b.next], now.sec);
          const np = ln.trips[b.next] !== undefined ? ln.pats[ln.trips[b.next]] : null;
          if (n && !n.stale && n.n >= 1) { cls = "coming"; text = "折り返して来ます<br>あと" + n.n + "停留所"; }
          else if (np && np[np.length - 1] === C.stop) {
            // 次の便の終点がここ(JR古賀駅など): いまの便の残り + 次の便の始発からここまで
            cls = "coming";
            text = "折り返して来ます<br>あと" + (pat.length - trips[id].seq + np.length - 1) + "停留所";
          }
        } else if (!b.run) {
          // 始発で発車を待っているバス。次の便がここを通るなら「ここに来るバス」(赤)にする
          const comes = hereSeq > 1;
          cls = comes ? "coming" : "idle";
          text = esc(pat[0]) + "を<br>" + esc(trips[id].start) + "に発車予定" + (comes ? "<br>ここまで あと" + (hereSeq - 1) + "停留所" : "");
        }
        const y = xOf(pos);
        // 路線図は縦向き(上から下へバス停が並ぶ)。バスの絵は線の上の、バスがいる場所にぴったり置き、
        // 説明の文字は線の左に、同じ高さで出す。進む向きは、説明の1行目(▼ ○○行き)で示す
        onTrack += '<div class="tbus ' + cls + '" data-bus="' + esc(bus) + '" style="top:' + y.toFixed(2) + '%">🚌</div>';
        const go = (fwd ? "▼ " : "▲ ") + dest + " 行き";
        text = text.replace(new RegExp("^" + dest.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "行き<br>"), "");
        lanes.fwd += '<div class="lbus ' + cls + '" data-bus="' + esc(bus) + '" style="top:' + y.toFixed(2) + '%">' +
          '<div class="txt"><span class="go">' + go + "</span>" + (text ? "<br>" + text : "") + "</div></div>";
      });
    }
    const dots = names.map((n, i) => '<div class="dot' + (n === C.stop ? " here" : "") + '" style="top:' + xOf(i).toFixed(2) + '%"></div>').join("");
    const labels = names.map((n, i) => '<div class="nm' + (n === C.stop ? " here" : "") + '" style="top:' + xOf(i).toFixed(2) + '%">' +
      (n === C.stop ? '<span class="koko">いま ここ</span>' : "") + '<span class="yoko">' + esc(n) + "</span></div>").join("");
    // 向きの案内: 1路線なら「○○行き」、2路線をつないだ図なら「○○方面」(途中のバス停が終点のバスもあるため)
    const word = ln.multi ? " 方面" : " 行き";
    return '<div class="lined" data-n="' + N + '" data-len="' + Math.max(...names.map((n) => n.length + (n === C.stop ? 4 : 0))) + '">' +
      '<div class="lhead">▲ ' + esc(names[0]) + word + "</div>" +
      '<div class="lbody"><div class="lanes">' + lanes.fwd + "</div>" +
      '<div class="track"><div class="bar"></div>' + dots + onTrack + "</div>" +
      '<div class="names">' + labels + "</div></div>" +
      '<div class="lhead">▼ ' + esc(names[N - 1]) + word + "</div>" +
      (msg ? '<div class="lmsg">' + msg + "</div>" : "") + "</div>";
  }
  // バスの絵と説明を、前に出した位置から今の位置へ、すべるように動かす。
  // 画面は描き直すたびに作り直すので、前の位置を覚えておく。西鉄の画面と切り替えてページを
  // 開き直しても続きから動くように、ブラウザのタブに覚えさせる(sessionStorage)
  const GLIDE_KEY = "koga-board-glide-" + C.area;
  let glide = {};
  try { glide = JSON.parse(sessionStorage.getItem(GLIDE_KEY) || "{}"); } catch (e) { glide = {}; }
  function glideBuses(el) {
    const next = {};
    el.querySelectorAll(".tbus[data-bus], .lbus[data-bus]").forEach((b) => {
      const key = b.className.split(" ")[0] + ":" + b.dataset.bus, to = b.style.top;
      next[key] = to;
      const from = glide[key];
      if (from && from !== to && b.animate) {
        b.animate([{ top: from }, { top: to }], { duration: 1500, easing: "ease-in-out" });
      }
    });
    glide = next;
    try { sessionStorage.setItem(GLIDE_KEY, JSON.stringify(glide)); } catch (e) { /* よい */ }
  }
  // バス停の名前の大きさ: 1行の高さと、名前の欄の幅に入る範囲で、いちばん大きく(画面に出してから測る)
  function sizeLine() {
    document.querySelectorAll(".lined").forEach((el) => {
      const names = el.querySelector(".names"), n = Number(el.dataset.n), len = Number(el.dataset.len);
      if (!names || !n) return;
      const rowH = names.clientHeight / n, w = names.clientWidth - 16;
      const px = Math.floor(Math.max(22, Math.min(52, rowH * 0.78, w / len)));
      el.style.setProperty("--nm", px + "px");
      // バスの説明が、路線図の上下の見出し(○○行き)にはみ出さないように、端では内側へずらす
      const lanes = el.querySelector(".lanes");
      el.querySelectorAll(".lbus").forEach((b) => {
        const h = b.offsetHeight, c = b.offsetTop, H = lanes.clientHeight;
        let top = c - h / 2;
        top = Math.max(4, Math.min(top, H - h - 4));
        b.style.transform = "translateY(" + (top - c) + "px)";
      });
      glideBuses(el);
    });
  }

  function renderKoga() {
    const now = jstNow();
    const wide = C.template === 18;
    const tallLine = !wide && useLine && data.line;           // 縦長の画面で、時刻表の下に路線図を出す
    const many = tallLine && data.line.stops.length > 14;      // バス停が多い路線図(コスモス館)は、時刻表を減らして図を広く
    const perCol = wide ? 5 : tallLine ? (many ? 7 : 10) : 15, cols = wide && !useMap && !useLine ? 2 : 1;
    const deps = nextKoga(now, perCol * cols);
    const head = '<tr><th colspan="' + (wide ? 2 : 1) + '" class="header_title">' +
      '<div class="text_title"><span class="brand">コガバス</span>接近情報<br /><span class="stopnm">' + esc(C.stop) + "</span></div>" +
      '<div class="text_time"><span class="clock">' + now.hhmm + "</span> 現在</div></th></tr>";
    const end = deps.length ? "" : endRow(now.date, 3);
    const right = useMap
      ? '<td class="va_top mapcell"><div class="mapbox"><div class="maphead">いま バスが走っている場所</div>' +
        '<div class="mapslot"></div></div></td>'
      : useLine && data.line
      ? '<td class="va_top mapcell"><div class="mapbox"><div class="maphead">いま バスがいる場所</div>' +
        '<div class="mapslot lineslot">' + lineHtml(now) + "</div></div></td>"
      : '<td class="va_top">' + kogaList(deps.slice(perCol), perCol, "right") + "</td>";
    const body = wide
      ? '<tr><td class="va_top">' + kogaList(deps.slice(0, perCol), perCol, "left", end) + "</td>" + right + "</tr>"
      : '<tr><td class="va_top">' + kogaList(deps, perCol, "left", end) + "</td></tr>" +
        (tallLine ? '<tr><td class="va_top mapcell linecell"' + (many ? ' style="height:1090px"' : "") + '><div class="mapbox"><div class="maphead">いま バスがいる場所</div>' +
          '<div class="mapslot lineslot">' + lineHtml(now) + "</div></div></td></tr>" : "");
    let note = "";
    if (now.date > data.last) note = '<div class="credit">※ 時刻表データの期限が切れています。新しい時刻表に更新してください。</div>';
    if (C.realtime && rtFailed) note += '<div class="credit">※ バスの位置情報を取得できないため、時刻表どおりに表示しています。</div>';
    board.innerHTML = '<div class="nnr t' + C.template + '" data-w="' + (wide ? 1920 : 1280) + '">' +
      '<table class="disp">' + head + body + "</table>" + noticeHtml() + note +
      '<div class="credit">時刻表データ出典: 古賀市「コガバス」GTFS-JP(CC BY 4.0)' +
      (useMap ? " ／ 地図: © OpenStreetMap contributors" : "") + "</div></div>";
    if (useMap) placeMap();
  }

  // ---------- 米多比(西鉄バス → JR古賀駅 乗り継ぎ案内) ----------
  // その日のダイヤ(土日と holidays.csv の日は土休日)
  const diagramOf = (iso) => {
    const wd = new Date(iso + "T00:00:00Z").getUTCDay();
    return wd === 0 || wd === 6 || data.holidays.includes(iso) ? "土休日" : "平日";
  };

  function renderYatabi() {
    const now = jstNow();
    const diagram = diagramOf(now.date);
    const transfer = C.transfer * 60;
    const buses = data.buses.filter((b) => b[0] === diagram && b[1] >= now.sec).slice(0, 3);
    const trainTd = (dir, arr) => {
      const t = data.trains.find((x) => x[0] === dir && x[1] === diagram && x[2] >= arr + transfer);
      if (!t) return '<td class="gyo txtct"><span class="now">接続する電車はありません</span></td>';
      const cls = /特急|急行/.test(t[3]) ? " express" : /快速/.test(t[3]) ? " rapid" : "";
      const kind = t[3] ? '<span class="op' + cls + '">' + esc(t[3]) + "</span>" : "";
      return '<td class="gyo txtct">' + kind + '<span class="jkn">' + fmt(t[2]) + "</span><br/>" +
        '<span class="now">' + esc(t[4]) + "行 到着後" + Math.floor((t[2] - arr) / 60) + "分</span></td>";
    };
    let rows = "";
    buses.forEach((b, i) => {
      const m = Math.max(0, Math.floor((b[1] - now.sec) / 60));
      rows += '<tr class="' + (i === 0 ? "first" : "next") + '">' +
        '<td class="gyo txtct"><span class="jkn">' + fmt(b[1]) + "</span><br/>" + nowSpan(m) + "</td>" +
        '<td class="gyo txtct"><span class="jkn">' + fmt(b[2]) + "</span><br/>" +
        '<span class="kiy">' + esc(b[3] || "JR古賀駅") + "着</span></td>" +
        C.directions.map((d) => trainTd(d, b[2])).join("") + "</tr>";
    });
    const ncol = 2 + C.directions.length;
    if (!buses.length) {
      // 次にバスがある日の始発(明日以降、最大7日先まで)
      let next = "";
      for (let i = 1; i <= 7 && !next; i++) {
        const d = addDays(now.date, i);
        const b = data.buses.find((x) => x[0] === diagramOf(d));
        if (b) next = dayLabel(d, now.date) + "の始発は " + fmt(b[1]) + "(" + fmt(b[2]) + " " + esc(b[3] || "JR古賀駅") + "着)です";
      }
      rows += '<tr class="first endmsg"><td class="gyo txtct" colspan="' + ncol + '">' +
        '<span class="yki">本日のバスは終了しました</span><br/><span class="kiy">' + next + "</span></td></tr>";
    }
    for (let i = Math.max(buses.length, 1); i < 3; i++) {
      rows += '<tr class="next pad">' + '<td class="gyo"></td>'.repeat(ncol) + "</tr>";
    }
    const ths = '<th>米多比発 発車まで</th><th>古賀駅着</th>' +
      C.directions.map((d) => "<th>JR " + esc(C.labels[d] || d) + "</th>").join("");
    const notice = noticeHtml();
    board.innerHTML = '<div class="nnr t18 yatabi" data-w="1920"><table class="disp">' +
      '<tr><th class="header_title"><div class="text_title"><span class="brand">乗り継ぎ案内</span>' +
      esc(C.stop) + " → JR古賀駅</div>" +
      '<div class="text_time"><span class="clock">' + now.hhmm + "</span> 現在</div></th></tr>" +
      '<tr><td class="va_top"><table class="list"><tr>' + ths + "</tr>" + rows + "</table>" + notice +
      "</td></tr></table></div>";
  }

  // ---------- 画面に合わせて拡大・縮小(いつも1画面に収める) ----------
  // バスの入っている行(とお知らせ)が全部見える範囲で、できるだけ大きく表示する。
  // 西鉄に合わせて足している空の行(.pad)は、入りきらなければ表示しない。
  function fit() {
    const el = board.querySelector(".nnr");
    if (!el) return;
    const designW = Number(el.dataset.w) || 1920;
    el.style.transform = "none";
    el.style.width = designW + "px";
    el.querySelectorAll("tr.pad").forEach((r) => { r.style.display = ""; });
    const top = el.getBoundingClientRect().top;
    let needH = 0;
    el.querySelectorAll(".header_title, tr:not(.pad) > td.gyo, td .msg, td.linecell").forEach((c) => {
      needH = Math.max(needH, c.getBoundingClientRect().bottom - top);
    });
    if (!needH) return;
    // 表の下に付くお知らせ・出典は空の行の下にあるので、高さだけ別に足す(空の行を消すと上に詰まる)
    let creditH = 0;
    el.querySelectorAll(":scope > .credit, :scope > .msg").forEach((c) => {
      const cs = getComputedStyle(c);
      creditH += c.offsetHeight + parseFloat(cs.marginTop) + parseFloat(cs.marginBottom);
    });
    needH += 8 + creditH;                              // 8 は表の下の枠線のぶん
    const s = Math.min(window.innerWidth / designW, window.innerHeight / needH);
    el.style.width = window.innerWidth / s + "px";     // 拡大・縮小したあとも横幅いっぱいに
    const limit = window.innerHeight / s - creditH - 8;
    el.querySelectorAll("tr.pad").forEach((r) => {
      if (r.getBoundingClientRect().bottom - top > limit) r.style.display = "none";
    });
    el.style.transform = "scale(" + s + ")";
    sizeLine();
  }

  function render() {
    // 位置情報・お知らせを待っている間は出さない(経由の表示やお知らせなしの画面をちらっと出さない)
    if (!data || !rtReady || !noticesReady) return;
    if (C.kind === "yatabi") renderYatabi(); else renderKoga();
    fit();
    updateMap();                     // 大きさが決まってから地図を合わせる
  }

  // ---------- 西鉄バスナビと交互に表示(青柳・コスモス館・JR古賀駅) ----------
  // URLを開くと表示用のウィンドウを開き、その中身を「このページ(?display=1)」⇔
  // 「西鉄バスナビ(元のURLのまま)」と交互に移動させる。西鉄のページは埋め込まず、一切変更しない。
  function startSwitcher() {
    const params = new URLSearchParams(location.search);
    if (C.kind !== "koga" || !C.nnr || params.get("display")) return;

    const panel = document.createElement("div");
    panel.id = "sw-panel";
    document.body.appendChild(panel);
    const selfUrl = location.origin + location.pathname + "?display=1";
    let win = null, phase = "", due = 0, waiting = false, waitUntil = 0;

    const show = (html, handlers) => {
      panel.className = "";
      panel.innerHTML = '<div class="box">' + html + "</div>";
      Object.entries(handlers).forEach(([id, fn]) => { panel.querySelector("#" + id).onclick = fn; });
    };
    const close = () => { panel.className = "hidden"; };
    const showStart = () => show(
      "<h2>西鉄バスと切り替えて表示</h2><p>「表示開始」を押すと新しいウィンドウが開き、" +
      (swOn() ? "コガバスと西鉄バスの案内が" + swSec() + "秒ごとに切り替わります。" : "コガバスの案内を表示します(切り替えは止めています)。") +
      "</p><p>開いたウィンドウで <b>F11</b> を押すと全画面になります。</p>" +
      '<button id="sw-start">表示開始</button><button id="sw-close" class="sub">このまま見る</button>',
      { "sw-start": start, "sw-close": close });
    const showBlocked = () => show(
      "<h2>ポップアップを許可してください</h2><p>表示用のウィンドウを開けませんでした。" +
      "<b>このパソコンで最初の1回だけ</b>、次の設定をしてください。</p>" +
      "<p>アドレスバーの右に出ている <b>ポップアップのアイコン</b> を押し、「<b>常に許可する</b>」を選んで「完了」。" +
      "<br>次からは、URLを開くだけで自動で始まります。</p>" +
      '<button id="sw-start">今すぐ表示開始</button><button id="sw-close" class="sub">このまま見る</button>',
      { "sw-start": start, "sw-close": close });
    const showRunning = () => show(
      "<h2>表示中です</h2><p><b>このウィンドウは閉じないでください。</b>閉じると切り替えが止まります。</p>" +
      '<p id="sw-status" style="font-weight:bold"></p>' +
      "<p>表示用のウィンドウで <b>F11</b> を押すと全画面になります。</p>" +
      '<p style="font-size:15px;color:#666">長時間つけておくパソコンでは、Chrome の設定 →「パフォーマンス」→' +
      "「常にアクティブにしておくサイト」に <b>" + location.hostname + "</b> を追加しておくと安心です。</p>" +
      '<button id="sw-stop" class="sub">停止する</button>',
      { "sw-stop": stop });

    const go = (p) => {
      phase = p;
      if (p === "koga") {
        win.location.href = selfUrl;
        waiting = true; waitUntil = Date.now() + 15000;       // 表示されるまで待つ(最大15秒)
      } else {
        win.location.href = C.nnr;
        waiting = false; due = Date.now() + (swSec() + 1) * 1000; // 読み込みの1秒ぶん長めに
      }
    };
    // いまの設定を案内パネルに出す(スプレッドシートで変えると、1分以内にここも変わる)
    let lastStatus = "";
    const showStatus = () => {
      const el = panel.querySelector("#sw-status");
      const t = swOn() ? "西鉄バスと " + swSec() + "秒ごとに切り替えています" : "切り替えは止めています(コガバスだけを表示)";
      if (el && t !== lastStatus) { el.textContent = t; lastStatus = t; }
    };
    const tick = () => {
      if (!win) return;
      if (win.closed) { stop(); return; }
      showStatus();
      const now = Date.now();
      if (phase === "koga" && waiting) {
        let ok = false;
        try { ok = !!win.document.querySelector(".nnr"); } catch (e) { /* まだ西鉄のページ */ }
        if (ok || now > waitUntil) { waiting = false; due = now + swSec() * 1000; }
        return;
      }
      // 切り替えを止めた(OFF)ときは、西鉄の画面ならすぐコガバスに戻し、そのままにする
      if (!swOn()) {
        if (phase === "nnr") go("koga");
        due = now + swSec() * 1000;                           // ON に戻したら、そこから数え直す
        return;
      }
      if (now >= due) go(phase === "koga" ? "nnr" : "koga");
    };
    // 裏に回っても遅くならない Web Worker の時計で数える
    const worker = new Worker(URL.createObjectURL(new Blob(
      ["setInterval(() => postMessage(0), 200);"], { type: "text/javascript" })));
    worker.onmessage = tick;

    function start() {
      win = window.open(selfUrl, "koga-display",
        "popup=yes,left=0,top=0,width=" + screen.availWidth + ",height=" + screen.availHeight);
      if (!win) { showBlocked(); return; }
      phase = "koga"; waiting = true; waitUntil = Date.now() + 15000;
      showRunning();
    }
    function stop() {
      if (win && !win.closed) win.close();
      win = null; phase = "";
      showStart();
    }
    start();          // URLを開いたら自動で始める(許可されていなければ案内を出す)
  }

  // ---------- 起動 ----------
  function load() {
    fetch(C.data + "?t=" + Date.now(), { cache: "no-store" })
      .then((r) => r.json())
      .then((j) => { data = j; render(); })
      .catch(() => { if (!data) board.innerHTML = '<div class="nnr"><div class="empty">時刻表を読み込めませんでした</div></div>'; });
  }
  load();
  loadNotices();
  // 覚えているお知らせがない最初の1回も、待つのは1.5秒まで
  setTimeout(() => { if (!noticesReady) { noticesReady = true; render(); } }, 1500);
  if (C.kind === "koga" && C.realtime) {
    loadRealtime();
    // 覚えている情報がない最初の1回も、待つのは1.5秒まで(それ以上は時刻表で先に出す)
    setTimeout(() => { if (!rtReady) { rtReady = true; render(); } }, 1500);
    setInterval(loadRealtime, 30 * 1000);  // バスの位置は30秒ごとに読み直す
  }
  setInterval(render, REFRESH_MS);
  setInterval(load, 6 * 3600 * 1000);   // 時刻表の更新(Push)を6時間ごとに取り込む
  setInterval(loadNotices, 60 * 1000);  // お知らせは1分ごとに読み直す
  window.addEventListener("resize", () => { fit(); updateMap(); });
  startSwitcher();
})();
