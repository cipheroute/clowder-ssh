// Package installtest runs server/install.sh in a sandbox (a temporary root
// with stubbed systemctl, runuser, id, dpkg, install and chown) against real
// clowder-server builds, to test update and rollback.
package installtest
