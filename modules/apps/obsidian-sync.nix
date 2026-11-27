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
in
{
  options.homelab.apps.obsidianSync = {
    enable = lib.mkEnableOption "Obsidian Headless vault sync";
    vaultDir = lib.mkOption {
      type = lib.types.path;
      default = "${fast}/notes/obsidian";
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

    environment.systemPackages = [ cli ];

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
