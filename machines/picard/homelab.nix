{
  config,
  lib,
  pkgs,
  ...
}:

let
  mounts = {
    fast = "/mnt/fast";
    media = "/mnt/media";
  };

  backupPaths = {
    appdata = [
      "${mounts.fast}/appdata"
      "${mounts.media}/library/ebooks"
      "/var/lib/ebook-credentials"
      "/var/lib/private/cloudflare-publication" # DynamicUser's persistent route ownership state
      "/var/lib/private/leolab-mcp" # Private document ingestion receipts and expiring uploads
      "/var/lib/private/notification-gateway" # Delivered alerts waiting to enter assistant context
      "/var/lib/private/ai-gateway" # Refreshable ChatGPT subscription session
      "/var/lib/leolab-assistant-instructions"
      config.homelab.infra.assistant.eveStateDir # Native filesystem; virtiofs cannot safely unlink hard-link staging files
    ];
    paperless = [
      "${mounts.fast}/documents/paperless/library"
    ];
    obsidian = [
      config.homelab.apps.obsidianSync.vaultDir
    ];
    immich = [
      "${mounts.fast}/photos"
      "${mounts.fast}/photography"
    ];
    postgres = [
      "${mounts.fast}/backup/postgres"
    ];
    esphome = [
      "/var/lib/esphome"
    ];
  };
