package agent

import (
	"regexp"
	"strings"
	"unicode/utf8"
)

const (
	maxSingleLogLineBytes = 2048
	defaultLogMaxBytes    = 65536
	defaultLogMaxLines    = 100
	hardLogMaxLines       = 200
	maxLogKeywordBytes    = 128
)

var (
	pemPrivateKeyPattern = regexp.MustCompile(`-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)`)
	authHeaderPattern    = regexp.MustCompile(`(?i)\b(Authorization)\s*[:=]\s*(?:Bearer|Basic|Token|Digest)?\s*[^\s"',;}{]+(?:\s+[^\s"',;}{]+)?`)
	bearerTokenPattern   = regexp.MustCompile(`(?i)\bBearer\s+[A-Za-z0-9._~+/=-]{8,}`)
	cookieHeaderPattern  = regexp.MustCompile(`(?i)\b(Set-Cookie|Cookie)\s*[:=]\s*[^\r\n;]{4,}(?:;[^\r\n]*)?`)
	dbUriSecretPattern   = regexp.MustCompile(`(?i)\b([a-z][a-z0-9+.-]*://[^/\s:@]{1,64}:)([^/\s@]{1,256})(@)`)
	kvSecretPattern      = regexp.MustCompile(`(?i)("?(?:api[-_]?key|access[-_]?key|secret[-_]?key|client[-_]?secret|auth[-_]?token|refresh[-_]?token|access[-_]?token|token|password|passwd|pwd|private[-_]?key|session[-_]?id)"?\s*[:=]\s*["']?)([^\s"',;}{\]]{4,})(["']?)`)
	knownTokenPattern    = regexp.MustCompile(`\b(?:trp_[A-Za-z0-9_-]{12,}|hk_[A-Za-z0-9_-]{12,}|sk-[A-Za-z0-9_-]{16,}|ghp_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16})\b`)
)

// sanitizeLogLine strips ANSI escapes, non-printable control characters, clamps
// overly long single lines to 2 KiB without aborting log streaming, and redacts
// common credentials/secrets before bytes leave the host agent.
func sanitizeLogLine(raw string) (string, bool) {
	line := strings.TrimRight(raw, "\r\n")
	if strings.Contains(line, "\x1b") {
		line = ansiEscapePattern.ReplaceAllString(line, "")
	}
	line = strings.ToValidUTF8(line, "")
	line = strings.Map(func(r rune) rune {
		if (r < 32 && r != '\t') || r == 127 {
			return -1
		}
		return r
	}, line)

	lineTruncated := false
	if len(line) > maxSingleLogLineBytes {
		line = truncateUTF8Bytes(line, maxSingleLogLineBytes)
		lineTruncated = true
	}

	line = redactSecrets(line)
	return line, lineTruncated
}

func redactSecrets(text string) string {
	if text == "" {
		return text
	}
	text = pemPrivateKeyPattern.ReplaceAllString(text, "[REDACTED_PRIVATE_KEY]")
	text = authHeaderPattern.ReplaceAllString(text, "$1: [REDACTED]")
	text = bearerTokenPattern.ReplaceAllString(text, "Bearer [REDACTED]")
	text = cookieHeaderPattern.ReplaceAllString(text, "$1: [REDACTED]")
	text = dbUriSecretPattern.ReplaceAllString(text, "${1}[REDACTED]${3}")
	text = kvSecretPattern.ReplaceAllString(text, "${1}[REDACTED]${3}")
	text = knownTokenPattern.ReplaceAllString(text, "[REDACTED_TOKEN]")
	return text
}

func truncateUTF8Bytes(s string, maxBytes int) string {
	if len(s) <= maxBytes {
		return s
	}
	if maxBytes <= 0 {
		return ""
	}
	cut := s[:maxBytes]
	for len(cut) > 0 && !utf8.ValidString(cut) {
		cut = cut[:len(cut)-1]
	}
	return cut
}

// tailLineRingBuffer keeps the newest lines within both line-count and UTF-8
// byte budgets, dropping oldest head lines when full.
type tailLineRingBuffer struct {
	maxLines  int
	maxBytes  int
	lines     []string
	usedBytes int
	truncated bool
}

func newTailLineRingBuffer(maxLines, maxBytes int) *tailLineRingBuffer {
	if maxLines <= 0 {
		maxLines = defaultLogMaxLines
	}
	if maxBytes <= 0 {
		maxBytes = defaultLogMaxBytes
	}
	return &tailLineRingBuffer{
		maxLines: maxLines,
		maxBytes: maxBytes,
		lines:    make([]string, 0, min(maxLines, 64)),
	}
}

func (b *tailLineRingBuffer) Push(line string) {
	if len(line) > b.maxBytes {
		line = truncateUTF8Bytes(line, b.maxBytes)
		b.truncated = true
	}
	// Extra newline byte between lines
	lineCost := len(line)
	if len(b.lines) > 0 {
		lineCost++
	}
	b.lines = append(b.lines, line)
	b.usedBytes += lineCost

	for len(b.lines) > b.maxLines || (len(b.lines) > 1 && b.usedBytes > b.maxBytes) {
		dropped := b.lines[0]
		b.lines = b.lines[1:]
		b.usedBytes -= len(dropped) + 1
		b.truncated = true
	}
	// Edge case: single line left slightly over maxBytes
	if len(b.lines) == 1 && len(b.lines[0]) > b.maxBytes {
		b.lines[0] = truncateUTF8Bytes(b.lines[0], b.maxBytes)
		b.usedBytes = len(b.lines[0])
		b.truncated = true
	}
}

func (b *tailLineRingBuffer) Text() string {
	return strings.Join(b.lines, "\n")
}
