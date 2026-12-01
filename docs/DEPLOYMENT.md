# WebChess Deployment Guide

## System Requirements

- Node.js 18.14 or higher (22 or later recommended)
- npm (comes with Node.js)
- systemd (for daemon service)
- nginx (for reverse proxy)

## Installation

### 1. Clone and Install Dependencies

```bash
git clone https://github.com/segin/webchess.git
cd webchess
npm install
```

### 2. Test the Application

```bash
# Start the server
npm start

# Test in another terminal
curl http://localhost:3000
```

## System Daemon Setup

### 1. Install the Application

`sudo ./deployment/install.sh` does steps 1-3 for you. By hand:

```bash
# A dedicated user for the service
sudo useradd --system --shell /bin/false --home /opt/webchess webchess

# Copy the code. It stays owned by root and only readable by the service:
# if the service could modify it, a compromised app could plant code in
# public/ (served to every player) or deployment/*.sh (run as root).
sudo mkdir -p /opt/webchess
sudo cp -r ./* /opt/webchess/
cd /opt/webchess
# Production dependencies from the lockfile, with no install scripts
sudo npm ci --omit=dev --ignore-scripts
sudo chown -R root:root /opt/webchess
sudo chmod -R u=rwX,go=rX /opt/webchess
```

### 2. Install the systemd Service

```bash
sudo cp /opt/webchess/deployment/webchess.service /etc/systemd/system/
```

The unit runs the app as `webchess` in a sandbox: read-only filesystem, no
capabilities, a restricted set of system calls. Its contents, for reference:

```ini
[Unit]
Description=WebChess - Two-Player Online Chess System
Documentation=https://github.com/segin/webchess
After=network.target

[Service]
Type=simple
User=webchess
Group=webchess
WorkingDirectory=/opt/webchess
ExecStart=/usr/bin/node src/server/index.js
Restart=always
RestartSec=10
KillMode=mixed
KillSignal=SIGINT
TimeoutStopSec=30
StandardOutput=journal
StandardError=journal
SyslogIdentifier=webchess

# Environment variables
Environment=NODE_ENV=production
Environment=PORT=3000
Environment=HOST=127.0.0.1

# Security settings
NoNewPrivileges=true
PrivateTmp=true
# The app writes no files; /opt/webchess is root-owned and read-only here
ProtectSystem=strict
ProtectHome=true
RemoveIPC=true
UMask=0077

# No privileges needed: unprivileged user, port above 1024
CapabilityBoundingSet=
AmbientCapabilities=
RestrictSUIDSGID=true

# Kernel and system state are off limits
PrivateDevices=true
ProtectKernelTunables=true
ProtectKernelModules=true
ProtectKernelLogs=true
ProtectControlGroups=true
ProtectClock=true
ProtectHostname=true
ProtectProc=invisible
LockPersonality=true
RestrictRealtime=true
RestrictNamespaces=true

# Network: IPv4/IPv6 for clients, Unix sockets for journald
RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX

# System calls a normal service needs, native ABI only
SystemCallFilter=@system-service
SystemCallErrorNumber=EPERM
SystemCallArchitectures=native
# MemoryDenyWriteExecute is deliberately not set: V8's JIT needs
# writable-and-executable memory.

[Install]
WantedBy=multi-user.target
```

### 3. Enable and Start Service

```bash
# Reload systemd configuration
sudo systemctl daemon-reload

# Enable service to start on boot
sudo systemctl enable webchess

# Start the service
sudo systemctl start webchess

# Check status
sudo systemctl status webchess

# View logs
sudo journalctl -u webchess -f
```

### 4. Service Management Commands

```bash
# Start service
sudo systemctl start webchess

# Stop service
sudo systemctl stop webchess

# Restart service
sudo systemctl restart webchess

# Reload service (graceful restart)
sudo systemctl reload webchess

# Check service status
sudo systemctl status webchess

# View logs
sudo journalctl -u webchess -f

# View logs from last boot
sudo journalctl -u webchess -b

# View logs with timestamps
sudo journalctl -u webchess -o short-precise
```

## Nginx Configuration

### 1. Install Nginx

```bash
# Ubuntu/Debian
sudo apt update && sudo apt install nginx

# CentOS/RHEL
sudo yum install nginx
# or
sudo dnf install nginx
```

### 2. Create Nginx Configuration

Copy `deployment/nginx.conf` to `/etc/nginx/sites-available/webchess`
(`deployment/setup-nginx.sh` does this and the steps below for you).
Its contents, for reference:

