//go:build testing

package agent

import (
	"strings"
	"testing"

	"github.com/stretchr/testify/require"
)

func TestRedactSecretsRemovesCredentials(t *testing.T) {
	for _, sample := range []struct{ line, secret string }{
		{`{"cookie":"sid=s3cr3tvalue; theme=dark","path":"/a"}`, `s3cr3tvalue`},
		{`{"set-cookie":["a=s3cr3tvalue","b=two"]}`, `s3cr3tvalue`},
		{`{"authorization":"Bearer s3cr3tvalue"}`, `s3cr3tvalue`},
		{`{\"authorization\":\"Basic s3cr3tvalue\"}`, `s3cr3tvalue`},
		{`Authorization: Digest username="bob", response="s3cr3tvalue"`, `s3cr3tvalue`},
		{`Set-Cookie: sid=s3cr3tvalue; Path=/`, `s3cr3tvalue`},
		{`connect redis://:s3cr3tvalue@cache:6379/0`, `s3cr3tvalue`},
		{`connect postgres://app:s3cr3t/value@db:5432/app`, `value`},
		{`dsn=app:s3cr3tvalue@tcp(db:3306)/shop`, `s3cr3tvalue`},
		{`JWT_SECRET=s3cr3tvalue`, `s3cr3tvalue`},
		{`DB_PASS=s3cr3tvalue`, `s3cr3tvalue`},
		{`{"password":"two words, s3cr3tvalue"}`, `s3cr3tvalue`},
		{`cloning with github_pat_11ABCDEFG0123456789_abcdefghij`, `11ABCDEFG`},
		{`using gho_abcdefghijklmnopqrstuvwxyz0123456789`, `abcdefghij`},
		{`slack xoxb-123456789012-abcdefghijkl`, `123456789012`},
		{`upload key sym_abcdefghijklmnopqrstuvwxyz`, `abcdefghij`},
		{`sub eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.c2lnbmF0dXJl`, `eyJzdWIi`},
		{`MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7VJTUt9Us8cKj`, `MIIEvQ`},
	} {
		redacted := redactSecrets(sample.line)
		require.NotContains(t, redacted, sample.secret, sample.line)
		require.Contains(t, redacted, "[REDACTED")
	}
}

func TestRedactSecretsKeepsOrdinaryLines(t *testing.T) {
	for _, line := range []string{
		`GET http://api.internal:8080/users?email=a@example.com 200 12ms`,
		`2026-12-14T10:00:00Z INFO 12 tests pass: 1234 assertions`,
		`digest sha256 9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08`,
		`tokens=1024 model warmup finished`,
		`connected to postgres://db.internal:5432/app as reader`,
		`user bob@example.com logged in from 10.0.0.8:51008`,
	} {
		require.Equal(t, line, redactSecrets(line))
	}
}

func TestLogRedactorCoversMultilineKeysAndRedactsBeforeTruncating(t *testing.T) {
	redactor := logRedactor{}
	var output []string
	for _, line := range []string{
		"2026-12-14T10:00:00Z -----BEGIN RSA PRIVATE KEY-----",
		"2026-12-14T10:00:00Z shortbody",
		"2026-12-14T10:00:00Z -----END RSA PRIVATE KEY-----",
		"2026-12-14T10:00:01Z server ready",
	} {
		sanitized, _ := redactor.sanitizeLine(line)
		output = append(output, sanitized)
	}
	require.NotContains(t, strings.Join(output, "\n"), "shortbody")
	require.Equal(t, "2026-12-14T10:00:01Z server ready", output[3])

	padding := strings.Repeat("x", maxSingleLogLineBytes-len(" sym_abcdefgh"))
	sanitized, truncated := sanitizeLogLine(padding + " sym_abcdefghijklmnopqrstuvwxyz")
	require.True(t, truncated)
	require.NotContains(t, sanitized, "sym_")
}
