#!/bin/bash

# WebChess System Installation Script
# Run as root or with sudo privileges

set -e

WEBCHESS_USER="webchess"
WEBCHESS_HOME="/opt/webchess"
# Set by backup_config to a fresh private directory (mktemp: mode 0700,
# unpredictable name, so no other local user can pre-create or read it;
# under /var/tmp so it survives a reboot if the install is interrupted)
CONFIG_BACKUP_DIR=""
CURRENT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_ROOT="$(dirname "$CURRENT_DIR")"

# Source color and formatting functions
source "$CURRENT_DIR/colors.sh"

print_header "WebChess Installation"

# Check if running as root
if [[ $EUID -ne 0 ]]; then
   print_error "This script must be run as root or with sudo"
   exit 1
fi

# Parse arguments
USE_DOCKER=false
for arg in "$@"; do
    if [[ "$arg" == "--docker" ]]; then
        USE_DOCKER=true
    fi
done

if [[ "$USE_DOCKER" == true ]]; then
    print_step "Installing WebChess using Docker..."
    
    # Check if docker and docker-compose/docker compose are available
    if command -v docker-compose &>/dev/null; then
        DOCKER_COMPOSE_CMD="docker-compose"
    elif docker compose version &>/dev/null; then
        DOCKER_COMPOSE_CMD="docker compose"
    else
        print_error "docker-compose or 'docker compose' plugin not found."
        print_info "Please install Docker and Docker-Compose before running with --docker."
        exit 1
    fi

    # The production service sits behind a compose profile; a plain
    # "up" would start the development service (npm run dev, source
    # bind-mounted, dev dependencies) instead.
    print_step "Building and starting the production container..."
    cd "$PROJECT_ROOT"
    $DOCKER_COMPOSE_CMD --profile production up -d --build webchess-production
    
    print_success "WebChess is now running in Docker!"
    print_info "Access it at: http://localhost:3000"
    print_info "Use '$DOCKER_COMPOSE_CMD logs -f' to view logs."
    exit 0
fi

# Function to backup configuration files
backup_config() {
    if [[ -d "$WEBCHESS_HOME" ]]; then
        print_step "Backing up existing configuration..."
        CONFIG_BACKUP_DIR="$(mktemp -d /var/tmp/webchess-config.XXXXXXXX)"
        # If the install fails from here on, say where the backup is
        trap 'print_error "Installation failed. Your previous configuration is kept in $CONFIG_BACKUP_DIR"' ERR
        
        # Backup potential config files
        if [[ -f "$WEBCHESS_HOME/.env" ]]; then
            cp "$WEBCHESS_HOME/.env" "$CONFIG_BACKUP_DIR/"
            print_success "Backed up .env file"
        fi
        
        if [[ -f "$WEBCHESS_HOME/config.json" ]]; then
            cp "$WEBCHESS_HOME/config.json" "$CONFIG_BACKUP_DIR/"
            print_success "Backed up config.json file"
        fi
        
        # Backup any custom nginx configs
        if [[ -d "$WEBCHESS_HOME/config" ]]; then
            cp -r "$WEBCHESS_HOME/config" "$CONFIG_BACKUP_DIR/"
            print_success "Backed up config directory"
        fi
    fi
}

