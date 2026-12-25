package api

import (
	"net/http"
	"time"
)

// Big request bodies (batch, rotate): rights are checked before the body is
// read (M3), at most Config.MaxBigBodies bodies over 1 MiB are read at once
// and at most one per account (R2-13), and such a body may take up to
// bigBodyReadTime to arrive (L10); its answer may be written for a minute
// more (R2-14).

const (
	smallBody       = 1 << 20
	bigBodyReadTime = 15 * time.Minute
)

var errBusy = newError(http.StatusServiceUnavailable, "busy", "the server is reading another large request; retry shortly")

// admitBody reserves a slot for a big body and extends the read and write
// deadlines. It returns a release function, or nil after writing 503.
func (s *Server) admitBody(w http.ResponseWriter, r *http.Request) func() {
	release := func() {}
	if r.ContentLength < 0 || r.ContentLength > smallBody {
		account := authFrom(r).AccountID
		s.bigMu.Lock()
		busy := s.bigAccounts[account]
		if !busy {
			select {
			case s.bigBody <- struct{}{}:
				s.bigAccounts[account] = true
			default:
				busy = true
			}
		}
		s.bigMu.Unlock()
		if busy {
			w.Header().Set("Retry-After", "5")
			writeError(w, errBusy)
			return nil
		}
		release = func() {
			s.bigMu.Lock()
			delete(s.bigAccounts, account)
			s.bigMu.Unlock()
			<-s.bigBody
		}
	}
	// net/http set the write deadline when the headers came in: without
	// moving it, a body that takes longer is stored and its answer lost.
	rc := http.NewResponseController(w)
	_ = rc.SetReadDeadline(time.Now().Add(bigBodyReadTime))
	_ = rc.SetWriteDeadline(time.Now().Add(bigBodyReadTime + time.Minute))
	return release
}
