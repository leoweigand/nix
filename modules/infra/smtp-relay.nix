{
  config,
  lib,
  pkgs,
  ...
}:
let
  cfg = config.homelab.infra.smtpRelay;
in
{
  options.homelab.infra.smtpRelay.enable =
    lib.mkEnableOption "private outbound SMTP for approved recipients";

  config = lib.mkIf cfg.enable {
    services.onepassword-secrets.secrets.resendSmtp = {
      reference = "op://Homelab/Resend SMTP/credential";
      owner = "root";
      mode = "0400";
      services = [ "smtp-relay" ];
    };

    systemd.services.smtp-relay = {
      description = "Relay local mail to Resend";
      wantedBy = [ "multi-user.target" ];
      wants = [ "network-online.target" ];
      after = [
        "network-online.target"
        "opnix-secrets.service"
      ];
      requires = [ "opnix-secrets.service" ];
      environment = {
        SMTPRELAY_LISTEN = "127.0.0.1:2525";
        SMTPRELAY_ALLOWED_NETS = "127.0.0.1/32";
        SMTPRELAY_ALLOWED_SENDER = "^[^@[:space:]]+@${lib.escapeRegex config.homelab.baseDomain}$";
        SMTPRELAY_MAX_RECIPIENTS = "1";
        SMTPRELAY_MAX_CONNECTIONS = "2";
        SMTPRELAY_MAX_MESSAGE_SIZE = "40000000";
        SMTPRELAY_LOG_LEVEL = "error";
      };
      # An empty expression would permit all recipients. Validate before starting.
      script = ''
        set -eu
        key="$(cat "$CREDENTIALS_DIRECTORY/resend")"
        kindle="$(cat "$CREDENTIALS_DIRECTORY/kindle")"
        [[ "$key" =~ ^re_[A-Za-z0-9_-]+$ ]] || exit 1
        [[ "$kindle" =~ ^[A-Za-z0-9_-]+@kindle[.]com$ ]] || exit 1
        allowed="\Q$kindle\E"
        IFS=, read -ra contacts <<< "''${EMAIL_DESTINATIONS:-}"
        for contact in "''${contacts[@]}"; do
          [[ "$contact" =~ ^[[:space:]]*[a-z][a-z0-9_-]*:[[:space:]]*([a-zA-Z0-9._+-]+@[a-zA-Z0-9.-]+[.][a-zA-Z]{2,})[[:space:]]*$ ]] || exit 1
          allowed+="|\Q''${BASH_REMATCH[1]}\E"
        done
        unset EMAIL_DESTINATIONS
        export SMTPRELAY_ALLOWED_RECIPIENTS="^($allowed)$"
        export SMTPRELAY_REMOTES="starttls://resend:$key@smtp.resend.com:587"
        exec ${lib.getExe pkgs.smtprelay}
      '';
      serviceConfig = {
        # Share the email allowlist without passing Telegram secrets to the relay.
        EnvironmentFile = lib.mkIf config.homelab.infra.notificationGateway.enable config.services.onepassword-secrets.secretPaths.notificationGatewayEnv;
        UnsetEnvironment = [
          "TELEGRAM_BOT_TOKEN"
          "TELEGRAM_WEBHOOK_SECRET"
          "TELEGRAM_DESTINATIONS"
        ];
        LoadCredential = [
          "resend:${config.services.onepassword-secrets.secretPaths.resendSmtp}"
          "kindle:/var/lib/ebook-credentials/kindle"
        ];
        Restart = "on-failure";
        RestartSec = 10;
        DynamicUser = true;
        NoNewPrivileges = true;
        PrivateTmp = true;
        PrivateDevices = true;
        ProtectHome = true;
        ProtectSystem = "strict";
        ProtectProc = "invisible";
        InaccessiblePaths = [
          config.homelab.mounts.media
          config.homelab.mounts.fast
        ];
        RestrictAddressFamilies = [
          "AF_INET"
          "AF_INET6"
          "AF_UNIX"
        ];
        LimitCORE = 0;
      };
    };
  };
}
