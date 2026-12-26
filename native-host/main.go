package main

import (
	"encoding/binary"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync/atomic"
	"time"
)

// version is set from manifest.json at build time (see Makefile).
var version = "dev"

// --- Chrome Native Messaging Protocol ---

func readMessage() (map[string]interface{}, error) {
	var length uint32
	if err := binary.Read(os.Stdin, binary.LittleEndian, &length); err != nil {
		return nil, err
	}
	if length == 0 || length > 10*1024*1024 {
		return nil, fmt.Errorf("invalid message size: %d", length)
	}
	buf := make([]byte, length)
	if _, err := io.ReadFull(os.Stdin, buf); err != nil {
		return nil, err
	}
	var msg map[string]interface{}
	if err := json.Unmarshal(buf, &msg); err != nil {
		return nil, err
	}
	return msg, nil
}

func writeMessage(obj interface{}) {
	data, err := json.Marshal(obj)
	if err != nil {
		return
	}
	length := uint32(len(data))
	binary.Write(os.Stdout, binary.LittleEndian, length)
	os.Stdout.Write(data)
}

// --- Helpers ---

func homeDir() string {
	if runtime.GOOS == "windows" {
		if h := os.Getenv("USERPROFILE"); h != "" {
			return h
		}
	}
	if h := os.Getenv("HOME"); h != "" {
		return h
	}
	dir, _ := os.UserHomeDir()
	return dir
}

func sanitizeOutput(output string) string {
	// Keep only the last path element so a download can never leave the target directory.
	s := output[strings.LastIndexAny(output, "/\\")+1:]
	s = strings.Map(func(r rune) rune {
		if r < 32 || strings.ContainsRune(`<>:"|?*`, r) {
			return '_'
		}
		return r
	}, s)
	s = strings.Trim(s, ". ")
	if s == "" {
		return fmt.Sprintf("zoom_recording_%d.mp4", time.Now().Unix())
	}
	return s
}

func getString(m map[string]interface{}, key string) string {
	if v, ok := m[key]; ok {
		if s, ok := v.(string); ok {
			return s
		}
	}
	return ""
}

func getStringSlice(m map[string]interface{}, key string) []string {
	if v, ok := m[key]; ok {
		if arr, ok := v.([]interface{}); ok {
			var result []string
			for _, item := range arr {
				if s, ok := item.(string); ok {
					result = append(result, s)
				}
			}
			return result
		}
	}
	return nil
}

func getPayload(msg map[string]interface{}) map[string]interface{} {
	if v, ok := msg["payload"]; ok {
		if p, ok := v.(map[string]interface{}); ok {
			return p
		}
	}
	return map[string]interface{}{}
}

// --- Progress ---

const (
	progressInterval = 500 * time.Millisecond
	speedWindow      = 6 // intervals, so the shown speed averages the last 3 seconds
)

type byteCounter struct{ atomic.Int64 }

func (c *byteCounter) Write(p []byte) (int, error) {
	c.Add(int64(len(p)))
	return len(p), nil
}

type progressSample struct {
	at    time.Time
	bytes int64
}

// addSample appends the sample, drops those older than the window and returns the average bytes per second.
func addSample(samples []progressSample, s progressSample) ([]progressSample, int64) {
	samples = append(samples, s)
	if len(samples) > speedWindow+1 {
		samples = samples[1:]
	}
	elapsed := s.at.Sub(samples[0].at).Seconds()
	if elapsed <= 0 {
		return samples, 0
	}
	return samples, int64(float64(s.bytes-samples[0].bytes) / elapsed)
}

// reportProgress sends progress on a timer, so a stalled connection shows its speed dropping to zero.
// The returned function stops it and waits, so no progress is written after the result message.
func reportProgress(received *byteCounter, total int64) func() {
	quit := make(chan struct{})
	finished := make(chan struct{})
	go func() {
		defer close(finished)
		ticker := time.NewTicker(progressInterval)
		defer ticker.Stop()
		samples := []progressSample{{time.Now(), 0}}
		for {
			select {
			case <-quit:
				return
			case at := <-ticker.C:
				var speed int64
				bytes := received.Load()
				samples, speed = addSample(samples, progressSample{at, bytes})
				msg := map[string]interface{}{
					"type":           "progress",
					"receivedBytes":  bytes,
					"bytesPerSecond": speed,
				}
				if total > 0 {
					msg["totalBytes"] = total
					msg["percent"] = min(100, bytes*100/total)
				}
				writeMessage(msg)
			}
		}
	}()
	return func() {
		close(quit)
		<-finished
	}
}

// --- Actions ---

