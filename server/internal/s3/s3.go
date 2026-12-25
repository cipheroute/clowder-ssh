package s3

import (
	"bytes"
	"context"
	"crypto/md5"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/xml"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"sort"
	"strconv"
	"strings"
	"time"
)

// Client talks to one bucket. Requests are path-style
// (https://endpoint/bucket/key): B2, MinIO and regional AWS endpoints all
// take them, and bucket names with dots keep a valid TLS certificate.
type Client struct {
	cfg  Config
	s    signer
	http *http.Client
	now  func() time.Time

	// Snapshots above multipartAbove go up in parts of partSize: one PUT
	// may carry at most 5 GB, and a failed part is retried alone.
	multipartAbove, partSize int64
	retries                  int
	backoff                  func(attempt int) time.Duration
}

// New checks cfg and makes a client.
func New(cfg Config) (*Client, error) {
	if err := cfg.validate(); err != nil {
		return nil, err
	}
	return &Client{
		cfg: cfg,
		s:   signer{keyID: cfg.AccessKeyID, secret: cfg.SecretAccessKey, region: cfg.Region},
		http: &http.Client{Transport: &http.Transport{
			Proxy:                 http.ProxyFromEnvironment,
			DialContext:           (&net.Dialer{Timeout: 30 * time.Second, KeepAlive: 30 * time.Second}).DialContext,
			TLSHandshakeTimeout:   30 * time.Second,
			ResponseHeaderTimeout: 5 * time.Minute,
			MaxIdleConns:          4,
			IdleConnTimeout:       90 * time.Second,
		}},
		now:            time.Now,
		multipartAbove: 128 << 20,
		partSize:       64 << 20,
		retries:        3,
		backoff:        func(attempt int) time.Duration { return time.Duration(1<<attempt) * time.Second },
	}, nil
}

// Config returns the client's settings.
func (c *Client) Config() Config { return c.cfg }

// Key is the object name for a local backup file name.
func (c *Client) Key(name string) string { return c.cfg.Prefix + name }

// ObjectURL is the plain URL of an object (what an anonymous reader would
// fetch: a private bucket must refuse it).
func (c *Client) ObjectURL(key string) string { return c.objectURL(key, nil).String() }

type param struct{ k, v string }

func (c *Client) objectURL(key string, query []param) *url.URL {
	u, _ := url.Parse(c.cfg.Endpoint)
	raw := "/" + uriEncode(c.cfg.Bucket, false)
	path := "/" + c.cfg.Bucket
	if key != "" {
		raw += "/" + uriEncode(key, true)
		path += "/" + key
	}
	u.Path, u.RawPath = path, raw
	if len(query) > 0 {
		parts := make([]string, len(query))
		for i, p := range query {
			parts[i] = uriEncode(p.k, false) + "=" + uriEncode(p.v, false)
		}
		sort.Strings(parts)
		u.RawQuery = strings.Join(parts, "&")
	}
	return u
}

// Error is an S3 error response.
type Error struct {
	Status  int
	Code    string
	Message string
	Op      string
}

func (e *Error) Error() string {
	msg := e.Message
	if msg == "" {
		msg = http.StatusText(e.Status)
	}
	return fmt.Sprintf("S3 %s: %d %s: %s", e.Op, e.Status, e.Code, msg)
}

func parseError(op string, status int, body []byte) error {
	var x struct {
		Code    string `xml:"Code"`
		Message string `xml:"Message"`
	}
	xml.Unmarshal(body, &x)
	return &Error{Status: status, Code: x.Code, Message: x.Message, Op: op}
}

// retryable: the request may succeed if sent again (an answer of the
// storage says so; a network error or a timed-out attempt always may).
func retryable(err error) bool {
	var e *Error
	if errors.As(err, &e) {
		return e.Status >= 500 || e.Status == http.StatusTooManyRequests || e.Code == "RequestTimeout"
	}
	return true
}

type response struct {
	header http.Header
	body   []byte
	length int64
}

// request is one S3 call. The body is bytes [off, off+size) of src, read
// afresh on each attempt (a new reader each time: the transport may still
// be sending the old one when an early error answer comes) and signed by
// its SHA-256.
type request struct {
	op, method, key string
	query           []param
	src             io.ReaderAt
	off, size       int64
	sha256hex       string
	md5b64          string
	timeout         time.Duration
}

const maxResponse = 4 << 20

// do sends r, retrying network errors, 5xx and 429 with a fresh signature,
// and returns a 2xx answer (its body read up to maxResponse).
func (c *Client) do(ctx context.Context, r request) (response, error) {
	if r.sha256hex == "" {
		r.sha256hex = emptySHA256
	}
	if r.timeout == 0 {
		r.timeout = 2 * time.Minute
	}
	var last error
	for attempt := 0; attempt <= c.retries; attempt++ {
		if attempt > 0 {
			select {
			case <-ctx.Done():
				return response{}, ctx.Err()
			case <-time.After(c.backoff(attempt)):
			}
		}
		res, err := c.once(ctx, r)
		if err == nil {
			return res, nil
		}
		last = err
		if ctx.Err() != nil || !retryable(err) {
			break
		}
	}
	return response{}, last
}