# Function to restore configuration files
restore_config() {
    if [[ -n "$CONFIG_BACKUP_DIR" && -d "$CONFIG_BACKUP_DIR" ]]; then
        print_step "Restoring configuration files..."
        
        if [[ -f "$CONFIG_BACKUP_DIR/.env" ]]; then
            cp "$CONFIG_BACKUP_DIR/.env" "$WEBCHESS_HOME/"
            chown "root:$WEBCHESS_USER" "$WEBCHESS_HOME/.env"
            chmod 640 "$WEBCHESS_HOME/.env"
            print_success "Restored .env file"
        fi
        
        if [[ -f "$CONFIG_BACKUP_DIR/config.json" ]]; then
            cp "$CONFIG_BACKUP_DIR/config.json" "$WEBCHESS_HOME/"
            chown "root:$WEBCHESS_USER" "$WEBCHESS_HOME/config.json"
            chmod 640 "$WEBCHESS_HOME/config.json"
            print_success "Restored config.json file"
        fi
        
        if [[ -d "$CONFIG_BACKUP_DIR/config" ]]; then
            cp -r "$CONFIG_BACKUP_DIR/config" "$WEBCHESS_HOME/"
            chown -R "root:$WEBCHESS_USER" "$WEBCHESS_HOME/config"
            chmod -R u=rwX,g=rX,o= "$WEBCHESS_HOME/config"
            print_success "Restored config directory"
        fi
        
        # Clean up backup
        rm -rf "$CONFIG_BACKUP_DIR"
        trap - ERR
    fi
}

# Handle existing installation
if [[ -d "$WEBCHESS_HOME" ]]; then
    print_warning "Existing WebChess installation detected"
    
    # Stop service if running
    if systemctl is-active --quiet webchess 2>/dev/null; then
        print_step "Stopping WebChess service..."
        systemctl stop webchess
    fi
    
    # Backup configuration
    backup_config
    
    # Remove old installation (but keep user)
    print_step "Removing old installation..."
    rm -rf "$WEBCHESS_HOME"
fi

# Create system user
print_step "Creating system user: $WEBCHESS_USER"
if ! id "$WEBCHESS_USER" &>/dev/null; then
    useradd --system --shell /bin/false --home "$WEBCHESS_HOME" "$WEBCHESS_USER"
    print_success "User $WEBCHESS_USER created"
else
    print_info "User $WEBCHESS_USER already exists"
fi

# Create application directory. The code is owned by root and only readable
# by the service: if the service user could modify it, code execution in the
# app could plant a payload in deployment/*.sh (which admins run as root) or
# in public/ (served to every player).
print_step "Setting up application directory: $WEBCHESS_HOME"
mkdir -p "$WEBCHESS_HOME"

