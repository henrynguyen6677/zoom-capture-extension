package main

import (
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestSanitizeOutput(t *testing.T) {
	for in, want := range map[string]string{
		"Downloads/a.full.mp4": "a.full.mp4",
		"../../escape.mp4":     "escape.mp4",
		`..\..\escape.mp4`:     "escape.mp4",
		"/etc/passwd":          "passwd",
		"../.zshrc":            "zshrc",
		"C:a.mp4":              "C_a.mp4",
	} {
		if got := sanitizeOutput(in); got != want {
			t.Errorf("sanitizeOutput(%q) = %q, want %q", in, got, want)
		}
	}
	if got := sanitizeOutput(".."); got == "" || got == ".." {
		t.Errorf("sanitizeOutput(\"..\") = %q", got)
	}
}

func TestInterruptedDownloadKeepsExistingFile(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/cut" {
			w.Header().Set("Content-Length", "100")
		}
		w.Write([]byte("new"))
	}))
	defer srv.Close()

	target := filepath.Join(home, "Downloads", "a.mp4")
	os.MkdirAll(filepath.Dir(target), 0o755)
	os.WriteFile(target, []byte("old"), 0o644)

	for _, c := range []struct{ path, want string }{{"/cut", "old"}, {"/ok", "new"}} {
		downloadWithCurl(map[string]interface{}{"url": srv.URL + c.path, "output": "a.mp4"}, false)
		if got, _ := os.ReadFile(target); string(got) != c.want {
			t.Errorf("%s: file = %q, want %q", c.path, got, c.want)
		}
		if _, err := os.Stat(target + ".part"); !os.IsNotExist(err) {
			t.Errorf("%s: .part file left behind", c.path)
		}
	}
}

func TestSpeedAveragesRecentSamples(t *testing.T) {
	start := time.Now()
	samples := []progressSample{{start, 0}}
	var speed int64
	feed := func(from, n int, bytesAt func(i int) int64) {
		for i := from; i < from+n; i++ {
			at := start.Add(time.Duration(i) * progressInterval)
			samples, speed = addSample(samples, progressSample{at, bytesAt(i)})
		}
	}
	feed(1, 10, func(i int) int64 { return int64(i) * 1000 })
	if speed != 2000 {
		t.Errorf("steady speed = %d, want 2000", speed)
	}
	feed(11, speedWindow, func(int) int64 { return 10000 })
	if speed != 0 {
		t.Errorf("stalled speed = %d, want 0", speed)
	}
}
