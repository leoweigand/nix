{
  config,
  lib,
  pkgs,
  ...
}:

let
  cfg = config.homelab.apps.obsidianSync;
  fast = config.homelab.mounts.fast;
  user = "obsidian-sync";
  vaultGroup = "obsidian-vault";
  authToken = "${cfg.stateDir}/.config/obsidian-headless/auth_token";
  vaultPath = lib.escapeShellArg cfg.vaultDir;
  cli = pkgs.writeShellScriptBin "obsidian-sync-cli" ''
    export HOME=${lib.escapeShellArg cfg.stateDir}
    export XDG_CONFIG_HOME="$HOME/.config"
    unset OBSIDIAN_AUTH_TOKEN
    umask 0007
    cd -- ${vaultPath} || exit
    exec ${lib.getExe pkgs.obsidian-headless} "$@"
  '';
  ob = lib.getExe cli;
  setup = pkgs.writeShellApplication {
    name = "obsidian-sync-setup";
    runtimeInputs = [
      pkgs.jq
      pkgs.systemd
    ];
    text = ''
      if systemctl is-active --quiet obsidian-sync.service; then
        echo 'Obsidian sync is already running.'
        exit 0
      fi
      if [[ ! -t 0 ]]; then
        echo 'Run obsidian-sync-setup from an interactive terminal (ssh -t).' >&2
        exit 1
      fi

      ob_picard() {
        /run/wrappers/bin/sudo -u ${user} -- ${ob} "$@"
      }

      ob_picard login
      if ! ob_picard sync-status --json >/dev/null 2>&1; then
        vaults=$(ob_picard sync-list-remote --json | jq -c '[.vaults[]?, .shared[]?] | unique_by(.id)')
        case $(jq length <<< "$vaults") in
          0)
            echo 'No Obsidian Sync vaults found for this account.' >&2
            exit 1
            ;;
          1)
            vault=$(jq -r '.[0].id' <<< "$vaults")
            printf 'Linking %s\n' "$(jq -r '.[0].name' <<< "$vaults")"
            ;;
          *)
            jq -r '.[] | "\(.name) (\(.id))"' <<< "$vaults"
            read -r -p 'Vault name or ID: ' vault
            ;;
        esac
        ob_picard sync-setup --vault "$vault" --device-name ${lib.escapeShellArg config.networking.hostName}
      fi

      /run/wrappers/bin/sudo ${pkgs.systemd}/bin/systemctl start obsidian-sync.service
      if ! systemctl is-active --quiet obsidian-sync.service; then
        echo 'Obsidian sync did not start. Check journalctl -u obsidian-sync.service.' >&2
        exit 1
      fi
      printf 'Obsidian sync is running in %s.\n' ${vaultPath}
    '';
  };
in
{
  options.homelab.apps.obsidianSync = {
    enable = lib.mkEnableOption "Obsidian Headless vault sync";
    vaultDir = lib.mkOption {
      type = lib.types.path;
      default = "${fast}/notes";
      description = "Local directory for the synced vault";
    };
    stateDir = lib.mkOption {
      type = lib.types.path;
      default = "${fast}/appdata/obsidian-sync";
      description = "Private directory for the Headless session, vault key and sync database";
    };
  };

  config = lib.mkIf cfg.enable {
    users.groups.${vaultGroup} = { };
    users.users.${user} = {
      isSystemUser = true;
      group = vaultGroup;
      home = cfg.stateDir;
    };

    environment.systemPackages = [
      cli
      setup
    ];

    systemd.tmpfiles.rules = [
      "d ${cfg.stateDir} 0700 ${user} ${vaultGroup} - -"
      "d ${cfg.vaultDir} 2770 ${user} ${vaultGroup} - -"
    ];

    systemd.services.obsidian-sync = {
      description = "Obsidian Headless vault sync";
      wantedBy = [ "multi-user.target" ];
      wants = [ "network-online.target" ];
      after = [
        "network-online.target"
        "systemd-tmpfiles-setup.service"
      ];
      unitConfig = {
        RequiresMountsFor = [
          cfg.stateDir
          cfg.vaultDir
        ];
        ConditionPathIsMountPoint = fast;
        ConditionFileNotEmpty = authToken;
      };
      serviceConfig = {
        User = user;
        Group = vaultGroup;
        # Login and vault linking happen over SSH before the first sync.
        ExecCondition = pkgs.writeShellScript "obsidian-vault-linked" ''
          exec ${ob} sync-status --json >/dev/null
        '';
        ExecStart = "${ob} sync --continuous";
        Restart = "on-failure";
        RestartSec = "1min";
        NoNewPrivileges = true;
        PrivateTmp = true;
        ProtectHome = true;
        ProtectSystem = "strict";
        ReadWritePaths = [
          cfg.stateDir
          cfg.vaultDir
        ];
      };
    };
  };
}
