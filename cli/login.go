package main

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync/atomic"
	"time"
)

const clientID = "inspiration-cli"

func nonce() (string, error) {
	var data [32]byte
	_, err := rand.Read(data[:])
	return base64.RawURLEncoding.EncodeToString(data[:]), err
}

func openBrowser(target string) error {
	var cmd *exec.Cmd
	switch runtime.GOOS {
	case "windows":
		cmd = exec.Command(filepath.Join(os.Getenv("SystemRoot"), "System32", "rundll32.exe"), "url.dll,FileProtocolHandler", target)
	case "darwin":
		cmd = exec.Command("open", target)
	default:
		cmd = exec.Command("xdg-open", target)
	}
	if err := cmd.Start(); err != nil {
		return err
	}
	go cmd.Wait()
	return nil
}

func authorizationURL(site, project string, auth url.Values) string {
	auth.Set("resource", site+"/api/v1/mcp")
	if project != "" {
		auth.Set("project_hint", project)
	}
	return site + "/oauth/consent?" + auth.Encode()
}

type tokenResponse struct {
	Access   string `json:"access_token"`
	Refresh  string `json:"refresh_token"`
	Lifetime int64  `json:"expires_in"`
}

func obtainToken(site string, form url.Values, s session) (session, error) {
	var grant tokenResponse
	err := fetchJSON("POST", site+"/api/v1/agent-oauth/token", "", "application/x-www-form-urlencoded", strings.NewReader(form.Encode()), &grant)
	if err != nil {
		return s, err
	}
	if grant.Access == "" || grant.Refresh == "" || grant.Lifetime <= 0 {
		return s, errors.New(tr("missingGrant"))
	}
	s.Token, s.Refresh, s.Expires = grant.Access, grant.Refresh, time.Now().Unix()+grant.Lifetime
	return s, nil
}

func exchange(site, resource, callback, code, verifier string) (session, error) {
	var s session
	issuer, err := resourceSite(resource)
	if err != nil || issuer != site || code == "" {
		return s, errors.New(tr("invalidLoginResult"))
	}
	form := url.Values{"grant_type": {"authorization_code"}, "client_id": {clientID}, "resource": {resource}, "redirect_uri": {callback}, "code_verifier": {verifier}, "code": {code}}
	return obtainToken(site, form, session{Endpoint: resource})
}

func revoke(s session) error {
	site, err := resourceSite(s.Endpoint)
	if err != nil {
		return err
	}
	if s.Refresh != "" {
		form := url.Values{"token": {s.Refresh}, "client_id": {clientID}}
		return fetchJSON("POST", site+"/api/v1/agent-oauth/revoke", "", "application/x-www-form-urlencoded", strings.NewReader(form.Encode()), nil)
	}
	return fetchJSON("POST", site+"/api/v1/agent-oauth/cli/logout", s.Token, "", nil, nil)
}

func loginSite(previous session) string {
	if previous.Endpoint != "" {
		if origin, err := resourceSite(previous.Endpoint); err == nil {
			return origin
		}
	}
	return defaultSite
}

func login(site, project string, manual bool) error {
	old, err := loadSession()
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		old = session{}
		fmt.Fprintln(os.Stderr, tr("oldGrantUnreadable"))
	}
	if site == "" {
		site = loginSite(old)
	}
	verifier, err := nonce()
	if err != nil {
		return err
	}
	state, err := nonce()
	if err != nil {
		return err
	}
	sum := sha256.Sum256([]byte(verifier))
	listener, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		return err
	}
	defer listener.Close()
	callback := "http://" + listener.Addr().String() + "/callback"
	auth := url.Values{"client_id": {clientID}, "redirect_uri": {callback}, "response_type": {"code"}, "scope": {"project:creative offline_access"}, "code_challenge_method": {"S256"}, "code_challenge": {base64.RawURLEncoding.EncodeToString(sum[:])}, "state": {state}}
	target := authorizationURL(site, project, auth)

	done := make(chan error, 1)
	var used atomic.Bool
	server := &http.Server{ReadHeaderTimeout: 5 * time.Second, IdleTimeout: 10 * time.Second, MaxHeaderBytes: 8192}
	server.Handler = http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("Referrer-Policy", "no-referrer")
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("Content-Type", "text/plain; charset=utf-8")
		if r.URL.Path != "/callback" || r.Method != "GET" {
			http.NotFound(w, r)
			return
		}
		q := r.URL.Query()
		if r.Host != listener.Addr().String() || q.Get("iss") != site || subtle.ConstantTimeCompare([]byte(q.Get("state")), []byte(state)) != 1 {
			http.Error(w, tr("callbackMismatch"), http.StatusBadRequest)
			return
		}
		if !used.CompareAndSwap(false, true) {
			http.Error(w, tr("callbackProcessed"), http.StatusConflict)
			return
		}
		var result error
		if q.Get("error") != "" {
			result = errors.New(tr("notAuthorized"))
		} else {
			var next session
			next, result = exchange(site, q.Get("resource"), callback, q.Get("code"), verifier)
			next.Project = q.Get("project")
			if result == nil {
				result = withSessionLock(func() error {
					// An explicit successful login can also repair an unreadable local session.
					previous, _ := loadSession()
					if err := saveSession(next); err != nil {
						return err
					}
					if previous.Token != "" {
						if err := revoke(previous); err != nil {
							fmt.Fprintln(os.Stderr, tr("oldGrantActive"))
						}
					}
					return nil
				})
				if result != nil {
					_ = revoke(next)
				}
			}
		}
		if result != nil {
			http.Error(w, tr("connectionIncomplete"), http.StatusBadRequest)
		} else {
			fmt.Fprintln(w, tr("browserConnected"))
		}
		done <- result
	})
	go func() {
		if err := server.Serve(listener); err != nil && !errors.Is(err, http.ErrServerClosed) {
			select {
			case done <- err:
			default:
			}
		}
	}()
	defer func() {
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		_ = server.Shutdown(ctx)
	}()
	fmt.Fprintln(os.Stderr, tr("authorizeInBrowser"))
	fmt.Fprintln(os.Stderr, target)
	if !manual {
		if err := openBrowser(target); err != nil {
			fmt.Fprintln(os.Stderr, tr("openLink"))
		}
	}
	select {
	case result := <-done:
		if result != nil {
			return result
		}
		fmt.Println(tr("signedIn"))
		return nil
	case <-time.After(5 * time.Minute):
		return errors.New(tr("authorizationTimeout"))
	}
}

func logout(site string) error {
	return withSessionLock(func() error { return logoutLocked(site) })
}

func logoutLocked(site string) error {
	s, err := loadSession()
	if errors.Is(err, os.ErrNotExist) {
		fmt.Println(tr("noSavedGrant"))
		return nil
	}
	if err != nil {
		return err
	}
	origin, err := resourceSite(s.Endpoint)
	if err != nil {
		return err
	}
	if site != "" && site != origin {
		return errors.New(tr("noGrantForSite"))
	}
	if err := revoke(s); err != nil {
		return err
	}
	path, err := configFile()
	if err != nil {
		return err
	}
	// Another invocation may have connected to a different project meanwhile.
	active, err := loadSession()
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	if active.Token == s.Token {
		if err := os.Remove(path); err != nil && !errors.Is(err, os.ErrNotExist) {
			return err
		}
	}
	fmt.Println(tr("revoked"))
	return nil
}
