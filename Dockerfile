# 「何停前」を返す PHP(docs/api/realtime.php)を Render などのクラウドで動かすための設定。
# 発車標の画面そのものは GitHub Pages で公開し、ここでは API だけを動かす。
# DB の接続情報は Render の Environment(環境変数)に PGHOST / PGPORT / PGDATABASE / PGUSER / PGPASSWORD を入れる。
# DBに届かないときは、研究室の公開ページ(remilab.is.kyusan-u.ac.jp)から読む(パスワード不要)。
FROM php:8.2-apache

# PostgreSQL に接続するための部品を入れる
RUN apt-get update \
 && apt-get install -y --no-install-recommends libpq-dev \
 && docker-php-ext-install pdo_pgsql \
 && rm -rf /var/lib/apt/lists/*

# Render が指定するポート番号で待ち受ける(指定がなければ 80)
RUN sed -i 's/Listen 80/Listen ${PORT}/' /etc/apache2/ports.conf \
 && sed -i 's/:80>/:${PORT}>/' /etc/apache2/sites-available/000-default.conf
ENV PORT=80

# API のファイルだけを置く(パスワード入りの config.local.php は .dockerignore で除外)
COPY docs/api/realtime.php /var/www/html/realtime.php
