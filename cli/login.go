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
	if project != "" {
		auth.Set("resource", site+"/api/v1/projects/"+project+"/mcp")
		return site + "/projects/" + project + "/agent-consent?" + auth.Encode()
	}
	auth.Set("launch", "connections")
	auth.Set("client", "cli")
	return site + "/projects?" + auth.Encode()
}

func exchange(site, resource, callback, code, verifier string) (session, error) {
	var s session
	issuer, err := resourceSite(resource)
	if err != nil || issuer != site || code == "" {
		return s, errors.New("授权返回的项目或站点无效")
	}
	form := url.Values{"grant_type": {"authorization_code"}, "client_id": {clientID}, "resource": {resource}, "redirect_uri": {callback}, "code_verifier": {verifier}, "code": {code}}
	var grant struct {
		Access string `json:"access_token"`
	}
	err = fetchJSON("POST", site+"/api/v1/agent-oauth/token", "", "application/x-www-form-urlencoded", strings.NewReader(form.Encode()), &grant)
	if err != nil {
		return s, err
	}
	if grant.Access == "" {
		return s, errors.New("站点没有返回项目授权")
	}
	return session{Endpoint: resource, Token: grant.Access}, nil
}

func revoke(s session) error {
	site, err := resourceSite(s.Endpoint)
	if err != nil {
		return err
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
		fmt.Fprintln(os.Stderr, "旧的本机授权无法读取。成功授权后会保存新的连接。")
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
	auth := url.Values{"client_id": {clientID}, "redirect_uri": {callback}, "response_type": {"code"}, "scope": {"project:creative"}, "code_challenge_method": {"S256"}, "code_challenge": {base64.RawURLEncoding.EncodeToString(sum[:])}, "state": {state}}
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
			http.Error(w, "授权请求不匹配，请返回终端。", http.StatusBadRequest)
			return
		}
		if !used.CompareAndSwap(false, true) {
			http.Error(w, "这次授权已处理。", http.StatusConflict)
			return
		}
		var result error
		if q.Get("error") != "" {
			result = errors.New("未授权，本机连接保持原状")
		} else {
			var next session
			next, result = exchange(site, q.Get("resource"), callback, q.Get("code"), verifier)
			if result == nil {
				result = saveSession(next)
				if result != nil {
					_ = revoke(next)
				}
			}
		}
		if result != nil {
			http.Error(w, "未完成连接，请返回终端查看原因。", http.StatusBadRequest)
		} else {
			fmt.Fprintln(w, "已连接 Inspiration 项目。可以关闭此页，回到终端继续创作。")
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
	fmt.Fprintln(os.Stderr, "在这台设备的浏览器中选择项目并确认授权：")
	fmt.Fprintln(os.Stderr, target)
	if !manual {
		if err := openBrowser(target); err != nil {
			fmt.Fprintln(os.Stderr, "请在浏览器中打开上面的链接。")
		}
	}
	select {
	case result := <-done:
		if result != nil {
			return result
		}
		if old.Token != "" {
			if err := revoke(old); err != nil {
				fmt.Fprintln(os.Stderr, "旧连接暂未撤销，可在旧项目的外部 AI 连接中撤销。")
			}
		}
		fmt.Println("已连接项目。运行 inspiration check 核对项目，或用 inspiration overview 查看分镜。")
		return nil
	case <-time.After(5 * time.Minute):
		return errors.New("授权等待超时，请重新运行 login")
	}
}

func logout(site string) error {
	s, err := loadSession()
	if errors.Is(err, os.ErrNotExist) {
		fmt.Println("当前没有已保存的项目授权。")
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
		return errors.New("这个站点没有本机授权")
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
	fmt.Println("本机的项目授权已撤销。")
	return nil
}
