<?php
/**
 * コガバスの「いまどこまで進んだか」を JSON で返す(発車標の board.js が30秒ごとに読む)。
 *
 * データの取り方は2とおり。上から順に試す。
 *  1. 研究室DB(ro_trip・latest_location)を直接読む … 学内の XAMPP など、DBに届く場所だけ
 *  2. 研究室の公開ページ(remilab.is.kyusan-u.ac.jp の ro_trip.php・latest_location.php)を読む
 *     … 学外のクラウド(Render など)。DBのパスワードは要らない
 * DBの接続情報はこのファイルには書かない。XAMPP では C:\xampp\secret\db.ini(htdocs の外)、
 * クラウドでは環境変数から読む。環境変数 REALTIME_SOURCE=web なら、DBは試さずに 2 だけ使う。
 *
 * 返す形:
 * {
 *   "ok": true, "date": "2026-12-15", "time": "13:46:51", "source": "db" または "web",
 *   "trips": { "通年_13時43分_系統1005_9便": {"bus": "1568S", "seq": 3, "fresh": true, "end": "コスモス館", "start": "13:43"}, ... },
 *   "buses": [ {"bus": "1568S", "lat": 33.73, "lon": 130.47, "time": "13:46", "fresh": true}, ... ]
 * }
 *   seq   … 通過した停留所の順番(GTFS の stop_sequence と同じ)。0 = まだ出発していない、9999 = 運行終了
 *   fresh … そのバスの位置が10分以内に届いているか(false なら「情報なし」として扱う)
 */
header('Content-Type: application/json; charset=utf-8');
header('Cache-Control: no-store');
header('Access-Control-Allow-Origin: *');
date_default_timezone_set('Asia/Tokyo');      // クラウドの時計は世界標準時なので、日本時間にそろえる

const AGENCY_ID = '2000020402231';   // コガバス(古賀市の法人番号)
const FRESH_MINUTES = 10;            // これより古い位置は「情報なし」
const WEB_BASE = 'https://remilab.is.kyusan-u.ac.jp/';
const CACHE_SECONDS = 15;            // 何台もの画面が同時に読んでも負担をかけないよう、結果を15秒とっておく
const DB_RETRY_SECONDS = 600;        // DBに届かなかったら、10分は公開ページだけを使う(毎回5秒待たないように)

function reply(array $body, int $status = 200): void
{
    http_response_code($status);
    echo json_encode($body, JSON_UNESCAPED_UNICODE);
    exit;
}

$tmp = sys_get_temp_dir();
$cacheFile = $tmp . '/koga-board-realtime.json';
$dbDownFile = $tmp . '/koga-board-dbdown';
if (is_file($cacheFile) && time() - filemtime($cacheFile) < CACHE_SECONDS) {
    readfile($cacheFile);
    exit;
}

// ---------- 1. 研究室DBから ----------

/** 接続情報(db.ini か環境変数)。なければ null */
function dbConfig(): ?array
{
    $iniFile = getenv('DB_INI') ?: 'C:/xampp/secret/db.ini';
    if (is_file($iniFile)) {
        return parse_ini_file($iniFile, false, INI_SCANNER_RAW) ?: null;
    }
    if (getenv('PGHOST')) {
        return [
            'host'     => getenv('PGHOST'),
            'port'     => getenv('PGPORT') ?: '5432',
            'dbname'   => getenv('PGDATABASE'),
            'user'     => getenv('PGUSER'),
            'password' => getenv('PGPASSWORD'),
            'sslmode'  => getenv('PGSSLMODE') ?: '',
        ];
    }
    return null;
}

