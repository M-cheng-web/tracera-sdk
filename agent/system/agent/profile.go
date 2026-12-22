package agent

import (
	"bytes"
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"time"

	traceraagent "github.com/M-cheng-web/tracera-sdk/agent/system"
	"golang.org/x/crypto/ssh"
)

const (
	ConnectionProfileSchemaVersion = 3
	maxConnectionProfileBytes      = 32 * 1024
	maxCACertFileBytes             = 1 << 20
	maxAccessKeyFileBytes          = 4096
)

var (
	profileSystemIDPattern  = regexp.MustCompile(`^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$`)
	profileAccessKeyPattern = regexp.MustCompile(`^hk_[A-Za-z0-9_-]{43}$`)

	privateAndLoopbackPrefixes = []netip.Prefix{
		netip.MustParsePrefix("127.0.0.0/8"),
		netip.MustParsePrefix("::1/128"),
		netip.MustParsePrefix("10.0.0.0/8"),
		netip.MustParsePrefix("172.16.0.0/12"),
		netip.MustParsePrefix("192.168.0.0/16"),
		netip.MustParsePrefix("fc00::/7"),
		netip.MustParsePrefix("fe80::/10"),
	}
	loopbackPrefixes = []netip.Prefix{
		netip.MustParsePrefix("127.0.0.0/8"),
		netip.MustParsePrefix("::1/128"),
	}

	ErrBootstrapRedirectForbidden = errors.New("Agent bootstrap forbids HTTP redirects")
	ErrBootstrapOriginMismatch    = errors.New("Agent bootstrap hubUrl origin does not match configured serverUrl")
)

type ConnectionProfile struct {
	SchemaVersion     int             `json:"schemaVersion"`
	SystemID          string          `json:"systemId"`
	HubURL            string          `json:"hubUrl"`
	HubPublicKey      string          `json:"hubPublicKey"`
	AccessKey         string          `json:"accessKey"`
	AllowInsecureHttp bool            `json:"allowInsecureHttp,omitempty"`
	CACertFile        string          `json:"caCertFile,omitempty"`
	ProxyURL          string          `json:"proxyUrl,omitempty"`
	HubKeys           []ssh.PublicKey `json:"-"`
}

type BootstrapOptions struct {
	AllowInsecureHttp bool
	CACertFile        string
	ProxyURL          string
}

type rawConnectionProfile struct {
	SchemaVersion     *int    `json:"schemaVersion"`
	SystemID          *string `json:"systemId"`
	HubURL            *string `json:"hubUrl"`
	HubPublicKey      *string `json:"hubPublicKey"`
	AccessKey         *string `json:"accessKey"`
	AllowInsecureHttp *bool   `json:"allowInsecureHttp,omitempty"`
	CACertFile        *string `json:"caCertFile,omitempty"`
	ProxyURL          *string `json:"proxyUrl,omitempty"`
}

type bootstrapEnvelope struct {
	Success   bool            `json:"success"`
	Message   string          `json:"message"`
	Code      string          `json:"code"`
	Result    bootstrapResult `json:"result"`
	Timestamp int64           `json:"timestamp"`
	RequestID string          `json:"requestId"`
}

type bootstrapResult struct {
	SchemaVersion int    `json:"schemaVersion"`
	SystemID      string `json:"systemId"`
	HubURL        string `json:"hubUrl"`
	HubPublicKey  string `json:"hubPublicKey"`
}

const minAccessPausedRetryAfter = time.Hour

var (
	ErrAccessRejected = errors.New("Tracera rejected this system access key; delete or reinstall the local Agent after creating a new host in Admin")
	ErrAccessPaused   = errors.New("Tracera temporarily paused monitoring for this host due to license or quota state; will retry automatically")
)

type AccessPausedError struct {
	RetryAfter time.Duration
}

