{ lib, ... }:

{
  imports = [
    ./audiobookshelf.nix
    ./ebooks.nix
    ./esphome.nix
    ./homeassistant.nix
    ./jellyfin.nix
    ./immich.nix
    ./linkding.nix
    ./miniflux.nix
    ./librechat.nix
    ./obsidian-sync.nix
    ./paperless
    ./pingvin.nix
    ./prowlarr.nix
    ./radarr.nix
    ./seerr.nix
    ./sonarr.nix
    ./syncthing.nix
    ./zigbee2mqtt.nix
  ];

  options.homelab.apps = lib.mkOption {
    type = lib.types.submodule {
      freeformType = lib.types.attrsOf (
        lib.types.submodule {
          options.homepage = lib.mkOption {
            type = lib.types.submodule {
              options = {
                enable = lib.mkOption {
                  type = lib.types.bool;
                  default = true;
                  description = "Publish this app in the Homepage dashboard";
                };

                category = lib.mkOption {
                  type = lib.types.str;
                  default = "Services";
                  description = "Homepage service group";
                };

                name = lib.mkOption {
                  type = lib.types.str;
                  default = "";
                  description = "Friendly name shown in Homepage";
                };

                icon = lib.mkOption {
                  type = lib.types.str;
                  default = "mdi-application";
                  description = "Homepage icon identifier";
                };

                description = lib.mkOption {
                  type = lib.types.str;
                  default = "";
                  description = "Short description shown below the service name";
                };

                href = lib.mkOption {
                  type = lib.types.nullOr lib.types.str;
                  default = null;
                  description = "Optional URL override for apps without a standard subdomain";
                };

                siteMonitor = lib.mkOption {
                  type = lib.types.nullOr (lib.types.either lib.types.bool lib.types.str);
                  default = null;
                  description = ''
                    Status-monitor URL for Homepage. null derives the app's edge upstream,
                    false disables monitoring, and a string provides a custom URL.
                  '';
                };
              };
            };
            default = { };
            description = "Presentation metadata published to Homepage";
          };
        }
      );
    };
    default = { };
    description = "Homelab app configuration";
  };
}
