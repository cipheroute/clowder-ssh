//go:build !unix

package installtest

import "os/exec"

func detachTTY(*exec.Cmd) {}