func (e *AccessPausedError) Error() string {
	delay := e.RetryAfter
	if delay < minAccessPausedRetryAfter {
		delay = minAccessPausedRetryAfter
	}
	return fmt.Sprintf("%s (retry in %s)", ErrAccessPaused.Error(), delay)
}

func (e *AccessPausedError) Unwrap() error {
	return ErrAccessPaused
}

func parsePausedRetryAfter(raw string) time.Duration {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return minAccessPausedRetryAfter
	}
	if secs, err := strconv.Atoi(raw); err == nil && secs > 0 {
		delay := time.Duration(secs) * time.Second
		if delay < minAccessPausedRetryAfter {
			return minAccessPausedRetryAfter
		}
		return delay
	}
	if at, err := http.ParseTime(raw); err == nil {
		delay := time.Until(at)
		if delay < minAccessPausedRetryAfter {
			return minAccessPausedRetryAfter
		}
		return delay
	}
	return minAccessPausedRetryAfter
}

func isRecoverableAccessPauseResponse(response *http.Response) bool {
	if response == nil {
		return false
	}
	if strings.EqualFold(strings.TrimSpace(response.Header.Get("X-Tracera-Access-Paused")), "true") {
		return true
	}
	if response.StatusCode == http.StatusForbidden && strings.TrimSpace(response.Header.Get("Retry-After")) != "" {
		return true
	}
	return false
}

func isLoopbackHost(host string) bool {
	if strings.EqualFold(host, "localhost") {
		return true
	}
	addr, err := netip.ParseAddr(host)
	if err != nil {
		return false
	}
	addr = addr.Unmap()
	for _, prefix := range loopbackPrefixes {
		if prefix.Contains(addr) {
			return true
		}
	}
	return false
}

func isPrivateOrLoopbackHost(host string) bool {
	if strings.EqualFold(host, "localhost") {
		return true
	}
	addr, err := netip.ParseAddr(host)
	if err != nil {
		return false
	}
	addr = addr.Unmap()
	for _, prefix := range privateAndLoopbackPrefixes {
		if prefix.Contains(addr) {
			return true
		}
	}
	return false
}

func allowedAgentOrigin(parsed *url.URL) bool {
	return allowedAgentOriginWithPolicy(parsed, false)
}

func allowedAgentOriginWithPolicy(parsed *url.URL, allowInsecureHttp bool) bool {
	if parsed == nil || parsed.Host == "" || parsed.User != nil || (parsed.Path != "" && parsed.Path != "/") || parsed.RawQuery != "" || parsed.Fragment != "" {
		return false
	}
	if parsed.Scheme == "https" {
		return true
	}
	if parsed.Scheme != "http" {
		return false
	}
	host := parsed.Hostname()
	if allowInsecureHttp {
		return isPrivateOrLoopbackHost(host)
	}
	return isLoopbackHost(host)
}

func effectivePort(parsed *url.URL) string {
	if port := parsed.Port(); port != "" {
		return port
	}
	switch strings.ToLower(parsed.Scheme) {
	case "https", "wss":
		return "443"
	case "http", "ws":
		return "80"
	default:
		return ""
	}
}

func sameOrigin(left, right *url.URL) bool {
	if left == nil || right == nil {
		return false
	}
	return strings.EqualFold(left.Scheme, right.Scheme) &&
		strings.EqualFold(left.Hostname(), right.Hostname()) &&
		effectivePort(left) == effectivePort(right)
}

