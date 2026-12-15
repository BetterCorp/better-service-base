package tooling

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
)

func TestDocumentationStaysWithinProject(t *testing.T) {
	base := t.TempDir()
	root := filepath.Join(base, "project")
	if err := os.Mkdir(root, 0700); err != nil {
		t.Fatal(err)
	}
	for path, content := range map[string]string{filepath.Join(base, "outside.md"): "private fixture", filepath.Join(root, "README.md"): "public docs"} {
		if err := os.WriteFile(path, []byte(content), 0600); err != nil {
			t.Fatal(err)
		}
	}
	data, err := readDocumentation(root, "README.md")
	if err != nil || string(data) != "public docs" {
		t.Fatalf("local documentation: %q, %v", data, err)
	}
	if err := os.Symlink(base, filepath.Join(root, "linked")); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink("README.md", filepath.Join(root, "internal.md")); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink("absent.md", filepath.Join(root, "dangling.md")); err != nil {
		t.Fatal(err)
	}
	for _, path := range []string{"../outside.md", filepath.Join(base, "outside.md"), "linked/outside.md", "internal.md", "dangling.md", "missing.md", "missing/child.md", "./../outside.md", "."} {
		if _, err := readDocumentation(root, path); err == nil {
			t.Fatalf("accepted documentation escape/non-file: %s", path)
		}
	}
	if err := os.WriteFile(filepath.Join(root, "large.md"), make([]byte, 1000001), 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := readDocumentation(root, "large.md"); err == nil {
		t.Fatal("accepted oversized documentation")
	}
}

func TestVersionPatternUsesStrictSemVer(t *testing.T) {
	data, err := os.ReadFile("../../tests/fixtures/semver-versions.json")
	if err != nil {
		t.Fatal(err)
	}
	var versions struct {
		Valid   []string `json:"valid"`
		Invalid []string `json:"invalid"`
	}
	if err := json.Unmarshal(data, &versions); err != nil {
		t.Fatal(err)
	}
	for _, version := range versions.Valid {
		if !versionPattern.MatchString(version) {
			t.Errorf("valid SemVer rejected: %q", version)
		}
	}
	for _, version := range versions.Invalid {
		if versionPattern.MatchString(version) {
			t.Errorf("invalid SemVer accepted: %q", version)
		}
	}
}

func TestCustomRegistryDoesNotInheritConfiguredToken(t *testing.T) {
	var authorization string
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		authorization = r.Header.Get("Authorization")
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{}`))
	}))
	defer server.Close()

	t.Setenv("BSB_REGISTRY_URL", "https://registry.example")
	t.Setenv("BSB_REGISTRY_TOKEN", "must-not-leak")
	registry, err := NewRegistry(server.URL, "", true)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := registry.Request(context.Background(), http.MethodGet, "/plugins", nil); err != nil {
		t.Fatal(err)
	}
	if authorization != "" {
		t.Fatalf("custom target received configured Authorization header: %q", authorization)
	}

	registry, err = NewRegistry(server.URL, "custom-token", true)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := registry.Request(context.Background(), http.MethodGet, "/plugins", nil); err != nil {
		t.Fatal(err)
	}
	if authorization != "Bearer custom-token" {
		t.Fatalf("explicit custom token was not sent: %q", authorization)
	}
}
