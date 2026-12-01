# WebChess Deployment Files

This directory contains configuration files and scripts for deploying WebChess as a system service.

## System Requirements

### Prerequisites
- **Node.js**: Version 22.19 or higher
- **npm**: Version 10.0.0 or higher (included with Node.js 22.19+)
- **Operating System**: Ubuntu 20.04+ / Debian 11+ / CentOS 8+ / RHEL 8+
- **Memory**: Minimum 512MB RAM (1GB+ recommended)
- **Storage**: 100MB for application + dependencies

### Node.js Installation
If Node.js 22.19+ is not installed, install it before proceeding:

```bash
# Ubuntu/Debian - Install Node.js 22.x
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt-get install -y nodejs

# Verify installation
node --version  # Should show v22.19.0 or higher
npm --version   # Should show 10.0.0 or higher
```

## Files Overview

### Core Files
- **`webchess.service`** - systemd service configuration
- **`install.sh`** - Automated installation script for system setup

### Nginx Configuration
- **`nginx-subdomain.conf`** - Template for subdomain-based nginx setup
- **`setup-nginx.sh`** - Automated nginx configuration script
- **`nginx.conf`** - Legacy config (kept for compatibility)

## Quick Setup

### 1. Install WebChess as System Service
```bash
sudo ./install.sh
```

### 2. Set Up Nginx Subdomain (Recommended)
```bash
# Basic setup - creates https://chess.yourdomain.com (certificate via certbot)
sudo ./setup-nginx.sh -d yourdomain.com -e you@yourdomain.com

# Custom subdomain - creates games.yourdomain.com  
sudo ./setup-nginx.sh -d yourdomain.com -s games

# Custom config name
sudo ./setup-nginx.sh -d yourdomain.com -s chess -n my-chess-site
```

## Nginx Setup Script Options

The `setup-nginx.sh` script supports these options:

| Option | Description | Example |
|--------|-------------|---------|
| `-d DOMAIN` | Your domain name (required) | `-d example.com` |
| `-s SUBDOMAIN` | Subdomain for WebChess (default: chess) | `-s games` |
| `-n CONFIG_NAME` | Nginx config file name (default: webchess) | `-n chess-game` |
| `-e EMAIL` | Contact email for the Let's Encrypt certificate (recommended) | `-e you@example.com` |
| `-k` | Keep plain HTTP: skip the certificate (not recommended) | |
| `-h` | Show help message | |

## Configuration Templates

### nginx-subdomain.conf
- **Purpose**: Template for subdomain-based nginx configuration
- **Placeholders**: `SUBDOMAIN.DOMAIN.COM` (replaced by setup script)
- **Features**:
  - WebSocket support for Socket.IO
  - Per-IP connection and handshake limits
  - Security headers
  - Gzip compression
  - HTTPS added by certbot (`setup-nginx.sh` runs it)
- **Version**: the `webchess-nginx-template: N` line; `install.sh` warns on
  upgrade about enabled sites built from an older template

### webchess.service
- **Purpose**: systemd service definition
- **User**: Runs as `webchess` system user
- **Security**: Hardened with various protection settings
- **Environment**: Production defaults (PORT=3000, HOST=127.0.0.1)

## Manual Configuration

### Systemd Service
```bash
# Copy service file
sudo cp webchess.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable webchess
sudo systemctl start webchess
```

### Nginx (Manual)
```bash
# Copy template
sudo cp nginx-subdomain.conf /etc/nginx/sites-available/webchess

# Edit placeholders
sudo sed -i 's/SUBDOMAIN\.DOMAIN\.COM/chess.yourdomain.com/g' /etc/nginx/sites-available/webchess

# Enable site
sudo ln -s /etc/nginx/sites-available/webchess /etc/nginx/sites-enabled/
sudo nginx -t
sudo systemctl reload nginx
```

## SSL Certificate Setup

`setup-nginx.sh` does this unless run with `-k`. After a manual nginx setup:

```bash
# Install certbot
sudo apt install certbot python3-certbot-nginx

# Get a certificate; certbot adds the HTTPS server block, the HTTP->HTTPS
# redirect and HSTS to the site config
sudo certbot --nginx -d chess.yourdomain.com --redirect --hsts
```

## Upgrading

Run `sudo ./install.sh` again from an updated checkout: it keeps `.env` and
`config/`, replaces `/opt/webchess` and reinstalls `webchess.service`. It
does not touch nginx; when it reports a site built from an older template,
re-run `setup-nginx.sh` with the options you used the first time. See
"Updating WebChess" in `docs/DEPLOYMENT.md`.

## Troubleshooting

### Common Issues

1. **Node.js version compatibility**: Ensure Node.js 22.19+ is installed
   - Check version: `node --version`
   - Update if needed: Follow Node.js installation instructions above
2. **Port conflicts**: Change PORT in systemd service environment
3. **Permission errors**: `/opt/webchess` should be owned by root and readable by all
   (`chown -R root:root /opt/webchess && chmod -R u=rwX,go=rX /opt/webchess`); the
   service writes nothing there, so don't give it to the `webchess` user
4. **Nginx conflicts**: Ensure subdomain doesn't conflict with existing sites
5. **DNS issues**: Verify subdomain DNS points to your server

### Useful Commands

```bash
# Check service status
sudo systemctl status webchess

# View service logs
sudo journalctl -u webchess -f

# Test nginx config
sudo nginx -t

# List enabled nginx sites
ls -la /etc/nginx/sites-enabled/

# Check if port is in use
sudo netstat -tlnp | grep :3000
```

## Directory Structure After Installation

```
/opt/webchess/           # Application directory
├── src/                 # Source code
├── public/              # Static files
├── deployment/          # These config files
└── node_modules/        # Dependencies

/etc/systemd/system/
└── webchess.service     # Service definition

/etc/nginx/sites-available/
└── webchess             # Nginx configuration

/etc/nginx/sites-enabled/
└── webchess -> ../sites-available/webchess
```

## Security Considerations

The deployment includes several security measures:

### systemd Service Security
- Runs as unprivileged `webchess` user
- No new privileges allowed
- Private temporary directory
- Protected system directories
- Home directory protection

### Nginx Security
- Security headers (XSS, CSRF, etc.)
- Sensitive file blocking
- Rate limiting ready (add if needed)
- SSL/TLS support

### Recommendations
- Use HTTPS in production
- Keep Node.js 22.19+ and dependencies updated
- Monitor logs regularly
- Use firewall (UFW) to limit access
- Consider fail2ban for additional protection
- Regularly update to latest Node.js 22.x LTS releases for security patches