function fromDb(array $c): array
{
    $dsn = sprintf('pgsql:host=%s;port=%s;dbname=%s;connect_timeout=5', $c['host'], $c['port'] ?? '5432', $c['dbname']);
    if (!empty($c['sslmode'])) {
        $dsn .= ';sslmode=' . $c['sslmode'];
    }
    $pdo = new PDO($dsn, $c['user'], $c['password'], [
        PDO::ATTR_ERRMODE            => PDO::ERRMODE_EXCEPTION,
        PDO::ATTR_DEFAULT_FETCH_MODE => PDO::FETCH_ASSOC,
    ]);

    // 今日の便ごとに、いちばん進んだ通過記録を1行ずつ(授業資料の SELECT 文の例と同じ考え方)。
    // 研究室DBは PostgreSQL 9.2 なので古い書き方にしている。
    $sql = "SELECT t.trip_id, t.bus_number, t.passed_sequence, t.end_stop, to_char(t.start_time, 'HH24:MI') AS start,
                   (l.bus_time > LOCALTIMESTAMP - CAST(:fresh AS integer) * INTERVAL '1 minute') AS fresh
            FROM (
                SELECT DISTINCT ON (trip_id) trip_id, bus_number, passed_sequence, end_stop, start_time
                FROM   ro_trip
                WHERE  agency_id = :agency AND date = CURRENT_DATE
                ORDER BY trip_id, passed_sequence DESC NULLS LAST, decision_time DESC NULLS LAST
            ) t
            LEFT JOIN latest_location l
                   ON l.agency_id = :agency2 AND l.bus_number = t.bus_number";
    $stmt = $pdo->prepare($sql);
    $stmt->execute([':fresh' => FRESH_MINUTES, ':agency' => AGENCY_ID, ':agency2' => AGENCY_ID]);
    $trips = [];
    foreach ($stmt as $r) {
        $bus = $r['bus_number'];
        $trips[$r['trip_id']] = [
            'bus'   => ($bus === null || $bus === '' || $bus === 'null') ? null : $bus,   // null = まだバスが決まっていない便
            'seq'   => (int)$r['passed_sequence'],
            'fresh' => (bool)$r['fresh'],
            'end'   => $r['end_stop'],
            'start' => $r['start'],          // 始発の時刻 "14:14"(同じバスの次の便を見分けるのに使う)
        ];
    }
    // バスの現在位置。今日位置が届いたバスだけ
    $sql = "SELECT bus_number, bus_lat, bus_lon, to_char(bus_time, 'HH24:MI') AS t,
                   (bus_time > LOCALTIMESTAMP - CAST(:fresh AS integer) * INTERVAL '1 minute') AS fresh
            FROM   latest_location
            WHERE  agency_id = :agency AND bus_time >= CURRENT_DATE
            ORDER BY bus_number";
    $stmt = $pdo->prepare($sql);
    $stmt->execute([':fresh' => FRESH_MINUTES, ':agency' => AGENCY_ID]);
    $buses = [];
    foreach ($stmt as $r) {
        if ($r['bus_lat'] === null || $r['bus_lon'] === null) {
            continue;
        }
        $buses[] = [
            'bus'   => $r['bus_number'],
            'lat'   => (float)$r['bus_lat'],
            'lon'   => (float)$r['bus_lon'],
            'time'  => $r['t'],              // 位置が届いた時刻 "15:10"
            'fresh' => (bool)$r['fresh'],
        ];
    }
    return ['trips' => $trips, 'buses' => $buses];
}

// ---------- 2. 研究室の公開ページから ----------

/** ページを読み、表(table)の行を「見出し => 値」の配列にして返す */
function webTable(string $url): array
{
    $ctx = stream_context_create(['http' => ['timeout' => 10, 'header' => "User-Agent: koga-board\r\n"]]);
    $html = @file_get_contents($url, false, $ctx);
    if ($html === false || $html === '') {
        throw new RuntimeException('公開ページを読めません: ' . $url);
    }
    $html = preg_replace('/^\xEF\xBB\xBF/', '', $html);         // 先頭の BOM を取る
    $doc = new DOMDocument();
    @$doc->loadHTML('<?xml encoding="UTF-8">' . $html, LIBXML_NOERROR | LIBXML_NOWARNING);
    $rows = [];
    foreach ($doc->getElementsByTagName('table') as $table) {
        $head = null;
        foreach ($table->getElementsByTagName('tr') as $tr) {
            $ths = $tr->getElementsByTagName('th');
            if ($ths->length) {
                $head = [];
                foreach ($ths as $th) {
                    $head[] = trim($th->textContent);
                }
                continue;
            }
            if (!$head) {
                continue;
            }
            $row = [];
            $i = 0;
            foreach ($tr->getElementsByTagName('td') as $td) {
                if (isset($head[$i])) {
                    $row[$head[$i]] = trim(preg_replace('/\s+/u', ' ', $td->textContent));
                }
                $i++;
            }
            if ($row) {
                $rows[] = $row;
            }
        }
    }
    if (!$rows) {
        throw new RuntimeException('公開ページの表が読めません: ' . $url);
    }
    return $rows;
}

