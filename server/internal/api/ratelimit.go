package api

import (
	"net"
	"sync"
	"time"
)

// rateLimiter counts requests per key in fixed windows (in memory: limits
// reset on restart, which is fine for a single small server).
type rateLimiter struct {
	mu      sync.Mutex
	windows map[string]*window
	calls   int
}

type window struct {
	start time.Time
	n     int
	span  time.Duration
}

func newRateLimiter() *rateLimiter {
	return &rateLimiter{windows: make(map[string]*window)}
}

// allow counts one request for key and reports whether it is within limit
// requests per span.
func (l *rateLimiter) allow(now time.Time, key string, limit int, span time.Duration) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.calls++
	if l.calls%1024 == 0 {
		for k, w := range l.windows {
			if now.Sub(w.start) >= w.span {
				delete(l.windows, k)
			}
		}
	}
	w := l.windows[key]
	if w == nil || now.Sub(w.start) >= span {
		w = &window{start: now, span: span}
		l.windows[key] = w
	}
	w.n++
	return w.n <= limit
}

// Limits from docs/clowder/server-design.md 8.3.
const (
	loginPerUserIP   = 5  // per minute, per username and IP
	loginPerIP       = 30 // per minute, per IP
	acceptPerIPHour  = 10 // invite acceptances per hour, per IP
	registerPerIPHrs = 10 // registrations per hour, per IP
	ownKeyPerHour    = 30 // PUT members/me/key per hour, per member (R2-19)
	rekeysPerDay     = 3  // POST /v1/account/keys per day, per account (R2-18)
)

// room reports whether one more request for key fits in limit per span,
// without counting it (counted with allow once it has been done).
func (l *rateLimiter) room(now time.Time, key string, limit int, span time.Duration) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	w := l.windows[key]
	return w == nil || now.Sub(w.start) >= span || w.n < limit
}

// allowAll checks the limits in order and stops at the first refusal, so a
// refused request adds no further windows (H2).
func (s *Server) allowAll(checks ...limitCheck) bool {
	now := s.now()
	for _, c := range checks {
		if !s.limiter.allow(now, c.key, c.limit, c.span) {
			return false
		}
	}
	return true
}

type limitCheck struct {
	key   string
	limit int
	span  time.Duration
}

// size reports the number of windows and the total key length (tests).
func (l *rateLimiter) size() (windows, keyBytes int) {
	l.mu.Lock()
	defer l.mu.Unlock()
	for k := range l.windows {
		keyBytes += len(k)
	}
	return len(l.windows), keyBytes
}

// limitIP is the client part of a limiter key (L11): an IPv4 address as is,
// an IPv6 address by its /64 — one customer usually holds a whole /64 and
// could otherwise take a fresh address for every attempt. The journal keeps
// the full address.
func limitIP(ip string) string {
	parsed := net.ParseIP(ip)
	if parsed == nil {
		return ip
	}
	if v4 := parsed.To4(); v4 != nil {
		return v4.String()
	}
	return parsed.Mask(net.CIDRMask(64, 128)).String() + "/64"
}
