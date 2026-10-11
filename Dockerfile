# Google Chrome only ships for amd64, which is also what Railway runs.
FROM --platform=linux/amd64 node:22-bookworm-slim

ARG DEBIAN_FRONTEND=noninteractive
ARG NOVNC_VERSION=1.6.0
# DHPOS 7.1j from the author's site. Bump the URL and checksum together.
ARG DHPOS_URL=https://keyhut.com/pos71j.zip
ARG DHPOS_SHA256=64201fe5c25d5d48194a942daeeeb36b3a9b03b10ca35c80a306bad2d480836a

RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      ca-certificates curl unzip tini supervisor tzdata \
      tigervnc-standalone-server openbox tint2 x11-xserver-utils \
      dbus dbus-x11 libglib2.0-bin gnome-keyring \
      dosbox \
      evolution adwaita-icon-theme dconf-gsettings-backend librsvg2-common shared-mime-info \
      gnome-online-accounts gnome-control-center \
      fonts-liberation fonts-dejavu-core fonts-noto-color-emoji \
 && curl -fsSL -o /tmp/chrome.deb https://dl.google.com/linux/direct/google-chrome-stable_current_amd64.deb \
 && apt-get install -y --no-install-recommends /tmp/chrome.deb \
 && rm -rf /tmp/chrome.deb /var/lib/apt/lists/* \
 # One virtual desktop, so a stray scroll on the background can't hide every window.
 && sed -i 's|<number>4</number>|<number>1</number>|' /etc/xdg/openbox/rc.xml \
 # The taskbar's launcher holds one button: Online Accounts.
 && sed -i -e '/^launcher_item_app/d' -e 's|^taskbar_name = 1|taskbar_name = 0|' /etc/xdg/tint2/tint2rc \
 && echo 'launcher_item_app = online-accounts.desktop' >> /etc/xdg/tint2/tint2rc

RUN mkdir -p /opt/novnc /opt/dhpos \
 && curl -fsSL "https://github.com/novnc/noVNC/archive/refs/tags/v${NOVNC_VERSION}.tar.gz" \
      | tar -xz --strip-components=1 -C /opt/novnc \
 && curl -fsSL -o /opt/dhpos/pos.zip "${DHPOS_URL}" \
 && echo "${DHPOS_SHA256}  /opt/dhpos/pos.zip" | sha256sum -c -

# The desktop runs as an unprivileged user whose home lives on the data volume.
RUN groupmod -n app node \
 && usermod -l app -d /data/home -s /bin/bash node

WORKDIR /opt/gateway
COPY gateway/package.json gateway/package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY gateway/server.js ./
COPY gateway/public ./public

COPY rootfs/ /
RUN chmod +x /usr/local/bin/*

ENV DISPLAY=:0 \
    RESOLUTION=1440x900 \
    DBUS_SESSION_BUS_ADDRESS=unix:path=/tmp/dbus-session \
    XDG_RUNTIME_DIR=/tmp/runtime-app \
    SDL_AUDIODRIVER=dummy \
    NO_AT_BRIDGE=1 \
    WEBKIT_DISABLE_SANDBOX_THIS_IS_DANGEROUS=1 \
    WEBKIT_DISABLE_COMPOSITING_MODE=1 \
    PORT=8080

# All persistent state lives under /data: mount the Railway volume there.
# (Railway does not allow a VOLUME instruction; attach the volume in the dashboard.)
EXPOSE 8080

ENTRYPOINT ["/usr/bin/tini", "-g", "--", "/usr/local/bin/entrypoint"]