// BuildAgentTLSConfig builds a TLS configuration that shares any configured
// customer CA certificate pool across bootstrap HTTP and WebSocket connections.
func BuildAgentTLSConfig(explicitCAFile string) (*tls.Config, error) {
	caFile := strings.TrimSpace(explicitCAFile)
	if caFile == "" {
		caFile = strings.TrimSpace(os.Getenv("TRACERA_AGENT_CA_CERT_FILE"))
	}
	cfg := &tls.Config{
		MinVersion: tls.VersionTLS12,
	}
	if caFile == "" {
		return cfg, nil
	}
	if !filepath.IsAbs(caFile) {
		return nil, errors.New("custom CA certificate path must be absolute")
	}
	info, err := os.Stat(caFile)
	if err != nil {
		return nil, fmt.Errorf("read custom CA certificate: %w", err)
	}
	if !info.Mode().IsRegular() || info.Size() <= 0 || info.Size() > maxCACertFileBytes {
		return nil, errors.New("custom CA certificate must be a non-empty regular PEM file")
	}
	pemBytes, err := os.ReadFile(caFile)
	if err != nil {
		return nil, fmt.Errorf("read custom CA certificate: %w", err)
	}
	pool, err := x509.SystemCertPool()
	if err != nil || pool == nil {
		pool = x509.NewCertPool()
	}
	if !pool.AppendCertsFromPEM(pemBytes) {
		return nil, errors.New("custom CA certificate file contains no valid PEM certificates")
	}
	cfg.RootCAs = pool
	return cfg, nil
}

// ResolveExplicitProxyURL returns an explicitly configured proxy URL without
// reading ambient HTTP_PROXY/HTTPS_PROXY/ALL_PROXY environment variables.
func ResolveExplicitProxyURL(explicit string) (*url.URL, error) {
	raw := strings.TrimSpace(explicit)
	if raw == "" {
		raw = strings.TrimSpace(os.Getenv("TRACERA_AGENT_PROXY_URL"))
	}
	if raw == "" {
		return nil, nil
	}
	parsed, err := url.Parse(raw)
	if err != nil || parsed.Host == "" {
		return nil, errors.New("explicit proxy URL is invalid")
	}
	switch strings.ToLower(parsed.Scheme) {
	case "http", "https", "socks5", "socks5h":
		return parsed, nil
	default:
		return nil, fmt.Errorf("unsupported explicit proxy scheme %q", parsed.Scheme)
	}
}

func ReadAccessKeyFromFile(secretPath string) (string, error) {
	secretPath = strings.TrimSpace(secretPath)
	if secretPath == "" {
		return "", errors.New("access key file path is required")
	}
	info, err := os.Lstat(secretPath)
	if err != nil {
		return "", fmt.Errorf("read access key file: %w", err)
	}
	if !info.Mode().IsRegular() {
		return "", errors.New("access key file must be a regular file")
	}
	if runtime.GOOS != "windows" && info.Mode().Perm()&0o077 != 0 {
		return "", errors.New("access key file must not have group or other permissions (use mode 0600)")
	}
	if info.Size() <= 0 || info.Size() > maxAccessKeyFileBytes {
		return "", errors.New("access key file is empty or too large")
	}
	file, err := os.Open(secretPath)
	if err != nil {
		return "", fmt.Errorf("open access key file: %w", err)
	}
	defer file.Close()
	return ReadAccessKeyFromReader(file)
}

func ReadAccessKeyFromReader(reader io.Reader) (string, error) {
	if reader == nil {
		return "", errors.New("access key reader is required")
	}
	raw, err := io.ReadAll(io.LimitReader(reader, maxAccessKeyFileBytes+1))
	if err != nil {
		return "", fmt.Errorf("read access key: %w", err)
	}
	if len(raw) > maxAccessKeyFileBytes {
		return "", errors.New("access key input is too large")
	}
	key := strings.TrimSpace(string(raw))
	if !profileAccessKeyPattern.MatchString(key) {
		return "", errors.New("accessKey must use the hk_ format shown by Tracera Admin")
	}
	return key, nil
}

