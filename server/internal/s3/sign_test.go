package s3

import (
	"net/http"
	"strings"
	"testing"
	"time"
)

// The four examples of the AWS page "Signature Calculations for the
// Authorization Header: Transferring Payload in a Single Chunk (AWS
// Signature Version 4)" (docs.aws.amazon.com/AmazonS3/latest/developerguide/
// sig-v4-header-based-auth.html). The keys are AWS's published example
// values, not secrets.
const (
	katKeyID  = "AKIAIOSFODNN7EXAMPLE"
	katSecret = "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY"
	emptyHash = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
)

var katTime = time.Date(2013, 5, 24, 0, 0, 0, 0, time.UTC)

func katRequest(t *testing.T, method, rawURL string, headers map[string]string) *http.Request {
	t.Helper()
	req, err := http.NewRequest(method, rawURL, nil)
	if err != nil {
		t.Fatal(err)
	}
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	return req
}

func TestSignatureV4KnownAnswers(t *testing.T) {
	s := signer{keyID: katKeyID, secret: katSecret, region: "us-east-1"}
	cases := []struct {
		name, method, url string
		headers           map[string]string
		payload           string
		signed, signature string
	}{
		{"GET Object", "GET", "https://examplebucket.s3.amazonaws.com/test.txt",
			map[string]string{"Range": "bytes=0-9"}, emptyHash,
			"host;range;x-amz-content-sha256;x-amz-date",
			"f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41"},
		{"PUT Object", "PUT", "https://examplebucket.s3.amazonaws.com/" + uriEncode("test$file.text", true),
			map[string]string{"Date": "Fri, 24 May 2013 00:00:00 GMT", "x-amz-storage-class": "REDUCED_REDUNDANCY"},
			"44ce7dd67c959e0d3524ffac1771dfbba87d2b6b4b4e99e42034a8b803f8b072",
			"date;host;x-amz-content-sha256;x-amz-date;x-amz-storage-class",
			"98ad721746da40c64f1a55b78f14c238d841ea1380cd77a1b5971af0ece108bd"},
		{"GET Bucket Lifecycle", "GET", "https://examplebucket.s3.amazonaws.com/?lifecycle",
			nil, emptyHash, "host;x-amz-content-sha256;x-amz-date",
			"fea454ca298b7da1c68078a5d1bdbfbbe0d65c699e0f91ac7a200a0136783543"},
		// The query comes in the other order: it is sorted after encoding.
		{"List Objects", "GET", "https://examplebucket.s3.amazonaws.com/?prefix=J&max-keys=2",
			nil, emptyHash, "host;x-amz-content-sha256;x-amz-date",
			"34b48302e7b5fa45bde8084f4b7868a86f0a534bc59db6670ed5711ef69dc6f7"},
	}
	for _, c := range cases {
		req := katRequest(t, c.method, c.url, c.headers)
		s.sign(req, c.payload, katTime)
		auth := req.Header.Get("Authorization")
		want := "AWS4-HMAC-SHA256 Credential=" + katKeyID + "/20130524/us-east-1/s3/aws4_request,SignedHeaders=" +
			c.signed + ",Signature=" + c.signature
		if auth != want {
			t.Errorf("%s:\n got %s\nwant %s", c.name, auth, want)
		}
		if req.Header.Get("x-amz-date") != "20130524T000000Z" || req.Header.Get("x-amz-content-sha256") != c.payload {
			t.Errorf("%s: x-amz-date %q, x-amz-content-sha256 %q", c.name, req.Header.Get("x-amz-date"), req.Header.Get("x-amz-content-sha256"))
		}
	}
}

func TestURIEncode(t *testing.T) {
	for _, c := range []struct{ in, path, query string }{
		{"test$file.text", "test%24file.text", "test%24file.text"},
		{"a b+c=d&e:f@g", "a%20b%2Bc%3Dd%26e%3Af%40g", "a%20b%2Bc%3Dd%26e%3Af%40g"},
		{"clowder/clowder-20261017-033000.db", "clowder/clowder-20261017-033000.db", "clowder%2Fclowder-20261017-033000.db"},
		{"дата~._-", "%D0%B4%D0%B0%D1%82%D0%B0~._-", "%D0%B4%D0%B0%D1%82%D0%B0~._-"},
	} {
		if got := uriEncode(c.in, true); got != c.path {
			t.Errorf("path %q: %q, want %q", c.in, got, c.path)
		}
		if got := uriEncode(c.in, false); got != c.query {
			t.Errorf("query %q: %q, want %q", c.in, got, c.query)
		}
	}
}

// The wire request is what was signed: a key with characters Go's own
// escaping would treat differently goes out byte for byte as canonicalized.
func TestRequestPathIsCanonicalPath(t *testing.T) {
	c := &Client{cfg: Config{Endpoint: "https://s3.eu-central-003.backblazeb2.com", Bucket: "team-backups", Region: "eu-central-003"}}
	u := c.objectURL("clowder/a b+c$d=дата.db", nil)
	if !strings.HasSuffix(u.String(), "/team-backups/clowder/a%20b%2Bc%24d%3D%D0%B4%D0%B0%D1%82%D0%B0.db") {
		t.Fatalf("URL %s", u)
	}
	if u.EscapedPath() != "/team-backups/clowder/a%20b%2Bc%24d%3D%D0%B4%D0%B0%D1%82%D0%B0.db" {
		t.Fatalf("EscapedPath %s", u.EscapedPath())
	}
}
