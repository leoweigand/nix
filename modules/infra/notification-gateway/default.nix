{
  config,
  lib,
  pkgs,
  ...
}:

let
  cfg = config.homelab.infra.notificationGateway;
  emailEnabled = config.homelab.infra.smtpRelay.enable;
  serviceName = "notification-gateway";
  launcher = pkgs.callPackage ../../../packages/automation/launcher.nix { } {
    name = serviceName;
    script = "modules/infra/notification-gateway/notification-gateway.ts";
    bindPorts = [ cfg.port ];
    # msmtp buffers stdin while reading recipients. PrivateTmp isolates this directory.
    writePaths =
      lib.optional config.homelab.infra.assistant.enable "/var/lib/notification-gateway"
      ++ lib.optional emailEnabled "/tmp";
    connectPorts = [
      443
    ]
    ++ lib.optional emailEnabled 2525
    ++ lib.optional config.homelab.infra.assistant.enable 9090;
    environmentNames = [
      "EMAIL_DESTINATIONS"
      "NOTIFICATION_MSMTP"
      "NOTIFICATION_FROM"
      "TELEGRAM_BOT_TOKEN"
      "TELEGRAM_DESTINATIONS"
      "TELEGRAM_WEBHOOK_SECRET"
      "TELEGRAM_WEBHOOK_URL"
      "TELEGRAM_ASSISTANT_ENABLED"
      "NOTIFICATION_CONTEXT_DIR"
      "NOTIFICATION_GATEWAY_PORT"
      "NOW_TELEGRAM_LAUNCH_URL"
    ];
  };
in
{
  options.homelab.infra.notificationGateway = {
    enable = lib.mkEnableOption "private Telegram and email notification gateway";

    port = lib.mkOption {
      type = lib.types.port;
      default = 9087;
      description = "Local TCP port for notification submissions and the Telegram webhook";
    };

    environmentReference = lib.mkOption {
      type = lib.types.str;
      description = "1Password reference for the gateway environment file";
      example = "op://Homelab/Notification Gateway/env";
    };

    webhookPath = lib.mkOption {
      type = lib.types.str;
      default = "/telegram";
      description = "Public Telegram webhook path for notification-chat discovery";
    };
  };

  config = lib.mkIf cfg.enable {
    assertions = [
      {
        assertion = config.services.onepassword-secrets.enable;
        message = "homelab.infra.notificationGateway.enable requires services.onepassword-secrets.enable";
      }
      {
        assertion = config.homelab.infra.edge.enable;
        message = "homelab.infra.notificationGateway.enable requires homelab.infra.edge.enable";
      }
      {
        assertion = cfg.environmentReference != "";
        message = "homelab.infra.notificationGateway.environmentReference must be set when the gateway is enabled";
      }
    ];

    services.onepassword-secrets.secrets.notificationGatewayEnv = {
      reference = cfg.environmentReference;
      owner = "root";
      group = "root";
      mode = "0400";
      services = [ serviceName ] ++ lib.optional emailEnabled "smtp-relay";
    };

    homelab.infra.edge.webhookRoutes = lib.mkAfter [
      {
        path = cfg.webhookPath;
        rewrite = "/v1/telegram-webhook";
        upstream = "http://127.0.0.1:${toString cfg.port}";
      }
    ];

    homelab.infra.edge.privateProxies.notifications = {
      upstream = "http://127.0.0.1:${toString cfg.port}";
      allowedClientRanges = [
        "127.0.0.0/8"
        "10.88.0.0/16"
        "100.64.0.0/10"
      ];
    };

    systemd.services.${serviceName} = {
      description = "Telegram and email notification gateway";
      wantedBy = [ "multi-user.target" ];
      after = [
        "network-online.target"
        "opnix-secrets.service"
      ]
      ++ lib.optional emailEnabled "smtp-relay.service";
      wants = [ "network-online.target" ] ++ lib.optional emailEnabled "smtp-relay.service";
      requires = [ "opnix-secrets.service" ];
      serviceConfig = {
        ExecStart = "${launcher}/bin/${serviceName}";
        EnvironmentFile = config.services.onepassword-secrets.secretPaths.notificationGatewayEnv;
        Environment = [
          "TELEGRAM_ASSISTANT_ENABLED=${lib.boolToString config.homelab.infra.assistant.enable}"
          "NOTIFICATION_GATEWAY_PORT=${toString cfg.port}"
          "TELEGRAM_WEBHOOK_URL=https://webhooks.${config.homelab.baseDomain}${cfg.webhookPath}"
        ]
        ++ lib.optionals emailEnabled [
          "NOTIFICATION_MSMTP=${lib.getExe pkgs.msmtp}"
          "NOTIFICATION_FROM=notifications@${config.homelab.baseDomain}"
        ]
        ++ lib.optional config.homelab.infra.assistant.miniApp.enable "NOW_TELEGRAM_LAUNCH_URL=${config.homelab.infra.oauth2Proxy.issuerUrl}/now/telegram";
        DynamicUser = true;
        StateDirectory = lib.optional config.homelab.infra.assistant.enable "notification-gateway";
        Restart = "on-failure";
        RestartSec = "5s";
        NoNewPrivileges = true;
        PrivateDevices = true;
        PrivateTmp = true;
        ProtectClock = true;
        ProtectControlGroups = true;
        ProtectHome = true;
        ProtectHostname = true;
        ProtectKernelLogs = true;
        ProtectKernelModules = true;
        ProtectKernelTunables = true;
        ProtectSystem = "strict";
        RestrictAddressFamilies = [
          "AF_INET"
          "AF_INET6"
          "AF_UNIX"
        ];
        RestrictNamespaces = true;
        RestrictRealtime = true;
        SystemCallArchitectures = "native";
        UMask = "0077";
      };
    };
  };
}
