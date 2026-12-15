package tooling

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"

	"github.com/bettercorp/service-base/go/bsb"
)

var pluginIDPattern = regexp.MustCompile(`^@?[A-Za-z0-9_][A-Za-z0-9._-]*(/@?[A-Za-z0-9_][A-Za-z0-9._-]*)?$`)
var versionPattern = regexp.MustCompile(`^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(?:-((?:0|[1-9][0-9]*|[0-9]*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9][0-9]*|[0-9]*[A-Za-z-][0-9A-Za-z-]*))*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$`)

func ParsePluginID(id string) (string, string, error) {
	if len(id) > 200 || !pluginIDPattern.MatchString(id) {
		return "", "", fmt.Errorf("invalid plugin ID")
	}
	parts := strings.Split(id, "/")
	if len(parts) == 1 {
		return "_", parts[0], nil
	}
	return parts[0], parts[1], nil
}
func language(value string) (string, error) {
	if value == "dotnet" {
		value = "csharp"
	}
	switch value {
	case "nodejs", "csharp", "python", "go", "rust", "java":
		return value, nil
	}
	return "", fmt.Errorf("unsupported implementation language")
}

type Registry struct{ Origin, Token string }

func NewRegistry(endpoint, token string, allowHTTP bool) (*Registry, error) {
	configuredEndpoint := os.Getenv("BSB_REGISTRY_URL")
	if configuredEndpoint == "" {
		configuredEndpoint = "https://io.bsbcode.dev"
	}
	if endpoint == "" {
		endpoint = configuredEndpoint
	}
	origin, err := bsb.EndpointOrigin(endpoint, allowHTTP)
	if err != nil {
		return nil, err
	}
	// Never rebind the configured Registry credential to a caller-selected
	// origin. Custom targets must supply an explicit token. An explicit token
	// does not depend on the configured default URL being valid for this request.
	if token == "" {
		configuredOrigin, err := bsb.EndpointOrigin(configuredEndpoint, allowHTTP)
		if err != nil {
			return nil, fmt.Errorf("invalid BSB_REGISTRY_URL: %w", err)
		}
		if origin == configuredOrigin {
			token = os.Getenv("BSB_REGISTRY_TOKEN")
		}
	}
	return &Registry{origin, token}, nil
}
func (r *Registry) Request(ctx context.Context, method, path string, body any) (map[string]any, error) {
	if !strings.HasPrefix(path, "/") || strings.HasPrefix(path, "//") {
		return nil, fmt.Errorf("request requires relative API path")
	}
	headers := map[string]string{}
	if r.Token != "" {
		headers["Authorization"] = "Bearer " + r.Token
	}
	result := map[string]any{}
	err := bsb.JSONRequest(ctx, method, r.Origin+path, body, headers, 10*time.Second, &result)
	return result, err
}
func (r *Registry) ResolveLanguage(ctx context.Context, id, source string) (string, error) {
	if source != "" {
		return language(source)
	}
	org, name, err := ParsePluginID(id)
	if err != nil {
		return "", err
	}
	result, err := r.Request(ctx, http.MethodGet, "/plugins/"+url.PathEscape(org)+"/"+url.PathEscape(name)+"/implementations", nil)
	if err != nil {
		return "", err
	}
	entries, ok := result["implementations"].([]any)
	if !ok || len(entries) != 1 {
		return "", fmt.Errorf("specify --source-language when no unique implementation is available")
	}
	entry, ok := entries[0].(map[string]any)
	if !ok {
		return "", fmt.Errorf("invalid implementation response")
	}
	value, _ := entry["language"].(string)
	return language(value)
}
func (r *Registry) Info(ctx context.Context, id, source string) (map[string]any, error) {
	org, name, err := ParsePluginID(id)
	if err != nil {
		return nil, err
	}
	source, err = r.ResolveLanguage(ctx, id, source)
	if err != nil {
		return nil, err
	}
	return r.Request(ctx, http.MethodGet, "/plugins/"+url.PathEscape(org)+"/"+url.PathEscape(name)+"?language="+source, nil)
}
func (r *Registry) Schema(ctx context.Context, id, source, version string) (map[string]any, error) {
	org, name, err := ParsePluginID(id)
	if err != nil {
		return nil, err
	}
	source, err = r.ResolveLanguage(ctx, id, source)
	if err != nil {
		return nil, err
	}
	if version == "" {
		info, err := r.Info(ctx, id, source)
		if err != nil {
			return nil, err
		}
		if plugin, ok := info["plugin"].(map[string]any); ok {
			info = plugin
		}
		version, _ = info["version"].(string)
	}
	if !versionPattern.MatchString(version) {
		return nil, fmt.Errorf("an exact semantic version is required")
	}
	schema, err := r.Request(ctx, http.MethodGet, "/plugins/"+url.PathEscape(org)+"/"+url.PathEscape(name)+"/"+url.PathEscape(version)+"/schema?language="+source, nil)
	if err != nil {
		return nil, err
	}
	schema["pluginId"] = name
	schema["source"] = map[string]any{"org": org, "name": name, "language": source, "version": version, "registry": r.Origin}
	return schema, nil
}
func (r *Registry) Install(ctx context.Context, cwd, id, source, version string) ([]string, error) {
	schema, err := r.Schema(ctx, id, source, version)
	if err != nil {
		return nil, err
	}
	org, name, _ := ParsePluginID(id)
	source = schema["source"].(map[string]any)["language"].(string)
	local := org + "~" + name + "~" + source
	return installSchema(cwd, schema, local)
}
func installSchema(cwd string, schema map[string]any, local string) ([]string, error) {
	data, err := json.MarshalIndent(schema, "", "  ")
	if err != nil {
		return nil, err
	}
	if _, err = GenerateClient(data, local); err != nil {
		return nil, err
	}
	directory := filepath.Join(cwd, ".bsb", "schemas")
	files, err := filepath.Glob(filepath.Join(directory, "*.json"))
	if err != nil {
		return nil, err
	}
	for _, file := range files {
		existing := strings.TrimSuffix(filepath.Base(file), ".json")
		if existing != local && identifier(existing) == identifier(local) {
			return nil, fmt.Errorf("installed client names collide")
		}
	}
	if err = os.MkdirAll(directory, 0755); err != nil {
		return nil, err
	}
	if err = os.WriteFile(filepath.Join(directory, local+".json"), data, 0644); err != nil {
		return nil, err
	}
	return SyncClients(cwd)
}
func (r *Registry) Publish(ctx context.Context, cwd, org, selected string, vault bool) ([]map[string]any, error) {
	if r.Token == "" {
		return nil, fmt.Errorf("BSB_REGISTRY_TOKEN or --token is required")
	}
	if org == "" {
		org = "_"
	}
	if _, _, err := ParsePluginID(org + "/check"); err != nil {
		return nil, err
	}
	if _, err := BuildHost(ctx, cwd); err != nil {
		return nil, err
	}
	var manifest Manifest
	data, err := os.ReadFile(filepath.Join(cwd, "bsb-plugin.json"))
	if err != nil {
		return nil, err
	}
	if err = json.Unmarshal(data, &manifest); err != nil {
		return nil, err
	}
	results := []map[string]any{}
	for _, entry := range manifest.Go {
		if selected != "" && entry.ID != selected {
			continue
		}
		data, err := os.ReadFile(filepath.Join(cwd, "lib", "schemas", entry.ID+".json"))
		if err != nil {
			return nil, err
		}
		var exported map[string]any
		if err = json.Unmarshal(data, &exported); err != nil {
			return nil, err
		}
		version, _ := exported["version"].(string)
		if !versionPattern.MatchString(version) {
			return nil, fmt.Errorf("invalid package version for %s", entry.ID)
		}
		metadata := map[string]any{"displayName": entry.ID, "description": exported["description"], "category": exported["category"], "tags": []string{}}
		for _, field := range []string{"author", "license", "homepage", "repository", "tags"} {
			if value := exported[field]; value != nil && value != "" {
				metadata[field] = value
			}
		}
		contract := map[string]any{"pluginName": entry.ID, "version": version, "events": exported["events"]}
		if capabilities := exported["capabilities"]; capabilities != nil {
			contract["capabilities"] = capabilities
		}
		body := map[string]any{"org": org, "name": entry.ID, "version": version, "language": "go", "metadata": metadata, "eventSchema": contract, "package": map[string]any{"go": entry.Package}}
		if schema := exported["configSchema"]; schema != nil {
			body["configSchema"] = schema
		}
		path := "/plugins"
		if vault {
			path = "/api/plugins/publish"
			contract["pluginId"] = entry.ID
		} else {
			body["visibility"] = "public"
			paths, _ := exported["documentation"].([]any)
			if len(paths) == 0 {
				paths = []any{"README.md"}
			}
			if len(paths) > 20 {
				return nil, fmt.Errorf("at most 20 documentation files are allowed")
			}
			docs := []string{}
			for _, value := range paths {
				file, ok := value.(string)
				if !ok {
					return nil, fmt.Errorf("invalid documentation filename")
				}
				contents, err := readDocumentation(cwd, file)
				if err != nil {
					return nil, err
				}
				if len(contents) > 1000000 || strings.TrimSpace(string(contents)) == "" {
					return nil, fmt.Errorf("documentation must contain 1..1000000 bytes")
				}
				docs = append(docs, string(contents))
			}
			body["documentation"] = docs
		}
		result, err := r.Request(ctx, http.MethodPost, path, body)
		if err != nil {
			return nil, err
		}
		results = append(results, result)
	}
	if len(results) == 0 {
		return nil, fmt.Errorf("no matching Go plugins to publish")
	}
	return results, nil
}