const emptySHA256 = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"

func (c *Client) once(ctx context.Context, r request) (response, error) {
	ctx, cancel := context.WithTimeout(ctx, r.timeout)
	defer cancel()
	var body io.Reader = http.NoBody
	if r.src != nil && r.size > 0 {
		// Not the *os.File itself: the transport would close it.
		body = io.NewSectionReader(r.src, r.off, r.size)
	}
	req, err := http.NewRequestWithContext(ctx, r.method, c.objectURL(r.key, r.query).String(), body)
	if err != nil {
		return response{}, err
	}
	req.ContentLength = r.size
	if r.md5b64 != "" {
		req.Header.Set("Content-MD5", r.md5b64)
	}
	c.s.sign(req, r.sha256hex, c.now())
	res, err := c.http.Do(req)
	if err != nil {
		return response{}, fmt.Errorf("S3 %s: %w", r.op, err)
	}
	defer res.Body.Close()
	data, err := io.ReadAll(io.LimitReader(res.Body, maxResponse))
	if err != nil {
		return response{}, fmt.Errorf("S3 %s: %w", r.op, err)
	}
	if res.StatusCode/100 != 2 {
		return response{}, parseError(r.op, res.StatusCode, data)
	}
	return response{header: res.Header, body: data, length: res.ContentLength}, nil
}

// hashes of a part of a file: hex SHA-256 (signed) and MD5 (Content-MD5,
// checked by the storage; also the ETag of a single-part object).
func hashes(r io.ReaderAt, off, n int64) (sha string, md5sum []byte, err error) {
	h, m := sha256.New(), md5.New()
	if _, err := io.Copy(io.MultiWriter(h, m), io.NewSectionReader(r, off, n)); err != nil {
		return "", nil, err
	}
	return hex.EncodeToString(h.Sum(nil)), m.Sum(nil), nil
}

// partTimeout: a slow link still gets through a part (≥ 64 KiB/s).
func partTimeout(n int64) time.Duration { return 5*time.Minute + time.Duration(n/(64<<10))*time.Second }

// Uploaded describes a finished upload.
type Uploaded struct {
	Key   string
	Bytes int64
	Parts int
}

// PutBytes uploads a small object (the s3-check probe).
func (c *Client) PutBytes(ctx context.Context, key string, data []byte) error {
	sha := sha256.Sum256(data)
	sum := md5.Sum(data)
	_, err := c.do(ctx, request{op: "PutObject " + key, method: http.MethodPut, key: key,
		src: bytes.NewReader(data), size: int64(len(data)), sha256hex: hex.EncodeToString(sha[:]),
		md5b64: base64.StdEncoding.EncodeToString(sum[:])})
	return err
}

// PutFile uploads the file at path as key.
func (c *Client) PutFile(ctx context.Context, key, path string) (Uploaded, error) {
	f, err := os.Open(path)
	if err != nil {
		return Uploaded{}, err
	}
	defer f.Close()
	fi, err := f.Stat()
	if err != nil {
		return Uploaded{}, err
	}
	size := fi.Size()
	if size > c.multipartAbove {
		return c.putMultipart(ctx, key, f, size)
	}
	sha, sum, err := hashes(f, 0, size)
	if err != nil {
		return Uploaded{}, err
	}
	// Content-MD5 and the signed SHA-256 make the storage check the bytes;
	// the ETag is not compared (with SSE-KMS or SSE-C it is not an MD5).
	_, err = c.do(ctx, request{op: "PutObject " + key, method: http.MethodPut, key: key,
		src: f, size: size, sha256hex: sha,
		md5b64: base64.StdEncoding.EncodeToString(sum), timeout: partTimeout(size)})
	if err != nil {
		return Uploaded{}, err
	}
	return Uploaded{Key: key, Bytes: size, Parts: 1}, nil
}