func LoadConnectionProfile(profilePath string) (*ConnectionProfile, error) {
	if strings.TrimSpace(profilePath) == "" {
		return nil, errors.New("--profile is required")
	}
	info, err := os.Lstat(profilePath)
	if err != nil {
		return nil, fmt.Errorf("read Agent connection profile: %w", err)
	}
	if !info.Mode().IsRegular() {
		return nil, errors.New("Agent connection profile must be a regular file")
	}
	// Windows permissions are represented by ACLs rather than POSIX mode bits.
	// The Windows installer removes inherited access and grants the profile only
	// to SYSTEM and the local Administrators group; os.FileMode cannot verify
	// that ACL. Unix installers still enforce mode 0600 here as a second guard.
	if runtime.GOOS != "windows" && info.Mode().Perm()&0o077 != 0 {
		return nil, errors.New("Agent connection profile must be a regular file without group or other permissions")
	}
	if info.Size() <= 0 || info.Size() > maxConnectionProfileBytes {
		return nil, fmt.Errorf("Agent connection profile must contain 1..%d bytes", maxConnectionProfileBytes)
	}
	file, err := os.Open(profilePath)
	if err != nil {
		return nil, fmt.Errorf("open Agent connection profile: %w", err)
	}
	defer file.Close()
	decoder := json.NewDecoder(io.LimitReader(file, maxConnectionProfileBytes+1))
	decoder.DisallowUnknownFields()
	var raw rawConnectionProfile
	if err := decoder.Decode(&raw); err != nil {
		return nil, fmt.Errorf("decode Agent connection profile: %w", err)
	}
	var trailing any
	if err := decoder.Decode(&trailing); err != io.EOF {
		return nil, errors.New("Agent connection profile must contain exactly one JSON object")
	}
	if raw.SchemaVersion == nil || *raw.SchemaVersion != ConnectionProfileSchemaVersion {
		return nil, fmt.Errorf("unsupported Agent connection profile schemaVersion")
	}
	if raw.SystemID == nil || !profileSystemIDPattern.MatchString(*raw.SystemID) {
		return nil, errors.New("Agent connection profile systemId must be a lowercase UUID v4")
	}
	if raw.HubURL == nil {
		return nil, errors.New("Agent connection profile hubUrl is required")
	}
	allowInsecureHttp := raw.AllowInsecureHttp != nil && *raw.AllowInsecureHttp
	parsedHub, err := url.Parse(*raw.HubURL)
	if err != nil || !allowedAgentOriginWithPolicy(parsedHub, allowInsecureHttp) {
		return nil, errors.New("Agent connection profile hubUrl must use HTTPS (private/loopback HTTP requires explicit allowInsecureHttp)")
	}
	if raw.HubPublicKey == nil || strings.TrimSpace(*raw.HubPublicKey) != *raw.HubPublicKey {
		return nil, errors.New("Agent connection profile hubPublicKey is required")
	}
	hubKeys, err := ParsePublicKeys(*raw.HubPublicKey)
	if err != nil {
		return nil, fmt.Errorf("Agent connection profile hubPublicKey: %w", err)
	}
	if raw.AccessKey == nil || !profileAccessKeyPattern.MatchString(*raw.AccessKey) {
		return nil, errors.New("Agent connection profile accessKey is invalid")
	}
	caCertFile := ""
	if raw.CACertFile != nil {
		caCertFile = strings.TrimSpace(*raw.CACertFile)
		if caCertFile != "" {
			if _, err := BuildAgentTLSConfig(caCertFile); err != nil {
				return nil, fmt.Errorf("Agent connection profile caCertFile: %w", err)
			}
		}
	}
	proxyURL := ""
	if raw.ProxyURL != nil {
		proxyURL = strings.TrimSpace(*raw.ProxyURL)
		if proxyURL != "" {
			if _, err := ResolveExplicitProxyURL(proxyURL); err != nil {
				return nil, fmt.Errorf("Agent connection profile proxyUrl: %w", err)
			}
		}
	}
	return &ConnectionProfile{
		SchemaVersion:     *raw.SchemaVersion,
		SystemID:          *raw.SystemID,
		HubURL:            *raw.HubURL,
		HubPublicKey:      *raw.HubPublicKey,
		AccessKey:         *raw.AccessKey,
		AllowInsecureHttp: allowInsecureHttp && parsedHub.Scheme == "http",
		CACertFile:        caCertFile,
		ProxyURL:          proxyURL,
		HubKeys:           hubKeys,
	}, nil
}