func downloadWithCurl(payload map[string]interface{}, stream bool) {
	url := strings.TrimSpace(getString(payload, "url"))
	if url == "" || (!strings.HasPrefix(url, "http://") && !strings.HasPrefix(url, "https://")) {
		result := map[string]interface{}{"ok": false, "error": "Invalid URL"}
		if stream {
			result["type"] = "result"
		}
		writeMessage(result)
		return
	}

	home := homeDir()
	output := sanitizeOutput(getString(payload, "output"))
	outputDir := filepath.Join(home, "Downloads")
	absOutput := filepath.Join(outputDir, output)
	partPath := absOutput + ".part"

	// Build HTTP request
	client := &http.Client{
		CheckRedirect: func(req *http.Request, via []*http.Request) error {
			if len(via) >= 10 {
				return fmt.Errorf("too many redirects")
			}
			return nil
		},
	}

	req, err := http.NewRequest("GET", url, nil)
	if err != nil {
		result := map[string]interface{}{"ok": false, "error": err.Error()}
		if stream {
			result["type"] = "result"
		}
		writeMessage(result)
		return
	}

	// Add headers
	headers := getStringSlice(payload, "headers")
	for _, h := range headers {
		idx := strings.Index(h, ":")
		if idx > 0 {
			key := strings.TrimSpace(h[:idx])
			val := strings.TrimSpace(h[idx+1:])
			req.Header.Set(key, val)
		}
	}

	// Add cookies
	cookieHeader := strings.TrimSpace(getString(payload, "cookieHeader"))
	if cookieHeader != "" {
		req.Header.Set("Cookie", cookieHeader)
	}

	resp, err := client.Do(req)
	if err != nil {
		result := map[string]interface{}{"ok": false, "error": err.Error()}
		if stream {
			result["type"] = "result"
		}
		writeMessage(result)
		return
	}
	defer resp.Body.Close()

	if resp.StatusCode >= 400 {
		result := map[string]interface{}{"ok": false, "error": fmt.Sprintf("HTTP %d", resp.StatusCode)}
		if stream {
			result["type"] = "result"
		}
		writeMessage(result)
		return
	}

	// Write to a .part file so an interrupted download never looks like a finished one
	err = os.MkdirAll(outputDir, 0o755)
	var file *os.File
	if err == nil {
		file, err = os.Create(partPath)
	}
	if err != nil {
		result := map[string]interface{}{"ok": false, "error": err.Error()}
		if stream {
			result["type"] = "result"
		}
		writeMessage(result)
		return
	}
	completed := false
	defer func() {
		file.Close()
		if !completed {
			os.Remove(partPath)
		}
	}()

	// Download with progress
	var received byteCounter
	stopProgress := func() {}
	if stream {
		stopProgress = reportProgress(&received, resp.ContentLength)
	}
	_, err = io.Copy(io.MultiWriter(file, &received), resp.Body)
	stopProgress()
	if err != nil {
		result := map[string]interface{}{"ok": false, "error": err.Error()}
		if stream {
			result["type"] = "result"
		}
		writeMessage(result)
		return
	}

	err = file.Close()
	if err == nil {
		err = os.Rename(partPath, absOutput)
	}
	if err != nil {
		result := map[string]interface{}{"ok": false, "error": err.Error()}
		if stream {
			result["type"] = "result"
		}
		writeMessage(result)
		return
	}
	completed = true

	result := map[string]interface{}{
		"ok":        true,
		"output":    output,
		"absOutput": absOutput,
	}
	if stream {
		result["type"] = "result"
	}
	writeMessage(result)
}

func revealFile(filePath string) {
	target := strings.TrimSpace(filePath)
	if target == "" {
		writeMessage(map[string]interface{}{"ok": false, "error": "Missing file path"})
		return
	}

	home := homeDir()
	absPath := target
	if !filepath.IsAbs(target) {
		absPath = filepath.Join(home, target)
	}

	var cmd *exec.Cmd
	if runtime.GOOS == "windows" {
		cmd = exec.Command("explorer", "/select,", filepath.FromSlash(absPath))
	} else if runtime.GOOS == "darwin" {
		cmd = exec.Command("open", "-R", absPath)
	} else {
		// Linux: xdg-open on parent directory
		cmd = exec.Command("xdg-open", filepath.Dir(absPath))
	}

	if err := cmd.Run(); err != nil {
		// explorer returns exit code 1 even on success on Windows
		if runtime.GOOS == "windows" {
			writeMessage(map[string]interface{}{"ok": true})
			return
		}
		writeMessage(map[string]interface{}{"ok": false, "error": err.Error()})
		return
	}
	writeMessage(map[string]interface{}{"ok": true})
}

func fileExists(filePath string) {
	target := strings.TrimSpace(filePath)
	if target == "" {
		writeMessage(map[string]interface{}{"ok": true, "exists": false})
		return
	}

	home := homeDir()
	absPath := target
	if !filepath.IsAbs(target) {
		absPath = filepath.Join(home, target)
	}

	_, err := os.Stat(absPath)
	writeMessage(map[string]interface{}{
		"ok":      true,
		"exists":  err == nil,
		"absPath": absPath,
	})
}

func main() {
	msg, err := readMessage()
	if err != nil {
		writeMessage(map[string]interface{}{"ok": false, "error": "Failed to read message: " + err.Error()})
		return
	}

	action := getString(msg, "action")

	switch action {
	case "ping":
		writeMessage(map[string]interface{}{"ok": true, "version": version, "runtime": "go"})

	case "download_with_curl":
		downloadWithCurl(getPayload(msg), false)

	case "download_with_curl_stream":
		downloadWithCurl(getPayload(msg), true)

	case "reveal_file":
		revealFile(getString(msg, "path"))

	case "file_exists":
		fileExists(getString(msg, "path"))

	default:
		writeMessage(map[string]interface{}{"ok": false, "error": "Unsupported action: " + action})
	}
}
