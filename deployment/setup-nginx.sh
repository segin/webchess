#!/bin/bash

# WebChess Nginx Setup Script
# Configures nginx with a subdomain for WebChess

set -e

# Default values
SUBDOMAIN="chess"
DOMAIN=""
CONFIG_NAME="webchess"
EMAIL=""
ENABLE_TLS=1

# Source color and formatting functions
CURRENT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "$CURRENT_DIR/colors.sh"

print_usage() {
    echo "${BOLD}Usage:${RESET} $0 -d DOMAIN [-s SUBDOMAIN] [-n CONFIG_NAME] [-e EMAIL] [-k]"
    echo ""
    echo "${BOLD}Options:${RESET}"
    echo "  ${CYAN}-d DOMAIN${RESET}      Your domain name (required) - e.g., example.com"
    echo "  ${CYAN}-s SUBDOMAIN${RESET}   Subdomain for WebChess (default: chess) - e.g., chess.example.com"
    echo "  ${CYAN}-n CONFIG_NAME${RESET} Name for nginx config file (default: webchess)"
    echo "  ${CYAN}-e EMAIL${RESET}       Contact email for the Let's Encrypt certificate (recommended)"
    echo "  ${CYAN}-k${RESET}             Keep plain HTTP: skip the HTTPS certificate (not recommended;"
    echo "                 players' session tokens would travel unencrypted)"
    echo "  ${CYAN}-h${RESET}             Show this help message"
    echo ""
    echo "${BOLD}Examples:${RESET}"
    echo "  ${WHITE}$0 -d example.com -e admin@example.com${RESET}"
    echo "  ${WHITE}$0 -d example.com -s games${RESET}"
    echo "  ${WHITE}$0 -d mydomain.net -s chess -n my-chess-site${RESET}"
}

# Parse command line arguments
while getopts "d:s:n:e:kh" opt; do
    case $opt in
        d)
            DOMAIN="$OPTARG"
            ;;
        s)
            SUBDOMAIN="$OPTARG"
            ;;
        n)
            CONFIG_NAME="$OPTARG"
            ;;
        e)
            EMAIL="$OPTARG"
            ;;
        k)
            ENABLE_TLS=0
            ;;
        h)
            print_usage
            exit 0
            ;;
        \?)
            print_error "Invalid option: -$OPTARG"
            print_usage
            exit 1
            ;;
        :)
            print_error "Option -$OPTARG requires an argument."
            print_usage
            exit 1
            ;;
    esac
done

# Check if domain is provided
if [ -z "$DOMAIN" ]; then
    print_error "Domain is required."
    print_usage
    exit 1
fi

