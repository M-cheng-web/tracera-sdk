package agent

import (
	"context"
	"crypto/ed25519"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/stretchr/testify/require"
	"golang.org/x/crypto/ssh"
)

func validProfileDocument(t *testing.T) map[string]any {
	t.Helper()
	public, _, err := ed25519.GenerateKey(nil)
	require.NoError(t, err)
	key, err := ssh.NewPublicKey(public)
	require.NoError(t, err)
	return map[string]any{
		"schemaVersion": 3,
		"systemId":      "123e4567-e89b-42d3-a456-426614174000",
		"hubUrl":        "https://tracera.example",
		"hubPublicKey":  strings.TrimSpace(string(ssh.MarshalAuthorizedKey(key))),
		"accessKey":     "hk_abcdefghijklmnopqrstuvwxyzABCDEFGH123456789",
	}
}

func writeProfile(t *testing.T, document map[string]any, mode os.FileMode) string {
	t.Helper()
	data, err := json.Marshal(document)
	require.NoError(t, err)
	path := filepath.Join(t.TempDir(), "profile.json")
	require.NoError(t, os.WriteFile(path, data, mode))
	return path
}

func TestConnectionProfileStrictlyLoadsOneSystemIdentity(t *testing.T) {
	profile, err := LoadConnectionProfile(writeProfile(t, validProfileDocument(t), 0o600))
	require.NoError(t, err)
	require.Equal(t, 3, profile.SchemaVersion)
	require.Equal(t, "123e4567-e89b-42d3-a456-426614174000", profile.SystemID)
	require.Len(t, profile.HubKeys, 1)
}

func TestConnectionProfileRejectsUnknownMissingAndInvalidFields(t *testing.T) {
	for name, mutate := range map[string]func(map[string]any){
		"unknown":            func(input map[string]any) { input["credential"] = "legacy" },
		"legacy schema":      func(input map[string]any) { input["schemaVersion"] = 1 },
		"legacy docker flag": func(input map[string]any) { input["collectDocker"] = true },
		"non origin":         func(input map[string]any) { input["hubUrl"] = "https://tracera.example/api" },
		"remote plaintext":   func(input map[string]any) { input["hubUrl"] = "http://tracera.example" },
		"userinfo":           func(input map[string]any) { input["hubUrl"] = "https://user@tracera.example" },
		"invalid access key": func(input map[string]any) { input["accessKey"] = "short" },
	} {
		t.Run(name, func(t *testing.T) {
			document := validProfileDocument(t)
			mutate(document)
			_, err := LoadConnectionProfile(writeProfile(t, document, 0o600))
			require.Error(t, err)
		})
	}
}

func TestBootstrapConnectionProfileUsesOnlyServerURLAndAccessKey(t *testing.T) {
	document := validProfileDocument(t)
	var server *httptest.Server
	server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		require.Equal(t, "/api/server-agent/bootstrap", r.URL.Path)
		require.Equal(t, "Bearer "+document["accessKey"].(string), r.Header.Get("Authorization"))
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"success":true,"message":"ok","code":"OK","result":{"schemaVersion":3,"systemId":"123e4567-e89b-42d3-a456-426614174000","hubUrl":"` + server.URL + `","hubPublicKey":` + mustJSON(t, document["hubPublicKey"]) + `},"timestamp":1,"requestId":"request-1"}`))
	}))
	defer server.Close()

	profile, err := BootstrapConnectionProfile(context.Background(), server.Client(), server.URL, document["accessKey"].(string))
	require.NoError(t, err)
	require.Equal(t, document["accessKey"], profile.AccessKey)
	require.Equal(t, server.URL, profile.HubURL)
	output := filepath.Join(t.TempDir(), "config", "profile.json")
	require.NoError(t, WriteConnectionProfile(output, profile))
	loaded, err := LoadConnectionProfile(output)
	require.NoError(t, err)
	require.Equal(t, profile.SystemID, loaded.SystemID)
}

func TestBootstrapConnectionProfileStopsOnPermanentAccessRejection(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusUnauthorized)
	}))
	defer server.Close()
	_, err := BootstrapConnectionProfile(context.Background(), server.Client(), server.URL, "hk_abcdefghijklmnopqrstuvwxyzABCDEFGH123456789")
	require.Error(t, err)
	require.True(t, errors.Is(err, ErrAccessRejected))
}

func TestBootstrapConnectionProfileDoesNotMisclassifyMissingEndpointAsRevocation(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusNotFound)
	}))
	defer server.Close()
	_, err := BootstrapConnectionProfile(context.Background(), server.Client(), server.URL, "hk_abcdefghijklmnopqrstuvwxyzABCDEFGH123456789")
	require.Error(t, err)
	require.False(t, errors.Is(err, ErrAccessRejected))
	require.ErrorContains(t, err, "HTTP 404")
}

func mustJSON(t *testing.T, value any) string {
	t.Helper()
	data, err := json.Marshal(value)
	require.NoError(t, err)
	return string(data)
}

func TestConnectionProfileRejectsLoosePermissionsAndSymlinks(t *testing.T) {
	loose := writeProfile(t, validProfileDocument(t), 0o644)
	_, err := LoadConnectionProfile(loose)
	require.ErrorContains(t, err, "without group or other permissions")

	target := writeProfile(t, validProfileDocument(t), 0o600)
	link := filepath.Join(t.TempDir(), "profile-link.json")
	require.NoError(t, os.Symlink(target, link))
	_, err = LoadConnectionProfile(link)
	require.ErrorContains(t, err, "regular file")
}

func TestBootstrapForbidsRedirectsAndOriginMismatch(t *testing.T) {
	accessKey := "hk_abcdefghijklmnopqrstuvwxyzABCDEFGH123456789"
	redirectServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, "https://evil.example/api/server-agent/bootstrap", http.StatusFound)
	}))
	defer redirectServer.Close()

	_, err := BootstrapConnectionProfile(context.Background(), redirectServer.Client(), redirectServer.URL, accessKey)
	require.Error(t, err)
	require.True(t, errors.Is(err, ErrBootstrapRedirectForbidden))

	document := validProfileDocument(t)
	mismatchServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"success":true,"message":"ok","code":"OK","result":{"schemaVersion":3,"systemId":"123e4567-e89b-42d3-a456-426614174000","hubUrl":"https://other-origin.example","hubPublicKey":` + mustJSON(t, document["hubPublicKey"]) + `,"futureOptional":"ignored"},"timestamp":1,"requestId":"req-1","futureTopLevel":true}`))
	}))
	defer mismatchServer.Close()

	_, err = BootstrapConnectionProfile(context.Background(), mismatchServer.Client(), mismatchServer.URL, accessKey)
	require.Error(t, err)
	require.True(t, errors.Is(err, ErrBootstrapOriginMismatch))
}