func readDocumentation(cwd, path string) ([]byte, error) {
	if !filepath.IsLocal(path) {
		return nil, fmt.Errorf("documentation must stay within the project")
	}
	root, err := os.OpenRoot(cwd)
	if err != nil {
		return nil, err
	}
	defer root.Close()
	component := ""
	for _, part := range strings.Split(filepath.ToSlash(path), "/") {
		if part == ".." {
			return nil, fmt.Errorf("documentation must stay within the project")
		}
		component = filepath.Join(component, part)
		info, err := root.Lstat(component)
		if err != nil {
			return nil, err
		}
		if info.Mode()&os.ModeSymlink != 0 {
			return nil, fmt.Errorf("documentation links are not allowed")
		}
	}
	info, err := root.Stat(path)
	if err != nil {
		return nil, err
	}
	if !info.Mode().IsRegular() {
		return nil, fmt.Errorf("documentation must be a regular file")
	}
	file, err := root.Open(path)
	if err != nil {
		return nil, err
	}
	defer file.Close()
	info, err = file.Stat()
	if err != nil {
		return nil, err
	}
	if !info.Mode().IsRegular() {
		return nil, fmt.Errorf("documentation must be a regular file")
	}
	contents, err := io.ReadAll(io.LimitReader(file, 1000001))
	if err != nil {
		return nil, err
	}
	if len(contents) > 1000000 {
		return nil, fmt.Errorf("documentation exceeds 1000000 bytes")
	}
	return contents, nil
}
