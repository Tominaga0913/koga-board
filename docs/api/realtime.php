<?php
/**
 * コガバスの「いまどこまで進んだか」を JSON で返す(発車標の board.js が30秒ごとに読む)。
 *
 * 研究室DBの ro_trip(便ごとの通過記録)と latest_location(バスの最新位置)を読む。
 * DBの接続情報はこのファイルには書かない。XAMPP では C:\xampp\secret\db.ini(htdocs の外)、
 * クラウドでは環境変数から読む(下の「接続情報」のところ)。db.ini の書き方は db.ini.sample を見る。
 *
 * 返す形:
 * {
 *   "ok": true, "date": "2026-12-15", "time": "13:46:51",
 *   "trips": { "通年_13時43分_系統1005_9便": {"bus": "1568S", "seq": 3, "fresh": true, "end": "コスモス館", "start": "13:43"}, ... },
 *   "buses": [ {"bus": "1568S", "lat": 33.73, "lon": 130.47, "time": "13:46", "fresh": true}, ... ]
 * }
 *   seq   … 通過した停留所の順番(GTFS の stop_sequence と同じ)。0 = まだ出発していない、9999 = 運行終了
 *   fresh … そのバスの位置が10分以内に届いているか(false なら「情報なし」として扱う)
 */
header('Content-Type: application/json; charset=utf-8');
header('Cache-Control: no-store');
header('Access-Control-Allow-Origin: *');

const AGENCY_ID = '2000020402231';   // コガバス(古賀市の法人番号)
const FRESH_MINUTES = 10;            // これより古い位置は「情報なし」

function reply(array $body, int $status = 200): void
{
    http_response_code($status);
    echo json_encode($body, JSON_UNESCAPED_UNICODE);
    exit;
}

// 何台もの画面が同時に読んでも DB に負担をかけず、すぐ返せるよう、結果を15秒とっておく
const CACHE_SECONDS = 15;
$cacheFile = sys_get_temp_dir() . '/koga-board-realtime.json';
if (is_file($cacheFile) && time() - filemtime($cacheFile) < CACHE_SECONDS) {
    readfile($cacheFile);
    exit;
}

// 接続情報は PHP に書かない(授業資料「接続情報は PHP に書かない」のとおり)。
//  ・XAMPP: htdocs の外の C:\xampp\secret\db.ini(GitHub・Slack に上げない)
//  ・クラウド(Render): サービスの「環境変数」PGHOST / PGPORT / PGDATABASE / PGUSER / PGPASSWORD
$iniFile = getenv('DB_INI') ?: 'C:/xampp/secret/db.ini';
if (is_file($iniFile)) {
    $c = parse_ini_file($iniFile, false, INI_SCANNER_RAW);
} elseif (getenv('PGHOST')) {
    $c = [
        'host'     => getenv('PGHOST'),
        'port'     => getenv('PGPORT') ?: '5432',
        'dbname'   => getenv('PGDATABASE'),
        'user'     => getenv('PGUSER'),
        'password' => getenv('PGPASSWORD'),
        'sslmode'  => getenv('PGSSLMODE') ?: '',
    ];
} else {
    reply(['ok' => false, 'error' => '接続情報がありません(C:\\xampp\\secret\\db.ini か環境変数 PGHOST など)'], 503);
}

try {
    $dsn = sprintf('pgsql:host=%s;port=%s;dbname=%s;connect_timeout=5', $c['host'], $c['port'] ?? '5432', $c['dbname']);
    if (!empty($c['sslmode'])) {
        $dsn .= ';sslmode=' . $c['sslmode'];
    }
    $pdo = new PDO($dsn, $c['user'], $c['password'], [
        PDO::ATTR_ERRMODE            => PDO::ERRMODE_EXCEPTION,
        PDO::ATTR_DEFAULT_FETCH_MODE => PDO::FETCH_ASSOC,
    ]);

    // 今日の便ごとに、いちばん進んだ通過記録を1行ずつ(授業資料の SELECT 文の例と同じ考え方)。
    // バスの位置が新しいか(10分以内)も一緒に調べる。研究室DBは PostgreSQL 9.2 なので古い書き方にしている。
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
        if ($bus === null || $bus === '' || $bus === 'null') {
            $bus = null;                     // まだバスが決まっていない便
        }
        $trips[$r['trip_id']] = [
            'bus'   => $bus,
            'seq'   => (int)$r['passed_sequence'],
            'fresh' => (bool)$r['fresh'],
            'end'   => $r['end_stop'],
            'start' => $r['start'],          // 始発の時刻 "14:14"(同じバスの次の便を見分けるのに使う)
        ];
    }
    // バスの現在位置(地図のページ map.html で使う)。今日位置が届いたバスだけ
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

    $now = $pdo->query("SELECT to_char(LOCALTIMESTAMP, 'YYYY-MM-DD') AS d, to_char(LOCALTIMESTAMP, 'HH24:MI:SS') AS t")->fetch();
    $body = ['ok' => true, 'date' => $now['d'], 'time' => $now['t'], 'trips' => $trips, 'buses' => $buses];
    @file_put_contents($cacheFile, json_encode($body, JSON_UNESCAPED_UNICODE), LOCK_EX);
    reply($body);
} catch (PDOException $e) {
    // 接続情報やエラーの中身は画面に出さない
    error_log('realtime.php: ' . $e->getMessage());
    reply(['ok' => false, 'error' => 'DBに接続できません'], 503);
}
