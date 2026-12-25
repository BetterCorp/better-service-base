package builtins

import (
	"reflect"
	"testing"

	av "github.com/BetterCorp/AnyVali/sdk/go"
	"github.com/bettercorp/service-base/go/bsb"
)

func TestSecretConfigFieldsAreSensitiveWriteOnly(t *testing.T) {
	registry := bsb.NewPluginRegistry()
	Register(registry)
	contracts, err := registry.ExportContracts()
	if err != nil {
		t.Fatal(err)
	}
	byID := map[string]map[string]any{}
	for _, contract := range contracts {
		byID[contract["pluginId"].(string)] = contract["configSchema"].(*bsb.SchemaDocument).Root["properties"].(map[string]any)
	}
	assertSecret := func(name string, node map[string]any) {
		t.Helper()
		metadata := node["metadata"].(map[string]any)
		if metadata["sensitive"] != true || metadata["writeonly"] != true {
			t.Fatalf("%s metadata=%v", name, metadata)
		}
	}
	inner := func(properties map[string]any, field string) map[string]any {
		return properties[field].(map[string]any)["schema"].(map[string]any)
	}
	assertSecret("headers", inner(byID["observable-opentelemetry"], "headers"))
	assertSecret("token", inner(byID["observable-axiom"], "token"))
	assertSecret("apiSecret", inner(byID["config-vault"], "apiSecret"))
	credentials := inner(byID["events-rabbitmq"], "credentials")["properties"].(map[string]any)
	assertSecret("credentials.password", inner(credentials, "password"))
	for name, node := range map[string]map[string]any{
		"resourceAttributes": inner(byID["observable-opentelemetry"], "resourceAttributes"),
		"apiKeyId":           inner(byID["config-vault"], "apiKeyId"),
	} {
		if metadata, exists := node["metadata"].(map[string]any); exists && (metadata["sensitive"] == true || metadata["writeonly"] == true) {
			t.Fatalf("%s marked secret: %v", name, metadata)
		}
	}
}

func TestRabbitCredentialsInheritUnknownKeyRejection(t *testing.T) {
	schema := rabbitConfigSchema(t)
	for _, input := range []map[string]any{
		{},
		{"credentials": map[string]any{"username": "example"}},
	} {
		if _, err := schema.Parse(input); err != nil {
			t.Fatal(err)
		}
	}
	result := schema.SafeParse(map[string]any{"credentials": map[string]any{"unexpected": true}})
	if result.Success || len(result.Issues) != 1 || result.Issues[0].Code != av.IssueUnknownKey ||
		!reflect.DeepEqual(result.Issues[0].Path, []any{"credentials", "unexpected"}) {
		t.Fatal("expected unknown_key at credentials.unexpected")
	}
}

func TestRabbitUniqueIDAcceptsNull(t *testing.T) {
	if _, err := rabbitConfigSchema(t).Parse(map[string]any{"uniqueId": nil}); err != nil {
		t.Fatal(err)
	}
}

func rabbitConfigSchema(t *testing.T) bsb.BSBSchema {
	t.Helper()
	registry := bsb.NewPluginRegistry()
	Register(registry)
	contracts, err := registry.ExportContracts()
	if err != nil {
		t.Fatal(err)
	}
	for _, contract := range contracts {
		if contract["pluginId"] == "events-rabbitmq" {
			schema, err := bsb.ImportSchema(contract["configSchema"].(*bsb.SchemaDocument))
			if err != nil {
				t.Fatal(err)
			}
			return schema
		}
	}
	t.Fatal("events-rabbitmq contract not registered")
	return nil
}
