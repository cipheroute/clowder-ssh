# clowder-server: tests and release binaries (static, no CGO).
VERSION ?= 0.1.0-dev
LDFLAGS := -s -w -X main.version=$(VERSION)
GOFLAGS := -trimpath

.PHONY: test dist clean

test:
	go vet ./...
	go test -race -count=1 ./...

dist:
	rm -rf dist && mkdir -p dist
	CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build $(GOFLAGS) -ldflags "$(LDFLAGS)" -o dist/clowder-server-linux-amd64 ./cmd/clowder-server
	CGO_ENABLED=0 GOOS=linux GOARCH=arm64 go build $(GOFLAGS) -ldflags "$(LDFLAGS)" -o dist/clowder-server-linux-arm64 ./cmd/clowder-server
	cp install.sh dist/install.sh
	printf 'version=%s\ncommit=%s\n' "$(VERSION)" "$$(git rev-parse HEAD 2>/dev/null || echo unknown)$$(git diff --quiet HEAD 2>/dev/null || echo -dirty)" > dist/RELEASE
	cd dist && (sha256sum clowder-server-linux-* install.sh RELEASE 2>/dev/null || shasum -a 256 clowder-server-linux-* install.sh RELEASE) > SHA256SUMS

clean:
	rm -rf dist