# Validate input before it reaches sed, nginx or the filesystem
if [[ ! "$DOMAIN" =~ ^([A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z]{2,63}$ ]]; then
    print_error "Invalid domain: $DOMAIN"
    exit 1
fi
if [[ ! "$SUBDOMAIN" =~ ^[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?$ ]]; then
    print_error "Invalid subdomain: $SUBDOMAIN"
    exit 1
fi
if [[ ! "$CONFIG_NAME" =~ ^[A-Za-z0-9][A-Za-z0-9._-]*$ ]]; then
    print_error "Invalid config name: $CONFIG_NAME (letters, digits, '.', '_' and '-' only)"
    exit 1
fi
if [[ -n "$EMAIL" && ! "$EMAIL" =~ ^[^@[:space:]]+@[^@[:space:]]+$ ]]; then
    print_error "Invalid email: $EMAIL"
    exit 1
fi

# Check if running as root
if [[ $EUID -ne 0 ]]; then
   print_error "This script must be run as root or with sudo"
   exit 1
fi

FULL_DOMAIN="${SUBDOMAIN}.${DOMAIN}"
SITES_AVAILABLE="/etc/nginx/sites-available"
SITES_ENABLED="/etc/nginx/sites-enabled"
CONFIG_FILE="${SITES_AVAILABLE}/${CONFIG_NAME}"

print_header "WebChess Nginx Setup"
echo "${BOLD}${YELLOW}Domain:${RESET} ${WHITE}${FULL_DOMAIN}${RESET}"
echo "${BOLD}${YELLOW}Config:${RESET} ${WHITE}${CONFIG_FILE}${RESET}"
echo ""

# Check if nginx is installed
if ! command -v nginx &> /dev/null; then
    print_warning "nginx is not installed. Installing..."
    apt update
    apt install -y nginx
fi

# Check if config already exists
if [ -f "$CONFIG_FILE" ]; then
    print_warning "Configuration file already exists: $CONFIG_FILE"
    read -p "${BOLD}Do you want to overwrite it? (y/N): ${RESET}" -n 1 -r
    echo
    if [[ ! $REPLY =~ ^[Yy]$ ]]; then
        print_info "Aborted."
        exit 1
    fi
fi

# Keep any existing config so a failed test can put it back
PREVIOUS_CONFIG=""
if [ -f "$CONFIG_FILE" ]; then
    PREVIOUS_CONFIG="$(mktemp)"
    cp -p "$CONFIG_FILE" "$PREVIOUS_CONFIG"
fi

# Create nginx configuration from template
print_step "Creating nginx configuration..."
cp /opt/webchess/deployment/nginx-subdomain.conf "$CONFIG_FILE"

# Replace placeholders in the configuration
sed -i "s/SUBDOMAIN\.DOMAIN\.COM/${FULL_DOMAIN}/g" "$CONFIG_FILE"

print_success "Configuration created: $CONFIG_FILE"

# Enable the site
print_step "Enabling site..."
CREATED_LINK=0
if [ -L "${SITES_ENABLED}/${CONFIG_NAME}" ]; then
    print_warning "Site already enabled"
else
    ln -s "$CONFIG_FILE" "${SITES_ENABLED}/"
    CREATED_LINK=1
    print_success "Site enabled"
fi

# Test nginx configuration. On failure undo our changes: an invalid config
# left enabled would make the next reload or reboot fail for every site.
print_step "Testing nginx configuration..."
if nginx -t; then
    print_success "nginx configuration is valid"
    [ -n "$PREVIOUS_CONFIG" ] && rm -f "$PREVIOUS_CONFIG"
else
    print_error "nginx configuration test failed; reverting the changes"
    if [ "$CREATED_LINK" -eq 1 ]; then
        rm -f "${SITES_ENABLED:?}/${CONFIG_NAME}"
    fi
    if [ -n "$PREVIOUS_CONFIG" ]; then
        mv "$PREVIOUS_CONFIG" "$CONFIG_FILE"
    else
        rm -f "$CONFIG_FILE"
    fi
    exit 1
fi

# Reload nginx
print_step "Reloading nginx..."
systemctl reload nginx
print_success "nginx reloaded"

# HTTPS: the session token is a player's only credential, so it must not
# travel over plain HTTP. certbot adds the 443 server block, an HTTP->HTTPS
# redirect and HSTS to the config created above.
CERTBOT_CMD=(certbot --nginx -d "$FULL_DOMAIN" --redirect --hsts --non-interactive --agree-tos)
if [ -n "$EMAIL" ]; then
    CERTBOT_CMD+=(-m "$EMAIL")
else
    CERTBOT_CMD+=(--register-unsafely-without-email)
fi

TLS_ENABLED=0
if [ "$ENABLE_TLS" -eq 1 ]; then
    print_step "Obtaining an HTTPS certificate from Let's Encrypt..."
    if ! command -v certbot &> /dev/null; then
        print_warning "certbot is not installed. Installing..."
        apt update
        apt install -y certbot python3-certbot-nginx
    fi
    if "${CERTBOT_CMD[@]}"; then
        TLS_ENABLED=1
        print_success "HTTPS enabled (HTTP redirects to HTTPS, HSTS on)"
    else
        print_warning "Could not obtain a certificate. Check that DNS for ${FULL_DOMAIN}"
        print_warning "points to this server and port 80 is reachable, then run:"
        echo "   ${WHITE}${CERTBOT_CMD[*]}${RESET}"
    fi
fi

print_completion_box "Setup Complete!"

if [ "$TLS_ENABLED" -eq 1 ]; then
    echo "${BOLD}${MAGENTA}🌐 WebChess is now accessible at: ${WHITE}https://${FULL_DOMAIN}${RESET}"
else
    echo "${BOLD}${MAGENTA}🌐 WebChess is now accessible at: ${WHITE}http://${FULL_DOMAIN}${RESET}"
    echo "${BOLD}${RED}⚠️  HTTPS is NOT enabled: session tokens travel unencrypted.${RESET}"
    echo "   Enable it with: ${WHITE}${CERTBOT_CMD[*]}${RESET}"
fi
echo ""

echo "${BOLD}${YELLOW}📋 Next steps:${RESET}"
echo "${BOLD}1.${RESET} Make sure your DNS points ${WHITE}${FULL_DOMAIN}${RESET} to this server"
echo "${BOLD}2.${RESET} Test the site: ${WHITE}curl -H 'Host: ${FULL_DOMAIN}' http://localhost${RESET}"
echo ""

echo "${BOLD}${YELLOW}📁 Configuration file location:${RESET}"
echo "  ${WHITE}${CONFIG_FILE}${RESET}"
echo ""

echo "${BOLD}${YELLOW}🗑️ To remove this configuration:${RESET}"
echo "  ${WHITE}rm ${SITES_ENABLED}/${CONFIG_NAME}${RESET}"
echo "  ${WHITE}rm ${CONFIG_FILE}${RESET}"
echo "  ${WHITE}systemctl reload nginx${RESET}"
echo ""