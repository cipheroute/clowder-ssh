//go:build unix

package installtest

import (
	"os/exec"
	"syscall"
)

// detachTTY runs the subprocess in its own session so openssl never opens the
// parent's /dev/tty when tests run inside a PTY.
func detachTTY(c *exec.Cmd) {
	c.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
}