func (c *Client) putMultipart(ctx context.Context, key string, f *os.File, size int64) (up Uploaded, err error) {
	res, err := c.do(ctx, request{op: "CreateMultipartUpload " + key, method: http.MethodPost, key: key,
		query: []param{{"uploads", ""}}})
	if err != nil {
		return Uploaded{}, err
	}
	var init struct {
		UploadID string `xml:"UploadId"`
	}
	if err := xml.Unmarshal(res.body, &init); err != nil || init.UploadID == "" {
		return Uploaded{}, fmt.Errorf("S3 CreateMultipartUpload %s: no UploadId in %q", key, truncate(res.body))
	}
	defer func() {
		if err != nil {
			// Parts of an abandoned upload are stored (and billed) until aborted.
			actx, cancel := context.WithTimeout(context.WithoutCancel(ctx), time.Minute)
			defer cancel()
			c.do(actx, request{op: "AbortMultipartUpload " + key, method: http.MethodDelete, key: key,
				query: []param{{"uploadId", init.UploadID}}})
		}
	}()

	type part struct {
		Number int    `xml:"PartNumber"`
		ETag   string `xml:"ETag"`
	}
	var parts []part
	for off, n := int64(0), 1; off < size; off, n = off+c.partSize, n+1 {
		length := min(c.partSize, size-off)
		sha, sum, err := hashes(f, off, length)
		if err != nil {
			return Uploaded{}, err
		}
		res, err := c.do(ctx, request{op: fmt.Sprintf("UploadPart %s #%d", key, n), method: http.MethodPut, key: key,
			query: []param{{"partNumber", strconv.Itoa(n)}, {"uploadId", init.UploadID}},
			src:   f, off: off, size: length, sha256hex: sha,
			md5b64: base64.StdEncoding.EncodeToString(sum), timeout: partTimeout(length)})
		if err != nil {
			return Uploaded{}, err
		}
		etag := res.header.Get("ETag")
		if etag == "" {
			return Uploaded{}, fmt.Errorf("S3 UploadPart %s #%d: no ETag", key, n)
		}
		parts = append(parts, part{Number: n, ETag: etag})
	}

	var doc bytes.Buffer
	doc.WriteString("<CompleteMultipartUpload>")
	for _, p := range parts {
		fmt.Fprintf(&doc, "<Part><PartNumber>%d</PartNumber><ETag>", p.Number)
		xml.EscapeText(&doc, []byte(p.ETag))
		doc.WriteString("</ETag></Part>")
	}
	doc.WriteString("</CompleteMultipartUpload>")
	payload := doc.Bytes()
	sha := sha256.Sum256(payload)
	sum := md5.Sum(payload)
	res, err = c.do(ctx, request{op: "CompleteMultipartUpload " + key, method: http.MethodPost, key: key,
		query: []param{{"uploadId", init.UploadID}}, src: bytes.NewReader(payload), size: int64(len(payload)),
		sha256hex: hex.EncodeToString(sha[:]), md5b64: base64.StdEncoding.EncodeToString(sum[:]), timeout: 10 * time.Minute})
	if err != nil {
		return Uploaded{}, err
	}
	// S3 may answer 200 and put the error in the body.
	var root struct{ XMLName xml.Name }
	if err := xml.Unmarshal(res.body, &root); err != nil || root.XMLName.Local != "CompleteMultipartUploadResult" {
		if root.XMLName.Local == "Error" {
			return Uploaded{}, parseError("CompleteMultipartUpload "+key, http.StatusOK, res.body)
		}
		return Uploaded{}, fmt.Errorf("S3 CompleteMultipartUpload %s: unexpected answer %q", key, truncate(res.body))
	}
	return Uploaded{Key: key, Bytes: size, Parts: len(parts)}, nil
}

func truncate(b []byte) string {
	if len(b) > 200 {
		return string(b[:200]) + "…"
	}
	return string(b)
}

// Object is one listed object.
type Object struct {
	Key          string
	Size         int64
	LastModified time.Time
}

// List returns the objects whose names start with prefix.
func (c *Client) List(ctx context.Context, prefix string) ([]Object, error) {
	var out []Object
	token := ""
	for page := 0; page < 10000; page++ {
		q := []param{{"list-type", "2"}, {"prefix", prefix}}
		if token != "" {
			q = append(q, param{"continuation-token", token})
		}
		res, err := c.do(ctx, request{op: "ListObjectsV2 " + prefix, method: http.MethodGet, query: q})
		if err != nil {
			return nil, err
		}
		var list struct {
			Contents []struct {
				Key          string    `xml:"Key"`
				Size         int64     `xml:"Size"`
				LastModified time.Time `xml:"LastModified"`
			} `xml:"Contents"`
			IsTruncated           bool   `xml:"IsTruncated"`
			NextContinuationToken string `xml:"NextContinuationToken"`
		}
		if err := xml.Unmarshal(res.body, &list); err != nil {
			return nil, fmt.Errorf("S3 ListObjectsV2: %w", err)
		}
		for _, o := range list.Contents {
			out = append(out, Object{Key: o.Key, Size: o.Size, LastModified: o.LastModified})
		}
		if !list.IsTruncated || list.NextContinuationToken == "" {
			return out, nil
		}
		token = list.NextContinuationToken
	}
	return nil, errors.New("S3 ListObjectsV2: too many pages")
}

// Delete removes an object (on B2, which keeps versions, it hides it; the
// bucket's lifecycle rules then remove the hidden version).
func (c *Client) Delete(ctx context.Context, key string) error {
	_, err := c.do(ctx, request{op: "DeleteObject " + key, method: http.MethodDelete, key: key})
	return err
}

// Head returns the size of an object.
func (c *Client) Head(ctx context.Context, key string) (int64, error) {
	res, err := c.do(ctx, request{op: "HeadObject " + key, method: http.MethodHead, key: key})
	if err != nil {
		return 0, err
	}
	return res.length, nil
}
