#!/bin/bash
# Local Nextcloud for the WebDAV backend spike and make test-real-nextcloud.
# Idempotent: installs packages, configures Apache on :8080, installs Nextcloud
# under ~/.cache/nextcloud (survives cbox --rebuild), starts Apache.
# Admin creds: .meta/secrets/nextcloud-local-env (generated here; read by tools only).
set -euo pipefail
NC=$HOME/.cache/nextcloud; ENV=$(cd "$(dirname "$0")/.." && pwd)/.meta/secrets/nextcloud-local-env
PKGS="apache2 libapache2-mod-php php-cli php-sqlite3 php-xml php-mbstring php-zip php-gd php-curl php-intl php-bcmath php-gmp unzip"
dpkg -s $PKGS >/dev/null 2>&1 || sudo DEBIAN_FRONTEND=noninteractive apt-get install -y -q $PKGS >/dev/null
if [ ! -f /etc/apache2/sites-enabled/nextcloud.conf ]; then
  sudo sed -i 's/^export APACHE_RUN_USER=.*/export APACHE_RUN_USER=saul/; s/^export APACHE_RUN_GROUP=.*/export APACHE_RUN_GROUP=saul/' /etc/apache2/envvars
  echo 'Listen 8080' | sudo tee /etc/apache2/ports.conf >/dev/null
  sudo tee /etc/apache2/sites-available/nextcloud.conf >/dev/null <<EOF
<VirtualHost *:8080>
  DocumentRoot $NC/nextcloud
  <Directory $NC/nextcloud/>
    Require all granted
    AllowOverride All
    Options FollowSymLinks MultiViews
  </Directory>
</VirtualHost>
EOF
  sudo a2dissite -q 000-default || true; sudo a2ensite -q nextcloud; sudo a2enmod -q rewrite headers env dir mime
  for d in apache2 cli; do echo 'memory_limit = 512M' | sudo tee /etc/php/8.4/$d/conf.d/99-nextcloud.ini >/dev/null; done
fi
if [ ! -f $NC/nextcloud/config/config.php ]; then
  mkdir -p $NC/data && cd $NC
  [ -d nextcloud ] || { curl -sSL -o latest.zip https://download.nextcloud.com/server/releases/latest.zip && unzip -q latest.zip; }
  [ -f "$ENV" ] || { printf 'NC_URL=http://localhost:8080\nNC_ADMIN=admin\nNC_ADMIN_PASS=%s\n' "$(head -c 18 /dev/urandom | base64 | tr -d '/+=')" > "$ENV"; chmod 600 "$ENV"; }
  . "$ENV"; cd nextcloud
  php occ maintenance:install --database=sqlite --admin-user="$NC_ADMIN" --admin-pass="$NC_ADMIN_PASS" --data-dir=$NC/data
  php occ config:system:set trusted_domains 1 --value=127.0.0.1
  php occ config:system:set overwrite.cli.url --value=http://localhost:8080
  php occ app:install webapppassword
  for k in origins files_sharing_origins; do php occ config:app:set webapppassword $k --value="https://goodlinks.pw,http://localhost:8888"; done
fi
pgrep -x apache2 >/dev/null || sudo apache2ctl start 2>/dev/null