# Copy application files
print_step "Copying application files..."
cp -r "$PROJECT_ROOT"/* "$WEBCHESS_HOME"/

# Install Node.js dependencies from the lockfile. As root, so the tree is
# root-owned too, with install scripts disabled so no dependency code runs
# as root (the production dependencies need none).
print_step "Installing Node.js dependencies..."
cd "$WEBCHESS_HOME"
npm ci --omit=dev --ignore-scripts

chown -R root:root "$WEBCHESS_HOME"
chmod -R u=rwX,go=rX "$WEBCHESS_HOME"

# Restore configuration files (root-owned, readable by the service group)
restore_config

# Install systemd service
print_step "Installing systemd service..."
cp "$WEBCHESS_HOME/deployment/webchess.service" /etc/systemd/system/
systemctl daemon-reload

# Enable and start service
print_step "Enabling and starting WebChess service..."
systemctl enable webchess
systemctl start webchess

# Check service status
print_step "Checking service status..."
sleep 2
if systemctl is-active --quiet webchess; then
    print_success "WebChess service is running successfully"
    print_success "Service will start automatically on boot"
else
    print_error "WebChess service failed to start"
    print_error "Check logs with: journalctl -u webchess -f"
    exit 1
fi

print_completion_box "Installation Complete!"

echo "${BOLD}${YELLOW}Service Management Commands:${RESET}"
echo "  ${CYAN}Start:${RESET}   ${WHITE}systemctl start webchess${RESET}"
echo "  ${CYAN}Stop:${RESET}    ${WHITE}systemctl stop webchess${RESET}"
echo "  ${CYAN}Restart:${RESET} ${WHITE}systemctl restart webchess${RESET}"
echo "  ${CYAN}Status:${RESET}  ${WHITE}systemctl status webchess${RESET}"
echo "  ${CYAN}Logs:${RESET}    ${WHITE}journalctl -u webchess -f${RESET}"
echo ""

echo "${BOLD}${YELLOW}Configuration:${RESET}"
echo "  ${CYAN}Location:${RESET} ${WHITE}$WEBCHESS_HOME${RESET}"
echo "  ${CYAN}Service:${RESET}  ${WHITE}/etc/systemd/system/webchess.service${RESET}"
echo "  ${CYAN}User:${RESET}     ${WHITE}$WEBCHESS_USER${RESET}"
echo ""

echo "${BOLD}${MAGENTA}🎯 WebChess is now accessible at: ${WHITE}http://localhost:3000${RESET}"
echo ""

echo "${BOLD}${YELLOW}🌐 To set up nginx reverse proxy:${RESET}"
echo "${BOLD}1.${RESET} Install nginx: ${WHITE}apt install nginx${RESET}"
echo "${BOLD}2.${RESET} Use automated setup (includes HTTPS): ${WHITE}sudo $WEBCHESS_HOME/deployment/setup-nginx.sh -d yourdomain.com -e you@yourdomain.com${RESET}"
echo ""
echo "${BOLD}   Or manual setup:${RESET}"
echo "   ${CYAN}•${RESET} Copy config: ${WHITE}cp $WEBCHESS_HOME/deployment/nginx.conf /etc/nginx/sites-available/webchess${RESET}"
echo "   ${CYAN}•${RESET} Enable site: ${WHITE}ln -s /etc/nginx/sites-available/webchess /etc/nginx/sites-enabled/${RESET}"
echo "   ${CYAN}•${RESET} Test config: ${WHITE}nginx -t${RESET}"
echo "   ${CYAN}•${RESET} Restart nginx: ${WHITE}systemctl restart nginx${RESET}"
echo "   ${CYAN}•${RESET} Enable HTTPS: ${WHITE}certbot --nginx -d chess.yourdomain.com --redirect --hsts${RESET}"
echo ""

# Releases can change the nginx config too, which this script does not
# manage. Point out enabled WebChess sites (those proxying to the app) built
# from an older template: each template carries "webchess-nginx-template: N".
template_version() {
    sed -n 's/^# webchess-nginx-template: \([0-9][0-9]*\)$/\1/p' "$1" | head -n 1
}
NGINX_TEMPLATE_VERSION="$(template_version "$WEBCHESS_HOME/deployment/nginx-subdomain.conf")"
OUTDATED_SITES=()
if [[ -n "$NGINX_TEMPLATE_VERSION" && -d /etc/nginx/sites-enabled ]]; then
    for site in /etc/nginx/sites-enabled/*; do
        [[ -f "$site" ]] || continue
        grep -q 'proxy_pass http://127\.0\.0\.1:3000' "$site" || continue
        site_version="$(template_version "$site")"
        if (( ${site_version:-1} < NGINX_TEMPLATE_VERSION )); then
            OUTDATED_SITES+=("$(readlink -f "$site")")
        fi
    done
fi
if [[ ${#OUTDATED_SITES[@]} -gt 0 ]]; then
    print_warning "nginx is still using an older WebChess config, which this script does not update:"
    for site in "${OUTDATED_SITES[@]}"; do
        echo "   ${WHITE}${site}${RESET}"
    done
    echo "   It lacks fixes from this release (such as per-IP connection limits and HTTPS)."
    echo "   Refresh it by re-running the nginx setup with the options you used before:"
    echo "   ${WHITE}sudo $WEBCHESS_HOME/deployment/setup-nginx.sh -d yourdomain.com [-s subdomain] [-n name] -e you@yourdomain.com${RESET}"
    echo "   (certbot reinstalls your existing certificate), or merge in the changes from"
    echo "   ${WHITE}$WEBCHESS_HOME/deployment/nginx.conf${RESET} by hand."
    echo ""
fi

echo "${BOLD}${BLUE}💡 To upgrade WebChess in the future, simply run this script again.${RESET}"
echo "${BOLD}${BLUE}   Your configuration files will be preserved automatically.${RESET}"
echo ""