```nginx
# WebChess nginx configuration (manual setup)
#
# Replace chess.your-domain.com, then enable HTTPS before exposing the site:
#   certbot --nginx -d chess.your-domain.com --redirect --hsts
# certbot adds the 443 server block, the HTTP->HTTPS redirect and HSTS.
# Do not serve WebChess over plain HTTP: the session token is each player's
# only credential. deployment/setup-nginx.sh automates all of this.

# Per-IP limits (http context: this file is included inside http {}).
# Identities are free to mint, so these are the backstop against one
# client opening floods of connections or games. Zone names must be unique
# across nginx, so enable only one WebChess site config per server.
limit_conn_zone $binary_remote_addr zone=webchess_conn:10m;
# Count only new Engine.IO sessions (requests without ?sid=): established
# connections and long-polling requests carry a sid and are never throttled.
map $arg_sid $webchess_handshake_key {
    ""      $binary_remote_addr;
    default "";
}
limit_req_zone $webchess_handshake_key zone=webchess_handshake:10m rate=2r/s;

server {
    listen 80;
    server_name chess.your-domain.com;

    # Don't advertise the nginx version
    server_tokens off;

    # Security headers
    add_header X-Frame-Options "SAMEORIGIN" always;
    add_header X-Content-Type-Options "nosniff" always;
    add_header X-XSS-Protection "1; mode=block" always;
    add_header Referrer-Policy "strict-origin-when-cross-origin" always;

    # Gzip compression
    gzip on;
    gzip_vary on;
    gzip_proxied any;
    gzip_comp_level 6;
    gzip_types
        text/plain
        text/css
        text/xml
        text/javascript
        application/json
        application/javascript
        application/xml+rss
        application/atom+xml
        image/svg+xml;

    # Main application
    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection 'upgrade';
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_cache_bypass $http_upgrade;
        proxy_read_timeout 86400;
    }

    # WebSocket support for Socket.IO (^~: no regex location may take over)
    location ^~ /socket.io/ {
        limit_conn webchess_conn 30;       # concurrent connections per IP
        limit_req zone=webchess_handshake burst=20 nodelay;
        limit_conn_status 429;
        limit_req_status 429;
        proxy_pass http://127.0.0.1:3000;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_cache_bypass $http_upgrade;
        proxy_read_timeout 86400;
    }

    # Static files: no caching override here. The app sends
    # "Cache-Control: public, max-age=0, must-revalidate" plus ETags for its
    # JS/CSS, and the page links them by content version (script.js?v=...),
    # so a deploy reaches every browser at once. (Older versions of this file
    # cached them for a year as "immutable"; the versioned URLs are what get
    # browsers holding those copies onto the current client.)

    # Deny access to sensitive files
    location ~ /\. {
        deny all;
    }

    location ~ package\.json$ {
        deny all;
    }
}
```

### 3. Enable Site and Restart Nginx

```bash
# Create symbolic link to enable site
sudo ln -s /etc/nginx/sites-available/webchess /etc/nginx/sites-enabled/

# Test nginx configuration
sudo nginx -t

# Restart nginx
sudo systemctl restart nginx

# Enable nginx to start on boot
sudo systemctl enable nginx
```

### 4. SSL/HTTPS Setup (Required)

The session token is each player's only credential, so do not expose
WebChess over plain HTTP.

```bash
# Install certbot
sudo apt install certbot python3-certbot-nginx

# Get SSL certificate
sudo certbot --nginx -d chess.your-domain.com --redirect --hsts

# Auto-renewal is typically set up automatically
# Test auto-renewal
sudo certbot renew --dry-run
```

## Environment Configuration

Create `/opt/webchess/.env` for environment-specific settings:

```bash
# Server configuration
NODE_ENV=production
PORT=3000
HOST=127.0.0.1

# Optional: Database settings (if added later)
# DB_HOST=localhost
# DB_PORT=5432
# DB_NAME=webchess
# DB_USER=webchess
# DB_PASS=your_password

# Optional: Redis settings (if added later)
# REDIS_HOST=localhost
# REDIS_PORT=6379
```

Update the systemd service file to load the environment file:

```ini
[Service]
# ... other settings ...
EnvironmentFile=/opt/webchess/.env
```

## Firewall Configuration

```bash
# UFW (Ubuntu/Debian)
sudo ufw allow 22/tcp    # SSH
sudo ufw allow 80/tcp    # HTTP
sudo ufw allow 443/tcp   # HTTPS
sudo ufw --force enable

# firewalld (CentOS/RHEL)
sudo firewall-cmd --permanent --add-service=ssh
sudo firewall-cmd --permanent --add-service=http
sudo firewall-cmd --permanent --add-service=https
sudo firewall-cmd --reload
```