in
{
  nixpkgs.config.allowUnfreePredicate = pkg: lib.getName pkg == "obsidian-headless";
  users.users.leo.extraGroups = [ "obsidian-vault" ];
  systemd.services.restic-backups-obsidian.unitConfig.RequiresMountsFor = backupPaths.obsidian;

  # Camera archive shared by LaForge over SMB; Immich reads Finished only.
  systemd.tmpfiles.rules = map (path: "d ${mounts.fast}/photography${path} 2750 leo homelab - -") [
    ""
    "/Finished"
    "/Originals"
    "/Catalogs"
    "/Staging"
  ];

  homelab = {
    baseDomain = "leolab.party";
    mounts = mounts;

    infra = {
      edge = {
        enable = true;
        acmeEmail = "admin@leolab.party";
        cloudflareCredentialsReference = "op://Homelab/Cloudflare/CLOUFLARE_ACCESS_TOKEN";
      };

      homepage = {
        enable = true;
        categoryOrder = [
          "Media"
          "Smart Home"
          "Productivity"
          "Services"
        ];
      };

      cloudflareTunnel = {
        enable = true;
        tokenReference = "op://Homelab/Cloudflare/tunnelCredential";
        publication = {
          enable = true;
          accountId = "e30f797914bfbb112c2ba5aedd7a5dc3";
          zoneId = "8a83114a0d2b48c6f55957fae7306ae4";
          tunnelId = "5a04aacc-3ae3-49d9-8f1c-469f6cdfabd0";
        };
      };

      pocketId = {
        enable = true;
        appName = "LeoLab";
        subdomain = "auth";
        encryptionKeyReference = "op://Homelab/Pocket ID/encryption-key";
      };

      edge.proxies.auth.public = true;

      edge.proxies.share = {
        upstream = "http://127.0.0.1:${toString config.homelab.apps.pingvin.port}";
        public = true;
      };

      oauth2Proxy = {
        enable = true;
        subdomain = "login";
        envReference = "op://Homelab/OAuth2 Proxy/env";
        allowedGroups = [ "admins" ];
      };
      edge.proxies.login.public = true;

      mqtt = {
        enable = true;
        user = "ha";
        passwordReference = "op://Homelab/Home Assistant/mqtt-password";
      };

      smtpRelay.enable = true;

      notificationGateway = {
        enable = true;
        environmentReference = "op://Homelab/Notification Gateway/env";
      };

      aiGateway = {
        enable = true;
        apiKeyReference = "op://Homelab/OpenCode Zen/credential";
        openaiOauth.enable = true;
      };

      mcp = {
        enable = true;
        documents.enable = true;
        bookmarks = {
          enable = true;
          ownerSubject = "10bca0fd-70f4-4bec-ac14-365ce6d29454";
        };
        home = {
          enable = true;
          tokenReference = "op://Homelab/MCP Server/HA_TOKEN";
          entities = [
            {
              entityId = "light.outlet_1";
              name = "Bedroom stand lamp";
              room = "Bedroom";
              aliases = [ "bedroom floor lamp" ];
              actions = [
                "turn_on"
                "turn_off"
                "set_brightness"
              ];
            }
            {
              entityId = "light.outlet_2";
              name = "Studio stand lamp";
              room = "Studio";
              aliases = [ "studio floor lamp" ];
              actions = [
                "turn_on"
                "turn_off"
                "set_brightness"
              ];
            }
            {
              entityId = "light.hue_white_07";
              name = "Back hall light";
              room = "Back Hall";
              aliases = [ "back hallway" ];
              actions = [
                "turn_on"
                "turn_off"
                "set_brightness"
              ];
            }
            {
              entityId = "light.hue_white_06";
              name = "Bedroom ceiling light";
              room = "Bedroom";
              aliases = [ ];
              actions = [
                "turn_on"
                "turn_off"
                "set_brightness"
              ];
            }
            {
              entityId = "light.hue_white_color_05";
              name = "Entrance hall light";
              room = "Entrance";
              aliases = [
                "entrance hall"
                "front hall"
                "hallway entrance"
              ];
              actions = [
                "turn_on"
                "turn_off"
                "set_brightness"
              ];
            }
            {
              entityId = "light.hue_white_08";
              name = "Studio ceiling light";
              room = "Studio";
              aliases = [ ];
              actions = [
                "turn_on"
                "turn_off"
                "set_brightness"
              ];
            }
            {
              entityId = "light.dining_light_group";
              name = "Dining lights";
              room = "Living Room";
              aliases = [ "dining room" ];
              actions = [
                "turn_on"
                "turn_off"
                "set_brightness"
              ];
            }
            {
              entityId = "light.ambient_light_pair";
              name = "Ambient lights";
              room = "Living Room";
              aliases = [ ];
              actions = [
                "turn_on"
                "turn_off"
                "set_brightness"
              ];
            }
            {
              entityId = "light.leo_desk_lamp_light";
              name = "Desk lamp";
              room = "Studio";
              aliases = [ "Leo desk lamp" ];
              actions = [
                "turn_on"
                "turn_off"
                "set_brightness"
              ];
            }
            {
              entityId = "cover.ikea_blind_block_out_01";
              name = "Bedroom blind";
              room = "Bedroom";
              aliases = [ "blackout blind" ];
              actions = [
                "open"
                "close"
                "stop"
                "set_position"
              ];
            }
            {
              entityId = "cover.ikea_blind_see_through_02";
              name = "Studio blind";
              room = "Studio";
              aliases = [ ];
              actions = [
                "open"
                "close"
                "stop"
                "set_position"
              ];
            }
          ];
        };
      };
      assistant = {
        enable = true;
        runtime = "eve";
        botUsername = "purrmeister_bot";
        pocketIdSubject = "10bca0fd-70f4-4bec-ac14-365ce6d29454";
        miniApp.enable = true;
      };
      now.enable = true;

      edgeDns = {
        enable = true;
        serial = 2026110502; # Bump whenever DNS names or values change
        lanListenAddress = "192.168.2.4";
        lanAnswerAddress = "192.168.2.4";
        tailnetListenAddress = "100.104.119.103";
        tailnetAnswerAddress = "100.104.119.103";
        extraRecords = {
          elephant = {
            type = "A";
            value = "192.168.2.6";
            tailnetValue = "100.70.11.110";
          };
          "*.elephant" = {
            type = "A";
            value = "192.168.2.6";
            tailnetValue = "100.70.11.110";
          };
        };
        upstreamResolvers = [
          "192.168.2.1"
        ];
      };

      # Backups to Backblaze B2
      backup = {
        enable = true;
        s3 = {
          endpoint = "s3.eu-central-003.backblazeb2.com";
          bucket = "leolab-backup-picard";
        };
        secrets = {
          s3Credentials = "op://Homelab/Backblaze B2/restic-picard";
          resticPassword = "op://Homelab/Backblaze B2/restic-password";
        };
        jobs = {
          postgres = {
            schedule = "*-*-* 01:30:00"; # Daily, after postgresqlBackup runs at midnight
            paths = backupPaths.postgres;
            pruneOpts = [
              "--keep-daily 7"
              "--keep-weekly 4"
              "--keep-monthly 3"
            ];
          };

          appdata = {
            schedule = "*-*-* 03:00:00"; # Daily at 3:00 AM
            paths = backupPaths.appdata;
            prepareCommand = ''
              ${pkgs.systemd}/bin/systemctl start podman-linkding.service
              ${pkgs.podman}/bin/podman exec linkding \
                python manage.py full_backup /etc/linkding/data/backup.zip.tmp
              ${pkgs.coreutils}/bin/mv \
                ${mounts.fast}/appdata/linkding/backup.zip.tmp \
                ${mounts.fast}/appdata/linkding/backup.zip
            '';
            exclude = [
              config.homelab.apps.obsidianSync.stateDir
              "**/log"
              "**/logs"
              "**/index"
              "**/.cache"
              "**/thumbs"
              "**/thumbnails"
            ];
            pruneOpts = [
              "--keep-daily 7"
              "--keep-weekly 4"
              "--keep-monthly 3"
            ];
          };

          paperless = {
            schedule = "*-*-* 03:30:00"; # Daily at 3:30 AM
            paths = backupPaths.paperless;
            exclude = [
              "**/thumbs"
              "**/thumbnails"
              "**/.tmp"
            ];
            pruneOpts = [
              "--keep-daily 7"
              "--keep-weekly 4"
              "--keep-monthly 3"
            ];
          };

          obsidian = {
            schedule = "*-*-* 04:00:00";
            paths = backupPaths.obsidian;
            pruneOpts = [
              "--keep-daily 7"
              "--keep-weekly 4"
              "--keep-monthly 3"
            ];
          };

          immich = {
            schedule = "*-*-* 04:30:00"; # Daily at 4:30 AM (large library, last to run)
            paths = backupPaths.immich;
            exclude = [
              "${mounts.fast}/photography/Staging"
              "**/thumbs"
              "**/thumbnails"
              "**/.tmp"
            ];
            pruneOpts = [
              "--keep-daily 7"
              "--keep-weekly 4"
              "--keep-monthly 3"
            ];
          };

          esphome = {
            schedule = "*-*-* 02:30:00"; # Daily at 2:30 AM, before appdata
            paths = backupPaths.esphome;
            exclude = [
              ".platformio" # PlatformIO toolchains, regenerable
              "**/.esphome/build" # per-device build artifacts, regenerable
            ];
            pruneOpts = [
              "--keep-daily 7"
              "--keep-weekly 4"
              "--keep-monthly 3"
            ];
          };
        };
      };
    };

    apps = {
      grimmory = {
        enable = true;
        homepage = {
          category = "Media";
          name = "Grimmory";
          icon = "mdi-bookshelf";
          description = "Ebook library";
        };
      };
      shelfmark = {
        enable = true;
        homepage = {
          category = "Media";
          name = "Shelfmark";
          icon = "mdi-book-search";
          description = "Find and request books";
        };
      };
      audiobookshelf = {
        enable = true;
        homepage = {
          category = "Media";
          name = "Audiobookshelf";
          icon = "audiobookshelf";
          description = "Audiobooks and podcasts";
        };
      };
      librechat = {
        enable = true;
        mcp.enable = true;
        extraModels = [
          "gpt-6.1-sol"
          "gpt-6.1-terra"
          "gpt-6-astra"
          "gpt-6-sol"
          "gpt-6-luna"
          "gpt-5.6-sol"
          "gpt-5.6-terra"
          "gpt-5.6-luna"
        ];
        backupDir = "${mounts.fast}/appdata/librechat-backup";
        homepage = {
          category = "Productivity";
          name = "LibreChat";
          icon = "librechat";
          description = "Chat with AI models";
        };
      };
      jellyfin = {
        enable = true;
        homepage = {
          category = "Media";
          name = "Jellyfin";
          icon = "jellyfin";
          description = "Movies and TV";
        };
      };
      prowlarr = {
        enable = true;
        homepage = {
          category = "Services";
          name = "Prowlarr";
          icon = "prowlarr";
          description = "Tracker integration";
        };
      };
      sonarr = {
        enable = true;
        homepage = {
          category = "Services";
          name = "Sonarr";
          icon = "sonarr";
          description = "TV library automation";
        };
      };
      radarr = {
        enable = true;
        homepage = {
          category = "Services";
          name = "Radarr";
          icon = "radarr";
          description = "Movie library automation";
        };
      };
      seerr = {
        enable = true;
        subdomain = "discover";
        homepage = {
          category = "Media";
          name = "Discover & Request";
          icon = "seerr";
          description = "Find and request something to watch";
        };
      };
      syncthing = {
        enable = true;
        homepage = {
          category = "Services";
          name = "Syncthing";
          icon = "syncthing";
          description = "File synchronization";
        };
      };
      pingvin = {
        enable = true;
        trustProxy = true;
        backupDir = "${mounts.fast}/appdata/pingvin-backup";
        settings = {
          general = {
            appName = "LeoLab Share";
            appUrl = "https://share.leolab.party";
            secureCookies = "true";
          };
          share = {
            defaultExpiration = "7 days";
            shareIdLength = "16";
            maxSize = "10000000000";
          };
        };
        oidc = {
          enable = true;
          issuerUrl = "https://${config.homelab.infra.pocketId.subdomain}.${config.homelab.baseDomain}";
          clientSecretReference = "op://Homelab/Pingvin/oidc-client-secret";
        };
        homepage = {
          enable = true;
          name = "Share Files";
          icon = "pingvin-share";
          description = "Share files and media through expiring links";
          href = "https://share.leolab.party";
          siteMonitor = "http://127.0.0.1:3005/api/health";
        };
      };
      paperless = {
        enable = true;
        subdomain = "documents";
        dataDir = "${mounts.fast}/appdata/paperless";
        mediaDir = "${mounts.fast}/documents/paperless/library";
        consumptionDir = "${mounts.fast}/documents/paperless/import";
        oidcEnvReference = "op://Homelab/Paperless/pocket-id-oidc-env";
        llmTitleExtraction = {
          enable = true;
          openaiKeyReference = "op://Homelab/Paperless/openai-token";
        };
        homepage = {
          category = "Productivity";
          name = "Paperless";
          icon = "si-paperlessngx";
          description = "Document archive and OCR";
        };
      };

      homeassistant = {
        enable = true;
        subdomain = "home";
        configDir = "${mounts.fast}/appdata/homeassistant";
        homepage = {
          category = "Smart Home";
          name = "Home Assistant";
          icon = "si-homeassistant";
          description = "Home automation and device control";
        };
      };

      esphome = {
        enable = true;
        homepage = {
          category = "Smart Home";
          name = "ESPHome";
          icon = "si-esphome";
          description = "Build and manage smart-home firmware";
        };
      };

      zigbee2mqtt = {
        enable = true;
        subdomain = "zigbee";
        dataDir = "${mounts.fast}/appdata/ziqbee2mqtt/config"; # existing path, typo intentional
        serialAdapter = "zstack";
        serialPort = "/dev/serial/by-id/usb-ITead_Sonoff_Zigbee_3.0_USB_Dongle_Plus_64f09a5b4dbeed11b2996b2e38a92db5-if00-port0";
        homepage = {
          category = "Smart Home";
          name = "Zigbee2MQTT";
          icon = "si-zigbee2mqtt";
          description = "Zigbee device management";
        };
      };

      immich = {
        enable = true;
        subdomain = "photos";
        mediaDir = "${mounts.fast}/photos";
        oidc = {
          enable = true;
          issuerUrl = "https://${config.homelab.infra.pocketId.subdomain}.${config.homelab.baseDomain}";
          clientId = "immich";
          clientSecretReference = "op://Homelab/Immich/pocket-id-client-secret";
          buttonText = "Sign in with LeoLab";
          autoRegister = false;
        };
        homepage = {
          category = "Media";
          name = "Immich";
          icon = "si-immich";
          description = "Photo and video library";
        };
      };

      linkding = {
        enable = true;
        subdomain = "bookmarks";
        dataDir = "${mounts.fast}/appdata/linkding";
        oidc = {
          enable = true;
          issuerUrl = "https://${config.homelab.infra.pocketId.subdomain}.${config.homelab.baseDomain}";
          clientId = "linkding";
          clientSecretReference = "op://Homelab/Linkding/pocket-id-oidc-env";
          disableLoginForm = false;
        };
        homepage = {
          category = "Services";
          name = "Linkding";
          icon = "mdi-bookmark-multiple-outline";
          description = "Bookmark manager";
        };
      };

      obsidianSync.enable = true;

      miniflux = {
        enable = true;
        adminCredentialsReference = "op://Homelab/Miniflux/admin-env";
        oidc = {
          enable = true;
          issuerUrl = "https://${config.homelab.infra.pocketId.subdomain}.${config.homelab.baseDomain}";
          clientId = "miniflux";
          clientSecretReference = "op://Homelab/Miniflux/pocket-id-oidc-env";
          providerName = "LeoLab";
          autoRegister = false;
          disableLocalAuth = false;
        };
        homepage = {
          category = "Productivity";
          name = "Miniflux";
          icon = "mdi-rss-box";
          description = "Personal news and feed reader";
        };
      };

    };

    automation.mediaArchiveExtraction.enable = true;

    automation.seedboxCleanup = {
      enable = true;
      apply = true;
      environmentReference = "op://Homelab/Seedbox Cleanup/env";
    };
    automation.mediaImportNotifications.enable = true;
  };
}
