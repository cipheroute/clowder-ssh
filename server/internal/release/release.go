// Package release checks Clowder server releases (docs/clowder/server-design.md
// 8.2): SHA256SUMS signed with the release key (Ed25519, pure, the raw
// 64-byte signature that "openssl pkeyutl -sign -rawin" makes) and the files
// listed in it. The private key never leaves the owner's computer
// (server/scripts/release.sh).
package release

import (
	"bytes"
	"crypto/ed25519"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"strings"
)

var (
	// ErrNoKey: this program was built without a release key.
	ErrNoKey = errors.New("в программе нет ключа релизов")
	// ErrBadSignature: SHA256SUMS is not signed by the release key.
	ErrBadSignature = errors.New("подпись SHA256SUMS неверна: файл изменён или подписан другим ключом")
	// ErrNotListed: the file has no single line in SHA256SUMS.
	ErrNotListed = errors.New("файла нет в SHA256SUMS")
	// ErrSumMismatch: the file differs from its line in SHA256SUMS.
	ErrSumMismatch = errors.New("SHA-256 файла не совпадает с SHA256SUMS")
)

// PublicKey returns the release key.
func PublicKey() (ed25519.PublicKey, error) {
	if publicKey == "" {
		return nil, ErrNoKey
	}
	der, err := base64.StdEncoding.DecodeString(publicKey)
	if err != nil {
		return nil, fmt.Errorf("ключ релизов: %w", err)
	}
	k, err := x509.ParsePKIXPublicKey(der)
	if err != nil {
		return nil, fmt.Errorf("ключ релизов: %w", err)
	}
	pub, ok := k.(ed25519.PublicKey)
	if !ok {
		return nil, errors.New("ключ релизов: не Ed25519")
	}
	return pub, nil
}

// PEM is the release key as a PEM block (what openssl -pubin reads).
func PEM() string {
	return "-----BEGIN PUBLIC KEY-----\n" + publicKey + "\n-----END PUBLIC KEY-----\n"
}

// Fingerprint is the hex SHA-256 of the key's DER form, the value install.sh
// and release.sh print; by hand: printf '%s' KEY | base64 -d | sha256sum.
// (Not an OpenSSH "SHA256:" fingerprint, which hashes another encoding.)
func Fingerprint() (string, error) {
	if _, err := PublicKey(); err != nil {
		return "", err
	}
	der, _ := base64.StdEncoding.DecodeString(publicKey)
	h := sha256.Sum256(der)
	return hex.EncodeToString(h[:]), nil
}

// VerifySums checks the signature of SHA256SUMS.
func VerifySums(sums, sig []byte) error {
	pub, err := PublicKey()
	if err != nil {
		return err
	}
	if len(sig) != ed25519.SignatureSize || !ed25519.Verify(pub, sums, sig) {
		return ErrBadSignature
	}
	return nil
}

// CheckFile checks data against the one line for name in sums
// ("<hex>  name" or "<hex> *name", as sha256sum writes).
func CheckFile(sums []byte, name string, data []byte) error {
	want := ""
	n := 0
	for _, line := range strings.Split(string(sums), "\n") {
		hexsum, rest, ok := strings.Cut(strings.TrimRight(line, "\r"), " ")
		if !ok || (rest != " "+name && rest != "*"+name) {
			continue
		}
		want, n = hexsum, n+1
	}
	if n != 1 {
		return fmt.Errorf("%w: %s", ErrNotListed, name)
	}
	got := sha256.Sum256(data)
	w, err := hex.DecodeString(want)
	if err != nil || !bytes.Equal(w, got[:]) {
		return fmt.Errorf("%w: %s", ErrSumMismatch, name)
	}
	return nil
}