## Monitoring and Maintenance

### Log Rotation

Create `/etc/logrotate.d/webchess`:

```
/var/log/webchess/*.log {
    daily
    missingok
    rotate 52
    compress
    delaycompress
    notifempty
    create 0640 webchess webchess
    postrotate
        systemctl reload webchess
    endscript
}
```

### Health Check Script

Create `/opt/webchess/health-check.sh`:

```bash
#!/bin/bash
response=$(curl -s -o /dev/null -w "%{http_code}" http://127.0.0.1:3000)
if [ $response -eq 200 ]; then
    echo "WebChess is healthy"
    exit 0
else
    echo "WebChess is unhealthy (HTTP $response)"
    exit 1
fi
```

```bash
chmod +x /opt/webchess/health-check.sh
```

### Backup Script

Create `/opt/webchess/backup.sh`:

```bash
#!/bin/bash
DATE=$(date +%Y%m%d_%H%M%S)
BACKUP_DIR="/opt/webchess/backups"
mkdir -p $BACKUP_DIR

# Backup application files
tar -czf "$BACKUP_DIR/webchess_$DATE.tar.gz" \
    --exclude="node_modules" \
    --exclude="backups" \
    --exclude="*.log" \
    /opt/webchess/

# Keep only last 7 days of backups
find $BACKUP_DIR -name "webchess_*.tar.gz" -mtime +7 -delete
```

## Troubleshooting

### Common Issues

1. **Port already in use**
   ```bash
   sudo netstat -tlnp | grep :3000
   sudo lsof -i :3000
   ```

2. **Permission denied**
   ```bash
   # The code is owned by root and readable by all; the service writes nothing
   # there. Don't hand it to the webchess user: see Installation above.
   sudo chown -R root:root /opt/webchess
   sudo chmod -R u=rwX,go=rX /opt/webchess
   ```

3. **Service won't start**
   ```bash
   sudo journalctl -u webchess -f
   sudo systemctl status webchess
   ```

4. **Nginx configuration issues**
   ```bash
   sudo nginx -t
   sudo tail -f /var/log/nginx/error.log
   ```

### Performance Tuning

1. **Increase file descriptor limits** in `/etc/security/limits.conf`:
   ```
   webchess soft nofile 65536
   webchess hard nofile 65536
   ```

2. **Optimize Node.js memory usage** in systemd service:
   ```ini
   Environment=NODE_OPTIONS="--max-old-space-size=512"
   ```

3. **Enable nginx worker processes** in `/etc/nginx/nginx.conf`:
   ```nginx
   worker_processes auto;
   worker_connections 1024;
   ```

## Updates and Maintenance

### Updating WebChess

The copy in `/opt/webchess` is not a git checkout, and the service cannot
write to it: update your own clone and install from it again.

```bash
cd ~/webchess        # your clone of the repository
git pull

# Stops the service, keeps .env and config/, replaces /opt/webchess,
# reinstalls the systemd unit and starts the service again
sudo ./deployment/install.sh
sudo systemctl status webchess
```

Docker installs: `git pull`, then `sudo ./deployment/install.sh --docker`
rebuilds the image and restarts the container.

If you installed by hand rather than with `install.sh`, repeat the
installation steps from the new checkout, including copying
`deployment/webchess.service` to `/etc/systemd/system/` (then
`sudo systemctl daemon-reload`): releases change the service unit as well
as the code.

**nginx is not part of the update.** When a release changes the nginx
template, `install.sh` lists the enabled sites still using an older one.
Refresh a site by re-running the nginx setup with the options you used the
first time (answer `y` to overwrite it; certbot reinstalls your existing
certificate):

```bash
sudo /opt/webchess/deployment/setup-nginx.sh -d yourdomain.com -e you@yourdomain.com
```

If you wrote the nginx config by hand, merge in the changes from
`deployment/nginx.conf` instead.

Servers installed before the security fixes of late November 2026 need
both steps: those fixes put the app in a systemd sandbox and added per-IP
connection limits and HTTPS to the nginx config.

### Monitoring Resource Usage

```bash
# View system resource usage
top -p $(pgrep -f "node.*webchess")

# Monitor service resource usage
sudo systemctl show webchess --property=MainPID
sudo cat /proc/$(sudo systemctl show webchess --property=MainPID --value)/status
```