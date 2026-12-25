// Package s3 uploads backups to S3-compatible storage (Backblaze B2, AWS S3,
// MinIO; docs/clowder/server-design.md 8.3) with the standard library only:
// AWS Signature Version 4, path-style requests, signed payload hashes and
// Content-MD5, multipart uploads for large snapshots.
package s3

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"net/http"
	"net/url"
	"sort"
	"strings"
	"time"
)

const (
	amzDate     = "20060102T150405Z"
	algorithm   = "AWS4-HMAC-SHA256"
	serviceName = "s3"
)

// signer makes SigV4 Authorization headers.
type signer struct {
	keyID, secret, region string
}

// Headers that are never signed: they change in transit or are set by
// the transport (SigV4 docs: hop-by-hop headers).
var unsigned = map[string]bool{
	"authorization": true, "user-agent": true, "connection": true, "keep-alive": true,
	"transfer-encoding": true, "te": true, "trailer": true, "upgrade": true,
	"proxy-authorization": true, "proxy-authenticate": true, "expect": true, "accept-encoding": true,
}

// sign sets x-amz-date, x-amz-content-sha256 (payloadHash: hex SHA-256 of
// the body) and Authorization on req, signing host and every other header.
func (s signer) sign(req *http.Request, payloadHash string, t time.Time) {
	t = t.UTC()
	req.Header.Set("x-amz-date", t.Format(amzDate))
	req.Header.Set("x-amz-content-sha256", payloadHash)
	host := req.Host
	if host == "" {
		host = req.URL.Host
	}

	headers := map[string]string{"host": strings.TrimSpace(host)}
	for name, values := range req.Header {
		n := strings.ToLower(name)
		if unsigned[n] {
			continue
		}
		vs := make([]string, len(values))
		for i, v := range values {
			vs[i] = strings.Join(strings.Fields(v), " ")
		}
		headers[n] = strings.Join(vs, ",")
	}
	names := make([]string, 0, len(headers))
	for n := range headers {
		names = append(names, n)
	}
	sort.Strings(names)
	var canonHeaders strings.Builder
	for _, n := range names {
		canonHeaders.WriteString(n + ":" + headers[n] + "\n")
	}
	signedHeaders := strings.Join(names, ";")

	path := req.URL.EscapedPath()
	if path == "" {
		path = "/"
	}
	canonical := strings.Join([]string{
		req.Method, path, canonicalQuery(req.URL.RawQuery),
		canonHeaders.String(), signedHeaders, payloadHash,
	}, "\n")

	day := t.Format("20060102")
	scope := day + "/" + s.region + "/" + serviceName + "/aws4_request"
	sum := sha256.Sum256([]byte(canonical))
	toSign := algorithm + "\n" + t.Format(amzDate) + "\n" + scope + "\n" + hex.EncodeToString(sum[:])

	key := hmacSHA256([]byte("AWS4"+s.secret), day)
	key = hmacSHA256(key, s.region)
	key = hmacSHA256(key, serviceName)
	key = hmacSHA256(key, "aws4_request")
	sig := hex.EncodeToString(hmacSHA256(key, toSign))
	req.Header.Set("Authorization", algorithm+" Credential="+s.keyID+"/"+scope+
		",SignedHeaders="+signedHeaders+",Signature="+sig)
}

func hmacSHA256(key []byte, data string) []byte {
	m := hmac.New(sha256.New, key)
	m.Write([]byte(data))
	return m.Sum(nil)
}

// canonicalQuery: every name and value URI-encoded, sorted by name, then
// value; a name without a value gets "=" ("?uploads" → "uploads=").
func canonicalQuery(raw string) string {
	if raw == "" {
		return ""
	}
	var pairs []string
	for _, part := range strings.Split(raw, "&") {
		if part == "" {
			continue
		}
		k, v, _ := strings.Cut(part, "=")
		if dk, err := url.PathUnescape(k); err == nil {
			k = dk
		}
		if dv, err := url.PathUnescape(v); err == nil {
			v = dv
		}
		pairs = append(pairs, uriEncode(k, false)+"="+uriEncode(v, false))
	}
	sort.Strings(pairs)
	return strings.Join(pairs, "&")
}

// uriEncode is S3's UriEncode: everything but A-Z a-z 0-9 - . _ ~ becomes
// %XX (upper-case hex); "/" stays only in a path (keepSlash). Go's
// url.PathEscape and QueryEscape differ ($ + = & : @, space as "+").
func uriEncode(s string, keepSlash bool) string {
	const hexdigits = "0123456789ABCDEF"
	var b strings.Builder
	for i := 0; i < len(s); i++ {
		c := s[i]
		switch {
		case 'A' <= c && c <= 'Z', 'a' <= c && c <= 'z', '0' <= c && c <= '9', c == '-', c == '.', c == '_', c == '~':
			b.WriteByte(c)
		case c == '/' && keepSlash:
			b.WriteByte(c)
		default:
			b.WriteByte('%')
			b.WriteByte(hexdigits[c>>4])
			b.WriteByte(hexdigits[c&15])
		}
	}
	return b.String()
}
