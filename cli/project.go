package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"time"
)

var client = &http.Client{
	Timeout:       30 * time.Second,
	CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
}

func siteOrigin(raw string) (string, error) {
	u, err := url.Parse(strings.TrimRight(raw, "/"))
	if err != nil || u.Hostname() == "" || u.User != nil || u.Path != "" || u.RawQuery != "" || u.ForceQuery || u.Fragment != "" {
		return "", errors.New(tr("invalidSite"))
	}
	local := u.Hostname() == "localhost" || net.ParseIP(u.Hostname()).IsLoopback()
	if u.Scheme != "https" && !(local && u.Scheme == "http") {
		return "", errors.New(tr("httpsRequired"))
	}
	return u.String(), nil
}

func resourceSite(endpoint string) (string, error) {
	u, err := url.Parse(endpoint)
	if err != nil {
		return "", err
	}
	parts := strings.Split(u.EscapedPath(), "/")
	legacy := len(parts) == 6 && parts[1] == "api" && parts[2] == "v1" && parts[3] == "projects" && uuidPattern.MatchString(parts[4]) && parts[5] == "mcp"
	if (!legacy && u.EscapedPath() != "/api/v1/mcp") || u.RawQuery != "" || u.ForceQuery || u.Fragment != "" {
		return "", errors.New(tr("invalidEndpoint"))
	}
	u.Path, u.RawPath = "", ""
	return siteOrigin(u.String())
}

func fetchJSON(method, target, token, contentType string, body io.Reader, result any) error {
	req, err := http.NewRequest(method, target, body)
	if err != nil {
		return err
	}
	req.Header.Set("User-Agent", "Inspiration-CLI")
	req.Header.Set("Accept", "application/json")
	req.Header.Set("Accept-Language", languageTag)
	if contentType != "" {
		req.Header.Set("Content-Type", contentType)
	}
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
		if strings.HasSuffix(req.URL.Path, "/mcp") {
			req.Header.Set("Accept", "application/json, text/event-stream")
			req.Header.Set("MCP-Protocol-Version", "2025-11-25")
		}
	}
	res, err := client.Do(req)
	if err != nil {
		return fmt.Errorf(tr("connectFailed"), req.URL.Host, err)
	}
	defer res.Body.Close()
	if res.StatusCode < 200 || res.StatusCode >= 300 {
		if res.StatusCode == http.StatusBadRequest && req.URL.Path == "/api/v1/agent-oauth/token" {
			var failure struct {
				Code string `json:"error"`
			}
			if json.NewDecoder(res.Body).Decode(&failure) == nil && failure.Code == "invalid_grant" {
				return errors.New(tr("loginFirst"))
			}
		}
		if res.StatusCode == 401 {
			return errors.New(tr("unauthorized"))
		}
		return fmt.Errorf(tr("httpStatus"), req.URL.Host, res.StatusCode)
	}
	if result == nil {
		return nil
	}
	if err := json.NewDecoder(res.Body).Decode(result); err != nil {
		return fmt.Errorf(tr("invalidJSON"), err)
	}
	return nil
}

type session struct {
	Endpoint string `json:"endpoint"`
	Token    string `json:"token"`
	Refresh  string `json:"refresh_token,omitempty"`
	Expires  int64  `json:"expires_at,omitempty"`
	Project  string `json:"project_id,omitempty"`
}

func configFile() (string, error) {
	dir := os.Getenv("INSPIRATION_CONFIG_DIR")
	if dir == "" {
		root, err := os.UserConfigDir()
		if err != nil {
			return "", err
		}
		dir = filepath.Join(root, "Inspiration", "cli")
	}
	return filepath.Join(dir, "session.json"), nil
}

func loadSession() (session, error) {
	var s session
	path, err := configFile()
	if err != nil {
		return s, err
	}
	data, err := os.ReadFile(path)
	if err != nil {
		return s, err
	}
	err = json.Unmarshal(data, &s)
	if err == nil {
		_, err = resourceSite(s.Endpoint)
	}
	if err == nil && s.Token == "" {
		err = errors.New(tr("emptySession"))
	}
	return s, err
}

func saveSession(s session) error {
	path, err := configFile()
	if err != nil {
		return err
	}
	if err = os.MkdirAll(filepath.Dir(path), 0700); err != nil {
		return err
	}
	f, err := os.CreateTemp(filepath.Dir(path), ".session-*")
	if err != nil {
		return err
	}
	defer os.Remove(f.Name())
	err = json.NewEncoder(f).Encode(s)
	if closeErr := f.Close(); err == nil {
		err = closeErr
	}
	if err != nil {
		return err
	}
	return os.Rename(f.Name(), path)
}

