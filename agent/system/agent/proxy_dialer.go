package agent

import (
	"bufio"
	"crypto/tls"
	"encoding/base64"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/lxzan/gws"
	"golang.org/x/net/proxy"
)

const proxyConnectHandshakeTimeout = 10 * time.Second

type httpConnectDialer struct {
	proxyURL  *url.URL
	forward   *net.Dialer
	tlsConfig *tls.Config
}

type bufferedConn struct {
	net.Conn
	reader *bufio.Reader
}

func (c *bufferedConn) Read(p []byte) (int, error) {
	return c.reader.Read(p)
}

func newExplicitProxyDialer(
	proxyURL *url.URL,
	forward *net.Dialer,
	tlsConfig *tls.Config,
) (gws.Dialer, error) {
	if proxyURL == nil {
		return forward, nil
	}
	switch strings.ToLower(proxyURL.Scheme) {
	case "socks5", "socks5h":
		return proxy.FromURL(proxyURL, forward)
	case "http", "https":
		return &httpConnectDialer{
			proxyURL:  proxyURL,
			forward:   forward,
			tlsConfig: tlsConfig,
		}, nil
	default:
		return nil, fmt.Errorf("unsupported proxy scheme: %s", proxyURL.Scheme)
	}
}

func (d *httpConnectDialer) Dial(network, targetAddr string) (net.Conn, error) {
	if d.proxyURL == nil {
		return nil, errors.New("proxy URL is nil")
	}
	scheme := strings.ToLower(d.proxyURL.Scheme)
	proxyHost := d.proxyURL.Host
	if d.proxyURL.Port() == "" {
		defaultPort := "80"
		if scheme == "https" {
			defaultPort = "443"
		}
		proxyHost = net.JoinHostPort(d.proxyURL.Hostname(), defaultPort)
	}

	rawConn, err := d.forward.Dial(network, proxyHost)
	if err != nil {
		return nil, fmt.Errorf("dial proxy %s: %w", proxyHost, err)
	}

	conn := rawConn
	if err := conn.SetDeadline(time.Now().Add(proxyConnectHandshakeTimeout)); err != nil {
		_ = conn.Close()
		return nil, fmt.Errorf("set proxy handshake deadline: %w", err)
	}

	if scheme == "https" {
		var cfg *tls.Config
		if d.tlsConfig != nil {
			cfg = d.tlsConfig.Clone()
		} else {
			cfg = &tls.Config{MinVersion: tls.VersionTLS12}
		}
		cfg.ServerName = d.proxyURL.Hostname()
		tlsConn := tls.Client(conn, cfg)
		if err := tlsConn.Handshake(); err != nil {
			_ = conn.Close()
			return nil, fmt.Errorf("tls handshake with https proxy %s: %w", proxyHost, err)
		}
		conn = tlsConn
	}

	req := &http.Request{
		Method: http.MethodConnect,
		URL:    &url.URL{Opaque: targetAddr},
		Host:   targetAddr,
		Header: make(http.Header),
	}
	req.Header.Set("Proxy-Connection", "Keep-Alive")
	if d.proxyURL.User != nil {
		username := d.proxyURL.User.Username()
		password, _ := d.proxyURL.User.Password()
		creds := base64.StdEncoding.EncodeToString([]byte(username + ":" + password))
		req.Header.Set("Proxy-Authorization", "Basic "+creds)
	}

	if err := req.Write(conn); err != nil {
		_ = conn.Close()
		return nil, fmt.Errorf("write proxy CONNECT request: %w", err)
	}

	br := bufio.NewReader(conn)
	resp, err := http.ReadResponse(br, req)
	if err != nil {
		_ = conn.Close()
		return nil, fmt.Errorf("read proxy CONNECT response: %w", err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		_ = conn.Close()
		return nil, fmt.Errorf("proxy CONNECT rejected with status %s", resp.Status)
	}

	if err := conn.SetDeadline(time.Time{}); err != nil {
		_ = conn.Close()
		return nil, fmt.Errorf("clear proxy handshake deadline: %w", err)
	}
	if br.Buffered() > 0 {
		return &bufferedConn{Conn: conn, reader: br}, nil
	}
	return conn, nil
}
