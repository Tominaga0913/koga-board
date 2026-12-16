<?php
// realtime.php が使う、研究室DBの接続情報の見本。
// このファイルをコピーして名前を config.local.php にし、値を書き換える。
// config.local.php は .gitignore に入れてあるので GitHub には上がらない(パスワードを守るため)。
return [
    'host'     => 'DBサーバーのIPアドレス',
    'port'     => '5432',
    'dbname'   => 'データベース名',
    'user'     => 'ユーザー名',
    'password' => 'パスワード',
    'sslmode'  => '',          // 必要なら 'require'
];