func projectSession(opts options) (session, error) {
	s := session{Endpoint: opts.endpoint, Token: os.Getenv("INSPIRATION_MCP_TOKEN")}
	if s.Endpoint == "" {
		s.Endpoint = os.Getenv("INSPIRATION_MCP_URL")
	}
	if s.Endpoint != "" || s.Token != "" {
		if s.Endpoint == "" || s.Token == "" {
			return s, errors.New(tr("automationCredentials"))
		}
	} else {
		var err error
		s, err = loadSession()
		if errors.Is(err, os.ErrNotExist) {
			return s, errors.New(tr("loginFirst"))
		}
		if err != nil {
			return s, err
		}
	}
	origin, err := resourceSite(s.Endpoint)
	if err != nil {
		return s, err
	}
	if opts.site != "" && opts.site != origin {
		return s, errors.New(tr("differentSite"))
	}
	if s.Refresh != "" && s.Expires <= time.Now().Unix()+60 {
		err = withSessionLock(func() error {
			current, e := loadSession()
			if e != nil {
				return e
			}
			if current.Endpoint != s.Endpoint || current.Project != s.Project {
				return errors.New(tr("connectionFailed"))
			}
			s = current
			if s.Expires > time.Now().Unix()+60 {
				return nil
			}
			next, e := obtainToken(origin, url.Values{"grant_type": {"refresh_token"}, "client_id": {clientID}, "resource": {s.Endpoint}, "refresh_token": {s.Refresh}}, s)
			if e != nil {
				return e
			}
			s = next
			return saveSession(next)
		})
		if err != nil {
			return s, err
		}
	}
	return s, nil
}

// A kernel file lock is released automatically if the process exits mid-command.
func withSessionLock(action func() error) error {
	path, err := configFile()
	if err != nil {
		return err
	}
	if err = os.MkdirAll(filepath.Dir(path), 0700); err != nil {
		return err
	}
	f, err := os.OpenFile(path+".lock", os.O_CREATE|os.O_RDWR, 0600)
	if err != nil {
		return err
	}
	defer f.Close()
	if err = lockFile(f); err != nil {
		return err
	}
	return action()
}

func (s session) call(name string, args map[string]any) (json.RawMessage, error) {
	if s.Project != "" && name != "list_projects" && name != "list_creative_tools" {
		args["project_id"] = s.Project
	}
	payload, err := json.Marshal(map[string]any{"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": map[string]any{"name": name, "arguments": args}})
	if err != nil {
		return nil, err
	}
	var reply struct {
		Error  *struct{ Message string }
		Result *struct {
			IsError           bool
			StructuredContent json.RawMessage
			Content           []struct{ Type, Text string }
		}
	}
	if err = fetchJSON("POST", s.Endpoint, s.Token, "application/json", bytes.NewReader(payload), &reply); err != nil {
		return nil, err
	}
	if reply.Error != nil {
		return nil, errors.New(reply.Error.Message)
	}
	if reply.Result == nil {
		return nil, errors.New(tr("noToolResult"))
	}
	if reply.Result.IsError {
		for _, part := range reply.Result.Content {
			if part.Type == "text" {
				return nil, errors.New(part.Text)
			}
		}
		return nil, errors.New(tr("toolFailed"))
	}
	if len(reply.Result.StructuredContent) != 0 {
		return reply.Result.StructuredContent, nil
	}
	return json.Marshal(reply.Result.Content)
}

func toolArguments(command string, args []string) (string, map[string]any, error) {
	values := map[string]any{}
	tools := map[string]string{"check": "check_connection", "tools": "list_creative_tools", "run": "read_creative_run"}
	name := tools[command]
	if name == "" {
		name = "invoke_creative_tool"
	}
	switch command {
	case "check", "tools", "overview":
		if len(args) != 0 {
			return "", nil, fmt.Errorf(tr("commandUsage"), command)
		}
		if command == "overview" {
			values = map[string]any{"tool": "project.overview", "arguments": map[string]any{}}
		}
	case "run":
		if len(args) != 1 || !uuidPattern.MatchString(args[0]) {
			return "", nil, errors.New(tr("runUsage"))
		}
		values["run_id"] = args[0]
	case "search":
		if len(args) < 1 || args[0] == "" {
			return "", nil, errors.New(tr("searchUsage"))
		}
		f := flags(command)
		mode := f.String("mode", "semantic", tr("searchMode"))
		if err := f.Parse(args[1:]); err != nil {
			return "", nil, err
		}
		if f.NArg() != 0 || (*mode != "semantic" && *mode != "annotated") {
			return "", nil, errors.New(tr("invalidMode"))
		}
		values = map[string]any{"tool": "library.search", "arguments": map[string]any{"query": args[0], "mode": *mode}}
	case "call":
		if len(args) == 0 {
			return "", nil, errors.New(tr("callArgsRequired"))
		}
		f := flags(command)
		file := f.String("args-file", "", tr("argsFile"))
		key := f.String("request-key", "", tr("reuseKey"))
		if err := f.Parse(args[1:]); err != nil {
			return "", nil, err
		}
		if f.NArg() != 0 || *file == "" {
			return "", nil, errors.New(tr("callUsage"))
		}
		if *key != "" && !uuidPattern.MatchString(*key) {
			return "", nil, errors.New(tr("uuidRequired"))
		}
		raw, err := os.ReadFile(*file)
		if err != nil {
			return "", nil, err
		}
		var arguments map[string]json.RawMessage
		if err = json.Unmarshal(bytes.TrimPrefix(raw, []byte{0xef, 0xbb, 0xbf}), &arguments); err != nil || arguments == nil {
			return "", nil, errors.New(tr("jsonObjectRequired"))
		}
		values = map[string]any{"tool": args[0], "arguments": arguments}
		if *key != "" {
			values["request_key"] = *key
		}
	}
	return name, values, nil
}
