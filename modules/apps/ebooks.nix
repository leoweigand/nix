{
  config,
  lib,
  pkgs,
  ...
}:
let
  inherit (config.homelab) apps mounts;
  library = "${mounts.media}/library/ebooks";
  downloads = "${mounts.media}/sources/seedbox/deluge/books";
  inbox = "${mounts.media}/sources/bookdrop";
  backup = "${mounts.fast}/appdata/ebooks-backup";
  credentials = "/var/lib/ebook-credentials";
  # Keep the Angular and Gradle builds off Picard's small VM.
  version = "3.5.0";
  jar = pkgs.fetchurl {
    url = "https://github.com/grimmory-tools/grimmory/releases/download/v${version}/grimmory.jar";
    hash = "sha256-lAwgGlhW3vBKD3nwPhKeRjbsytvoDONoEf0xs4mzKJo=";
  };
  nativeLibs = lib.makeLibraryPath (
    with pkgs;
    [
      ffmpeg-headless
      kepubify
      libarchive
      libepubgen
    ]
  );

in
{
  options.homelab.apps = {
    grimmory = {
      enable = lib.mkEnableOption "Grimmory ebook library";
      subdomain = lib.mkOption {
        type = lib.types.str;
        default = "books";
      };
    };
    shelfmark = {
      enable = lib.mkEnableOption "Shelfmark ebook requests";
      subdomain = lib.mkOption {
        type = lib.types.str;
        default = "shelfmark";
      };
    };
  };

  config = lib.mkMerge [
    (lib.mkIf apps.grimmory.enable {
      services.grimmory = {
        enable = true;
        host = "127.0.0.1";
        package = pkgs.writeShellScriptBin "grimmory" ''
          export APP_VERSION=${version}
          export LD_LIBRARY_PATH=${nativeLibs}
          exec ${lib.getExe pkgs.temurin-jre-bin-25} -Djava.library.path=${nativeLibs} \
            --enable-native-access=ALL-UNNAMED --enable-preview -jar ${jar} "$@"
        '';
        database.passwordFile = "${credentials}/db";
        booksDir = "/media/ebooks";
        bookdropDir = "/media/bookdrop";
        environment = {
          ALLOWED_ORIGINS = "https://${apps.grimmory.subdomain}.${config.homelab.baseDomain}";
          JAVA_TOOL_OPTIONS = "-Xmx512m -XX:ActiveProcessorCount=2";
          # Pocket ID resolves to Picard's private address via split DNS.
          OIDC_ALLOW_UNSAFE_HOSTS = "true";
        };
      };
      services.mysql.settings.mysqld = {
        bind-address = "127.0.0.1";
        innodb_buffer_pool_size = "64M";
      };
      users.groups.bookdrop = { };
      users.users.grimmory.extraGroups = [
        "media"
        "bookdrop"
      ];
      systemd.tmpfiles.rules = [
        "d ${library} 2770 grimmory media - -"
        "d ${inbox} 2770 grimmory bookdrop - -"
        "d ${backup} 0700 root root - -"
      ];
      systemd.services.grimmory = {
        unitConfig.RequiresMountsFor = [
          library
          inbox
        ];
        serviceConfig = {
          ProtectHome = true;
          StateDirectoryMode = "0700";
          ProtectSystem = lib.mkForce "strict";
          InaccessiblePaths = [
            mounts.media
            mounts.fast
          ];
          BindPaths = [
            "${library}:/media/ebooks"
            "${inbox}:/media/bookdrop"
          ];
          UMask = "0027";
          RestartSec = 10;
        };
      };
      homelab.infra.edge.proxies.${apps.grimmory.subdomain} = {
        upstream = "http://127.0.0.1:6060";
      };
      systemd.services.ebooks-backup = {
        description = "Prepare ebook application state for restic";
        unitConfig.RequiresMountsFor = [
          backup
          library
        ];
        serviceConfig.Type = "oneshot";
        path = [
          pkgs.systemd
          pkgs.rsync
          config.services.mysql.package
        ];
        script = ''
          set -eu
          umask 077
          active=()
          trap 'if (( ''${#active[@]} )); then systemctl start "''${active[@]}"; fi' EXIT
          for app in ${lib.optionalString apps.shelfmark.enable "shelfmark"} grimmory; do
            if systemctl is-active --quiet "$app"; then
              active+=("$app")
              systemctl stop "$app"
            fi
            rsync -a --delete --chown=root:root --chmod=D700,F600 /var/lib/"$app"/ ${backup}/"$app"/
          done
          mariadb-dump --single-transaction grimmory > ${backup}/grimmory.sql.tmp
          test -s ${backup}/grimmory.sql.tmp
          mv ${backup}/grimmory.sql{.tmp,}
        '';
      };
      homelab.infra.backup.jobs.appdata.prepareCommand = lib.mkIf config.homelab.infra.backup.enable (
        lib.mkAfter ''
          ${pkgs.systemd}/bin/systemctl start ebooks-backup.service
        ''
      );
    })

    (lib.mkIf apps.shelfmark.enable {
      assertions = [
        {
          assertion = apps.grimmory.enable && apps.prowlarr.enable;
          message = "Shelfmark requires Grimmory BookDrop and Prowlarr.";
        }
      ];
      users.users.shelfmark = {
        isSystemUser = true;
        group = "bookdrop";
        extraGroups = [ "media" ];
      };
      # The synchronised tree crosses owners. Create the leaf as its writer.
      systemd.services.shelfmark-downloads = {
        unitConfig.RequiresMountsFor = [ mounts.media ];
        serviceConfig = {
          Type = "oneshot";
          User = "syncthing";
          Group = "media";
          ExecStart = "${pkgs.coreutils}/bin/mkdir -p -m 2770 ${downloads}";
        };
      };
      services.shelfmark = {
        enable = true;
        environment = {
          SESSION_COOKIE_SECURE = "true";
          AUTH_METHOD = "oidc";
          DISABLE_LOCAL_AUTH = "true";
          OIDC_AUTO_REDIRECT = "true";
          OIDC_CLIENT_ID = "leolab-shelfmark";
          OIDC_DISCOVERY_URL = "https://auth.${config.homelab.baseDomain}/.well-known/openid-configuration";
          OIDC_ADMIN_GROUP = "admins";
          SEARCH_MODE = "universal";
          DIRECT_DOWNLOAD_ENABLED = "false";
          INGEST_DIR = "/media/bookdrop";
          PROWLARR_ENABLED = "true";
          PROWLARR_URL = "http://127.0.0.1:9696";
          PROWLARR_INDEXERS = "1";
          PROWLARR_TORRENT_CLIENT = "deluge";
          PROWLARR_TORRENT_ACTION = "keep";
          HARDLINK_TORRENTS = "false";
          DELUGE_PORT = "443";
          DELUGE_CATEGORY = "books";
          DOWNLOAD_CLIENT_COMPLETED_PATH_TIMEOUT = "3600";
        };
      };
      systemd.services.shelfmark = {
        after = [
          "opnix-secrets.service"
          "prowlarr.service"
          "shelfmark-downloads.service"
        ];
        requires = [
          "opnix-secrets.service"
          "shelfmark-downloads.service"
        ];
        unitConfig.RequiresMountsFor = [
          inbox
          downloads
        ];
        preStart = ''
          mkdir -p plugins
          test -e plugins/advanced.json || echo '{}' > plugins/advanced.json
          ${pkgs.jq}/bin/jq --arg remote "$SEEDBOX_COMPLETED_PATH/books" '
            .PROWLARR_REMOTE_PATH_MAPPINGS = [
              {host:"deluge", remotePath:$remote, localPath:"/media/downloads"}
            ]
          ' plugins/advanced.json > plugins/advanced.tmp
          mv plugins/advanced.{tmp,json}
        '';
        serviceConfig = {
          DynamicUser = lib.mkForce false;
          User = "shelfmark";
          Group = "bookdrop";
          StateDirectoryMode = "0700";
          WorkingDirectory = "/var/lib/shelfmark";
          UMask = lib.mkForce "0007";
          InaccessiblePaths = [
            mounts.media
            mounts.fast
          ];
          BindReadOnlyPaths = [ "${downloads}:/media/downloads" ];
          BindPaths = [ "${inbox}:/media/bookdrop" ];
          ReadWritePaths = [ "/media/bookdrop" ];
          EnvironmentFile = [
            "${credentials}/shelfmark"
            config.services.onepassword-secrets.secretPaths.seedboxCleanupEnv
          ];
          LoadCredential = [
            "deluge:${config.services.onepassword-secrets.secretPaths.seedboxDelugePassword}"
            "prowlarr:${config.services.prowlarr.dataDir}/config.xml"
          ];
          ExecStart = lib.mkForce (
            pkgs.writeShellScript "shelfmark" ''
              set -eu
              DELUGE_PASSWORD="$(cat "$CREDENTIALS_DIRECTORY/deluge")"
              PROWLARR_API_KEY="$(${pkgs.libxml2}/bin/xmllint --xpath 'string(/Config/ApiKey)' "$CREDENTIALS_DIRECTORY/prowlarr")"
              test -n "$PROWLARR_API_KEY"
              export DELUGE_HOST="''${SEEDBOX_DELUGE_URL%/json}"
              export DELUGE_PASSWORD PROWLARR_API_KEY
              exec ${lib.getExe config.services.shelfmark.package} -b 127.0.0.1:8084
            ''
          );
        };
      };
      homelab.infra.edge.proxies.${apps.shelfmark.subdomain}.upstream = "http://127.0.0.1:8084";
    })
  ];
}