func TestBootstrapToleratesUnknownOptionalFieldsFromNewerServers(t *testing.T) {
	document := validProfileDocument(t)
	var server *httptest.Server
	server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"success":true,"message":"ok","code":"OK","result":{"schemaVersion":3,"systemId":"123e4567-e89b-42d3-a456-426614174000","hubUrl":"` + server.URL + `","hubPublicKey":` + mustJSON(t, document["hubPublicKey"]) + `,"nextGenFeature":{"enabled":true}},"timestamp":1,"requestId":"req-1","extraMeta":42}`))
	}))
	defer server.Close()

	profile, err := BootstrapConnectionProfileWithOptions(context.Background(), server.Client(), server.URL, document["accessKey"].(string), BootstrapOptions{AllowInsecureHttp: true})
	require.NoError(t, err)
	require.True(t, profile.AllowInsecureHttp)
}

func TestAllowInsecureHttpOnlyPermittedOnPrivateAndLoopbackNetworks(t *testing.T) {
	for _, privateURL := range []string{
		"http://127.0.0.1:7100",
		"http://[::1]:7100",
		"http://10.0.0.5:7100",
		"http://172.16.0.5:7100",
		"http://192.168.1.10:7100",
		"http://[fd00::1]:7100",
		"http://[fe80::1]:7100",
	} {
		doc := validProfileDocument(t)
		doc["hubUrl"] = privateURL
		doc["allowInsecureHttp"] = true
		loaded, err := LoadConnectionProfile(writeProfile(t, doc, 0o600))
		require.NoError(t, err, "private url should succeed when allowInsecureHttp=true: %s", privateURL)
		require.True(t, loaded.AllowInsecureHttp)
	}

	// Non-loopback private HTTP without allowInsecureHttp must be rejected.
	doc := validProfileDocument(t)
	doc["hubUrl"] = "http://10.0.0.5:7100"
	_, err := LoadConnectionProfile(writeProfile(t, doc, 0o600))
	require.Error(t, err)

	// Public HTTP must ALWAYS be rejected, even when allowInsecureHttp=true.
	for _, publicURL := range []string{"http://tracera.example", "http://8.8.8.8:7100", "http://172.32.0.1:7100"} {
		doc := validProfileDocument(t)
		doc["hubUrl"] = publicURL
		doc["allowInsecureHttp"] = true
		_, err := LoadConnectionProfile(writeProfile(t, doc, 0o600))
		require.Error(t, err, "public http must be rejected: %s", publicURL)
	}
}

func TestReadAccessKeyFromFileEnforcesPermissionsAndRejectsLooseMode(t *testing.T) {
	dir := t.TempDir()
	key := "hk_abcdefghijklmnopqrstuvwxyzABCDEFGH123456789"
	good := filepath.Join(dir, "key.secret")
	require.NoError(t, os.WriteFile(good, []byte(key+"\n"), 0o600))
	loaded, err := ReadAccessKeyFromFile(good)
	require.NoError(t, err)
	require.Equal(t, key, loaded)

	loose := filepath.Join(dir, "loose.secret")
	require.NoError(t, os.WriteFile(loose, []byte(key+"\n"), 0o644))
	_, err = ReadAccessKeyFromFile(loose)
	require.ErrorContains(t, err, "0600")
}

func TestExplicitProxyIgnoresAmbientEnvironmentProxy(t *testing.T) {
	t.Setenv("HTTP_PROXY", "http://ambient.proxy:8080")
	t.Setenv("HTTPS_PROXY", "http://ambient.proxy:8080")
	t.Setenv("ALL_PROXY", "socks5://ambient.proxy:1080")
	t.Setenv("TRACERA_AGENT_PROXY_URL", "")
	proxyURL, err := ResolveExplicitProxyURL("")
	require.NoError(t, err)
	require.Nil(t, proxyURL)

	explicit, err := ResolveExplicitProxyURL("http://explicit.proxy:8080")
	require.NoError(t, err)
	require.NotNil(t, explicit)
	require.Equal(t, "explicit.proxy:8080", explicit.Host)
}
