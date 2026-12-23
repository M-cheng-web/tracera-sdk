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

// Names whose value is a credential; prefixes such as JWT_ or DB_ are covered as well.
const secretKeyNames = `(?:api[-_]?key|access[-_]?key(?:[-_]?id)?|secret(?:[-_]?key)?|token|password|passwd|passphrase|["'_-]pass|pwd|private[-_]?key|credentials?|session[-_]?id)`

var (
	pemPrivateKeyPattern = regexp.MustCompile(`-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)`)
	pemBeginPattern      = regexp.MustCompile(`-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----`)
	pemEndPattern        = regexp.MustCompile(`-----END [A-Z0-9 ]*PRIVATE KEY-----`)
	base64LinePattern    = regexp.MustCompile(`^(?:\d{4}-\d{2}-\d{2}T\S+\s+)?([A-Za-z0-9+/]{60,76}={0,2})$`)
	digestHeaderPattern  = regexp.MustCompile(`(?i)\b(Authorization["'\\]*\s*[:=]\s*["'\\]*)Digest\s[^\r\n]*`)
	authHeaderPattern    = regexp.MustCompile(`(?i)\b(Authorization["'\\]*\s*[:=]\s*["'\\]*)(?:Bearer|Basic|Token)?\s*[^\s"',;}{\\\[]+(?:\s+[^\s"',;}{\\]+)?`)
	bearerTokenPattern   = regexp.MustCompile(`(?i)\bBearer\s+[A-Za-z0-9._~+/=-]{8,}`)
	cookieArrayPattern   = regexp.MustCompile(`(?i)\b(Cookie["'\\]*\s*[:=]\s*)\[[^\]\r\n]*\]?`)
	cookieJSONPattern    = regexp.MustCompile(`(?i)\b(Cookie["'\\]+\s*:\s*["'\\]+)[^"\r\n]+`)
	cookieHeaderPattern  = regexp.MustCompile(`(?i)\b(Cookie\s*[:=]\s*)[^\s\[][^\r\n]{3,}`)
	uriSecretPattern     = regexp.MustCompile(`(?i)\b([a-z][a-z0-9+.-]*://[^/\s:@"']{0,64}:)([^\s"'<>]{1,256})@`)
	uriPortPattern       = regexp.MustCompile(`^\d{1,5}[/?#]`)
	dsnSecretPattern     = regexp.MustCompile(`([^\s:@/"'=]{1,64}:)[^\s"']{1,256}(@(?:tcp[46]?|udp|unix)\()`)
	quotedSecretPattern  = regexp.MustCompile(`(?i)(` + secretKeyNames + `["'\\]*\s*[:=]\s*\\?")[^"\\]+`)
	kvSecretPattern      = regexp.MustCompile(`(?i)(` + secretKeyNames + `["'\\]*\s*[:=]\s*["'\\]*)[^\s"',;}{\]\[\\][^\s"',;}{\]\\]{3,}`)
	jwtPattern           = regexp.MustCompile(`\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*`)
	knownTokenPattern    = regexp.MustCompile(`\b(?:trp_[A-Za-z0-9_-]{12,}|hk_[A-Za-z0-9_-]{12,}|sym_[A-Za-z0-9_-]{20,}|sk-[A-Za-z0-9_-]{16,}|sk_live_[A-Za-z0-9]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{16,}|xox[a-z]-[A-Za-z0-9-]{10,}|A(?:KIA|SIA)[0-9A-Z]{16}|AIza[A-Za-z0-9_-]{35})`)
)

const (
	redactedPrivateKey = "[REDACTED_PRIVATE_KEY]"
	// An RSA-8192 key has about 100 lines; without an end marker logging must resume.
	maxPrivateKeyLines = 128
)

// logRedactor sanitizes consecutive lines of one log, because a private key spans many of them.
type logRedactor struct {
	keyLinesLeft int
}

func (r *logRedactor) sanitizeLine(raw string) (string, bool) {
	if r.keyLinesLeft > 0 {
		r.keyLinesLeft--
		if pemEndPattern.MatchString(raw) {
			r.keyLinesLeft = 0
		}
		return redactedPrivateKey, false
	}
	if begin := pemBeginPattern.FindStringIndex(raw); begin != nil && !pemEndPattern.MatchString(raw[begin[1]:]) {
		r.keyLinesLeft = maxPrivateKeyLines
	}
	return sanitizeLogLine(raw)
}

// isKeyBody recognizes a key line whose BEGIN marker lies before the part that was read.
func isKeyBody(line string) bool {
	match := base64LinePattern.FindStringSubmatch(line)
	return match != nil && strings.ContainsAny(match[1], "ABCDEFGHIJKLMNOPQRSTUVWXYZ") &&
		strings.ContainsAny(match[1], "ghijklmnopqrstuvwxyz") && strings.ContainsAny(match[1], "0123456789")
}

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

	// Redact first: a credential cut in half no longer looks like one.
	line = redactSecrets(line)
	if len(line) > maxSingleLogLineBytes {
		return truncateUTF8Bytes(line, maxSingleLogLineBytes), true
	}
	return line, false
}

func redactSecrets(text string) string {
	if text == "" {
		return text
	}
	if isKeyBody(text) {
		return redactedPrivateKey
	}
	text = pemPrivateKeyPattern.ReplaceAllString(text, redactedPrivateKey)
	text = digestHeaderPattern.ReplaceAllString(text, "${1}[REDACTED]")
	text = authHeaderPattern.ReplaceAllString(text, "${1}[REDACTED]")
	text = bearerTokenPattern.ReplaceAllString(text, "Bearer [REDACTED]")
	text = cookieArrayPattern.ReplaceAllString(text, "${1}[REDACTED]")
	text = cookieJSONPattern.ReplaceAllString(text, "${1}[REDACTED]")
	text = cookieHeaderPattern.ReplaceAllString(text, "${1}[REDACTED]")
	text = dsnSecretPattern.ReplaceAllString(text, "${1}[REDACTED]${2}")
	text = uriSecretPattern.ReplaceAllStringFunc(text, func(uri string) string {
		parts := uriSecretPattern.FindStringSubmatch(uri)
		if uriPortPattern.MatchString(parts[2]) {
			return uri // host:port/path that merely contains an @
		}
		return parts[1] + "[REDACTED]@"
	})
	text = quotedSecretPattern.ReplaceAllString(text, "${1}[REDACTED]")
	text = kvSecretPattern.ReplaceAllString(text, "${1}[REDACTED]")
	text = jwtPattern.ReplaceAllString(text, "[REDACTED_TOKEN]")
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