function fromWeb(): array
{
    $now = time();
    // バスの位置(全事業者の表からコガバスの今日の分だけ)
    $buses = [];
    $freshBus = [];
    foreach (webTable(WEB_BASE . 'latest_location.php') as $r) {
        if (($r['agency_id'] ?? '') !== AGENCY_ID || !is_numeric($r['bus_lat'] ?? '') || !is_numeric($r['bus_lon'] ?? '')) {
            continue;
        }
        $t = strtotime(substr($r['bus_time'] ?? '', 0, 19));
        if (!$t || date('Y-m-d', $t) !== date('Y-m-d', $now)) {
            continue;
        }
        $fresh = $t > $now - FRESH_MINUTES * 60;
        $freshBus[$r['bus_number']] = $fresh;
        $buses[] = [
            'bus'   => $r['bus_number'],
            'lat'   => (float)$r['bus_lat'],
            'lon'   => (float)$r['bus_lon'],
            'time'  => date('H:i', $t),
            'fresh' => $fresh,
        ];
    }
    // 便ごとの通過状況。「通過」の欄の (8/11) の 8 が passed_sequence と同じ
    $url = WEB_BASE . 'ro_trip.php?date=' . date('Y-m-d', $now) . '&agency_id=' . AGENCY_ID;
    $trips = [];
    foreach (webTable($url) as $r) {
        $id = $r['trip_id'] ?? '';
        if ($id === '') {
            continue;
        }
        $bus = $r['車両'] ?? '';
        $bus = ($bus === '' || $bus === 'null' || $bus === '未割当' || $bus === '-') ? null : $bus;
        $state = $r['状態'] ?? '';
        $seq = 0;
        if ($state === '終了') {
            $seq = 9999;
        } elseif (preg_match('/\((\d+)\s*\/\s*\d+\)/', $r['通過'] ?? '', $m)) {
            $seq = (int)$m[1];
        }
        $trips[$id] = [
            'bus'   => $bus,
            'seq'   => $seq,
            'fresh' => $bus !== null && !empty($freshBus[$bus]),
            'end'   => $r['終着停'] ?? null,
            'start' => substr($r['始発'] ?? '', 0, 5),
        ];
    }
    return ['trips' => $trips, 'buses' => $buses];
}

// ---------- 順に試す ----------

$result = null;
$source = '';
$c = getenv('REALTIME_SOURCE') === 'web' ? null : dbConfig();
if ($c && !(is_file($dbDownFile) && time() - filemtime($dbDownFile) < DB_RETRY_SECONDS)) {
    try {
        $result = fromDb($c);
        $source = 'db';
        @unlink($dbDownFile);
    } catch (PDOException $e) {
        // 接続情報やエラーの中身は画面に出さない
        error_log('realtime.php (db): ' . $e->getMessage());
        @touch($dbDownFile);
    }
}
if ($result === null) {
    try {
        $result = fromWeb();
        $source = 'web';
    } catch (Throwable $e) {
        error_log('realtime.php (web): ' . $e->getMessage());
        reply(['ok' => false, 'error' => 'バスの情報を読めません'], 503);
    }
}

$body = ['ok' => true, 'date' => date('Y-m-d'), 'time' => date('H:i:s'), 'source' => $source] + $result;
@file_put_contents($cacheFile, json_encode($body, JSON_UNESCAPED_UNICODE), LOCK_EX);
reply($body);