func BootstrapConnectionProfile(ctx context.Context, client *http.Client, serverURL string, accessKey string) (*ConnectionProfile, error) {
	return BootstrapConnectionProfileWithOptions(ctx, client, serverURL, accessKey, BootstrapOptions{})
}

func BootstrapConnectionProfileWithOptions(ctx context.Context, client *http.Client, serverURL string, accessKey string, opts BootstrapOptions) (*ConnectionProfile, error) {
	serverURL = strings.TrimSuffix(strings.TrimSpace(serverURL), "/")
	parsed, err := url.Parse(serverURL)
	if err != nil || !allowedAgentOriginWithPolicy(parsed, opts.AllowInsecureHttp) || parsed.Path != "" {
		return nil, errors.New("serverUrl must use an HTTPS origin (private/loopback HTTP requires --allow-insecure-http)")
	}
	if !profileAccessKeyPattern.MatchString(accessKey) {
		return nil, errors.New("accessKey must use the hk_ format shown by Tracera Admin")
	}
	tlsConfig, err := BuildAgentTLSConfig(opts.CACertFile)
	if err != nil {
		return nil, err
	}
	explicitProxy, err := ResolveExplicitProxyURL(opts.ProxyURL)
	if err != nil {
		return nil, err
	}
	var httpClient http.Client
	if client != nil {
		httpClient = *client
	} else {
		transport := &http.Transport{
			Proxy:           nil, // Explicit-only proxy policy: never implicitly use env proxy.
			TLSClientConfig: tlsConfig,
			DialContext: (&net.Dialer{
				Timeout:   10 * time.Second,
				KeepAlive: 30 * time.Second,
			}).DialContext,
		}
		if explicitProxy != nil {
			transport.Proxy = http.ProxyURL(explicitProxy)
		}
		httpClient = http.Client{
			Timeout:   15 * time.Second,
			Transport: transport,
		}
	}
	// Strictly forbid HTTP redirects during bootstrap so credentials never leak to another origin.
	httpClient.CheckRedirect = func(_ *http.Request, _ []*http.Request) error {
		return ErrBootstrapRedirectForbidden
	}

	request, err := http.NewRequestWithContext(ctx, http.MethodGet, serverURL+"/api/server-agent/bootstrap", nil)
	if err != nil {
		return nil, fmt.Errorf("create Agent bootstrap request: %w", err)
	}
	request.Header.Set("Authorization", "Bearer "+accessKey)
	request.Header.Set("User-Agent", "tracera-agent/"+traceraagent.Version)
	request.Header.Set("X-Tracera-Agent-Version", traceraagent.ProtocolVersion)
	response, err := httpClient.Do(request)
	if err != nil {
		return nil, fmt.Errorf("request Agent bootstrap: %w", err)
	}
	defer response.Body.Close()
	if isRecoverableAccessPauseResponse(response) {
		return nil, &AccessPausedError{RetryAfter: parsePausedRetryAfter(response.Header.Get("Retry-After"))}
	}
	if response.StatusCode == http.StatusUnauthorized || response.StatusCode == http.StatusForbidden {
		return nil, ErrAccessRejected
	}
	if response.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("Agent bootstrap failed with HTTP %d", response.StatusCode)
	}
	payload, err := io.ReadAll(io.LimitReader(response.Body, maxConnectionProfileBytes+1))
	if err != nil {
		return nil, fmt.Errorf("read Agent bootstrap response: %w", err)
	}
	if len(payload) > maxConnectionProfileBytes {
		return nil, errors.New("Agent bootstrap response is too large")
	}
	// Tolerant Reader: ignore additive optional fields from newer 1.x servers.
	decoder := json.NewDecoder(bytes.NewReader(payload))
	var envelope bootstrapEnvelope
	if err := decoder.Decode(&envelope); err != nil {
		return nil, fmt.Errorf("decode Agent bootstrap response: %w", err)
	}
	var trailing any
	if err := decoder.Decode(&trailing); err != io.EOF {
		return nil, errors.New("Agent bootstrap response must contain exactly one JSON object")
	}
	if !envelope.Success || envelope.Code == "" || envelope.RequestID == "" || envelope.Result.SchemaVersion != ConnectionProfileSchemaVersion {
		return nil, errors.New("Agent bootstrap response is invalid")
	}
	allowInsecureHttp := opts.AllowInsecureHttp && parsed.Scheme == "http"
	profile := &ConnectionProfile{
		SchemaVersion:     envelope.Result.SchemaVersion,
		SystemID:          envelope.Result.SystemID,
		HubURL:            strings.TrimSuffix(strings.TrimSpace(envelope.Result.HubURL), "/"),
		HubPublicKey:      envelope.Result.HubPublicKey,
		AccessKey:         accessKey,
		AllowInsecureHttp: allowInsecureHttp,
		CACertFile:        strings.TrimSpace(opts.CACertFile),
		ProxyURL:          strings.TrimSpace(opts.ProxyURL),
	}
	keys, err := ParsePublicKeys(profile.HubPublicKey)
	if err != nil {
		return nil, fmt.Errorf("Agent bootstrap Hub public key: %w", err)
	}
	if !profileSystemIDPattern.MatchString(profile.SystemID) {
		return nil, errors.New("Agent bootstrap systemId is invalid")
	}
	parsedHub, err := url.Parse(profile.HubURL)
	if err != nil || !allowedAgentOriginWithPolicy(parsedHub, allowInsecureHttp) {
		return nil, errors.New("Agent bootstrap hubUrl is invalid")
	}
	if !sameOrigin(parsed, parsedHub) {
		return nil, ErrBootstrapOriginMismatch
	}
	profile.HubKeys = keys
	return profile, nil
}

