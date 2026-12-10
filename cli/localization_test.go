package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestRegionalLanguageSelectsOfflineCatalogueAndRequestHeader(t *testing.T) {
	t.Setenv("INSPIRATION_LANG", "zh-CN")
	for _, tc := range []struct{ tag, id, header string }{
		{"en_GB.UTF-8", "en", "en-US"},
		{"zh-Hans-CN", "zh", "zh-CN"},
	} {
		initLanguage([]string{"--lang", tc.tag})
		data, err := offlineCatalogue()
		if err != nil {
			t.Fatal(err)
		}
		var methods []struct{ ID, Name string }
		if err := json.Unmarshal(data, &methods); err != nil {
			t.Fatal(err)
		}
		if language != tc.id || len(methods) == 0 || methods[0].ID != "shot-continuity" || tr("usage") == "" {
			t.Fatalf("missing offline content for %s", tc.tag)
		}
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if got := r.Header.Get("Accept-Language"); got != tc.header {
				t.Errorf("Accept-Language = %q, want %q", got, tc.header)
			}
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte("[]"))
		}))
		var reply json.RawMessage
		err = fetchJSON("GET", server.URL, "", "", nil, &reply)
		server.Close()
		if err != nil {
			t.Fatal(err)
		}
	}
	initLanguage(nil)
	if language != "zh" {
		t.Fatalf("environment preference was not applied")
	}
}
