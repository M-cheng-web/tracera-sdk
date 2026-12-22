package agent

import (
	"bufio"
	"crypto/tls"
	"crypto/x509"
	"encoding/base64"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
	"time"
)

func startEchoTarget(t *testing.T) (string, func()) {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen echo target: %v", err)
	}
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			go func(conn net.Conn) {
				defer conn.Close()
				_, _ = io.Copy(conn, conn)
			}(c)
		}
	}()
	return ln.Addr().String(), func() { _ = ln.Close() }
}

func startConnectProxy(t *testing.T, useTLS bool, expectedAuth string, rejectStatus int) (*httptest.Server, *string) {
	t.Helper()
	var seenAuth string
	handler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodConnect {
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		seenAuth = r.Header.Get("Proxy-Authorization")
		if rejectStatus != 0 {
			w.WriteHeader(rejectStatus)
			return
		}
		if expectedAuth != "" && seenAuth != expectedAuth {
			w.WriteHeader(http.StatusProxyAuthRequired)
			return
		}
		targetConn, err := net.DialTimeout("tcp", r.Host, 3*time.Second)
		if err != nil {
			http.Error(w, err.Error(), http.StatusBadGateway)
			return
		}
		hj, ok := w.(http.Hijacker)
		if !ok {
			_ = targetConn.Close()
			http.Error(w, "hijack unsupported", http.StatusInternalServerError)
			return
		}
		clientConn, bufRW, err := hj.Hijack()
		if err != nil {
			_ = targetConn.Close()
			return
		}
		_, _ = bufRW.WriteString("HTTP/1.1 200 Connection Established\r\n\r\n")
		_ = bufRW.Flush()
		go func() {
			defer targetConn.Close()
			defer clientConn.Close()
			_, _ = io.Copy(targetConn, bufRW)
		}()
		go func() {
			defer targetConn.Close()
			defer clientConn.Close()
			_, _ = io.Copy(clientConn, targetConn)
		}()
	})
	var srv *httptest.Server
	if useTLS {
		srv = httptest.NewTLSServer(handler)
	} else {
		srv = httptest.NewServer(handler)
	}
	return srv, &seenAuth
}

func TestHTTPConnectProxyDialerTunnelsTrafficAndAuth(t *testing.T) {
	targetAddr, stopTarget := startEchoTarget(t)
	defer stopTarget()

	expectedAuth := "Basic " + base64.StdEncoding.EncodeToString([]byte("alice:secret"))
	proxySrv, seenAuth := startConnectProxy(t, false, expectedAuth, 0)
	defer proxySrv.Close()

	parsedProxy, err := url.Parse(proxySrv.URL)
	if err != nil {
		t.Fatalf("parse proxy url: %v", err)
	}
	parsedProxy.User = url.UserPassword("alice", "secret")

	dialer, err := newExplicitProxyDialer(parsedProxy, &net.Dialer{Timeout: 5 * time.Second}, nil)
	if err != nil {
		t.Fatalf("newExplicitProxyDialer http: %v", err)
	}
	conn, err := dialer.Dial("tcp", targetAddr)
	if err != nil {
		t.Fatalf("dial via http proxy: %v", err)
	}
	defer conn.Close()

	msg := "hello-over-http-connect\n"
	if _, err := conn.Write([]byte(msg)); err != nil {
		t.Fatalf("write through tunnel: %v", err)
	}
	line, err := bufio.NewReader(conn).ReadString('\n')
	if err != nil {
		t.Fatalf("read through tunnel: %v", err)
	}
	if line != msg {
		t.Fatalf("unexpected echo payload: got %q want %q", line, msg)
	}
	if *seenAuth != expectedAuth {
		t.Fatalf("proxy auth header mismatch: got %q want %q", *seenAuth, expectedAuth)
	}
}

func TestHTTPSConnectProxyDialerUsesCustomCA(t *testing.T) {
	targetAddr, stopTarget := startEchoTarget(t)
	defer stopTarget()

	proxySrv, _ := startConnectProxy(t, true, "", 0)
	defer proxySrv.Close()

	pool := x509.NewCertPool()
	pool.AddCert(proxySrv.Certificate())
	tlsCfg := &tls.Config{
		MinVersion: tls.VersionTLS12,
		RootCAs:    pool,
	}

	parsedProxy, err := url.Parse(proxySrv.URL)
	if err != nil {
		t.Fatalf("parse https proxy url: %v", err)
	}
	dialer, err := newExplicitProxyDialer(parsedProxy, &net.Dialer{Timeout: 5 * time.Second}, tlsCfg)
	if err != nil {
		t.Fatalf("newExplicitProxyDialer https: %v", err)
	}
	conn, err := dialer.Dial("tcp", targetAddr)
	if err != nil {
		t.Fatalf("dial via https proxy: %v", err)
	}
	defer conn.Close()

	msg := "hello-over-https-connect\n"
	if _, err := conn.Write([]byte(msg)); err != nil {
		t.Fatalf("write through tls tunnel: %v", err)
	}
	line, err := bufio.NewReader(conn).ReadString('\n')
	if err != nil {
		t.Fatalf("read through tls tunnel: %v", err)
	}
	if line != msg {
		t.Fatalf("unexpected echo payload: got %q want %q", line, msg)
	}
}

func TestHTTPConnectProxyDialerRejectsNon200Status(t *testing.T) {
	proxySrv, _ := startConnectProxy(t, false, "", http.StatusProxyAuthRequired)
	defer proxySrv.Close()

	parsedProxy, _ := url.Parse(proxySrv.URL)
	dialer, err := newExplicitProxyDialer(parsedProxy, &net.Dialer{Timeout: 5 * time.Second}, nil)
	if err != nil {
		t.Fatalf("newExplicitProxyDialer: %v", err)
	}
	conn, err := dialer.Dial("tcp", "127.0.0.1:443")
	if err == nil {
		_ = conn.Close()
		t.Fatal("expected CONNECT rejection error, got nil")
	}
	if !strings.Contains(err.Error(), "407") {
		t.Fatalf("expected 407 in error message, got %v", err)
	}
}