func WriteConnectionProfile(profilePath string, profile *ConnectionProfile) error {
	if profile == nil {
		return errors.New("Agent connection profile is required")
	}
	directory := filepath.Dir(profilePath)
	if !filepath.IsAbs(profilePath) {
		return errors.New("Agent connection profile output must be absolute")
	}
	if err := os.MkdirAll(directory, 0o700); err != nil {
		return fmt.Errorf("create Agent config directory: %w", err)
	}
	payload, err := json.MarshalIndent(profile, "", "  ")
	if err != nil {
		return fmt.Errorf("encode Agent connection profile: %w", err)
	}
	temporary, err := os.CreateTemp(directory, ".profile-*.json")
	if err != nil {
		return fmt.Errorf("create Agent connection profile: %w", err)
	}
	temporaryPath := temporary.Name()
	defer os.Remove(temporaryPath)
	if runtime.GOOS != "windows" {
		if err := temporary.Chmod(0o600); err != nil {
			temporary.Close()
			return fmt.Errorf("secure Agent connection profile: %w", err)
		}
	}
	if _, err := temporary.Write(append(payload, '\n')); err != nil {
		temporary.Close()
		return fmt.Errorf("write Agent connection profile: %w", err)
	}
	if err := temporary.Sync(); err != nil {
		temporary.Close()
		return fmt.Errorf("sync Agent connection profile: %w", err)
	}
	if err := temporary.Close(); err != nil {
		return fmt.Errorf("close Agent connection profile: %w", err)
	}
	if err := os.Rename(temporaryPath, profilePath); err != nil {
		return fmt.Errorf("install Agent connection profile: %w", err)
	}
	return nil
}
